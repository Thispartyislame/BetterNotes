// Audiobook library: scans a folder on the Pi and streams the files (with HTTP Range support,
// so seeking works). Folder layouts that work:
//   Author/Book Title/01.mp3, 02.mp3 ...      (a folder of tracks = one book)
//   Author/Book Title/CD1/..., CD2/...         (disc folders are merged into the book)
//   Author/Book Title.m4b                       (a single file = one book)
//   Author - Book Title/...                     (author taken from the name)
// A cover.jpg / folder.jpg next to the files is used, otherwise the art embedded in the file.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream';
import path from 'node:path';
import crypto from 'node:crypto';
import { readAudioMeta, AUDIO_EXT, IMAGE_EXT, natural, guessFromName } from '../public/js/audiometa.js';

// Only CD/disc folders are merged into one book. "Volume 1" / "Part 2" folders are separate books.
const DISC_RE = /^(cd|disc|disk)[\s._-]*\d+/i;
const VOLUME_RE = /^(vol(ume)?|part|book)[\s._-]*\d+/i;
const COVER_RE = /^(cover|folder|front|album|poster)\.(jpe?g|png|webp)$/i;
const AUDIO_MIME = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.webm': 'audio/webm',
};
// Folders and files that Windows/macOS/fsck leave on removable drives (exFAT/FAT USB sticks).
// Dotfiles (.Trashes, .Spotlight-V100, ._AppleDouble) are skipped separately.
const SYSTEM_RE = /^(\$recycle\.bin|system volume information|lost\+found|recycler|found\.\d{3}|thumbs\.db|desktop\.ini)$/i;
const IMAGE_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };

// Raise when audiometa.js learns to read more, so files cached by an older version are read again.
const META_VERSION = 2;

