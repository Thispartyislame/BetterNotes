// Downloads: copies of home-server audiobooks kept on this device, so they play without the
// server (at the gym, away from Wi-Fi, or with the USB stick out of the Pi).
//
// Storage: IndexedDB, local-only stores (never synced):
//   downloads  one record per book, same id as the server book, so the synced 'progress'
//              record keeps working: { id, title, author, path, addedAt, size, tracks, cover,
//              mimes, done (tracks complete), bytes (bytes of complete tracks), state, requestedAt }
//   dlparts    the audio in 4 MB pieces: { id: "<bookId>:<track 00000>:<piece 000000>", blob }
//
// Why pieces in IndexedDB: each track is fetched as one streamed GET (a Range request when
// resuming) and the body is read piece by piece, so no more than ~4 MB of a book is ever in JS
// memory, even for a 600 MB single-file .m4b. Blobs stored in IndexedDB are files on disk in both
// Safari and Chrome; for playback the pieces are joined with new Blob([...pieces]), which only
// references them (no copy), and played through an object URL like books added on the device.
// Pieces also make a lost connection cheap: the next attempt asks for the rest with Range.
//
// The book record is written before any audio and deleted in the same transaction as its pieces,
// so there is never audio without a record. load() removes anything that slipped through anyway.
//
// No DOM access: the UI lives in books.js and listens through onChange.
import { db } from './db.js';

export const PIECE = 4 * 1024 * 1024;
const RETRIES = 4;
const pad = (n, w) => String(n).padStart(w, '0');
const trackPrefix = (id, i) => `${id}:${pad(i, 5)}:`;
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

class DownloadError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; } // kind: network | http | auth | gone
}
const isQuota = (err) => err?.name === 'QuotaExceededError' || /quota|disk|space/i.test(err?.message || '');

/**
 * @param {{ trackUrl: (id: string, i: number) => string, coverUrl: (id: string) => string,
 *           onChange: (id: string, event: string, detail?: object) => void }} opts
 *   onChange events: 'queued' 'start' 'progress' 'track' 'done' 'paused' 'cancelled' 'removed' 'failed'
 */
