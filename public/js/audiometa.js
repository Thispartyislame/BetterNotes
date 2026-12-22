// Reads tags, cover art, chapters and (for MP4) duration from audiobook files.
// Works in the browser (File/Blob) and on the home server (Node file handle), because it only
// needs a `read(offset, length) -> Promise<Uint8Array>` function and the file size.
// Supported: ID3v2 (MP3) with CHAP chapters, and MP4/M4A/M4B with iTunes tags and chapters, either
// Nero's list or a QuickTime chapter track.

const latin1 = (b) => { let s = ''; for (const c of b) s += String.fromCharCode(c); return s; };
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
const syncsafe = (b, o) => (b[o] << 21) | (b[o + 1] << 14) | (b[o + 2] << 7) | b[o + 3];
const clean = (s) => (s || '').replace(/\0+$/g, '').trim();

function decodeText(enc, b) {
  try {
    if (enc === 0) return clean(latin1(b));
    if (enc === 3) return clean(new TextDecoder('utf-8').decode(b));
    if (enc === 1) {
      const le = b[0] === 0xff && b[1] === 0xfe;
      const be = b[0] === 0xfe && b[1] === 0xff;
      return clean(new TextDecoder(be ? 'utf-16be' : 'utf-16le').decode(le || be ? b.subarray(2) : b));
    }
    if (enc === 2) return clean(new TextDecoder('utf-16be').decode(b));
  } catch { /* fall through */ }
  return '';
}

/** Undo ID3 unsynchronisation: a zero byte was put after every 0xff (it breaks UTF-16 text and covers). */
function resync(b) {
  const out = new Uint8Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    out[n++] = b[i];
    if (b[i] === 0xff && b[i + 1] === 0) i += 1;
  }
  return out.subarray(0, n);
}

/** Chapters in the order they play. Files don't always list them that way. */
const inOrder = (list) => list.sort((a, b) => a.start - b.start);