export function createLibrary({ dir, cacheFile, log }) {
  const root = path.resolve(dir);
  let books = new Map();
  let known = books; // what can be played: like `books`, but kept while the drive is out or unreadable
  let incomplete = false; // the running scan hit a read error, so "not found" doesn't mean "gone"
  let scannedAt = 0;
  let scanning = null;
  let metaCache = {};
  let cacheDirty = false;
  let lastForced = 0;

  const fileTag = (stat) => `"${stat.size.toString(36)}-${stat.mtimeMs.toString(36)}"`;
  const idFor = (rel) => crypto.createHash('sha1').update(rel).digest('hex').slice(0, 16);

  async function fileMeta(abs, stat) {
    const key = `${abs}|${stat.size}|${stat.mtimeMs}`;
    if (metaCache[key]?.v === META_VERSION) return metaCache[key];
    const fh = await fs.open(abs, 'r');
    try {
      let readError = null; // readAudioMeta() swallows errors
      const read = async (o, n) => {
        const buf = Buffer.alloc(Math.max(0, Math.min(n, stat.size - o)));
        try { if (buf.length) await fh.read(buf, 0, buf.length, o); } catch (err) { readError = err; throw err; }
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
      };
      const m = await readAudioMeta(read, stat.size);
      const meta = { v: META_VERSION, title: m.title, album: m.album, artist: m.albumArtist || m.artist || m.composer, duration: m.duration, chapters: m.chapters, hasCover: !!m.cover };
      if (readError) return meta; // drive trouble: don't remember "no tags", read them again next scan
      metaCache[key] = meta;
      cacheDirty = true;
      return meta;
    } finally {
      await fh.close();
    }
  }

  async function listDir(abs) {
    try {
      return (await fs.readdir(abs, { withFileTypes: true })).filter((e) => !e.name.startsWith('.') && !SYSTEM_RE.test(e.name)).sort((a, b) => natural(a.name, b.name));
    } catch {
      incomplete = true;
      return [];
    }
  }

  async function makeBook(files, bookDir, nameForGuess) {
    const tracks = [];
    for (const abs of files) {
      const stat = await fs.stat(abs);
      tracks.push({ abs, name: path.basename(abs).replace(AUDIO_EXT, ''), size: stat.size, mtime: stat.mtimeMs, stat });
    }
    const first = await fileMeta(tracks[0].abs, tracks[0].stat);
    // Chapters and exact durations are read for every file when they're cheap (MP4) or the book is one file.
    for (const t of tracks) {
      const meta = t === tracks[0] ? first : tracks.length <= 200 ? await fileMeta(t.abs, t.stat) : {};
      t.duration = meta.duration || null;
      t.chapters = meta.chapters?.length > 1 ? meta.chapters : null;
      if (tracks.length > 1 && meta.title) t.name = meta.title;
    }
    const rel = path.relative(root, bookDir || files[0]);
    const parentRel = path.relative(root, path.dirname(bookDir || files[0]));
    const guess = guessFromName(nameForGuess);
    const parentName = parentRel && !parentRel.startsWith('..') ? path.basename(parentRel) : '';
    // "Series/Volume 2" → title "Series, Volume 2", author from the folder above the series.
    const grandRel = parentRel ? path.dirname(parentRel) : '.';
    const isVolume = !!bookDir && !!parentName && VOLUME_RE.test(path.basename(bookDir)) && !guess.author;
    if (isVolume) guess.title = `${parentName}, ${guess.title}`;
    const folderAuthor = isVolume ? (grandRel !== '.' ? path.basename(grandRel) : '') : parentName;
    const title = (tracks.length === 1 ? first.album || first.title : first.album) || guess.title;
    const author = first.artist || guess.author || folderAuthor;

    let coverFile = null;
    if (bookDir) {
      const entries = (await listDir(bookDir)).filter((e) => e.isFile() && IMAGE_EXT.test(e.name));
      coverFile = (entries.find((e) => COVER_RE.test(e.name)) || entries[0])?.name;
      if (coverFile) coverFile = path.join(bookDir, coverFile);
    } else {
      // Single file: look for "<same name>.jpg" next to it. lstat, so a symlink can't point the
      // cover outside the audiobooks folder (the folder scan skips symlinks the same way).
      const base = files[0].replace(AUDIO_EXT, '');
      for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
        try { if ((await fs.lstat(base + ext)).isFile()) { coverFile = base + ext; break; } } catch { /* none */ }
      }
    }
    const coverSource = coverFile ? { file: coverFile } : first.hasCover ? { embedded: tracks[0].abs } : null;
    const id = idFor(rel);
    return {
      id,
      title: title || 'Untitled',
      author: author || '',
      path: rel,
      addedAt: Math.round(Math.min(...tracks.map((t) => t.mtime))),
      size: tracks.reduce((s, t) => s + t.size, 0),
      cover: !!coverSource,
      coverSource,
      tracks: tracks.map(({ abs, name, size, duration, chapters }) => ({ abs, name, size, duration, chapters })),
    };
  }

  async function scanDir(abs, depth, out) {
    const entries = await listDir(abs);
    const audio = entries.filter((e) => e.isFile() && AUDIO_EXT.test(e.name)).map((e) => path.join(abs, e.name));
    const dirs = entries.filter((e) => e.isDirectory());
    const discs = dirs.filter((d) => DISC_RE.test(d.name));
    const isRoot = abs === root;

    const singles = isRoot || (audio.length > 1 && audio.every((f) => /\.m4b$/i.test(f)));
    // One unreadable book (file removed mid-scan, permissions) must not fail the whole scan.
    const add = async (files, bookDir, name) => {
      // Playable as soon as it's found: the first scan after a restart can take minutes on a slow drive.
      try { const b = await makeBook(files, bookDir, name); out.push(b); known.set(b.id, b); } catch (err) { incomplete = true; log('Skipping audiobook', path.relative(root, bookDir || files[0]), err.code || err.message); }
    };
    if (singles) {
      for (const f of audio) await add([f], null, path.basename(f));
    } else if (audio.length || discs.length) {
      const files = [...audio];
      for (const d of discs) {
        const inner = (await listDir(path.join(abs, d.name))).filter((e) => e.isFile() && AUDIO_EXT.test(e.name));
        files.push(...inner.map((e) => path.join(abs, d.name, e.name)));
      }
      if (files.length) await add(files, abs, path.basename(abs));
    }
    if (depth < 4) {
      for (const d of dirs) {
        if (!singles && (audio.length || discs.length) && DISC_RE.test(d.name)) continue;
        await scanDir(path.join(abs, d.name), depth + 1, out);
      }
    }
  }

  async function scan() {
    const t0 = Date.now();
    incomplete = false;
    try {
      await fs.access(root);
    } catch {
      books = new Map();
      scannedAt = Date.now();
      return;
    }
    if (!Object.keys(metaCache).length) {
      try { metaCache = JSON.parse(await fs.readFile(cacheFile, 'utf8')); } catch { metaCache = {}; }
    }
    const used = new Set();
    const out = [];
    await scanDir(root, 0, out);
    const next = new Map();
    for (const b of out) {
      next.set(b.id, b);
      for (const t of b.tracks) used.add(t.abs);
    }
    // 0 books usually means the USB stick is out (empty mount point) or unreadable, not that the
    // owner deleted everything. Keep the tag cache as it is so plugging the stick back in doesn't
    // re-read every file's tags on the Pi. A real single-book removal still prunes below.
    if (!out.length) {
      books = next;
      scannedAt = Date.now();
      log(`Audiobooks: none found in ${root}; keeping the tag cache (drive out or empty?)`);
      return;
    }
    // Drop cache entries for files that no longer exist (or changed). Keys are "abs|size|mtime";
    // split from the right because a path may itself contain "|".
    // Not after a read error (drive pulled mid-scan): those files are probably still there.
    if (!incomplete) for (const k of Object.keys(metaCache)) {
      const abs = k.slice(0, k.lastIndexOf('|', k.lastIndexOf('|') - 1));
      if (!used.has(abs)) { delete metaCache[k]; cacheDirty = true; }
    }
    // Only rewrite when something changed: this runs every minute while the library is open (SD card wear).
    if (cacheDirty) {
      try {
        await fs.writeFile(`${cacheFile}.tmp`, JSON.stringify(metaCache));
        await fs.rename(`${cacheFile}.tmp`, cacheFile);
        cacheDirty = false;
      } catch (err) { log('Could not write book cache', err.message); }
    }
    books = next;
    known = incomplete ? new Map([...known, ...next]) : next;
    scannedAt = Date.now();
    log(`Audiobooks: ${books.size} found in ${root} (${Date.now() - t0} ms)`);
  }

  async function ensure(force) {
    if (scanning) return scanning;
    if (!force && scannedAt && Date.now() - scannedAt < 60_000) return;
    scanning = scan().finally(() => { scanning = null; });
    return scanning;
  }

  const publicBook = (b) => ({
    id: b.id, title: b.title, author: b.author, path: b.path, addedAt: b.addedAt, size: b.size, cover: b.cover,
    tracks: b.tracks.map(({ name, size, duration, chapters }) => ({ name, size, duration, chapters })),
  });

  async function list(force) {
    await ensure(force);
    // No folder path: it would reveal the server's filesystem layout (and inside Docker it's the
    // container path, not the folder on the Pi anyway).
    return { books: [...books.values()].map(publicBook) };
  }

  async function find(id) {
    // A known book is served right away and any due rescan runs behind it: waiting for a slow USB
    // stick to be walked would stall playback. The file itself is checked by the caller.
    const b = known.get(id);
    if (b) {
      ensure(false).catch((err) => log('Audiobook scan failed', err.message));
      return b;
    }
    await ensure(false);
    // Unknown id: rescan in case the book was just added, but at most every 10 s, so requests
    // for made-up ids can't keep the Pi busy rescanning the whole library.
    if (!books.has(id) && Date.now() - lastForced > 10_000) {
      lastForced = Date.now();
      await ensure(true);
    }
    return books.get(id);
  }

  // Embedded covers are extracted one at a time: each needs the file's whole tag block in memory
  // (10 MB or more for a long M4B) and the gallery asks for all covers at once.
  let coverQueue = Promise.resolve();

  async function cover(req, res, id, send) {
    const b = await find(id);
    if (!b?.coverSource) return send(res, 404, 'No cover');
    const src = b.coverSource.file || b.coverSource.embedded;
    let stat;
    try { stat = await fs.lstat(src); } catch { stat = null; }
    if (!stat?.isFile()) return send(res, 404, 'No cover');
    const etag = fileTag(stat);
    const headers = { 'cache-control': 'private, max-age=86400', etag };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    if (b.coverSource.file) {
      // Streamed, not read into memory: a "cover.jpg" can be any size.
      res.writeHead(200, { ...headers, 'content-type': IMAGE_MIME[path.extname(src).toLowerCase()] || 'image/jpeg', 'content-length': stat.size });
      if (req.method === 'HEAD') return res.end();
      return sendFile(createReadStream(src), res);
    }
    const job = coverQueue.then(() => (res.destroyed ? null : embeddedCover(src, stat)));
    coverQueue = job.catch(() => {});
    const art = await job;
    if (!art) return send(res, 404, 'No cover');
    // The type comes from the file's tags: only ever answer with an image type.
    const type = /^image\/(jpe?g|png|webp|gif)$/i.test(art.mime) ? art.mime : 'image/jpeg';
    res.writeHead(200, { ...headers, 'content-type': type, 'content-length': art.data.length });
    res.end(Buffer.from(art.data.buffer, art.data.byteOffset, art.data.length));
  }

  async function embeddedCover(abs, stat) {
    const fh = await fs.open(abs, 'r');
    try {
      const read = async (o, n) => {
        const buf = Buffer.alloc(Math.max(0, Math.min(n, stat.size - o)));
        if (buf.length) await fh.read(buf, 0, buf.length, o);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
      };
      return (await readAudioMeta(read, stat.size)).cover || null;
    } finally {
      await fh.close();
    }
  }

  // pipeline() closes the file when the player aborts a request (every seek does) and turns a
  // read error (e.g. a USB drive unplugged mid-book) into a closed response instead of a crash.
  function sendFile(file, res) {
    pipeline(file, res, (err) => {
      if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log('Audiobook stream error', err.message);
    });
  }

  async function stream(req, res, id, n, send) {
    const b = await find(id);
    const t = b?.tracks[n];
    if (!t) return send(res, 404, 'Not found');
    let stat;
    try { stat = await fs.lstat(t.abs); } catch { return send(res, 404, 'Not found'); }
    if (!stat.isFile()) return send(res, 404, 'Not found'); // replaced by a symlink/dir since the scan
    const type = AUDIO_MIME[path.extname(t.abs).toLowerCase()] || 'application/octet-stream';
    const base = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', etag: fileTag(stat) };
    // If-Range from a player resuming a file that has changed since: start over with the whole new file.
    const ifRange = req.headers['if-range'];
    const range = ifRange && ifRange !== base.etag ? null : /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    // "bytes=5-2" is not a valid range: ignore it and send the whole file (RFC 9110 14.2).
    if (range && range[1] && range[2] && Number(range[1]) > Number(range[2])) range[1] = range[2] = '';
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : stat.size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : stat.size - 1;
      start = Math.max(0, start);
      end = Math.min(end, stat.size - 1);
      if (start > end || start >= stat.size) {
        res.writeHead(416, { ...base, 'content-range': `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, { ...base, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'content-length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return sendFile(createReadStream(t.abs, { start, end }), res);
    }
    res.writeHead(200, { ...base, 'content-length': stat.size });
    if (req.method === 'HEAD') return res.end();
    sendFile(createReadStream(t.abs), res);
  }

  return { list, cover, stream, ensure };
}