export function createDownloads({ trackUrl, coverUrl, onChange }) {
  const recs = new Map(); // id -> record (cover Blob is a handle, not the data)
  const leaving = new Set(); // ids being deleted: pump() must not pick them up again
  const paused = new Map(); // id -> { kind, message }: stopped by an error, waits for resume()
  let active = null; // { id, track, trackBytes, ctrl, cancelled, finished: Promise }
  let running = false;
  let lastTick = 0;
  const emit = (id, ev, detail) => { try { onChange(id, ev, detail); } catch (err) { console.error(err); } };

  /** Read the records and remove audio that belongs to no book (e.g. a crash mid-delete). */
  async function load() {
    const list = await db.local.all('downloads');
    recs.clear();
    list.forEach((r) => recs.set(r.id, r));
    const keys = await db.local.keys('dlparts');
    const orphans = [...new Set(keys.map((k) => String(k).split(':')[0]))].filter((id) => !recs.has(id));
    if (orphans.length) await db.local.purge(orphans.map((id) => ({ store: 'dlparts', prefix: `${id}:` })));
    return list;
  }

  const get = (id) => recs.get(id);
  const isDone = (id) => recs.get(id)?.state === 'done';
  /** True when track `i` of book `id` is fully on this device. */
  const hasTrack = (id, i) => { const r = recs.get(id); return !!r && i < r.done; };
  const all = () => [...recs.values()];

  /** Bytes on disk for a book (complete tracks, plus the track being fetched). */
  function bytesOf(id) {
    const r = recs.get(id);
    if (!r) return 0;
    return (r.bytes || 0) + (active?.id === id ? active.trackBytes || 0 : 0);
  }
  const usage = () => ({ count: recs.size, done: all().filter((r) => r.state === 'done').length, bytes: all().reduce((s, r) => s + bytesOf(r.id), 0) });
  /** Bytes still to fetch for every unfinished download, plus `book` if it's new. */
  function remaining(book) {
    let need = 0;
    for (const r of recs.values()) if (r.state !== 'done') need += Math.max(0, (r.size || 0) - bytesOf(r.id));
    if (book && !recs.has(book.id)) need += book.size || 0;
    return need;
  }

  /**
   * Where a book stands: { state: 'none' | 'queued' | 'active' | 'paused' | 'done', track, tracks,
   * frac, bytes, total, message }. `track` is 1-based for display.
   */
  function status(id) {
    const r = recs.get(id);
    if (!r) return { state: 'none' };
    const total = r.size || 0;
    const bytes = bytesOf(id);
    const base = { tracks: r.tracks.length, track: Math.min(r.done + 1, r.tracks.length), bytes, total, frac: total ? Math.min(1, bytes / total) : r.done / r.tracks.length };
    if (r.state === 'done') return { ...base, state: 'done', frac: 1, bytes: r.bytes || bytes };
    if (active?.id === id) return { ...base, state: 'active', track: active.track + 1 };
    if (paused.has(id)) return { ...base, state: 'paused', ...paused.get(id) };
    return { ...base, state: 'queued' };
  }

  /** Queue a book. The record is saved first, so a download that's interrupted resumes on reopen. */
  async function start(book) {
    if (recs.has(book.id)) { paused.delete(book.id); pump(); return; }
    const rec = {
      id: book.id, title: book.title, author: book.author || '', path: book.path || '', addedAt: book.addedAt || Date.now(),
      size: book.size || book.tracks.reduce((s, t) => s + (t.size || 0), 0),
      tracks: book.tracks.map(({ name, size, duration, chapters }) => ({ name, size, duration, chapters })),
      hasCover: !!book.cover, cover: null, mimes: [], done: 0, bytes: 0, state: 'downloading', requestedAt: Date.now(),
    };
    await db.local.put('downloads', rec);
    recs.set(rec.id, rec);
    emit(rec.id, 'queued');
    pump();
  }

  /** Try books that stopped on an error again (all of them, or only network failures). */
  function resume(id = null, { networkOnly = false } = {}) {
    for (const [k, v] of paused) if ((id == null || k === id) && (!networkOnly || v.kind === 'network')) paused.delete(k);
    pump();
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const next = all().filter((r) => r.state !== 'done' && !paused.has(r.id) && !leaving.has(r.id)).sort((a, b) => a.requestedAt - b.requestedAt)[0];
        if (!next) break;
        await run(next);
      }
    } finally { running = false; }
  }

  async function run(rec) {
    let finish;
    active = { id: rec.id, track: rec.done, trackBytes: 0, ctrl: new AbortController(), cancelled: false, finished: new Promise((r) => { finish = r; }) };
    const { signal } = active.ctrl;
    emit(rec.id, 'start');
    try {
      if (rec.hasCover && !rec.cover) {
        // The cover is nice to have: a failure here doesn't stop the audio.
        try {
          const res = await fetch(coverUrl(rec.id), { cache: 'no-store', signal });
          if (res.ok) { rec.cover = await res.blob(); await db.local.put('downloads', rec); emit(rec.id, 'cover'); }
        } catch (err) { if (signal.aborted || isQuota(err)) throw err; }
      }
      for (let i = rec.done; i < rec.tracks.length; i++) {
        active.track = i;
        active.trackBytes = 0;
        emit(rec.id, 'track');
        const { bytes, type } = await fetchTrack(rec, i, signal);
        rec.mimes[i] = type;
        rec.tracks[i].size = bytes; // what's really stored, in case the file changed on the server
        rec.done = i + 1;
        rec.bytes = (rec.bytes || 0) + bytes;
        active.trackBytes = 0;
        await db.local.put('downloads', rec);
      }
      rec.state = 'done';
      rec.finishedAt = Date.now();
      rec.size = rec.bytes; // the real size on disk
      await db.local.put('downloads', rec);
      active = null;
      emit(rec.id, 'done');
    } catch (err) {
      const cancelled = active?.cancelled;
      active = null;
      if (cancelled) return; // cancel() cleans up
      if (isQuota(err)) {
        await drop(rec.id);
        emit(rec.id, 'failed', { kind: 'quota', message: 'Not enough storage space on this device.' });
      } else if (err.name === 'AbortError') {
        paused.set(rec.id, { kind: 'network', message: 'Stopped.' });
        emit(rec.id, 'paused', paused.get(rec.id));
      } else {
        console.warn('Download stopped:', err);
        const kind = err instanceof DownloadError ? err.kind : 'storage';
        if (kind === 'storage') {
          // Couldn't write to this device for some other reason: don't leave half a book behind.
          await drop(rec.id);
          emit(rec.id, 'failed', { kind, message: `Couldn’t save it on this device (${err.message}).` });
        } else {
          paused.set(rec.id, { kind, message: err.message });
          emit(rec.id, 'paused', paused.get(rec.id));
        }
      }
    } finally {
      finish();
    }
  }

  /** Fetch one track into pieces. Resumes after the pieces already stored. */
  async function fetchTrack(rec, i, signal) {
    const prefix = trackPrefix(rec.id, i);
    let have = await db.local.byPrefix('dlparts', prefix);
    let offset = have.reduce((s, p) => s + p.blob.size, 0);
    let n = have.length;
    let type = rec.mimes[i] || have[0]?.blob.type || '';
    let total = rec.tracks[i].size || null;
    let tries = 0;
    for (;;) {
      if (total && offset >= total) break;
      try {
        const res = await fetch(trackUrl(rec.id, i), { cache: 'no-store', signal, headers: offset ? { Range: `bytes=${offset}-` } : {} });
        if (res.status === 416 && offset) break; // nothing left to fetch
        if (res.status === 401) throw new DownloadError('Your home server needs its password. Enter it in Settings.', 'auth');
        if (res.status === 404) throw new DownloadError('This book isn’t on your home server right now.', 'gone');
        if (!res.ok) throw new DownloadError(`Home server error ${res.status}.`, 'http');
        if (offset && res.status !== 206) {
          // The server sent the whole file instead of the rest: start the track over.
          await db.local.purge([{ store: 'dlparts', prefix }]);
          offset = 0;
          n = 0;
        }
        type = (res.headers.get('content-type') || type || '').split(';')[0];
        const range = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
        const len = Number(res.headers.get('content-length'));
        total = range ? Number(range[1]) : len ? offset + len : total;
        if (total && total !== rec.tracks[i].size) {
          // The file on the server isn't the one we knew. Remember its real size, and don't add
          // the rest of a new file to the start of an old one.
          rec.tracks[i].size = total;
          await db.local.put('downloads', rec);
          if (offset) {
            await res.body.cancel().catch(() => {});
            await db.local.purge([{ store: 'dlparts', prefix }]);
            offset = 0;
            n = 0;
            continue;
          }
        }
        const reader = res.body.getReader();
        let pending = [];
        let pendingLen = 0;
        const flush = async () => {
          const blob = new Blob(pending, { type });
          pending = [];
          pendingLen = 0;
          await db.local.put('dlparts', { id: prefix + pad(n, 6), blob });
          n += 1;
          offset += blob.size;
          tries = 0; // progress made: a later hiccup gets fresh retries
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          let v = value;
          while (pendingLen + v.length >= PIECE) {
            const take = PIECE - pendingLen;
            pending.push(v.subarray(0, take));
            pendingLen += take;
            v = v.subarray(take);
            await flush();
          }
          if (v.length) { pending.push(v); pendingLen += v.length; }
          if (active) active.trackBytes = offset + pendingLen;
          tick(rec.id);
        }
        if (pendingLen) await flush();
        if (total && offset < total) throw new TypeError('The connection closed early.');
        break;
      } catch (err) {
        if (signal.aborted || err instanceof DownloadError || isQuota(err)) throw err;
        if (!(err instanceof TypeError)) throw err; // not a network failure: a storage error
        if (++tries > RETRIES) throw new DownloadError('Lost the connection to your home server.', 'network');
        await sleep(1000 * 2 ** tries, signal);
      }
    }
    if (active) active.trackBytes = offset;
    return { bytes: offset, type };
  }

  function tick(id) {
    const now = Date.now();
    if (now - lastTick < 250) return;
    lastTick = now;
    emit(id, 'progress');
  }

  /** Delete a book's record and audio together. */
  async function drop(id) {
    paused.delete(id);
    await db.local.purge([{ store: 'dlparts', prefix: `${id}:` }, { store: 'downloads', id }]);
    recs.delete(id);
  }

  /** Stop a download (if running) and delete everything it stored. */
  async function cancel(id, ev = 'cancelled') {
    leaving.add(id);
    try {
      if (active?.id === id) {
        const a = active;
        a.cancelled = true;
        a.ctrl.abort();
        await a.finished;
      }
      await drop(id);
    } finally { leaving.delete(id); }
    emit(id, ev);
    pump();
  }
  const remove = (id) => cancel(id, 'removed');

  async function removeAll() {
    const ids = [...recs.keys()];
    ids.forEach((id) => leaving.add(id));
    try {
      if (active) {
        const a = active;
        a.cancelled = true;
        a.ctrl.abort();
        await a.finished;
      }
      paused.clear();
      await db.local.purge([{ store: 'dlparts', all: true }, { store: 'downloads', all: true }]);
      recs.clear();
    } finally { ids.forEach((id) => leaving.delete(id)); }
    ids.forEach((id) => emit(id, 'removed'));
  }

  /** A downloaded track as one Blob (references the stored pieces; nothing is copied). */
  async function trackBlob(id, i) {
    const r = recs.get(id);
    const parts = await db.local.byPrefix('dlparts', trackPrefix(id, i));
    const blob = new Blob(parts.map((p) => p.blob), { type: r?.mimes?.[i] || '' });
    const want = r?.tracks[i]?.size;
    if (!parts.length || (want && blob.size !== want)) return null;
    return blob;
  }

  return { load, get, all, isDone, hasTrack, status, usage, remaining, bytesOf, start, resume, pump, cancel, remove, removeAll, trackBlob };
}