/** Index just past a string terminator in an ID3 frame (two zero bytes for UTF-16). */
function skipString(b, o, enc) {
  if (enc === 1 || enc === 2) {
    for (let i = o; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return i + 2;
    return b.length;
  }
  const i = b.indexOf(0, o);
  return i === -1 ? b.length : i + 1;
}

function parseID3Frames(b, start, end, major, out, inChap = false) {
  let o = start;
  const idLen = major === 2 ? 3 : 4;
  const hdrLen = major === 2 ? 6 : 10;
  while (o + hdrLen <= end) {
    const id = latin1(b.subarray(o, o + idLen));
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
    const size = major === 2 ? (b[o + 3] << 16) | (b[o + 4] << 8) | b[o + 5] : major === 4 ? syncsafe(b, o + 4) : u32(b, o + 4);
    let d = b.subarray(o + hdrLen, Math.min(end, o + hdrLen + size));
    const flags = major === 4 ? b[o + 9] : 0;
    o += hdrLen + size;
    if (flags & 0x01) d = d.subarray(4); // the frame's real length comes first
    if (flags & 0x02) d = resync(d);
    if (!size) continue;
    const text = () => decodeText(d[0], d.subarray(1));
    switch (id) {
      case 'TIT2': case 'TT2': if (inChap) out.title = text(); else out.title ||= text(); break;
      case 'TALB': case 'TAL': out.album ||= text(); break;
      case 'TPE1': case 'TP1': out.artist ||= text(); break;
      case 'TPE2': case 'TP2': out.albumArtist ||= text(); break;
      case 'TCOM': case 'TCM': out.composer ||= text(); break;
      case 'APIC': case 'PIC': {
        if (out.cover || inChap) break;
        const enc = d[0];
        let p;
        let mime;
        if (id === 'PIC') { mime = latin1(d.subarray(1, 4)).toLowerCase() === 'png' ? 'image/png' : 'image/jpeg'; p = 4; }
        else { p = d.indexOf(0, 1); mime = latin1(d.subarray(1, p)) || 'image/jpeg'; p += 1; }
        p = skipString(d, p + 1, enc);
        if (!mime.includes('/')) mime = `image/${mime.toLowerCase() === 'png' ? 'png' : 'jpeg'}`;
        out.cover = { mime, data: d.slice(p) };
        break;
      }
      case 'CHAP': {
        if (inChap) break;
        const p = d.indexOf(0) + 1;
        const ch = { start: u32(d, p) / 1000, end: u32(d, p + 4) / 1000 };
        parseID3Frames(d, p + 16, d.length, major, ch, true);
        out.chapters ||= [];
        out.chapters.push({ start: ch.start, title: ch.title || '' });
        break;
      }
      default:
    }
  }
}

async function readID3(read) {
  const h = await read(0, 10);
  if (latin1(h.subarray(0, 3)) !== 'ID3') return null;
  const major = h[3];
  const size = syncsafe(h, 6);
  let b = await read(10, Math.min(size, 40 * 1024 * 1024));
  if (h[5] & 0x80 && major < 4) b = resync(b); // version 2.4 does it frame by frame
  let start = 0;
  if (h[5] & 0x40) start = major === 4 ? syncsafe(b, 0) : u32(b, 0) + 4; // extended header
  const out = {};
  parseID3Frames(b, start, b.length, major, out);
  if (out.chapters) inOrder(out.chapters);
  return out;
}

/* ---------- MP4 ---------- */

async function atoms(read, start, end) {
  const list = [];
  let o = start;
  while (o + 8 <= end) {
    const h = await read(o, 16);
    if (h.length < 8) break;
    let size = u32(h, 0);
    const type = latin1(h.subarray(4, 8));
    let hdr = 8;
    if (size === 1) { size = u64(h, 8); hdr = 16; } else if (size === 0) size = end - o;
    if (size < hdr) break;
    list.push({ type, start: o + hdr, end: Math.min(o + size, end) });
    o += size;
  }
  return list;
}

const ILST = { '©nam': 'title', '©alb': 'album', '©ART': 'artist', aART: 'albumArtist', '©wrt': 'composer' };

async function readMP4(read, fileSize) {
  const head = await read(4, 4);
  if (latin1(head) !== 'ftyp') return null;
  const out = {};
  const moov = (await atoms(read, 0, fileSize)).find((a) => a.type === 'moov');
  if (!moov) return out;
  if (moov.end - moov.start > 64 * 1024 * 1024) return out;
  const m = await read(moov.start, moov.end - moov.start);
  const sub = (s, e) => {
    const list = [];
    let o = s;
    while (o + 8 <= e) {
      let size = u32(m, o);
      const type = latin1(m.subarray(o + 4, o + 8));
      let hdr = 8;
      if (size === 1) { size = u64(m, o + 8); hdr = 16; } else if (size === 0) size = e - o;
      if (size < hdr) break;
      list.push({ type, start: o + hdr, end: Math.min(o + size, e) });
      o += size;
    }
    return list;
  };
  const top = sub(0, m.length);
  const mvhd = top.find((a) => a.type === 'mvhd');
  if (mvhd) {
    const v = m[mvhd.start];
    const scale = v === 1 ? u32(m, mvhd.start + 20) : u32(m, mvhd.start + 12);
    const dur = v === 1 ? u64(m, mvhd.start + 24) : u32(m, mvhd.start + 16);
    if (scale) out.duration = dur / scale;
  }
  const udta = top.find((a) => a.type === 'udta');
  const ukids = udta ? sub(udta.start, udta.end) : [];
  const chpl = ukids.find((a) => a.type === 'chpl');
  if (chpl) {
    let p = chpl.start;
    const version = m[p];
    p += 4;
    if (version) p += 4;
    const n = m[p++];
    const chapters = [];
    for (let i = 0; i < n && p + 9 <= chpl.end; i++) {
      const start = u64(m, p) / 1e7;
      const len = m[p + 8];
      const title = decodeText(3, m.subarray(p + 9, p + 9 + len));
      chapters.push({ start, title });
      p += 9 + len;
    }
    if (chapters.length) out.chapters = inOrder(chapters);
  }
  // Nero's list stops at 255 chapters, and many files only have the chapter track.
  const track = chapterTrack(m, top, sub);
  if (track && (track.samples.length > (out.chapters?.length || 0) || !out.chapters?.some((c) => c.title))) {
    try {
      const chapters = await readChapterTrack(read, track);
      if (chapters.length >= (out.chapters?.length || 0)) out.chapters = chapters;
    } catch { /* keep what we have */ }
  }
  const meta = ukids.find((a) => a.type === 'meta');
  if (!meta) return out;
  const ilst = sub(meta.start + 4, meta.end).find((a) => a.type === 'ilst');
  if (!ilst) return out;
  for (const item of sub(ilst.start, ilst.end)) {
    const data = sub(item.start, item.end).find((a) => a.type === 'data');
    if (!data) continue;
    const kind = u32(m, data.start) & 0xffffff;
    const payload = m.subarray(data.start + 8, data.end);
    if (item.type === 'covr' && !out.cover) out.cover = { mime: kind === 14 ? 'image/png' : 'image/jpeg', data: payload.slice() };
    else if (ILST[item.type]) out[ILST[item.type]] ||= decodeText(3, payload);
  }
  return out;
}

/**
 * The text track that an audio track names as its chapters: { samples: [{ start, offset, size }] }.
 * Only the index is read here; the titles are somewhere in the file, among the audio.
 */
function chapterTrack(m, top, sub) {
  const kid = (a, type) => a && sub(a.start, a.end).find((x) => x.type === type);
  const traks = top.filter((a) => a.type === 'trak').map((a) => {
    const tkhd = kid(a, 'tkhd');
    const chap = kid(kid(a, 'tref'), 'chap');
    const mdia = kid(a, 'mdia');
    const hdlr = kid(mdia, 'hdlr');
    const refs = [];
    if (chap) for (let p = chap.start; p + 4 <= chap.end; p += 4) refs.push(u32(m, p));
    return { a, mdia, refs, id: tkhd ? u32(m, tkhd.start + (m[tkhd.start] === 1 ? 20 : 12)) : 0, kind: hdlr ? latin1(m.subarray(hdlr.start + 8, hdlr.start + 12)) : '' };
  });
  const refs = traks.flatMap((t) => t.refs);
  const t = traks.find((x) => refs.includes(x.id) && (x.kind === 'text' || x.kind === 'sbtl')); // not the pictures track
  const mdhd = kid(t?.mdia, 'mdhd');
  const stbl = kid(kid(t?.mdia, 'minf'), 'stbl');
  const [stts, stsz, stsc, stco, co64] = ['stts', 'stsz', 'stsc', 'stco', 'co64'].map((x) => kid(stbl, x));
  if (!mdhd || !stts || !stsz || !stsc || !(stco || co64)) return null;
  const scale = u32(m, mdhd.start + (m[mdhd.start] === 1 ? 20 : 12));
  const count = Math.min(u32(m, stsz.start + 8), 10_000);
  if (!scale || !count) return null;

  // An empty edit at the start delays the whole track (in the movie's time scale).
  let time = 0;
  const elst = kid(kid(t.a, 'edts'), 'elst');
  const mvhd = top.find((a) => a.type === 'mvhd');
  if (elst && mvhd && u32(m, elst.start + 4)) {
    const v1 = m[elst.start] === 1;
    const p = elst.start + 8;
    const empty = u32(m, p + (v1 ? 8 : 4)) === 0xffffffff;
    const mscale = u32(m, mvhd.start + (m[mvhd.start] === 1 ? 20 : 12));
    if (empty && mscale) time = ((v1 ? u64(m, p) : u32(m, p)) / mscale) * scale;
  }

  const samples = [];
  const same = u32(m, stsz.start + 4);
  const chunks = u32(m, (stco || co64).start + 4);
  const runs = u32(m, stsc.start + 4);
  const times = u32(m, stts.start + 4);
  let run = 0;
  let tRun = 0;
  let tLeft = times ? u32(m, stts.start + 8) : 0;
  for (let c = 0; c < chunks && samples.length < count; c++) {
    while (run + 1 < runs && u32(m, stsc.start + 8 + (run + 1) * 12) <= c + 1) run += 1;
    let offset = co64 && !stco ? u64(m, co64.start + 8 + c * 8) : u32(m, stco.start + 8 + c * 4);
    for (let k = u32(m, stsc.start + 8 + run * 12 + 4); k > 0 && samples.length < count; k--) {
      const size = same || u32(m, stsz.start + 12 + samples.length * 4);
      samples.push({ start: time / scale, offset, size });
      offset += size;
      while (!tLeft && tRun + 1 < times) { tRun += 1; tLeft = u32(m, stts.start + 8 + tRun * 8); }
      if (tLeft) { time += u32(m, stts.start + 12 + tRun * 8); tLeft -= 1; }
    }
  }
  return { samples };
}

/** Each title is a 16-bit length and the text: UTF-8, or UTF-16 when it starts with a byte order mark. */
async function readChapterTrack(read, { samples }) {
  const chapters = [];
  for (const { start, offset, size } of samples) {
    const b = size >= 2 ? await read(offset, Math.min(size, 2048)) : new Uint8Array(2);
    const text = b.subarray(2, 2 + ((b[0] << 8) | b[1]));
    const bom = (text[0] === 0xfe && text[1] === 0xff) || (text[0] === 0xff && text[1] === 0xfe);
    chapters.push({ start, title: decodeText(bom ? 1 : 3, text) });
  }
  return chapters;
}

/**
 * @param {(offset:number, length:number) => Promise<Uint8Array>} read
 * @param {number} size file size in bytes
 * @returns {Promise<{title?,album?,artist?,albumArtist?,composer?,duration?,chapters?,cover?:{mime,data}}>}
 */
export async function readAudioMeta(read, size) {
  try {
    return (await readID3(read)) || (await readMP4(read, size)) || {};
  } catch (err) {
    return {};
  }
}

/** Convenience wrapper for a browser File or Blob. */
export function readBlobMeta(blob) {
  const read = async (o, n) => new Uint8Array(await blob.slice(o, o + n).arrayBuffer());
  return readAudioMeta(read, blob.size);
}

export const AUDIO_EXT = /\.(mp3|m4a|m4b|aac|mp4|ogg|oga|opus|flac|wav|webm)$/i;
export const IMAGE_EXT = /\.(jpe?g|png|webp|gif)$/i;

/** Natural sort: "Chapter 2" before "Chapter 10". */
export const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

/** Guess title and author from a folder or file name such as "Author - Title". */
export function guessFromName(name) {
  const base = name.replace(AUDIO_EXT, '').replace(/[_]+/g, ' ').trim();
  const m = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { author: m[1].trim(), title: m[2].trim() } : { author: '', title: base };
}
