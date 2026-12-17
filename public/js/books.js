// Audiobooks: a cover gallery and a player that remembers where you stopped.
// Books come from two places:
//   • your Raspberry Pi's audiobook folder (streamed, see server/books.js)
//   • files you add on this device (kept in this browser's storage)
// Listening progress is a synced store, so you can stop on your phone and carry on on your laptop.
import { db } from './db.js';
import { api, getToken, serverHealth } from './api.js';
import { escapeHTML as esc } from './sanitize.js';
import { readBlobMeta, AUDIO_EXT, IMAGE_EXT, natural, guessFromName } from './audiometa.js';

const $ = (s) => document.querySelector(s);
const VIEWS = ['books', 'listen'];
const SPEEDS = [0.75, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.4, 1.5, 1.75, 2, 2.25, 2.5, 3];
const SLEEP = [5, 10, 15, 30, 45, 60, 90];
const DISC_RE = /^(cd|disc|disk)[\s._-]*\d+/i; // matches server/books.js
const COVER_RE = /^(cover|folder|front|album|poster)\./i;
const SAVE_EVERY = 10_000;
const AUTO_REWIND_AFTER = 5 * 60_000; // paused longer than this: back up a few seconds on resume
const AUTO_REWIND = 5;

const ls = {
  get: (k, d = null) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

export function fmtTime(s, forceHours = false) {
  if (!Number.isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h || forceHours ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
function fmtLeft(s) {
  if (!Number.isFinite(s)) return '';
  const m = Math.round(s / 60);
  if (m < 1) return '< 1 min left';
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m} min left`;
}
const fmtDur = (s) => { const m = Math.round(s / 60); if (m < 1) return '< 1 min'; return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m} min`; };
const fmtSpeed = (r) => `${Number(r.toFixed(2))}×`;
const fmtSize = (n) => (n < 1048576 ? `${Math.round(n / 1024)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(0)} MB` : `${(n / 1073741824).toFixed(1)} GB`);
const svg = (body, extra = '') => `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"${extra}>${body}</svg>`;
const STROKE = ' fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
// Drawn icons, so the controls look the same everywhere (iOS draws ▶ ⏮ ⏭ as colour emoji).
const ICON = {
  play: svg('<path fill="currentColor" d="M8 5.6v12.8a1 1 0 0 0 1.53.85l10.1-6.4a1 1 0 0 0 0-1.7L9.53 4.75A1 1 0 0 0 8 5.6z"/>'),
  pause: svg('<rect fill="currentColor" x="6" y="5" width="4.2" height="14" rx="1.2"/><rect fill="currentColor" x="13.8" y="5" width="4.2" height="14" rx="1.2"/>'),
  prev: svg('<rect fill="currentColor" x="5" y="5" width="2.4" height="14" rx="1"/><path fill="currentColor" d="M19 6.3v11.4a1 1 0 0 1-1.56.83l-8.3-5.7a1 1 0 0 1 0-1.66l8.3-5.7A1 1 0 0 1 19 6.3z"/>'),
  next: svg('<rect fill="currentColor" x="16.6" y="5" width="2.4" height="14" rx="1"/><path fill="currentColor" d="M5 6.3v11.4a1 1 0 0 0 1.56.83l8.3-5.7a1 1 0 0 0 0-1.66l-8.3-5.7A1 1 0 0 0 5 6.3z"/>'),
  back: svg('<path d="M4.6 13.5a7.6 7.6 0 1 0 1.9-6.6"/><path d="M5.6 3.2v4.4H10"/>', STROKE),
  fwd: svg('<path d="M19.4 13.5a7.6 7.6 0 1 1-1.9-6.6"/><path d="M18.4 3.2v4.4H14"/>', STROKE),
  moon: svg('<path d="M20 14.6A8.2 8.2 0 0 1 9.4 4a8.2 8.2 0 1 0 10.6 10.6z"/>', STROKE),
  list: svg('<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/>', STROKE),
  more: svg('<circle cx="5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="19" cy="12" r="1.8" fill="currentColor"/>'),
  left: svg('<path d="M15 5l-7 7 7 7"/>', STROKE),
};
const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'and']);
function monogram(title) {
  const words = (title || '?').split(/\s+/).filter((w) => /\w/.test(w));
  const main = words.filter((w) => !STOP_WORDS.has(w.toLowerCase()));
  return ((main.length ? main : words).slice(0, 2).map((w) => w.match(/[\p{L}\p{N}]/u)?.[0] || '').join('') || '?').toUpperCase();
}
const hue = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

export function initBooks(ctx) {
  const { toast, uid, isVisible } = ctx;
  const content = $('#bkContent');
  const mini = $('#bkMini');
  const modal = $('#bkModal');
  const modalCard = $('#bkModalCard');
  const audio = $('#bkAudio');

  const bs = {
    view: 'books',
    pi: JSON.parse(ls.get('bn.piBooks', '[]') || '[]'),
    piDir: '',
    piState: 'unknown', // unknown | ok | none | error
    piError: '',
    device: [],
    progress: new Map(),
    filter: ls.get('bn.bookFilter', 'all'),
    sort: ls.get('bn.bookSort', 'title'), // "Continue listening" already shows recent books
    q: '',
  };
  const coverUrls = new Map(); // device book id -> object URL
  let cur = null; // { book, track, nav }
  let objectUrl = null;
  let pendingSeek = null;
  let lastSave = 0;
  let lastLocalSave = 0;
  let pausedAt = 0;
  let sleep = null; // { until } or { chapter: true }
  let fading = false;
  const FADE_STEPS = 20;
  const FADE_MS = 150; // 3 s fade
  let sleepTick = null;
  let busy = false;

  /* ---------- helpers ---------- */
  const skipBack = () => Number(ls.get('bn.skipBack', '15')) || 15;
  const skipFwd = () => Number(ls.get('bn.skipFwd', '30')) || 30;
  const tokenQ = () => (getToken() ? `?t=${encodeURIComponent(getToken())}` : '');
  const allBooks = () => [...bs.pi, ...bs.device];
  const bookById = (id) => allBooks().find((b) => b.id === id);
  const prog = (id) => bs.progress.get(id);

  function coverUrl(b) {
    if (b.source === 'pi') return b.cover ? `api/books/${b.id}/cover${tokenQ()}` : null;
    if (!b.cover) return null;
    if (!coverUrls.has(b.id)) coverUrls.set(b.id, URL.createObjectURL(b.cover));
    return coverUrls.get(b.id);
  }

  function coverHTML(b, cls = '') {
    const url = coverUrl(b);
    const h = hue(b.title + b.author);
    return `<div class="bk-cover ${cls}" style="--h:${h}">
      ${url ? `<img src="${esc(url)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
      <div class="bk-cover-fallback" aria-hidden="true">${esc(monogram(b.title))}</div>
    </div>`;
  }

  /** Durations we know: from the file's metadata or learned while playing. */
  const durations = (b, p = prog(b.id)) => b.tracks.map((t, i) => t.duration || p?.durations?.[i] || 0);

  function buildNav(b) {
    const durs = durations(b);
    const nav = [];
    b.tracks.forEach((t, i) => {
      if (t.chapters?.length) {
        t.chapters.forEach((c, j) => nav.push({ track: i, start: c.start, end: t.chapters[j + 1]?.start ?? (durs[i] || null), title: c.title || `Chapter ${j + 1}` }));
      } else nav.push({ track: i, start: 0, end: durs[i] || null, title: t.name || `Part ${i + 1}` });
    });
    return nav;
  }

  /** Overall progress: by time when every duration is known, otherwise estimated from file sizes. */
  function stats(b, p = prog(b.id)) {
    const durs = durations(b);
    const total = durs.every((d) => d > 0) ? durs.reduce((a, d) => a + d, 0) : null;
    if (!p) return { frac: 0, left: total, total };
    if (p.finished) return { frac: 1, left: 0, total };
    const track = Math.min(p.track || 0, b.tracks.length - 1);
    const pos = p.pos || 0;
    if (total) {
      const done = durs.slice(0, track).reduce((a, d) => a + d, 0) + pos;
      return { frac: Math.min(1, done / total), left: Math.max(0, total - done), total };
    }
    const sizes = b.tracks.map((t) => t.size || 1);
    const all = sizes.reduce((a, s) => a + s, 0);
    const done = sizes.slice(0, track).reduce((a, s) => a + s, 0) + (durs[track] ? Math.min(1, pos / durs[track]) : 0) * sizes[track];
    return { frac: Math.min(1, done / all), left: null, total: null };
  }

  const isStarted = (id) => { const p = prog(id); return !!p && !p.finished && (p.track > 0 || p.pos > 5); };
  const isFinished = (id) => !!prog(id)?.finished;

  /* ---------- loading ---------- */
  async function loadPi({ rescan = false, recheck = false } = {}) {
    const health = await serverHealth(rescan || recheck);
    if (!health || !health.books) {
      // Unreachable (away from home, Pi rebooting): keep showing the books we know about.
      bs.piState = bs.pi.length ? 'offline' : 'none';
      return;
    }
    try {
      const res = await api(`api/books${rescan ? '?refresh=1' : ''}`);
      bs.pi = res.books.map((b) => ({ ...b, source: 'pi' }));
      bs.piDir = res.dir;
      bs.piState = 'ok';
      bs.piError = '';
      try { ls.set('bn.piBooks', JSON.stringify(bs.pi)); } catch { /* too big: fine */ }
    } catch (err) {
      bs.piState = 'error';
      bs.piError = err.message;
    }
  }

  async function reload({ pi = false } = {}) {
    const [progress, device] = await Promise.all([db.all('progress'), db.local.all('localbooks')]);
    bs.progress = new Map(progress.map((p) => [p.id, p]));
    bs.device = device.map((b) => ({ ...b, source: 'device' }));
    if (pi) await loadPi(pi === 'force' ? { rescan: true } : {});
    // Another device moved on while we sit paused: follow it. Only for saves newer than our
    // own last one, and never while a track is still loading.
    if (cur && audio.paused && pendingSeek == null) {
      const p = prog(cur.book.id);
      if (p && !p.finished && p.updatedAt > lastLocalSave + 1000 && (p.track !== cur.track || Math.abs((p.pos || 0) - audio.currentTime) > 2)) {
        lastLocalSave = p.updatedAt;
        if (p.track !== cur.track) await loadTrack(p.track, p.pos, false);
        else audio.currentTime = p.pos || 0;
      }
    }
    if (!cur) await restoreLast();
    update();
  }

  /** Re-render only what changed, so syncs from another device don't reset search, scroll or a drag. */
  let libKey = '';
  function update() {
    if (!isVisible()) return renderDynamic();
    const key = libraryKey();
    const typing = document.activeElement?.id === 'bkSearch';
    if (content.dataset.view !== bs.view || (bs.view === 'books' && key !== libKey && !typing)) return render();
    if (bs.view === 'listen' && content.dataset.book !== (cur?.book.id || '')) return render();
    refreshCards();
    renderDynamic();
  }
  const libraryKey = () => JSON.stringify([bs.piState, bs.filter, bs.sort, allBooks().map((b) => `${b.id}:${b.title}:${b.author}`), continuing().map((b) => b.id), filtered().map((b) => b.id)]);

  /** Restore the last book: this device's, or else the one most recently played on any device. */
  async function restoreLast() {
    let b = bookById(ls.get('bn.bookLast'));
    if (!b) {
      const recent = [...bs.progress.values()].filter((p) => !p.finished && p.lastPlayedAt && bookById(p.id)).sort((x, y) => y.lastPlayedAt - x.lastPlayedAt)[0];
      b = recent && bookById(recent.id);
    }
    if (b) await open(b, { play: false, show: false });
  }

  /* ---------- playback ---------- */
  async function srcFor(b, i) {
    if (b.source === 'pi') return `api/books/${b.id}/${i}${tokenQ()}`;
    const rec = await db.local.get('localfiles', `${b.id}:${i}`);
    if (!rec) throw new Error('This file is missing from this device.');
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(rec.blob);
    return objectUrl;
  }

  async function loadTrack(i, pos = 0, play = true) {
    if (!cur) return;
    i = Math.max(0, Math.min(i, cur.book.tracks.length - 1));
    cur.track = i;
    pendingSeek = pos;
    try {
      audio.src = await srcFor(cur.book, i);
    } catch (err) {
      // pendingSeek stays set, so the next press of Play retries from the same spot.
      audio.removeAttribute('src');
      toast(err.message, 4000);
      renderDynamic();
      return;
    }
    audio.defaultPlaybackRate = audio.playbackRate = prog(cur.book.id)?.speed || 1;
    audio.load();
    audio.defaultPlaybackRate = audio.playbackRate = prog(cur.book.id)?.speed || 1;
    if (play) playNow();
    updateMediaSession();
    renderDynamic();
  }

  async function open(b, { play = true, show = true } = {}) {
    if (cur?.book.id === b.id) {
      if (show) showView('listen');
      if (play && audio.paused) playNow();
      return;
    }
    if (cur) saveProgress(true);
    const p = prog(b.id);
    cur = { book: b, track: 0, nav: buildNav(b) };
    // What we're restoring counts as already seen, so it isn't mistaken for another device's update.
    lastLocalSave = Math.max(lastLocalSave, p?.updatedAt || 0);
    ls.set('bn.bookLast', b.id);
    let pos = p && !p.finished ? p.pos || 0 : 0;
    const track = p && !p.finished ? p.track || 0 : 0;
    if (p?.lastPlayedAt && Date.now() - p.lastPlayedAt > AUTO_REWIND_AFTER) pos = Math.max(0, pos - AUTO_REWIND);
    if (p?.finished && play) setProgress(b, { finished: false, track: 0, pos: 0 });
    await loadTrack(track, pos, play);
    if (show) showView('listen');
    else render();
  }

  function playNow() {
    if (pausedAt && Date.now() - pausedAt > AUTO_REWIND_AFTER && pendingSeek == null) audio.currentTime = Math.max(0, audio.currentTime - AUTO_REWIND);
    audio.play().catch((err) => { if (err.name !== 'AbortError') toast(`Can't play: ${err.message}`, 4000); });
  }

  function togglePlay() {
    if (!cur) return;
    // Nothing loaded yet, or the last load failed (e.g. home server was unreachable): try again.
    if (!audio.getAttribute('src') || audio.error) return loadTrack(cur.track, position(), true);
    if (audio.paused) playNow();
    else audio.pause();
  }

  const position = () => (pendingSeek != null ? pendingSeek : audio.currentTime || 0);

  function seekTo(t) {
    if (!cur) return;
    const dur = audio.duration;
    if (t < 0 && cur.track > 0) {
      // Skipping back past the start of a track goes into the previous one.
      const prevDur = durations(cur.book)[cur.track - 1];
      return loadTrack(cur.track - 1, prevDur ? Math.max(0, prevDur + t) : 0, !audio.paused);
    }
    if (Number.isFinite(dur) && t >= dur) {
      if (cur.track < cur.book.tracks.length - 1) return loadTrack(cur.track + 1, Math.min(t - dur, 5), !audio.paused);
      t = dur - 0.5;
    }
    t = Math.max(0, t);
    if (pendingSeek != null) pendingSeek = t;
    else audio.currentTime = t;
    renderDynamic();
    saveProgress(true);
  }
  const skip = (s) => seekTo(position() + s);

  function navIndex() {
    if (!cur) return -1;
    const t = position();
    let idx = -1;
    cur.nav.forEach((n, i) => { if (n.track === cur.track && n.start <= t + 0.5) idx = i; });
    return idx === -1 ? cur.nav.findIndex((n) => n.track === cur.track) : idx;
  }

  function goChapter(idx, play = !audio.paused) {
    if (!cur) return;
    const n = cur.nav[idx];
    if (!n) return;
    if (n.track !== cur.track) loadTrack(n.track, n.start, play);
    else { seekTo(n.start); if (play && audio.paused) playNow(); }
  }
  function prevChapter() {
    const i = navIndex();
    // Like a CD player: restart this chapter unless we're within 3 s of its start.
    if (i > 0 && position() - cur.nav[i].start < 3) goChapter(i - 1);
    else goChapter(Math.max(i, 0));
  }
  const nextChapter = () => { const i = navIndex(); if (i < cur.nav.length - 1) goChapter(i + 1); };

  function setSpeed(r) {
    audio.defaultPlaybackRate = audio.playbackRate = r;
    if (cur) setProgress(cur.book, { speed: r });
    renderDynamic();
  }

  /* ---------- sleep timer ---------- */
  function setSleep(v) {
    clearInterval(sleepTick);
    sleep = v === 'chapter' ? { chapter: true } : v ? { until: Date.now() + v * 60_000 } : null;
    if (sleep?.until) sleepTick = setInterval(() => { if (Date.now() >= sleep.until) sleepNow(); else renderDynamic(); }, 1000);
    renderDynamic();
    toast(sleep ? `Sleep timer: ${v === 'chapter' ? 'end of chapter' : `${v} min`}` : 'Sleep timer off');
  }
  /** Fade out over 3 s instead of cutting off mid-word. With `at`, stop exactly at that time. */
  function sleepNow(at = null) {
    clearInterval(sleepTick);
    sleep = null;
    if (fading) return;
    fading = true;
    const start = audio.volume;
    let n = 0;
    const fade = setInterval(() => {
      n += 1;
      audio.volume = Math.max(0, start * (1 - n / FADE_STEPS));
      const done = n >= FADE_STEPS || (at != null && audio.currentTime >= at - 0.05) || audio.paused;
      if (done) {
        clearInterval(fade);
        audio.pause();
        if (at != null && audio.currentTime > at && pendingSeek == null) audio.currentTime = at;
        audio.volume = start;
        fading = false;
        saveProgress(true);
        renderDynamic();
      }
    }, FADE_MS);
  }

  /* ---------- progress ---------- */
  function setProgress(b, changes) {
    const now = Date.now();
    const p = { id: b.id, track: 0, pos: 0, speed: 1, finished: false, durations: [], ...prog(b.id), ...changes, title: b.title, author: b.author, updatedAt: now };
    bs.progress.set(b.id, p);
    lastLocalSave = now;
    db.save('progress', p);
    return p;
  }

  function saveProgress(force = false) {
    if (!cur) return;
    const now = Date.now();
    if (!force && now - lastSave < SAVE_EVERY) return;
    const p = prog(cur.book.id);
    const pos = Math.round(position() * 10) / 10; // the intended spot while a track is still loading
    if (!audio.getAttribute('src') && p && p.track === cur.track && Math.abs((p.pos || 0) - pos) < 0.5) return; // nothing new
    lastSave = now;
    setProgress(cur.book, { track: cur.track, pos, lastPlayedAt: now, startedAt: p?.startedAt || now });
  }

  function finishBook() {
    if (!cur) return;
    setProgress(cur.book, { finished: true, finishedAt: Date.now(), track: 0, pos: 0 });
    toast(`🎉 Finished “${cur.book.title}”`, 4000);
    render();
  }

  /* ---------- audio events ---------- */
  audio.addEventListener('loadedmetadata', () => {
    if (!cur) return;
    if (pendingSeek != null) {
      const t = Math.min(pendingSeek, Math.max(0, audio.duration - 1));
      pendingSeek = null;
      if (t > 0) audio.currentTime = t;
    }
    const d = audio.duration;
    const p = prog(cur.book.id);
    if (Number.isFinite(d) && !cur.book.tracks[cur.track].duration && Math.round(p?.durations?.[cur.track] || 0) !== Math.round(d)) {
      const durs = [...(p?.durations || [])];
      durs[cur.track] = Math.round(d * 10) / 10;
      setProgress(cur.book, { durations: durs });
      cur.nav = buildNav(cur.book);
    }
    audio.playbackRate = prog(cur.book.id)?.speed || 1;
    renderDynamic();
  });
  let raf = 0;
  audio.addEventListener('timeupdate', () => {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderDynamic(); });
    if (sleep?.chapter && cur && !fading) {
      const n = cur.nav[navIndex()];
      const end = n?.end ?? audio.duration;
      // Start the fade early enough that it finishes on the chapter boundary.
      const lead = (FADE_STEPS * FADE_MS) / 1000 * (audio.playbackRate || 1);
      if (end && audio.currentTime >= end - lead) sleepNow(end);
    }
    if (!audio.paused) saveProgress();
  });
  audio.addEventListener('play', () => {
    pausedAt = 0;
    // Listening again to a finished book makes it "in progress" again.
    if (cur && prog(cur.book.id)?.finished) setProgress(cur.book, { finished: false, finishedAt: null });
    refreshCards();
    renderDynamic();
    updateMediaSession();
  });
  audio.addEventListener('pause', () => { pausedAt = Date.now(); saveProgress(true); refreshCards(); renderDynamic(); updateMediaSession(); });
  audio.addEventListener('seeked', () => saveProgress(true));
  audio.addEventListener('ratechange', renderDynamic);
  audio.addEventListener('ended', () => {
    if (!cur) return;
    // If a sleep timer is stopping at this point, line up the next part but don't play it.
    const stopHere = !!sleep?.chapter || fading;
    if (sleep?.chapter) sleep = null;
    if (cur.track < cur.book.tracks.length - 1) loadTrack(cur.track + 1, 0, !stopHere);
    else finishBook();
  });
  audio.addEventListener('error', () => {
    if (!cur || !audio.getAttribute('src')) return;
    const code = audio.error?.code;
    toast(code === 4 ? 'This browser can’t play this file format.' : 'Couldn’t load the audio. Is your home server reachable?', 5000);
    renderDynamic();
  });
  window.addEventListener('pagehide', () => saveProgress(true));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveProgress(true); });

  /* ---------- lock screen / headphones / watch ---------- */
  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !cur) return;
    const b = cur.book;
    const n = cur.nav[navIndex()];
    const art = coverUrl(b);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: n && cur.nav.length > 1 ? n.title : b.title,
        artist: b.author || '',
        album: b.title,
        artwork: art ? [{ src: new URL(art, location.href).href, sizes: '512x512' }] : [{ src: new URL('icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }],
      });
      navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
    } catch { /* unsupported */ }
  }
  if ('mediaSession' in navigator) {
    const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch { /* unsupported */ } };
    set('play', () => togglePlay());
    set('pause', () => audio.pause());
    set('seekbackward', (d) => skip(-(d.seekOffset || skipBack())));
    set('seekforward', (d) => skip(d.seekOffset || skipFwd()));
    set('previoustrack', () => prevChapter());
    set('nexttrack', () => nextChapter());
    set('seekto', (d) => seekTo(d.seekTime));
  }
  function updatePositionState() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const d = audio.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(audio.currentTime, d), playbackRate: audio.playbackRate || 1 }); } catch { /* ignore */ }
  }

  /* ---------- adding books from this device ---------- */
  async function addFiles(fileList) {
    if (busy) return;
    const files = [...fileList];
    const audioFiles = files.filter((f) => AUDIO_EXT.test(f.name) || f.type.startsWith('audio/'));
    if (!audioFiles.length) return toast('No audio files were selected.');
    const images = files.filter((f) => IMAGE_EXT.test(f.name));
    const dirOf = (f) => {
      let parts = (f.webkitRelativePath || '').split('/').slice(0, -1);
      if (parts.length > 1 && DISC_RE.test(parts.at(-1))) parts = parts.slice(0, -1);
      return parts.join('/');
    };
    const groups = new Map();
    for (const f of audioFiles) {
      const key = dirOf(f);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    // A pick of several .m4b files is several books; anything else in one folder is one book.
    const books = [];
    for (const [key, list] of groups) {
      list.sort((a, b) => natural(a.webkitRelativePath || a.name, b.webkitRelativePath || b.name));
      if (list.length > 1 && list.every((f) => /\.m4b$/i.test(f.name))) list.forEach((f) => books.push({ key: null, files: [f] }));
      else books.push({ key, files: list });
    }

    busy = true;
    let added = 0;
    try {
      for (const g of books) {
        toast(`Adding ${added + 1} of ${books.length}…`, 60000);
        const id = `d${uid()}`;
        const first = await readBlobMeta(g.files[0]);
        const tracks = [];
        for (const [i, f] of g.files.entries()) {
          const m = i === 0 ? first : g.files.length <= 200 && /\.(m4[ab]|mp4)$/i.test(f.name) ? await readBlobMeta(f) : {};
          tracks.push({
            name: (g.files.length > 1 && m.title) || f.name.replace(AUDIO_EXT, ''),
            size: f.size,
            duration: m.duration || null,
            chapters: m.chapters?.length > 1 ? m.chapters : null,
          });
        }
        const folderName = g.key ? g.key.split('/').at(-1) : '';
        const guess = guessFromName(folderName || g.files[0].name);
        const parent = g.key ? g.key.split('/').slice(-2, -1)[0] || '' : '';
        const dirImages = images.filter((im) => dirOf(im) === (g.key ?? '') || (g.key && (im.webkitRelativePath || '').startsWith(`${g.key}/`)));
        const imageFile = g.key != null ? dirImages.find((im) => COVER_RE.test(im.name)) || dirImages[0] : null;
        const cover = imageFile || (first.cover ? new Blob([first.cover.data], { type: first.cover.mime }) : null);
        const book = {
          id,
          title: (g.files.length === 1 ? first.album || first.title : first.album) || guess.title || 'Untitled',
          author: first.albumArtist || first.artist || first.composer || guess.author || parent || '',
          addedAt: Date.now(),
          size: g.files.reduce((s, f) => s + f.size, 0),
          cover,
          tracks,
        };
        let stored = 0;
        try {
          for (const [i, f] of g.files.entries()) { await db.local.put('localfiles', { id: `${id}:${i}`, blob: f }); stored = i + 1; }
          await db.local.put('localbooks', book);
        } catch (err) {
          // Don't leave orphaned audio taking up space when a book only partly fits.
          await db.local.remove('localfiles', g.files.slice(0, Math.max(stored, 1)).map((_, i) => `${id}:${i}`)).catch(() => {});
          throw err;
        }
        added += 1;
      }
      toast(`Added ${added} book${added === 1 ? '' : 's'} to this device.`);
      navigator.storage?.persist?.().catch(() => {});
    } catch (err) {
      console.error(err);
      toast(err.name === 'QuotaExceededError' ? 'Not enough storage space on this device for that book.' : `Couldn’t add the book: ${err.message}`, 6000);
    } finally {
      busy = false;
      await reload();
    }
  }

  async function removeDeviceBook(b) {
    if (!confirm(`Remove “${b.title}” from this device? The audio files stored in this browser will be deleted.`)) return;
    if (cur?.book.id === b.id) closePlayer();
    await db.local.remove('localfiles', b.tracks.map((_, i) => `${b.id}:${i}`));
    await db.local.remove('localbooks', b.id);
    if (prog(b.id)) await db.remove('progress', b.id);
    if (coverUrls.has(b.id)) { URL.revokeObjectURL(coverUrls.get(b.id)); coverUrls.delete(b.id); }
    toast('Removed');
    await reload();
    showView('books');
  }

  function closePlayer() {
    saveProgress(true);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    cur = null;
    clearInterval(sleepTick);
    sleep = null;
    ls.del('bn.bookLast');
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
    render();
  }

  /* ---------- rendering ---------- */
  function filtered() {
    const q = bs.q.trim().toLowerCase();
    let list = allBooks().filter((b) => !q || `${b.title} ${b.author}`.toLowerCase().includes(q));
    if (bs.filter === 'listening') list = list.filter((b) => isStarted(b.id));
    else if (bs.filter === 'new') list = list.filter((b) => !prog(b.id) || (!isStarted(b.id) && !isFinished(b.id)));
    else if (bs.filter === 'finished') list = list.filter((b) => isFinished(b.id));
    else if (bs.filter === 'device') list = list.filter((b) => b.source === 'device');
    const by = {
      played: (a, b) => (prog(b.id)?.lastPlayedAt || 0) - (prog(a.id)?.lastPlayedAt || 0) || (b.addedAt || 0) - (a.addedAt || 0),
      added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
      title: (a, b) => natural(a.title, b.title),
      author: (a, b) => natural(a.author || '~', b.author || '~') || natural(a.title, b.title),
    };
    return list.sort(by[bs.sort] || by.played);
  }

  function cardState(b) {
    const s = stats(b);
    const p = prog(b.id);
    const playing = cur?.book.id === b.id && !audio.paused;
    const started = isStarted(b.id);
    // Same format for every book: the percentage always, plus time left once the length is known.
    const pct = `${Math.max(1, Math.round(s.frac * 100))}%`;
    const status = p?.finished ? '✓ Finished' : started ? (s.left != null ? `${pct} · ${fmtLeft(s.left)}` : pct) : s.total ? `New · ${fmtDur(s.total)}` : 'New';
    return { s, playing, started, status, sig: `${playing}|${started}|${status}|${s.frac.toFixed(3)}|${b.title}|${b.author}` };
  }

  function cardHTML(b) {
    const { s, playing, started, status, sig } = cardState(b);
    const label = `${b.title}${b.author ? `, by ${b.author}` : ''}. ${status}${playing ? ', playing' : ''}`;
    return `<button class="bk-card${playing ? ' playing' : ''}" data-act="open" data-id="${b.id}" data-sig="${esc(sig)}" title="${esc(b.title)}" aria-label="${esc(label)}">
      ${coverHTML(b)}
      ${started ? `<div class="bk-bar" aria-hidden="true"><i style="width:${(s.frac * 100).toFixed(1)}%"></i></div>` : ''}
      <div class="bk-card-text" aria-hidden="true">
        <div class="bk-card-title">${esc(b.title)}</div>
        <div class="bk-card-sub">${esc(b.author || '\u00a0')}</div>
        <div class="bk-card-status">${playing ? '<span class="bk-eq"><i></i><i></i><i></i></span> ' : ''}${esc(status)}${b.source === 'device' ? ' · <span title="Stored on this device">📱</span>' : ''}</div>
      </div>
    </button>`;
  }

  /** Update cards whose progress or playing state changed, without rebuilding the page. */
  function refreshCards() {
    if (!isVisible() || bs.view !== 'books') return;
    content.querySelectorAll('.bk-card[data-id]').forEach((el) => {
      const b = bookById(el.dataset.id);
      if (!b || el.dataset.sig === cardState(b).sig) return;
      const focused = document.activeElement === el;
      el.outerHTML = cardHTML(b);
      if (focused) content.querySelector(`.bk-card[data-id="${b.id}"]`)?.focus();
    });
  }

  const continuing = () => allBooks().filter((b) => isStarted(b.id)).sort((a, b) => (prog(b.id).lastPlayedAt || 0) - (prog(a.id).lastPlayedAt || 0)).slice(0, 8);

  function libraryHTML() {
    const books = allBooks();
    const cont = continuing();
    const piNote =
      bs.piState === 'ok' ? (bs.pi.length ? '' : `<p class="small muted">Your home server is connected, but no books were found in <code>${esc(bs.piDir)}</code>. Copy audiobooks there and press ↻ Refresh.</p>`)
      : bs.piState === 'error' ? `<p class="small danger-text">Couldn’t load the home server library: ${esc(bs.piError)}</p>`
      : bs.piState === 'offline' ? '<p class="small muted bk-offline">Your home server isn’t reachable right now, so its books can’t play. Books on this device still work.</p>' : '';
    const chip = (v, label) => `<button class="bk-chip${bs.filter === v ? ' on' : ''}" data-act="filter" data-v="${v}" aria-pressed="${bs.filter === v}">${label}</button>`;
    return `<div class="wk-page bk-page">
      <div class="title-row">
        <h1 class="wk-h1">Audiobooks</h1>
        <div class="bk-head-actions">
          ${['ok', 'error', 'offline'].includes(bs.piState) ? '<button class="ghost small" data-act="rescan" title="Look for new books on your home server">↻ Refresh</button>' : ''}
          <button class="primary small" data-act="add" title="Add audiobook files from this device">＋ Add</button>
        </div>
      </div>
      ${piNote}
      ${!books.length ? emptyHTML() : `
        ${cont.length && bs.filter === 'all' ? `<div id="bkContinue"${bs.q ? ' hidden' : ''}><h2 class="wk-h2">Continue listening</h2><div class="bk-row">${cont.map(cardHTML).join('')}</div></div>` : ''}
        <div class="bk-tools">
          <input id="bkSearch" class="text-input" type="search" placeholder="Search title or author" aria-label="Search title or author" value="${esc(bs.q)}" autocomplete="off">
          <select id="bkSort" class="text-input" aria-label="Sort books">
            ${[['title', 'Title'], ['author', 'Author'], ['played', 'Recently played'], ['added', 'Recently added']].map(([v, l]) => `<option value="${v}"${bs.sort === v ? ' selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
        <div class="bk-chips" role="group" aria-label="Show">${chip('all', 'All')}${chip('listening', 'In progress')}${chip('new', 'Not started')}${chip('finished', 'Finished')}${bs.device.length && bs.pi.length ? chip('device', 'On this device') : ''}</div>
        <div id="bkResults">${resultsHTML()}</div>
      `}
    </div>`;
  }

  function resultsHTML() {
    const list = filtered();
    return list.length ? `<div class="bk-grid">${list.map(cardHTML).join('')}</div>` : '<p class="muted center">No books match.</p>';
  }

  function emptyHTML() {
    return `<div class="bk-empty">
      <div class="bk-empty-icon">🎧</div>
      <h2>Your audiobook shelf is empty</h2>
      <p>Add books you own: MP3, M4B/M4A, AAC, OGG/Opus or FLAC. A folder of tracks becomes one book, and the cover and chapters are read from the files.</p>
      <div class="bk-empty-actions">
        <button class="primary" data-act="add-files">＋ Add files</button>
        <button class="ghost" data-act="add-folder">📁 Add a folder</button>
      </div>
      <p class="small muted">${bs.piState === 'none'
        ? 'Files you add here stay in this browser. With the Raspberry Pi home server, put your books in its audiobooks folder instead and they’ll show up on every device (see docs/HOME-SERVER.md).'
        : `On the home server, copy books into <code>${esc(bs.piDir || 'the audiobooks folder')}</code> (one folder or .m4b per book) and press ↻ Refresh.`}</p>
    </div>`;
  }

  function nothingPlayingHTML() {
    return `<div class="bk-empty">
      <div class="bk-empty-icon">🎧</div>
      <h2>Nothing playing yet</h2>
      <p class="muted">Pick a book from your library. When you come back, it picks up where you left off.</p>
      <div class="bk-empty-actions"><button class="primary" data-act="library">Go to library</button></div>
    </div>`;
  }

  function playerHTML() {
    if (!cur) return nothingPlayingHTML();
    const b = cur.book;
    return `<div class="bk-player">
      <div class="bk-player-top">
        <button class="bk-top-btn" data-act="library" aria-label="Back to library">${ICON.left}<span>Library</span></button>
        <span class="spacer"></span>
        <button class="bk-top-btn" data-act="more" aria-label="More options" title="More options">${ICON.more}</button>
      </div>
      ${coverHTML(b, 'big')}
      <div class="bk-meta">
        <h1 class="bk-title">${esc(b.title)}</h1>
        <div class="muted">${esc(b.author)}</div>
        <button class="bk-chapter" data-act="chapters" id="bkChapter" aria-label="Chapters"></button>
      </div>
      <div class="bk-seek">
        <input id="bkSlider" type="range" min="0" max="1000" step="1" value="0" aria-label="Position in chapter">
        <div class="bk-times"><span id="bkElapsed">0:00</span><span id="bkBookLeft" class="muted"></span><span id="bkRemain">−0:00</span></div>
      </div>
      <div class="bk-controls">
        <button data-act="prev" aria-label="Previous chapter" title="Previous chapter">${ICON.prev}</button>
        <button data-act="back" class="bk-skip" aria-label="Back ${skipBack()} seconds" title="Back ${skipBack()} seconds">${ICON.back}<small aria-hidden="true">${skipBack()}</small></button>
        <button data-act="toggle" class="bk-play" id="bkPlayBtn" aria-label="Play" title="Play">${ICON.play}</button>
        <button data-act="fwd" class="bk-skip" aria-label="Forward ${skipFwd()} seconds" title="Forward ${skipFwd()} seconds">${ICON.fwd}<small aria-hidden="true">${skipFwd()}</small></button>
        <button data-act="next" aria-label="Next chapter" title="Next chapter">${ICON.next}</button>
      </div>
      <div class="bk-extras">
        <button data-act="speed" id="bkSpeedBtn" aria-label="Playback speed 1×"><span id="bkSpeedText">1×</span></button>
        <button data-act="sleep" id="bkSleepBtn" aria-label="Sleep timer">${ICON.moon}<span id="bkSleepText">Sleep</span></button>
        <button data-act="chapters" aria-label="Chapters">${ICON.list}<span>Chapters</span></button>
      </div>
    </div>`;
  }

  function render() {
    if (isVisible()) {
      content.innerHTML = bs.view === 'listen' ? playerHTML() : libraryHTML();
      content.dataset.view = bs.view;
      content.dataset.book = bs.view === 'listen' ? cur?.book.id || '' : '';
      if (bs.view === 'books') libKey = libraryKey();
      document.querySelectorAll('[data-bview]').forEach((b) => b.classList.toggle('active', b.dataset.bview === bs.view));
      $('#bkTopTitle').textContent = bs.view === 'listen' ? 'Now playing' : 'Audiobooks';
      $('#bkTopMore').hidden = bs.view !== 'listen' || !cur;
      miniKey = '';
    }
    renderDynamic();
  }

  /** Swap a play/pause button's icon and label to match the player. */
  function setPlayButton(btn) {
    if (!btn) return;
    const state = audio.paused ? 'paused' : 'playing';
    if (btn.dataset.state === state) return;
    btn.dataset.state = state;
    btn.innerHTML = audio.paused ? ICON.play : ICON.pause;
    btn.setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
    btn.title = audio.paused ? 'Play' : 'Pause';
  }

  function renderDynamic() {
    document.querySelector('[data-mode="books"]')?.classList.toggle('playing', !!cur && !audio.paused);
    renderMini();
    if (!cur || bs.view !== 'listen' || !isVisible()) return;
    const idx = navIndex();
    const n = cur.nav[idx] || { start: 0, end: null, title: '' };
    const t = position();
    const end = n.end ?? (Number.isFinite(audio.duration) ? audio.duration : null);
    const len = end != null ? Math.max(0.1, end - n.start) : null;
    const slider = $('#bkSlider');
    const rate = audio.playbackRate || 1;
    if (slider && !slider.dragging) {
      slider.value = len ? String(Math.round(((t - n.start) / len) * 1000)) : '0';
      slider.setAttribute('aria-valuetext', `${fmtTime(t - n.start)} of ${len ? fmtTime(len) : 'unknown length'}${cur.nav.length > 1 ? `, ${n.title}` : ''}`);
    }
    const set = (id, v) => { const el = document.getElementById(id); if (el && el.textContent !== v) el.textContent = v; };
    set('bkElapsed', fmtTime(t - n.start));
    set('bkRemain', len ? `−${fmtTime((end - t) / rate)}` : '--:--');
    const chapter = cur.nav.length > 1 ? `${n.title} · ${idx + 1} of ${cur.nav.length}` : '';
    set('bkChapter', chapter);
    $('#bkChapter')?.setAttribute('aria-label', chapter ? `Chapter ${idx + 1} of ${cur.nav.length}: ${n.title}. Show chapters` : 'Chapters');
    const p = { ...prog(cur.book.id), track: cur.track, pos: t, finished: false };
    const s = stats(cur.book, p);
    set('bkBookLeft', s.left != null ? `${Math.round(s.frac * 100)}% · ${fmtLeft(s.left / rate)}` : `${Math.round(s.frac * 100)}%`);
    setPlayButton($('#bkPlayBtn'));
    set('bkSpeedText', fmtSpeed(rate));
    $('#bkSpeedBtn')?.setAttribute('aria-label', `Playback speed ${fmtSpeed(rate)}`);
    const sleepText = sleep?.until ? fmtTime((sleep.until - Date.now()) / 1000) : sleep?.chapter ? 'End of chapter' : 'Sleep';
    set('bkSleepText', sleepText);
    $('#bkSleepBtn')?.setAttribute('aria-label', sleep ? `Sleep timer: ${sleep.chapter ? 'end of chapter' : `${sleepText} left`}` : 'Sleep timer');
    $('#bkSleepBtn')?.classList.toggle('on', !!sleep);
    updatePositionState();
  }

  let miniKey = '';
  function renderMini() {
    const show = !!cur && isVisible() && bs.view !== 'listen';
    mini.hidden = !show;
    if (!show) return;
    const key = `${cur.book.id}|${cur.track}|${navIndex()}|${skipBack()}`;
    if (key !== miniKey) {
      miniKey = key;
      const n = cur.nav[navIndex()];
      mini.innerHTML = `<button class="bk-mini-main" data-act="player" aria-label="Open player: ${esc(cur.book.title)}">
          ${coverHTML(cur.book, 'tiny')}
          <span class="bk-mini-text" aria-hidden="true"><b>${esc(cur.book.title)}</b><span class="muted">${esc(n && cur.nav.length > 1 ? n.title : cur.book.author)}</span></span>
        </button>
        <button class="bk-mini-btn" data-act="back" aria-label="Back ${skipBack()} seconds" title="Back ${skipBack()} seconds">${ICON.back}</button>
        <button class="bk-mini-btn bk-mini-play" data-act="toggle" id="bkMiniPlay"></button>
        <div class="bk-mini-bar" aria-hidden="true"><i id="bkMiniFill"></i></div>`;
    }
    setPlayButton($('#bkMiniPlay'));
    const s = stats(cur.book, { ...prog(cur.book.id), track: cur.track, pos: position(), finished: false });
    $('#bkMiniFill').style.width = `${(s.frac * 100).toFixed(2)}%`;
  }

  /* ---------- sheets ---------- */
  function openSheet(html) {
    modalCard.innerHTML = html;
    modal.hidden = false;
    modalCard.querySelector('.on')?.scrollIntoView({ block: 'center' });
  }
  const closeSheet = () => { modal.hidden = true; modalCard.innerHTML = ''; };
  const sheetHead = (title) => `<div class="modal-head"><h2>${title}</h2><button class="icon-btn" data-act="close">✕</button></div>`;

  function chaptersSheet() {
    const idx = navIndex();
    openSheet(`${sheetHead('Chapters')}<div class="bk-list">${cur.nav.map((n, i) => {
      const len = n.end != null ? n.end - n.start : null;
      return `<button class="bk-list-item${i === idx ? ' on' : ''}" data-act="goto" data-i="${i}"><span class="bk-li-num">${i + 1}</span><span class="bk-li-title">${esc(n.title)}</span><span class="muted small">${len != null ? fmtTime(len) : ''}</span></button>`;
    }).join('')}</div>`);
  }
  function speedSheet() {
    const r = audio.playbackRate || 1;
    openSheet(`${sheetHead('Playback speed')}<div class="bk-opt-grid">${SPEEDS.map((s) => `<button class="bk-opt${Math.abs(s - r) < 0.01 ? ' on' : ''}" data-act="set-speed" data-v="${s}">${fmtSpeed(s)}</button>`).join('')}</div>`);
  }
  function sleepSheet() {
    openSheet(`${sheetHead('Sleep timer')}<div class="bk-opt-grid">
      ${SLEEP.map((m) => `<button class="bk-opt" data-act="set-sleep" data-v="${m}">${m} min</button>`).join('')}
      <button class="bk-opt" data-act="set-sleep" data-v="chapter">End of chapter</button>
      ${sleep ? '<button class="bk-opt danger-text" data-act="set-sleep" data-v="0">Turn off</button>' : ''}
    </div>`);
  }
  function moreSheet() {
    const b = cur.book;
    const s = stats(b);
    openSheet(`${sheetHead(esc(b.title))}
      <p class="small muted">${b.source === 'pi' ? `On your home server: <code>${esc(b.path)}</code>` : 'Stored on this device'} · ${b.tracks.length} file${b.tracks.length === 1 ? '' : 's'} · ${fmtSize(b.size || 0)}${s.total ? ` · ${fmtTime(s.total, true)}` : ''}</p>
      <div class="bk-list">
        <button class="bk-list-item" data-act="restart">⏪ Start from the beginning</button>
        <button class="bk-list-item" data-act="finish">✓ Mark as finished</button>
        ${b.source === 'device' ? '<button class="bk-list-item" data-act="edit">✎ Edit title and author</button><button class="bk-list-item danger-text" data-act="remove">🗑 Remove from this device</button>' : ''}
        <button class="bk-list-item" data-act="stop">■ Stop and close player</button>
      </div>
      <h3 class="wk-h3">Skip buttons</h3>
      <div class="bk-skip-set">
        <label>Back <select class="text-input" id="bkSkipBack">${[5, 10, 15, 30, 45, 60].map((v) => `<option${v === skipBack() ? ' selected' : ''}>${v}</option>`).join('')}</select> s</label>
        <label>Forward <select class="text-input" id="bkSkipFwd">${[10, 15, 30, 45, 60, 90].map((v) => `<option${v === skipFwd() ? ' selected' : ''}>${v}</option>`).join('')}</select> s</label>
      </div>`);
  }
  function editSheet() {
    const b = cur.book;
    openSheet(`${sheetHead('Edit details')}
      <form id="bkEditForm" class="form">
        <label>Title<input class="text-input" name="title" value="${esc(b.title)}" required></label>
        <label>Author<input class="text-input" name="author" value="${esc(b.author)}"></label>
        <label>Cover image <input type="file" name="cover" accept="image/*"></label>
        <button class="primary" type="submit">Save</button>
      </form>`);
  }
  function addSheet() {
    openSheet(`${sheetHead('Add audiobooks')}
      <p class="small">Pick the files of one book, several <b>.m4b</b> files, or a whole folder. A folder of tracks becomes one book; sub-folders become separate books. Covers and chapters are read from the files.</p>
      <div class="bk-empty-actions">
        <button class="primary" data-act="add-files">＋ Choose files</button>
        <button class="ghost" data-act="add-folder">📁 Choose a folder</button>
      </div>
      <p class="small muted">Books added here are stored in this browser on this device only.${bs.piState === 'ok' ? ` To have a book on every device, copy it to <code>${esc(bs.piDir)}</code> on your Pi instead.` : ''}</p>`);
  }

  /* ---------- events ---------- */
  async function act(el) {
    const a = el.dataset.act;
    switch (a) {
      case 'open': { const b = bookById(el.dataset.id); if (b) open(b, { play: false, show: true }); return; }
      case 'player': return showView('listen');
      case 'library': return showView('books');
      case 'toggle': return togglePlay();
      case 'back': return skip(-skipBack());
      case 'fwd': return skip(skipFwd());
      case 'prev': return prevChapter();
      case 'next': return nextChapter();
      case 'chapters': return cur && chaptersSheet();
      case 'speed': return speedSheet();
      case 'sleep': return sleepSheet();
      case 'more': return cur && moreSheet();
      case 'close': return closeSheet();
      case 'goto': closeSheet(); return goChapter(Number(el.dataset.i), true);
      case 'set-speed': closeSheet(); return setSpeed(Number(el.dataset.v));
      case 'set-sleep': closeSheet(); return setSleep(el.dataset.v === 'chapter' ? 'chapter' : Number(el.dataset.v));
      case 'restart': closeSheet(); setProgress(cur.book, { finished: false }); return loadTrack(0, 0, true);
      case 'finish': closeSheet(); audio.pause(); return finishBook();
      case 'stop': closeSheet(); closePlayer(); return showView('books');
      case 'remove': closeSheet(); return removeDeviceBook(cur.book);
      case 'edit': return editSheet();
      case 'filter': bs.filter = el.dataset.v; ls.set('bn.bookFilter', bs.filter); return render();
      case 'rescan': {
        toast('Looking for new books on your home server…');
        await reload({ pi: 'force' });
        return toast(bs.piState === 'ok' ? `${bs.pi.length} book${bs.pi.length === 1 ? '' : 's'} on your home server` : 'Your home server isn’t reachable right now.');
      }
      case 'add': return addSheet();
      case 'add-files': closeSheet(); return $('#bkFileInput').click();
      case 'add-folder': closeSheet(); return $('#bkFolderInput').click();
      default:
    }
  }

  const root = $('#booksPane');
  root.addEventListener('click', (e) => { const el = e.target.closest('[data-act]'); if (el) act(el); });
  modal.addEventListener('click', (e) => {
    if (e.target === modal) return closeSheet();
    const el = e.target.closest('[data-act]');
    if (el) act(el);
  });
  modal.addEventListener('change', (e) => {
    if (e.target.id === 'bkSkipBack') ls.set('bn.skipBack', e.target.value);
    else if (e.target.id === 'bkSkipFwd') ls.set('bn.skipFwd', e.target.value);
    else return;
    render();
  });
  modal.addEventListener('submit', async (e) => {
    if (e.target.id !== 'bkEditForm') return;
    e.preventDefault();
    const f = e.target;
    const rec = await db.local.get('localbooks', cur.book.id);
    rec.title = f.title.value.trim() || rec.title;
    rec.author = f.author.value.trim();
    if (f.cover.files[0]) { rec.cover = f.cover.files[0]; if (coverUrls.has(rec.id)) { URL.revokeObjectURL(coverUrls.get(rec.id)); coverUrls.delete(rec.id); } }
    await db.local.put('localbooks', rec);
    Object.assign(cur.book, { title: rec.title, author: rec.author, cover: rec.cover });
    closeSheet();
    await reload();
    updateMediaSession();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) closeSheet(); });

  content.addEventListener('input', (e) => {
    if (e.target.id === 'bkSearch') {
      bs.q = e.target.value;
      $('#bkResults').innerHTML = resultsHTML();
      $('#bkContinue')?.toggleAttribute('hidden', !!bs.q.trim());
    }
    else if (e.target.id === 'bkSlider' && cur) {
      e.target.dragging = true;
      const n = cur.nav[navIndex()];
      const end = n.end ?? audio.duration;
      const t = n.start + (Number(e.target.value) / 1000) * (end - n.start);
      $('#bkElapsed').textContent = fmtTime(t - n.start);
      e.target.style.setProperty('--fill', `${Number(e.target.value) / 10}%`);
    }
  });
  content.addEventListener('change', (e) => {
    if (e.target.id === 'bkSort') { bs.sort = e.target.value; ls.set('bn.bookSort', bs.sort); render(); }
    else if (e.target.id === 'bkSlider' && cur) {
      e.target.dragging = false;
      const n = cur.nav[navIndex()];
      const end = n.end ?? audio.duration;
      if (Number.isFinite(end)) seekTo(n.start + (Number(e.target.value) / 1000) * (end - n.start));
    }
  });
  $('#bkFileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
  $('#bkFolderInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });

  document.addEventListener('keydown', (e) => {
    if (!isVisible() || !modal.hidden || e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (e.key === ' ' && cur) { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowLeft' && cur) { e.preventDefault(); skip(-skipBack()); }
    else if (e.key === 'ArrowRight' && cur) { e.preventDefault(); skip(skipFwd()); }
  });

  function showView(view) {
    if (!VIEWS.includes(view)) view = 'books';
    bs.view = view;
    if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
    ctx.openBooks();
    render();
    content.scrollTop = 0;
  }

  // Refresh the home-server library whenever the app comes back to the foreground.
  // Re-check the home server whenever the app comes back to the foreground (it may have been unreachable).
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadPi({ recheck: true }).then(update); });

  return {
    views: VIEWS,
    reload,
    render,
    show: showView,
    refreshServer: () => reload({ pi: true }),
    isPlaying: () => !!cur && !audio.paused,
  };
}
