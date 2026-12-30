// Audiobooks: a cover gallery and a player that remembers where you stopped.
// Books come from two places:
//   • your Raspberry Pi's audiobook folder (streamed, see server/books.js), optionally
//     downloaded to this device to play without the server (js/downloads.js)
//   • files you add on this device (kept in this browser's storage)
// Listening progress is a synced store, so you can stop on your phone and carry on on your laptop.
import { db } from './db.js';
import { timer } from './timer.js';
import { api, getToken, serverHealth } from './api.js';
import { escapeHTML as esc } from './sanitize.js';
import { readBlobMeta, AUDIO_EXT, IMAGE_EXT, natural, guessFromName } from './audiometa.js';
import { icon } from './icons.js';
import { confirmSheet, popMenu, chipFade } from './ui.js';
import { createDownloads } from './downloads.js';
import { fmtDuration } from './records.js';
import { createKeepAlive, keepAliveSupported } from './keepalive.js';
import { log, startLog } from './playlog.js';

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
// Lengths of time read the same as in Workouts: "<1 min", "54 min", "1 h 6 min".
const fmtDur = (s) => fmtDuration(s);
const fmtLeft = (s) => (Number.isFinite(s) ? `${fmtDuration(s)} left` : '');
const fmtSpeed = (r) => `${Number(r.toFixed(2))}×`;
const fmtSize = (n) => (n < 1048576 ? `${Math.round(n / 1024)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(0)} MB` : `${(n / 1073741824).toFixed(1)} GB`);
// Drawn icons from the shared set, so the controls look the same everywhere (iOS draws ▶ ⏮ ⏭ as colour emoji).
const ICON = {
  play: icon('play'),
  pause: icon('pause'),
  prev: icon('prev'),
  next: icon('next'),
  back: icon('skip-back'),
  fwd: icon('skip-forward'),
  moon: icon('sleep'),
  list: icon('list'),
  more: icon('more'),
  away: icon('cloud-off'),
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
  const strip = $('#nowStrip');
  let playedThisSession = false;
  const modal = $('#bkModal');
  const modalCard = $('#bkModalCard');
  const audio = $('#bkAudio');

  const bs = {
    view: 'books',
    pi: JSON.parse(ls.get('bn.piBooks', '[]') || '[]'),
    piState: 'unknown', // unknown | ok | none (no home server) | offline (known server, not reachable) | error (it answered badly)
    piError: '',
    device: [],
    progress: new Map(),
    filter: ls.get('bn.bookFilter', 'all') === 'device' ? 'downloaded' : ls.get('bn.bookFilter', 'all'),
    dlv: 0, // bumped when a download starts, finishes or goes away
    sort: ls.get('bn.bookSort', 'title'), // "Continue listening" already shows recent books
    q: '',
  };
  const coverUrls = new Map(); // device book id -> object URL
  let cur = null; // { book, track, nav }
  let dismissed = false; // closed (or removed) on purpose: don't bring another book back until one is opened
  let objectUrl = null; // the blob URL the player is using, if any
  let pendingSeek = null;
  let loadSeq = 0; // bumped by every loadTrack: a slower, older load finds out and gives up
  let loadedSeq = 0; // the load the player's current src belongs to
  const loading = () => loadSeq !== loadedSeq; // waiting for a file from IndexedDB; the player still has the old one
  let objectKey = ''; // the file objectUrl belongs to
  const ready = new Map(); // file key -> blob URL of the files around this one, made early so a car or lock screen button can switch without waiting
  let untouched = false; // the position was only restored, not listened to or moved: nothing to save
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
  const prog = (id) => bs.progress.get(id);

  /* ---------- downloads (home-server books kept on this device) ---------- */
  const dl = createDownloads({
    trackUrl: (id, i) => `api/books/${id}/${i}${tokenQ()}`,
    coverUrl: (id) => `api/books/${id}/cover${tokenQ()}`,
    onChange: onDownloadChange,
  });
  let dlLoaded = false;
  const dropping = new Set(); // downloads being removed: play from the server meanwhile
  const onServer = (id) => bs.pi.some((b) => b.id === id);
  /** A home-server book with no copy on this device, while the server can't be reached. */
  const needsServer = (b) => !!b && b.source === 'pi' && bs.piState === 'offline' && !dl.isDone(b.id);
  const NEEDS_SERVER_MSG = 'This book isn’t downloaded and your home server isn’t reachable.';

  // Server books, then downloaded books the server doesn't list right now (stick out, server
  // reset), then books added on this device. Same id as the server book, so no duplicates.
  let merged = null;
  let mergedKey = [];
  function allBooks() {
    if (merged && mergedKey[0] === bs.pi && mergedKey[1] === bs.device && mergedKey[2] === bs.dlv) return merged;
    const ids = new Set(bs.pi.map((b) => b.id));
    const extra = dl.all().filter((r) => r.state === 'done' && !ids.has(r.id)).map((r) => ({
      id: r.id, title: r.title, author: r.author, path: r.path, addedAt: r.addedAt, size: r.size, cover: r.hasCover, tracks: r.tracks, source: 'pi', offline: true,
    }));
    merged = [...bs.pi, ...extra, ...bs.device];
    mergedKey = [bs.pi, bs.device, bs.dlv];
    return merged;
  }
  const bookById = (id) => allBooks().find((b) => b.id === id);

  function coverUrl(b) {
    const d = b.source === 'pi' ? dl.get(b.id) : null;
    if (d?.cover) {
      const k = `dl:${b.id}`;
      if (!coverUrls.has(k)) coverUrls.set(k, URL.createObjectURL(d.cover));
      return coverUrls.get(k);
    }
    if (b.source === 'pi') return b.cover ? `api/books/${b.id}/cover${tokenQ()}` : null;
    if (!b.cover) return null;
    if (!coverUrls.has(b.id)) coverUrls.set(b.id, URL.createObjectURL(b.cover));
    return coverUrls.get(b.id);
  }

  function coverHTML(b, cls = '') {
    const url = coverUrl(b);
    const h = hue(b.title + b.author);
    // No title caption on the cover: every cover (card, player, mini player) has the title
    // printed right next to it, so a caption would only say it twice.
    return `<div class="bk-cover ${cls}${url ? '' : ' no-art'}" style="--h:${h}">
      ${url ? `<img src="${esc(url)}" alt="" loading="lazy" onerror="this.parentElement.classList.add('no-art'); this.remove()">` : ''}
      <div class="bk-cover-fallback" aria-hidden="true">${esc(monogram(b.title))}</div>
    </div>`;
  }

  /** Durations we know: from the file's metadata or learned while playing. */
  const durations = (b, p = prog(b.id)) => b.tracks.map((t, i) => t.duration || p?.durations?.[i] || (cur?.book.id === b.id && cur.learned[i]) || 0);

  /** "001" (or nothing) says little on its own: "Chapter 1", or "Part 1" for a file. */
  const navTitle = (title, word, n) => {
    const t = (title || '').trim();
    return !t ? `${word} ${n}` : /^\d{1,3}$/.test(t) ? `${word} ${Number(t)}` : t;
  };

  function buildNav(b) {
    const durs = durations(b);
    const nav = [];
    b.tracks.forEach((t, i) => {
      if (t.chapters?.length) {
        t.chapters.forEach((c, j) => nav.push({ track: i, start: c.start, end: t.chapters[j + 1]?.start ?? (durs[i] || null), title: navTitle(c.title, 'Chapter', j + 1) }));
      } else nav.push({ track: i, start: 0, end: durs[i] || null, title: navTitle(t.name, 'Part', i + 1) });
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
  const p_finished = (b) => isFinished(b.id);

  /* ---------- loading ---------- */
  async function loadPi({ rescan = false, recheck = false } = {}) {
    const health = await serverHealth(rescan || recheck);
    if (!health || !health.books) {
      // Unreachable (away from home, Pi rebooting): keep showing the books we know about. A server
      // this device has synced with before counts as "not reachable", even with no books cached.
      const known = !!ls.get('bn.serverId') || bs.pi.length > 0 || dl.all().length > 0;
      bs.piState = bs.pi.length || (!health && known) ? 'offline' : 'none';
      return;
    }
    try {
      const res = await api(`api/books${rescan ? '?refresh=1' : ''}`);
      bs.pi = res.books.map((b) => ({ ...b, source: 'pi' }));
      bs.piState = 'ok';
      bs.piError = '';
      refreshCurrent();
      try { ls.set('bn.piBooks', JSON.stringify(bs.pi)); } catch { /* too big: fine */ }
    } catch (err) {
      // fetch() rejects with a TypeError when the connection fails: that's "not reachable", not an error.
      if (err instanceof TypeError) { bs.piState = 'offline'; return; }
      bs.piState = 'error';
      bs.piError = err.message;
    }
  }

  /** The server read the open book's files again (new chapters, a corrected title): use the new details. */
  function refreshCurrent() {
    const b = cur?.book.source === 'pi' && bs.pi.find((x) => x.id === cur.book.id);
    if (!b || b.tracks.length !== cur.book.tracks.length) return;
    cur.book = b;
    cur.nav = buildNav(b);
    stripKey = '';
    nowPlaying();
  }

  async function reload({ pi = false } = {}) {
    const [progress, device] = await Promise.all([db.all('progress'), db.local.all('localbooks')]);
    bs.progress = new Map(progress.map((p) => [p.id, p]));
    bs.device = device.map((b) => ({ ...b, source: 'device' }));
    if (!dlLoaded) {
      dlLoaded = true;
      try { await dl.load(); bs.dlv += 1; } catch (err) { console.error('Downloads:', err); }
    }
    if (pi) {
      await loadPi(pi === 'force' ? { rescan: true } : {});
      // A download that was interrupted (app closed, connection lost) carries on.
      if (bs.piState === 'ok') dl.resume(null, { networkOnly: true });
    }
    // Another device moved on while we sit paused: follow it. Only for saves newer than our
    // own last one, and never while a track is still loading.
    if (cur && audio.paused && pendingSeek == null && !loading()) {
      const p = prog(cur.book.id);
      if (p && !p.finished && p.updatedAt > lastLocalSave + 1000 && (p.track !== cur.track || Math.abs((p.pos || 0) - audio.currentTime) > 2)) {
        lastLocalSave = p.updatedAt;
        untouched = true; // theirs, not ours to save again
        if (p.track !== cur.track) await loadTrack(p.track, p.pos, false);
        else audio.currentTime = p.pos || 0;
      }
    }
    if (!cur && !dismissed) await restoreLast();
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
    renderDownloads(); // also refreshes the cards
    renderDynamic();
  }
  const libraryKey = () => JSON.stringify([bs.piState, bs.filter, bs.sort, bs.dlv, allBooks().map((b) => `${b.id}:${b.title}:${b.author}`), continuing().map((b) => b.id), filtered().map((b) => b.id)]);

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
  // iOS only lets a page start audio from the lock screen, CarPlay or a headset while it handles
  // that button press, and may suspend it as soon as nothing plays. So starting, and moving on to
  // the next file, must set the source and call audio.play() without awaiting anything first.

  /** Is this file on the device (its URL has to be made from IndexedDB)? If not, it's streamed. */
  const isLocal = (b, i) => b.source !== 'pi' || (dl.hasTrack(b.id, i) && !dropping.has(b.id));
  const streamUrl = (b, i) => `api/books/${b.id}/${i}${tokenQ()}`;
  const trackKey = (b, i) => `${b.id}:${i}`;

  async function srcFor(b, i) {
    if (b.source === 'pi') {
      // A downloaded copy plays from the device even when the server is there: faster, no data.
      const blob = isLocal(b, i) ? await dl.trackBlob(b.id, i).catch(() => null) : null;
      return blob ? URL.createObjectURL(blob) : streamUrl(b, i);
    }
    const rec = await db.local.get('localfiles', trackKey(b, i));
    if (!rec) throw new Error('This file is missing from this device.');
    return URL.createObjectURL(rec.blob);
  }
  const dropUrl = (url) => { if (url?.startsWith('blob:')) URL.revokeObjectURL(url); };

  /** The source if it's known right now, without waiting; null when it must come from IndexedDB. */
  function srcNow(b, i) {
    if (!isLocal(b, i)) return streamUrl(b, i);
    const key = trackKey(b, i);
    const url = ready.get(key) || null;
    ready.delete(key); // the player owns it now
    return url;
  }

  function forgetReady() {
    ready.forEach(dropUrl);
    ready.clear();
  }

  /**
   * The files a button may ask for next: two either way (a quick second press comes before more can
   * be made ready), and on the last file the first one, because Play after the end starts over.
   */
  function nearby() {
    if (!cur) return [];
    const { book: b, track: t } = cur;
    const last = b.tracks.length - 1;
    return [...new Set([t + 1, t - 1, t + 2, t - 2, ...(t === last ? [0] : [])])].filter((i) => i >= 0 && i <= last && i !== t && isLocal(b, i));
  }
  const isNearby = (key) => nearby().some((i) => trackKey(cur.book, i) === key);

  /** Have the nearby files' URLs ready (references to the stored files: no audio is read here). */
  const preparing = new Set();
  function prepareNearby() {
    for (const [key, url] of ready) if (!isNearby(key)) { dropUrl(url); ready.delete(key); }
    for (const i of nearby()) prepareFile(cur.book, i);
  }
  async function prepareFile(b, i) {
    const key = trackKey(b, i);
    if (ready.has(key) || preparing.has(key)) return;
    preparing.add(key);
    const url = await srcFor(b, i).catch(() => null);
    preparing.delete(key);
    if (!url?.startsWith('blob:')) return;
    // Things may have moved on meanwhile.
    if (ready.has(key) || !isNearby(key)) return dropUrl(url);
    ready.set(key, url);
  }

  async function loadTrack(i, pos = 0, play = true) {
    if (!cur) return;
    const seq = ++loadSeq;
    const b = cur.book;
    i = Math.max(0, Math.min(i, b.tracks.length - 1));
    cur.track = i;
    pendingSeek = pos;
    pausedAt = 0; // the pause belonged to the previous spot: no auto-rewind here
    endWatch();
    wantPlay = play; // Play or Pause pressed while this loads changes it
    // Only restoring, with nothing to stream from: don't point the player at a URL that can only
    // fail. Pressing play does try: "offline" is only what we knew last time.
    if (!play && needsServer(b) && !dl.hasTrack(b.id, i)) {
      setSource(null, seq);
      nowPlaying();
      renderDynamic();
      return;
    }
    let url = srcNow(b, i);
    if (!url) {
      if (play) keep?.prime(); // by the time the file is there, the tap no longer counts
      else { pausedBy = 'changing file'; audio.pause(); }
      nowPlaying();
      try {
        url = await srcFor(b, i);
      } catch (err) {
        if (seq !== loadSeq) return;
        // pendingSeek stays set, so the next press of Play retries from the same spot.
        setSource(null, seq);
        toast(err.message, 4000);
        nowPlaying();
        renderDynamic();
        return;
      }
      if (seq !== loadSeq) return dropUrl(url);
    }
    setSource(url, seq);
    if (wantPlay) startAudio();
    else audio.pause(); // a freshly loaded player isn't 'paused' to iOS until told so
    prepareNearby();
    nowPlaying();
    renderDynamic();
  }

  /** Point the player at `url` (null: at nothing). */
  function setSource(url, seq) {
    const prev = objectUrl;
    const prevKey = objectKey;
    objectUrl = url?.startsWith('blob:') ? url : null;
    objectKey = objectUrl ? trackKey(cur.book, cur.track) : '';
    const rate = prog(cur?.book.id)?.speed || 1;
    audio.defaultPlaybackRate = rate;
    if (url) audio.src = url;
    else audio.removeAttribute('src');
    audio.load();
    audio.playbackRate = rate;
    loadedSeq = seq;
    // Revoke the previous object URL only once the player has moved off it, or it may still
    // ask for a range of the old file (ERR_FILE_NOT_FOUND). A file one press away keeps its URL.
    if (!prev || prev === objectUrl) return;
    if (isNearby(prevKey) && !ready.has(prevKey)) ready.set(prevKey, prev);
    else dropUrl(prev);
  }

  async function open(b, { play = true, show = true } = {}) {
    dismissed = false;
    if (cur?.book.id === b.id) {
      if (show) showView('listen');
      if (play) resume();
      return;
    }
    if (cur) saveProgress(true);
    const p = prog(b.id);
    cur = { book: b, track: 0, nav: buildNav(b), learned: [] }; // learned: file lengths, until they're saved
    // What we're restoring counts as already seen, so it isn't mistaken for another device's update.
    lastLocalSave = Math.max(lastLocalSave, p?.updatedAt || 0);
    ls.set('bn.bookLast', b.id);
    let pos = p && !p.finished ? p.pos || 0 : 0;
    const track = p && !p.finished ? p.track || 0 : 0;
    if (p?.lastPlayedAt && Date.now() - p.lastPlayedAt > AUTO_REWIND_AFTER) pos = Math.max(0, pos - AUTO_REWIND);
    if (p?.finished && play) setProgress(b, { finished: false, track: 0, pos: 0 });
    untouched = !play;
    await loadTrack(track, pos, play);
    if (show) showView('listen');
    else render();
  }

  /**
   * Start the player. No await before audio.play() (see the top of this section).
   * retry: the second go after a refusal. recovery: our own restart of a stuck book (checkPlay).
   */
  let startNo = 0;
  function startAudio({ retry = false, recovery = '' } = {}) {
    const no = ++startNo;
    const before = playState();
    wantPlay = true;
    waiting = null;
    const rewind = pausedAt && pendingSeek == null && Date.now() - pausedAt > AUTO_REWIND_AFTER;
    pausedAt = 0;
    setAudioSession('playback');
    asked = audio.paused;
    pausedBy = '';
    const started = audio.play();
    if (rewind) audio.currentTime = Math.max(0, audio.currentTime - AUTO_REWIND);
    keep?.prime();
    markStill();
    log(`book: play${recovery ? ` (${recovery})` : retry ? ' (second try)' : ''}`);
    if (!recovery) watchPlay(before);
    started?.then(() => log('book: play accepted'), (err) => {
      if (no !== startNo) return; // a newer play() replaced this one
      asked = false;
      log(`book: play refused, ${err.name}`);
      nowPlaying();
      // Refused during a call or with the phone locked: try once more when the session is back.
      if (!retry && ['NotAllowedError', 'AbortError'].includes(err.name) && (document.visibilityState === 'hidden' || interrupted()) && systemPaused()) {
        waitForSession(interrupted() ? CALL_LIMIT : RETRY_LIMIT, true);
      }
      keep?.update();
      if (err.name === 'AbortError') return;
      // A failed load also fires the element's 'error' event, which explains it (playError below).
      if (err.name === 'NotSupportedError' || audio.error) return;
      toast(err.name === 'NotAllowedError' ? 'Tap play to start listening.' : 'Couldn’t start playing. Try again.', 4000);
    });
  }

  /* With the phone locked, iOS can say the book plays while its time stands still, or while the
   * audio session isn't active and nothing is heard. So every play is watched for a moment: once per
   * press it's paused and played again, and if that doesn't help its file is loaded again, once. */
  const STUCK = 2500;
  const NO_SESSION = 1000;
  const REPORTS = [2000, 6000]; // after a play in the background, for the playback log
  let still = null; // where the book stood when it was started; NaN: seeking; null: it has moved since
  let watch = null;
  let restarting = false; // our own pause and play: not a pause to anyone else
  const markStill = () => { still = audio.seeking ? NaN : audio.currentTime; };
  const playState = () => `session ${session ? `${session.state}, type ${session.type}` : 'unknown'}, ready ${audio.readyState}${audio.paused ? ', paused' : ''}`;

  /** Has time passed in the book since it was started? 'playing' alone doesn't prove that. */
  function hasMoved() {
    if (still === null) return true;
    if (audio.paused || audio.seeking || loading() || !(audio.currentTime > still + 0.05)) return false;
    still = null;
    retried = '';
    keep?.bookPlaying(); // only now, so there's sound all the way
    return true;
  }

  function watchPlay(before) {
    endWatch();
    const now = Date.now();
    const pos = position();
    // ready: how long it could have been playing, counted only while the page itself runs.
    watch = { at: now, tick: now, from: pos, last: pos, hidden: document.visibilityState === 'hidden', reports: 0, ready: 0, replayed: false, reloaded: false, told: false, timer: setInterval(checkPlay, 500) };
    if (watch.hidden) log(`book: at the press: at ${pos.toFixed(1)} s, ${before}`);
  }
  function endWatch() {
    clearInterval(watch?.timer);
    watch = null;
  }
  function reportPlay(note = '') {
    const pos = position();
    const moved = pos - watch.from;
    const now = pos - watch.last;
    watch.last = pos;
    const how = moved < 0.2 ? 'not moving' : `moved ${moved.toFixed(1)} s${now < 0.2 ? ', not moving now' : ''}`;
    const rate = audio.playbackRate === 1 ? '' : `, speed ${audio.playbackRate}`;
    log(`book: ${((Date.now() - watch.at) / 1000).toFixed(1)} s after the press${note}: ${how}, ${playState()}${rate}`);
  }

  function checkPlay() {
    const w = watch;
    const now = Date.now();
    const ran = Math.min(now - w.tick, 1000); // more than that: the page was frozen or slowed down
    w.tick = now;
    if (Number.isNaN(still) && !audio.seeking) markStill();
    const moved = hasMoved();
    if (w.hidden && now - w.at >= REPORTS[w.reports]) {
      while (now - w.at >= REPORTS[w.reports]) w.reports++;
      reportPlay();
    }
    const reported = !w.hidden || w.reports >= REPORTS.length;
    // Paused, still loading or buffering, seeking, in a call, fading out: that's not stuck.
    const able = wantPlay && !audio.paused && !audio.ended && !audio.error && !loading() && !fading
      && !audio.seeking && audio.readyState >= 3 && !interrupted();
    w.ready = able ? w.ready + ran : 0;
    const noSession = !!session && session.state !== 'active' && document.visibilityState === 'hidden';
    if (!w.replayed && ((!moved && w.ready >= STUCK) || (noSession && w.ready >= NO_SESSION))) {
      const why = noSession ? 'audio session not active' : 'time stands still';
      w.replayed = true;
      w.ready = 0;
      restarting = true;
      audio.pause();
      startAudio({ retry: true, recovery: `again, ${why}` });
    } else if (!moved && w.ready >= STUCK) {
      if (w.reloaded) {
        log('book: still stuck, left alone until the next press');
        clearInterval(w.timer);
        return;
      }
      w.reloaded = true;
      w.ready = 0;
      restarting = true;
      pendingSeek = position();
      setSource(audio.getAttribute('src'), loadedSeq);
      startAudio({ retry: true, recovery: 'file loaded again, time stands still' });
    } else if (reported && (audio.paused || now - w.at > 60_000 || (moved && (w.replayed || !noSession || w.ready >= NO_SESSION)))) {
      clearInterval(w.timer);
    }
  }

  /** Play. Safe to call when already playing: it never pauses (the car may repeat the command). */
  function resume() {
    if (!cur) return;
    wantPlay = true;
    if (loading()) return nowPlaying(); // starts as soon as the file is there
    // A sleep timer that ran out while paused has done its job: don't stop the book again.
    if (audio.paused && sleep?.until && Date.now() >= sleep.until) { clearInterval(sleepTick); sleep = null; }
    // The whole book was finished: start it over, not just its last file.
    if (audio.ended && prog(cur.book.id)?.finished && cur.track > 0) return loadTrack(0, 0, true);
    // Nothing loaded yet, or the last load failed (e.g. home server was unreachable): try again.
    if (!audio.getAttribute('src') || audio.error) return loadTrack(cur.track, position(), true);
    startAudio();
  }

  /**
   * Pause. Safe to call when already paused; also stops a file that is still loading from starting.
   * `by` goes in the playback log; after the sleep timer nothing is kept ready.
   */
  const SLEEP_TIMER = 'the sleep timer';
  let pausedBy = ''; // '' when it wasn't us: the system
  let asked = false; // play() was called here, rather than iOS carrying on by itself
  function pause(by = 'you') {
    const was = isGoing();
    endWatch();
    wantPlay = false;
    waiting = null;
    pausedBy = by;
    audio.pause();
    // At once, not only in the 'pause' event: iOS shouldn't see a moment without sound.
    if (by === SLEEP_TIMER) keep?.end('sleep timer');
    else if (was && cur) keep?.bookPaused();
    nowPlaying();
  }

  /** Playing, or about to as soon as the file is loaded. */
  const isGoing = () => (loading() ? wantPlay : !audio.paused && !audio.error);
  const togglePlay = () => (isGoing() ? pause() : resume());

  /** Say why a book can't play, in plain words. Checks whether the home server is reachable. */
  let lastPlayError = 0;
  let wantPlay = false; // only explain a failure to someone who pressed play
  async function playError() {
    if (!cur || Date.now() - lastPlayError < 1500) return;
    if (!wantPlay) {
      // Loading quietly in the background (restoring the last book): just note the server is away.
      if (cur.book.source === 'pi' && !audio.src.startsWith('blob:') && !(await serverHealth(true))) { bs.piState = 'offline'; update(); }
      return;
    }
    lastPlayError = Date.now();
    const code = audio.error?.code;
    const local = audio.src.startsWith('blob:');
    let msg;
    if (local) msg = code === 4 ? 'This browser can’t play this file format.' : 'Couldn’t play the copy on this device. Try removing the download and downloading it again.';
    else if (cur.book.source === 'pi' && !(await serverHealth(true))) {
      bs.piState = 'offline';
      msg = NEEDS_SERVER_MSG;
      update();
    } else if (code === 4) msg = 'This file can’t be played here. The browser may not support its format.';
    else if (code === 3) msg = 'This file seems damaged and can’t be played.';
    else msg = 'Lost the connection to your home server while loading. Try again.';
    toast(msg, 5000);
    renderDynamic();
  }

  let lastPos = 0;
  const position = () => {
    if (pendingSeek != null) return pendingSeek;
    // A player that lost its file reports 0: keep the spot we were at, rather than save 0.
    return audio.readyState ? (lastPos = audio.currentTime) : lastPos;
  };
  /** Length of the current file; NaN until known (the player may still hold the previous one). */
  const fileLength = () => (loading() ? NaN : audio.duration);

  function seekTo(t) {
    if (!cur) return;
    const dur = fileLength();
    untouched = false;
    if (t < 0 && cur.track > 0) {
      // Skipping back past the start of a track goes into the previous one.
      const prevDur = durations(cur.book)[cur.track - 1];
      return loadTrack(cur.track - 1, prevDur ? Math.max(0, prevDur + t) : 0, isGoing());
    }
    if (Number.isFinite(dur) && t >= dur) {
      if (cur.track < cur.book.tracks.length - 1) return loadTrack(cur.track + 1, Math.min(t - dur, 5), isGoing());
      t = dur - 0.5;
    }
    t = Math.max(0, t);
    if (pendingSeek != null) pendingSeek = t;
    else audio.currentTime = t;
    if (watch) watch.from = watch.last = t;
    if (pausedAt) pausedAt = Date.now(); // moved on purpose: play from exactly here
    nowPlaying();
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

  function goChapter(idx, play = isGoing()) {
    if (!cur) return;
    const n = cur.nav[idx];
    if (!n) return;
    untouched = false;
    if (n.track !== cur.track) loadTrack(n.track, n.start, play);
    else { seekTo(n.start); if (play) resume(); }
  }
  function prevChapter() {
    if (!cur) return;
    const i = navIndex();
    // Like a CD player: restart this chapter unless we're within 3 s of its start.
    if (i > 0 && position() - cur.nav[i].start < 3) goChapter(i - 1);
    else goChapter(Math.max(i, 0));
  }
  const nextChapter = () => { const i = navIndex(); if (cur && i < cur.nav.length - 1) goChapter(i + 1); }; // last chapter: stay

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
    const t0 = Date.now(); // by the clock: timers can run slower in the background
    const fade = setInterval(() => {
      const n = (Date.now() - t0) / FADE_MS;
      audio.volume = Math.max(0, start * (1 - n / FADE_STEPS));
      const done = n >= FADE_STEPS || (at != null && audio.currentTime >= at - 0.05) || audio.paused;
      if (done) {
        clearInterval(fade);
        pause(SLEEP_TIMER);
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
    // A position that was only restored isn't news. Saving it would stamp it as the latest and
    // overwrite where another device really got to.
    if (!cur || untouched) return;
    const now = Date.now();
    if (!force && now - lastSave < SAVE_EVERY) return;
    const p = prog(cur.book.id);
    const pos = Math.round(position() * 10) / 10; // the intended spot while a track is still loading
    if (p && p.track === cur.track && Math.abs((p.pos || 0) - pos) < (audio.getAttribute('src') ? 0.05 : 0.5)) return; // nothing new
    lastSave = now;
    setProgress(cur.book, { track: cur.track, pos, lastPlayedAt: now, startedAt: p?.startedAt || now });
  }

  function finishBook() {
    if (!cur) return;
    const b = cur.book;
    keep?.end('book finished');
    setProgress(b, { finished: true, finishedAt: Date.now(), track: 0, pos: 0 });
    if (dl.isDone(b.id)) toast(`Finished “${b.title}”`, { duration: 8000, action: 'Remove download', onAction: () => removeDownload(b) });
    else toast(`Finished “${b.title}”`, 4000);
    render();
  }

  /* ---------- audio events ---------- */
  /** Remember how long this file is, when its tags don't say. Not saved for a book that was only restored. */
  function learnLength() {
    const d = fileLength();
    const i = cur.track;
    if (!Number.isFinite(d) || cur.book.tracks[i].duration) return;
    const p = prog(cur.book.id);
    if (Math.round(p?.durations?.[i] || 0) === Math.round(d)) return;
    cur.learned[i] = Math.round(d * 10) / 10;
    if (!untouched) {
      const durs = [...(p?.durations || [])];
      durs[i] = cur.learned[i];
      setProgress(cur.book, { durations: durs });
    }
    cur.nav = buildNav(cur.book);
  }

  audio.addEventListener('loadedmetadata', () => {
    if (!cur || loading()) return; // loading: this is still the previous file
    if (pendingSeek != null) {
      const t = Math.min(pendingSeek, Math.max(0, audio.duration - 1));
      pendingSeek = null;
      if (t > 0) audio.currentTime = t;
    }
    learnLength();
    audio.playbackRate = prog(cur.book.id)?.speed || 1;
    // It streams, so the home server is back.
    if (bs.piState === 'offline' && !audio.src.startsWith('blob:')) loadPi({ recheck: true }).then(update);
    prepareNearby();
    nowPlaying();
    renderDynamic();
  });
  let raf = 0;
  let lastPrepare = 0;
  audio.addEventListener('timeupdate', () => {
    hasMoved();
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderDynamic(); });
    if (!cur || loading()) return;
    // The page isn't drawn while the phone is locked, so the lock screen and car follow from here.
    if (navIndex() !== shown?.idx || (shown.early && position() >= shown.start) || clockOff()) nowPlaying();
    if (sleep?.until && Date.now() >= sleep.until && !audio.paused) sleepNow();
    if (sleep?.chapter && !fading) {
      const n = cur.nav[navIndex()];
      const end = n?.end ?? audio.duration;
      // Start the fade early enough that it finishes on the chapter boundary.
      const lead = (FADE_STEPS * FADE_MS) / 1000 * (audio.playbackRate || 1);
      if (end && audio.currentTime >= end - lead) sleepNow(end);
    }
    if (!audio.paused) saveProgress();
    if (Date.now() - lastPrepare > SAVE_EVERY) { lastPrepare = Date.now(); prepareNearby(); } // a file nearby may have just been downloaded
  });
  audio.addEventListener('play', () => {
    restarting = false;
    markStill();
    if (!asked) { log('book: started again by the system'); watchPlay(playState()); }
    asked = false;
    if (!audio.paused) pausedBy = '';
    pausedAt = 0;
    waiting = null;
    untouched = false;
    playedThisSession = true;
    if (cur && !loading()) learnLength();
    // Listening again to a finished book makes it "in progress" again.
    if (cur && prog(cur.book.id)?.finished) setProgress(cur.book, { finished: false, finishedAt: null });
    refreshCards();
    renderDynamic();
    nowPlaying();
  });
  audio.addEventListener('playing', () => {
    log('book: playing');
    prepareNearby();
    registerActions(); // iOS can drop them when the audio session changes hands
    nowPlaying(); // also after buffering, when the shown position had run ahead
  });
  // The system pauses the player by itself for a call or another app: wantPlay is left alone, and
  // Play from the lock screen or car carries on.
  audio.addEventListener('pause', () => {
    const ours = restarting;
    restarting = false;
    if (ours && !audio.paused) return;
    if (audio.paused) endWatch();
    if (audio.paused) pausedAt = Date.now();
    log(`book: paused by ${audio.ended ? 'reaching the end of the file' : pausedBy || 'the system'}`);
    systemPausedAt = systemPaused() ? Date.now() : 0;
    if (systemPausedAt && interrupted()) waitForSession(CALL_LIMIT);
    if (cur && audio.paused && !audio.ended && pausedBy !== SLEEP_TIMER && !isFinished(cur.book.id)) keep?.bookPaused();
    saveProgress(true);
    refreshCards();
    renderDynamic();
    nowPlaying();
  });
  audio.addEventListener('seeking', () => { if (still !== null) still = NaN; });
  audio.addEventListener('seeked', () => { if (still !== null) markStill(); saveProgress(true); nowPlaying(); });
  audio.addEventListener('durationchange', () => nowPlaying());
  audio.addEventListener('ratechange', () => { renderDynamic(); nowPlaying(); });
  audio.addEventListener('ended', () => {
    if (!cur || loading()) return;
    // If a sleep timer is stopping at this point, line up the next part but don't play it.
    const stopHere = !!sleep?.chapter || fading;
    if (sleep?.chapter) sleep = null;
    if (stopHere) keep?.end('sleep timer');
    if (cur.track < cur.book.tracks.length - 1) loadTrack(cur.track + 1, 0, !stopHere);
    else { wantPlay = false; finishBook(); releaseSession(); nowPlaying(); }
  });
  let retried = '';
  audio.addEventListener('error', () => {
    if (!cur || loading() || !audio.getAttribute('src') || !audio.error) return;
    log(`book: error ${audio.error.code}`);
    const pos = position();
    const key = trackKey(cur.book, cur.track);
    // A blob URL can go stale while iOS keeps the app suspended: make new ones, once.
    if (objectUrl && retried !== key) { retried = key; forgetReady(); loadTrack(cur.track, pos, !audio.paused); return; }
    pendingSeek = pos; // Play tries again from here
    pausedBy = 'an error';
    audio.pause(); // a failed player still counts as playing: show, here and in the car, that it stopped
    playError();
    nowPlaying();
  });
  window.addEventListener('pagehide', () => saveProgress(true));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveProgress(true); });
  // How a play from the lock screen or car went, up to the unlock (after 'app visible' in the log).
  document.addEventListener('visibilitychange', () => {
    if (!watch) return;
    watch.ready = 0; // give it a moment to come round by itself
    if (document.visibilityState !== 'visible' || !watch.hidden || watch.told) return;
    watch.told = true;
    reportPlay(', app visible');
  });

  /* ---------- lock screen / headphones / watch / car ---------- */
  // Title, length and position are those of the chapter, like the player's own slider. Everything
  // is refreshed from the audio element's events, which keep coming while the phone is locked.
  const ms = 'mediaSession' in navigator ? navigator.mediaSession : null;
  let shown = null; // the chapter on the lock screen: { idx, track, start, end, early }
  let shownMeta = ''; // what the metadata was last set to: setting it again would reload the cover

  // The lock screen counts on by itself from the last position it was given. After buffering or a
  // change of speed that can be wrong, and it would stay wrong until the next chapter.
  let clock = null; // what it was last given: { t, at, rate }, rate 0 while paused
  const clockOff = () => !!clock && Math.abs(clock.t + ((Date.now() - clock.at) / 1000) * clock.rate - position()) > 1.5;

  function nowPlaying() {
    if (!ms || !cur) return;
    const b = cur.book;
    const idx = navIndex();
    const n = cur.nav[idx];
    const t = position();
    const len = fileLength();
    const end = n.end ?? (Number.isFinite(len) ? len : null);
    // navIndex() moves on up to 0.5 s early: then set the position again at the real start.
    shown = { idx, track: cur.track, start: n.start, end, early: t < n.start };
    const art = coverUrl(b);
    const meta = {
      title: cur.nav.length > 1 ? n.title : b.title,
      artist: b.author || '',
      album: b.title,
      artwork: art ? [{ src: new URL(art, location.href).href, sizes: '512x512' }] : [{ src: new URL('icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }],
    };
    const key = JSON.stringify(meta);
    try {
      if (key !== shownMeta) { ms.metadata = new MediaMetadata(meta); shownMeta = key; }
    } catch { /* unsupported */ }
    // Between two files the player is briefly stopped: that isn't a pause.
    const between = audio.ended && wantPlay && !sleep?.chapter && !fading && cur.track < b.tracks.length - 1;
    const going = isGoing() || between;
    try { ms.playbackState = going ? 'playing' : 'paused'; } catch { /* unsupported */ }
    clock = { t, at: Date.now(), rate: going ? audio.playbackRate || 1 : 0 };
    try {
      if (end > n.start) ms.setPositionState({ duration: end - n.start, position: Math.max(0, Math.min(t - n.start, end - n.start)), playbackRate: audio.playbackRate || 1 });
      else ms.setPositionState(); // length not known yet: better none than the previous chapter's
    } catch { /* unsupported */ }
  }

  function clearNowPlaying() {
    shown = null;
    clock = null;
    shownMeta = '';
    releaseSession();
    if (!ms) return;
    try { ms.metadata = null; ms.playbackState = 'none'; ms.setPositionState(); } catch { /* unsupported */ }
  }

  /* ---------- audio session (iOS) ---------- */
  // 'playback' keeps a book going with the phone locked or muted. It stays set from the first play
  // for as long as the book is open, also while paused: giving it up during a call, or when the car
  // disconnects, makes it harder for Play to work again before the phone is unlocked.
  const session = navigator.audioSession;
  const interrupted = () => session?.state === 'interrupted';
  function setAudioSession(type) {
    if (!session || session.type === type) return;
    try { session.type = type; log(`audio session: type ${type}`); } catch { /* unsupported */ }
  }

  /** Back to 'auto', so the workout timer's beeps on their own don't stop music from another app. */
  function releaseSession() {
    if (!wantPlay && audio.paused && document.visibilityState === 'visible' && !interrupted()) setAudioSession('auto');
  }
  // That matters when a timer starts after the book was paused, and on coming back from the other app.
  let lastPhases = null;
  timer.subscribe((t) => {
    const phases = t.running && t.kind !== 'stopwatch' ? t.phases : null; // a new array for every timer
    if (phases && phases !== lastPhases) releaseSession();
    lastPhases = phases;
  });
  // Capture: before the timer wakes its own sound.
  document.addEventListener('visibilitychange', () => {
    keep?.update();
    if (lastPhases || !cur || isFinished(cur.book.id)) releaseSession();
  }, true);

  // Keep ready for the car: silence while the book is paused in the background (js/keepalive.js).
  // It never plays the book, and nothing here counts it as playing.
  const carReady = () => ls.get('bn.carReady', 'on') !== 'off';
  const keep = keepAliveSupported ? createKeepAlive({
    enabled: carReady,
    bookGoing: () => isGoing(),
    // Neither call changes anything for the book, and neither fires an event.
    bookLast: () => {
      if (audio.paused) audio.pause();
      else if (!audio.ended) audio.play()?.catch(() => {});
    },
    // iOS may have gone by the silent player: say again that the book is paused. Setting the same
    // state twice does nothing, hence 'none' first.
    onStart: () => {
      registerActions();
      try { if (ms && cur) ms.playbackState = 'none'; } catch { /* unsupported */ }
      nowPlaying();
    },
    log,
  }) : null;
  // The book may have started without a tap, or the setting was only just switched on.
  if (keep) document.addEventListener('click', () => { if (!audio.paused && !keep.primed()) keep.prime(); }, true);

  // Carry on after a phone call. Only when an interruption came with the pause: when the car or
  // headphones just disconnect there is none, and the book must not start on the phone's speaker.
  const CALL_LIMIT = 30 * 60_000;
  const RETRY_LIMIT = 60_000; // Play was pressed but refused, with no call going on
  let waiting = null; // { until, retry }: start the book when the session is ours again
  let systemPausedAt = 0;
  /** Stopped, but not by the user, the sleep timer, an error or the end of the file. */
  const systemPaused = () => !!cur && wantPlay && audio.paused && !audio.ended && !audio.error && !loading() && !fading;
  function waitForSession(limit, retry = false) {
    if (session?.addEventListener) waiting = { until: Date.now() + limit, retry };
  }
  let wasInterrupted = interrupted();
  session?.addEventListener?.('statechange', () => {
    log(`audio session: ${session.state}`);
    const was = wasInterrupted;
    wasInterrupted = interrupted();
    carryOn(was);
    // After the book, which goes first. Only after an interruption: our own silence makes it 'active' too.
    if (was && !wasInterrupted) keep?.sessionBack();
  });
  function carryOn(was) {
    if (wasInterrupted) {
      // The pause can come just before this, or after it (see the 'pause' event).
      if (!was && Date.now() - systemPausedAt < 2000 && systemPaused()) waitForSession(CALL_LIMIT);
      return;
    }
    // After a call the session can come back as 'inactive' as well as 'active': nothing plays yet.
    if (!waiting || !(was || session.state === 'active')) return;
    const { until, retry } = waiting;
    waiting = null;
    if (Date.now() > until || !systemPaused()) return;
    if (sleep?.until && Date.now() >= sleep.until) return pause(SLEEP_TIMER); // it ran out meanwhile
    startAudio({ retry });
  }

  /** Move within the chapter on the lock screen. The last bit is left out: it counts as the next chapter. */
  function seekInChapter(t) {
    if (!cur || !Number.isFinite(t)) return;
    if (!shown || shown.track !== cur.track) nowPlaying();
    const { start, end } = shown;
    const max = end != null ? Math.max(start, end - 0.6) : Infinity;
    seekTo(Math.min(max, start + Math.max(0, t)));
  }

  // iOS sends its own fixed 10 or 15 s with the skip buttons: the lengths set in Settings win.
  // Any other length was asked for ("skip ahead two minutes").
  const skipBy = (offset, own) => (offset > 0 && offset !== 10 && offset !== 15 ? offset : own);
  function registerActions() {
    if (!ms) return;
    const set = (a, fn) => {
      const run = (d) => { log(`car or lock screen: ${a} (book ${audio.paused ? 'paused' : 'playing'}, app ${document.visibilityState})`); fn(d); };
      try { ms.setActionHandler(a, run); } catch { /* unsupported */ }
    };
    set('play', () => { resume(); });
    set('pause', () => pause());
    set('stop', () => pause()); // keeps the book, so Play works again
    set('seekbackward', (d) => skip(-skipBy(d?.seekOffset, skipBack())));
    set('seekforward', (d) => skip(skipBy(d?.seekOffset, skipFwd())));
    // Many cars only have these two. Without chapters they skip: there's no next one, and the
    // previous one would be the start of the whole book.
    const chapters = () => cur?.nav.length > 1;
    set('previoustrack', () => (chapters() ? prevChapter() : skip(-skipBack())));
    set('nexttrack', () => (chapters() ? nextChapter() : skip(skipFwd())));
    set('seekto', (d) => seekInChapter(d?.seekTime));
  }
  registerActions();
  startLog({ loaded: () => !!cur, note: keep ? `keep ready ${carReady() ? 'on' : 'off'}` : '' });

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
    const ok = await confirmSheet({ title: `Remove “${b.title}” from this device?`, body: 'The audio files stored in this browser will be deleted. Your listening position is removed too.', confirmLabel: 'Remove book', danger: true });
    if (!ok) return;
    if (cur?.book.id === b.id) closePlayer();
    await db.local.remove('localfiles', b.tracks.map((_, i) => `${b.id}:${i}`));
    await db.local.remove('localbooks', b.id);
    if (prog(b.id)) await db.remove('progress', b.id);
    if (coverUrls.has(b.id)) { URL.revokeObjectURL(coverUrls.get(b.id)); coverUrls.delete(b.id); }
    toast(`Removed “${b.title}”`);
    await reload();
    showView('books');
  }

  /* ---------- downloads: actions and status ---------- */
  const titleOf = (id) => dl.get(id)?.title || bookById(id)?.title || 'the book';
  let lastAnnounce = 0;
  let lastQuarter = new Map();
  function announce(msg) {
    lastAnnounce = Date.now();
    const el = $('#bkDlLive');
    if (el) el.textContent = msg;
  }

  function onDownloadChange(id, ev, detail) {
    if (ev !== 'progress') { bs.dlv += 1; }
    const st = dl.status(id);
    const t = titleOf(id);
    if (ev === 'start') { lastQuarter.set(id, 0); announce(`Downloading “${t}”`); }
    else if (ev === 'track' && st.tracks > 1 && Date.now() - lastAnnounce > 15_000) announce(`Downloading “${t}”, ${st.track} of ${st.tracks}`);
    else if (ev === 'progress') {
      const q = Math.floor(st.frac * 4);
      if (q > (lastQuarter.get(id) || 0) && q < 4) { lastQuarter.set(id, q); announce(`Downloading “${t}”, ${q * 25}%`); }
    } else if (ev === 'done') { announce(`Downloaded “${t}”`); toast(`Downloaded “${t}”. It plays without your home server now.`, 4000); }
    else if (ev === 'paused') { announce(`Download paused. ${detail?.message || ''}`); toast(`Download of “${t}” paused. ${detail?.message || ''}`, 5000); }
    else if (ev === 'failed') {
      const msg = detail?.kind === 'quota' ? `Not enough space on this device for “${t}”. Nothing was kept.` : `Couldn’t download “${t}”. ${detail?.message || ''} Nothing was kept.`;
      announce(msg);
      toast(msg, 6000);
    } else if (ev === 'cancelled') announce('Download cancelled');
    if (['removed', 'cancelled', 'failed'].includes(ev)) {
      if (cur?.book.id === id) forgetReady();
      const k = `dl:${id}`;
      if (coverUrls.has(k)) {
        // New renders use the server's cover from now on. Revoke later: the lock screen may
        // still be fetching the old artwork.
        const url = coverUrls.get(k);
        coverUrls.delete(k);
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        if (cur?.book.id === id) { nowPlaying(); stripKey = ''; }
      }
    }
    if (ev !== 'progress' && cur?.book.id === id) prepareNearby();
    if (ev === 'progress') renderDownloads();
    else { update(); renderDownloads(); }
  }

  async function startDownload(b) {
    if (!b || b.source !== 'pi') return;
    const st = dl.status(b.id);
    if (st.state === 'paused') return dl.resume(b.id);
    if (st.state !== 'none') return;
    if (!onServer(b.id)) return toast('This book isn’t on your home server right now.', 4000);
    if (!(await serverHealth())) return toast('Your home server isn’t reachable right now. Try again when you’re connected.', 4000);
    try {
      const est = await navigator.storage?.estimate?.();
      if (est?.quota) {
        const free = Math.max(0, est.quota - (est.usage || 0));
        const need = dl.remaining(b);
        if (need > free) {
          const ok = await confirmSheet({
            title: 'This book may not fit',
            body: `It needs about ${fmtSize(need)}, and this device has about ${fmtSize(free)} free for BetterNotes. If space runs out, the download stops and nothing is kept.`,
            confirmLabel: 'Download anyway',
          });
          if (!ok) return;
        }
      }
    } catch { /* no estimate: just try */ }
    // Ask the browser not to clear our storage when the device runs low (best effort; iOS decides).
    navigator.storage?.persist?.().catch(() => {});
    try { await dl.start(b); } catch (err) { toast(`Couldn’t start the download: ${err.message}`, 5000); }
  }

  /** If `id` is playing from its download, move playback off it (to the server, or close). */
  async function leaveDownload(id) {
    if (cur?.book.id !== id || !audio.src.startsWith('blob:')) return;
    if (onServer(id)) await loadTrack(cur.track, position(), isGoing());
    else { closePlayer(); if (bs.view === 'listen') showView('books'); }
  }

  async function removeDownload(b) {
    const r = dl.get(b.id);
    if (!r) return;
    if (r.state !== 'done') return cancelDownload(b.id);
    const size = dl.bytesOf(b.id);
    const ok = await confirmSheet({
      title: `Remove the download of “${b.title}”?`,
      body: `This frees ${fmtSize(size)} on this device. Your listening position is kept.${onServer(b.id) ? ' The book still plays from your home server.' : ' It isn’t on your home server right now, so it leaves your library until it’s back there.'}`,
      confirmLabel: 'Remove download',
      danger: true,
    });
    if (!ok) return;
    dropping.add(b.id);
    try {
      await leaveDownload(b.id);
      await dl.remove(b.id);
      toast(`Removed the download. ${fmtSize(size)} freed.`);
    } catch (err) {
      toast(`Couldn’t remove the download: ${err.message}`, 5000);
    } finally { dropping.delete(b.id); }
  }

  async function cancelDownload(id) {
    dropping.add(id);
    try { await leaveDownload(id); await dl.cancel(id); } finally { dropping.delete(id); }
  }

  /** Settings → Audiobooks → Downloads. Resolves true if anything was removed. */
  async function removeAllDownloads() {
    const u = dl.usage();
    if (!u.count) return false;
    const ok = await confirmSheet({
      title: 'Remove all downloads?',
      body: `This frees ${fmtSize(u.bytes)} on this device. Listening positions are kept, and books on your home server still play from there.`,
      confirmLabel: 'Remove all downloads',
      danger: true,
    });
    if (!ok) return false;
    const ids = dl.all().map((r) => r.id);
    ids.forEach((id) => dropping.add(id));
    try {
      if (cur && ids.includes(cur.book.id)) await leaveDownload(cur.book.id);
      await dl.removeAll();
      toast(`Removed all downloads. ${fmtSize(u.bytes)} freed.`);
    } finally { ids.forEach((id) => dropping.delete(id)); }
    return true;
  }

  function dlText(st) {
    const pct = `${Math.floor(st.frac * 100)}%`;
    if (st.state === 'active') return st.tracks > 1 ? `Downloading ${st.track} of ${st.tracks} · ${pct}` : `Downloading · ${pct}`;
    if (st.state === 'queued') return 'Waiting to download';
    if (st.state === 'paused') return `Download paused · ${pct}`;
    if (st.state === 'done') return 'Downloaded';
    return '';
  }

  /** Short text for the player's download pill: "Downloading 40%", "2 of 5 · 40%", "Paused · 40%". */
  function dlPillText(st) {
    const pct = `${Math.floor(st.frac * 100)}%`;
    if (st.state === 'active') return st.tracks > 1 ? `Downloading ${st.track}/${st.tracks} · ${pct}` : `Downloading ${pct}`;
    if (st.state === 'queued') return 'Waiting to download';
    if (st.state === 'paused') return `Paused · ${pct}`;
    return dlText(st);
  }
  const ringOffset = (st) => (100 - Math.min(100, st.frac * 100)).toFixed(1);

  /** The download control in the player: Download, then the same pill showing progress with Cancel, then "Downloaded". */
  function dlBoxHTML(b, st) {
    if (st.state === 'none') {
      if (needsServer(b)) return `<span class="bk-needs">${icon('cloud-off', { size: 16 })}Needs home server</span>`;
      return b.source === 'pi' && onServer(b.id) ? `<button class="bk-dl-btn" data-act="dl-start" data-id="${esc(b.id)}">${icon('download', { size: 18 })}Download</button>` : '';
    }
    if (st.state === 'done') return `<span class="bk-dl-done">${icon('check-circle', { size: 16 })}Downloaded</span>`;
    return `<div class="bk-dl-col"><div class="bk-dl-pill">
        <svg class="bk-dl-ring" viewBox="0 0 20 20" aria-hidden="true"><circle class="r-bg" cx="10" cy="10" r="8"/><circle class="r-fg" cx="10" cy="10" r="8" pathLength="100" style="stroke-dashoffset:${ringOffset(st)}"/></svg>
        <span class="bk-dl-text"${st.message ? ` title="${esc(st.message)}"` : ''}>${esc(dlPillText(st))}</span>
        ${st.state === 'paused' ? `<button class="bk-dl-act" data-act="dl-resume" data-id="${esc(b.id)}">Resume</button>` : ''}
        <button class="bk-dl-act" data-act="dl-cancel" data-id="${esc(b.id)}" aria-label="Cancel download">Cancel</button>
      </div>
      ${st.state === 'paused' && st.message ? `<div class="bk-dl-paused-msg small muted">${esc(st.message)}</div>` : ''}</div>`;
  }

  /** Library: the download in progress (or waiting, or paused), with Cancel. */
  function dlBannerHTML() {
    const open = dl.all().filter((r) => r.state !== 'done').sort((a, b) => a.requestedAt - b.requestedAt);
    if (!open.length) return '';
    const st0 = open.map((r) => [r, dl.status(r.id)]);
    const [r, st] = st0.find(([, x]) => x.state === 'active') || st0.find(([, x]) => x.state === 'paused') || st0[0];
    const more = open.length - 1;
    return `<div class="bk-dl-banner-icon" aria-hidden="true">${icon('download', { size: 20 })}</div>
      <div class="bk-dl-banner-main">
        <b>${esc(r.title)}</b>
        <span class="bk-dl-text">${esc(dlText(st))}${more ? ` · ${more} more waiting` : ''}</span>
        <div class="bk-dl-bar" aria-hidden="true"><i style="width:${(st.frac * 100).toFixed(1)}%"></i></div>
      </div>
      ${st.state === 'paused' ? `<button class="bk-dl-act" data-act="dl-resume" data-id="${esc(r.id)}">Resume</button>` : ''}
      <button class="bk-dl-act" data-act="dl-cancel" data-id="${esc(r.id)}" aria-label="Cancel download of ${esc(r.title)}">Cancel</button>`;
  }

  /** Update download UI in place: only rebuild when the state changes, so buttons keep focus. */
  function renderDownloads() {
    if (!isVisible()) return;
    const box = document.getElementById('bkDl');
    if (box && cur) {
      const st = dl.status(cur.book.id);
      const key = `${cur.book.id}|${st.state}|${st.message || ''}|${onServer(cur.book.id)}|${needsServer(cur.book)}`;
      if (box.dataset.key !== key) { box.dataset.key = key; box.innerHTML = dlBoxHTML(cur.book, st); }
      else {
        const txt = box.querySelector('.bk-dl-text');
        if (txt) txt.textContent = dlPillText(st);
        const ring = box.querySelector('.bk-dl-ring .r-fg');
        if (ring) ring.style.strokeDashoffset = ringOffset(st);
      }
    }
    const ban = document.getElementById('bkDlBanner');
    if (ban) {
      const html = dlBannerHTML();
      const open = dl.all().filter((r) => r.state !== 'done').map((r) => `${r.id}:${dl.status(r.id).state}`).join(',');
      ban.hidden = !html;
      if (ban.dataset.key !== open) { ban.dataset.key = open; ban.innerHTML = html; }
      else if (html) {
        const tmp = document.createElement('div');
        tmp.innerHTML = html;
        ban.querySelector('.bk-dl-text').textContent = tmp.querySelector('.bk-dl-text').textContent;
        ban.querySelector('.bk-dl-bar i').style.width = tmp.querySelector('.bk-dl-bar i').style.width;
      }
    }
    refreshCards();
  }

  function closePlayer() {
    dismissed = true;
    saveProgress(true);
    endWatch();
    wantPlay = false;
    pausedBy = 'closing the player';
    audio.pause();
    keep?.end('player closed');
    setSource(null, ++loadSeq); // also ends a load that is still under way
    forgetReady();
    pendingSeek = null;
    cur = null;
    clearInterval(sleepTick);
    sleep = null;
    ls.del('bn.bookLast');
    clearNowPlaying();
    render();
  }

  /* ---------- rendering ---------- */
  function filtered() {
    const q = bs.q.trim().toLowerCase();
    let list = allBooks().filter((b) => !q || `${b.title} ${b.author}`.toLowerCase().includes(q));
    if (bs.filter === 'listening') list = list.filter((b) => isStarted(b.id));
    else if (bs.filter === 'new') list = list.filter((b) => !prog(b.id) || (!isStarted(b.id) && !isFinished(b.id)));
    else if (bs.filter === 'finished') list = list.filter((b) => isFinished(b.id));
    else if (bs.filter === 'downloaded') list = list.filter((b) => b.source === 'device' || dl.isDone(b.id));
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
    const status = p?.finished ? 'Finished' : started ? (s.left != null ? `${pct} · ${fmtLeft(s.left)}` : pct) : s.total ? `New · ${fmtDur(s.total)}` : 'New';
    const d = b.source === 'pi' ? dl.status(b.id).state : 'none';
    const where = d === 'done' ? 'downloaded' : d !== 'none' ? 'downloading' : b.source === 'device' ? 'device' : '';
    const away = needsServer(b);
    return { s, playing, started, status, where, away, sig: `${playing}|${started}|${status}|${s.frac.toFixed(3)}|${b.title}|${b.author}|${where}|${away}` };
  }

  function cardHTML(b) {
    const { s, playing, started, status, where, away, sig } = cardState(b);
    const whereLabel = { device: '. Stored on this device', downloaded: '. Downloaded', downloading: '. Downloading' }[where] || '';
    const badge = where === 'device' ? `<span class="bk-on-device" title="Stored on this device">${icon('device', { size: 14 })}</span>`
      : where === 'downloaded' ? `<span class="bk-on-device bk-dl-badge" title="Downloaded">${icon('check-circle', { size: 14 })}</span>`
      : where === 'downloading' ? `<span class="bk-on-device bk-dl-badge busy" title="Downloading">${icon('download', { size: 14 })}</span>` : '';
    const label = `${b.title}${b.author ? `, by ${b.author}` : ''}. ${away ? 'Needs home server' : status}${playing ? ', playing' : ''}${whereLabel}`;
    return `<button class="bk-card${playing ? ' playing' : ''}${away ? ' bk-needs-server' : ''}" data-act="open" data-id="${b.id}" data-sig="${esc(sig)}" title="${esc(b.title)}" aria-label="${esc(label)}">
      ${coverHTML(b)}
      ${started ? `<div class="bk-bar" aria-hidden="true"><i style="width:${(s.frac * 100).toFixed(1)}%"></i></div>` : ''}
      <div class="bk-card-text" aria-hidden="true">
        <div class="bk-card-title">${esc(b.title)}</div>
        <div class="bk-card-sub">${esc(b.author || '\u00a0')}</div>
        <div class="bk-card-status">${away ? `${icon('cloud-off', { size: 14 })}<span>Needs home server</span>` : `${playing ? '<span class="bk-eq"><i></i><i></i><i></i></span> ' : p_finished(b) ? icon('check', { size: 14 }) : ''}<span>${esc(status)}</span>${badge}`}</div>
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

  // "Continue listening" only earns its row in a bigger library. In a small one every book is
  // already on screen in the grid, with its progress, so the row would show it twice.
  const CONTINUE_MIN = 6;
  const continuing = () => allBooks().filter((b) => isStarted(b.id)).sort((a, b) => (prog(b.id).lastPlayedAt || 0) - (prog(a.id).lastPlayedAt || 0)).slice(0, 8);

  function libraryHTML() {
    const books = allBooks();
    const cont = continuing();
    const piNote =
      bs.piState === 'ok' ? (bs.pi.length ? '' : `<p class="small muted">Your home server is connected, but no books were found in its audiobooks folder. Copy audiobooks there and press Refresh.</p>`)
      : bs.piState === 'error' ? `<p class="small danger-text">Your home server answered, but its library couldn’t be read (${esc(bs.piError)}). Try Refresh, or restart the server.</p>`
      : bs.piState === 'offline' && books.length ? offlineLine('Can’t reach your home server. Downloaded books still play; the rest need the server.') : '';
    const offlineBooks = bs.device.length || dl.all().some((r) => r.state === 'done');
    const chip = (v, label) => `<button class="chip-btn${bs.filter === v ? ' on' : ''}" data-act="filter" data-v="${v}" aria-pressed="${bs.filter === v}">${label}</button>`;
    return `<div class="wk-page bk-page">
      <div class="title-row">
        <h1 class="wk-h1">Audiobooks</h1>
        <div class="bk-head-actions">
          ${['ok', 'error'].includes(bs.piState) ? `<button class="icon-btn bk-refresh" data-act="rescan" title="Refresh: look for new books on your home server" aria-label="Refresh">${icon('sync', { size: 18 })}</button>` : ''}
          <button class="ghost with-icon" data-act="add" title="Add audiobook files from this device">${icon('plus', { size: 18 })}Add</button>
        </div>
      </div>
      ${piNote}
      <div id="bkDlBanner" class="bk-dl-banner" data-key="" hidden></div>
      ${!books.length ? (bs.piState === 'offline' ? offlineEmptyHTML() : emptyHTML()) : `
        ${cont.length && bs.filter === 'all' && books.length > CONTINUE_MIN ? `<div id="bkContinue"${bs.q ? ' hidden' : ''}><h2 class="wk-h2">Continue listening</h2><div class="bk-row">${cont.map(cardHTML).join('')}</div></div>` : ''}
        <div class="bk-tools">
          <input id="bkSearch" class="text-input" type="search" placeholder="Search title or author" aria-label="Search title or author" value="${esc(bs.q)}" autocomplete="off">
          <select id="bkSort" class="text-input" aria-label="Sort books">
            ${[['title', 'Title'], ['author', 'Author'], ['played', 'Recently played'], ['added', 'Recently added']].map(([v, l]) => `<option value="${v}"${bs.sort === v ? ' selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
        <div class="chips" role="group" aria-label="Show">${chip('all', 'All')}${chip('listening', 'In progress')}${chip('new', 'Not started')}${chip('finished', 'Finished')}${offlineBooks || bs.filter === 'downloaded' ? chip('downloaded', 'Downloaded') : ''}</div>
        <div id="bkResults">${resultsHTML()}</div>
      `}
    </div>`;
  }

  function resultsHTML() {
    const list = filtered();
    return list.length ? `<div class="bk-grid">${list.map(cardHTML).join('')}</div>` : '<p class="muted center">No books match.</p>';
  }

  function emptyHTML() {
    return `<div class="empty-card bk-empty">
      <span class="empty-icon">${icon('books', { size: 28 })}</span>
      <h2 class="empty-title">Your audiobook shelf is empty</h2>
      <p class="muted">Add books you own: MP3, M4B/M4A, AAC, OGG/Opus or FLAC. A folder of tracks becomes one book, and the cover and chapters are read from the files.</p>
      <div class="bk-empty-actions">
        <button class="primary" data-act="add-files">${icon('plus', { size: 18 })}Add files</button>
        <button class="ghost" data-act="add-folder">${icon('folder', { size: 18 })}Add a folder</button>
      </div>
      <p class="small muted">${bs.piState === 'none'
        ? 'Files you add here stay in this browser. To have your books on every device, run the BetterNotes server on your Raspberry Pi, copy the books into its audiobooks folder (the <code>BN_AUDIOBOOKS</code> path in its <code>.env</code>, one folder or .m4b per book), and open the app from the Pi’s address.'
        : `On the home server, copy books into the audiobooks folder (one folder or .m4b per book) and press Refresh.`}</p>
    </div>`;
  }

  /** The home server is known but not answering: one line with Retry (Refresh lives here meanwhile). */
  const offlineLine = (text) => `<div class="bk-offline-line small" role="status">${icon('cloud-off', { size: 18 })}<span>${esc(text)}</span>
      <button class="ghost small" data-act="rescan">${icon('sync', { size: 16 })}Retry</button></div>`;

  /** Nothing to show while the server is away: say so once, instead of "your shelf is empty". */
  function offlineEmptyHTML() {
    return `<div class="empty-card bk-empty">
      <span class="empty-icon">${icon('cloud-off', { size: 28 })}</span>
      <h2 class="empty-title">Can’t reach your home server</h2>
      <p class="muted">Downloaded books will appear here. Books on the server show up again once it’s reachable.</p>
      <div class="bk-empty-actions">
        <button class="primary" data-act="rescan">${icon('sync', { size: 18 })}Retry</button>
        <button class="ghost" data-act="add">${icon('plus', { size: 18 })}Add from this device</button>
      </div>
    </div>`;
  }

  function nothingPlayingHTML() {
    return `<div class="empty-card bk-empty">
      <span class="empty-icon">${icon('books', { size: 28 })}</span>
      <h2 class="empty-title">Nothing playing yet</h2>
      <p class="muted">Pick a book from your library. When you come back, it picks up where you left off.</p>
      <div class="bk-empty-actions"><button class="primary" data-act="library">Go to library</button></div>
    </div>`;
  }

  function playerHTML() {
    if (!cur) return nothingPlayingHTML();
    const b = cur.book;
    return `<div class="bk-player">
      <div class="bk-player-top">
        <button class="ghost small with-icon back-link" data-act="library" aria-label="Back to library">${icon('back', { size: 18 })}Library</button>
        <span class="spacer"></span>
        <button class="icon-btn" data-act="more" aria-label="More options" title="More options" aria-haspopup="menu" aria-expanded="false">${ICON.more}</button>
      </div>
      ${coverHTML(b, 'big')}
      <div class="bk-meta">
        <h1 class="bk-title">${esc(b.title)}</h1>
        <div class="muted">${esc(b.author)}</div>
        <button class="bk-chapter" data-act="chapters" id="bkChapter" aria-label="Chapters" aria-haspopup="dialog"></button>
        <div id="bkDl" class="bk-dl" data-key=""></div>
      </div>
      <div class="bk-seek">
        <input id="bkSlider" type="range" min="0" max="1000" step="1" value="0" aria-label="Position in chapter">
        <div class="bk-times"><span id="bkElapsed">0:00</span><span id="bkRemain">−0:00</span></div>
        <div id="bkBookLeft" class="bk-book-left muted"></div>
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

  /** force: draw the page even though Books isn't showing (a finger is dragging it into view). */
  function render(force = false) {
    if (isVisible() || force === true) {
      content.innerHTML = bs.view === 'listen' ? playerHTML() : libraryHTML();
      content.dataset.view = bs.view;
      content.dataset.book = bs.view === 'listen' ? cur?.book.id || '' : '';
      if (bs.view === 'books') libKey = libraryKey();
      content.querySelectorAll('.chips').forEach(chipFade);
      document.querySelectorAll('[data-bview]').forEach((b) => {
        b.classList.toggle('active', b.dataset.bview === bs.view);
        if (b.dataset.bview === bs.view) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
      });
      $('#bkTopTitle').textContent = bs.view === 'listen' ? 'Now playing' : 'Audiobooks';
      $('#bkTopMore').hidden = bs.view !== 'listen' || !cur;
    }
    stripKey = '';
    renderDynamic(force);
    renderDownloads();
  }

  /** Swap a play/pause button's icon and label to match the player. */
  function setPlayButton(btn) {
    if (!btn) return;
    // Not downloaded and the home server is out of reach: nothing can play, so the button says so.
    // It still answers a tap: that checks the server again and explains in a toast.
    const away = !!cur && audio.paused && needsServer(cur.book) && !dl.hasTrack(cur.book.id, cur.track);
    const state = away ? 'away' : audio.paused ? 'paused' : 'playing';
    if (btn.dataset.state === state) return;
    btn.dataset.state = state;
    btn.innerHTML = away ? ICON.away : audio.paused ? ICON.play : ICON.pause;
    btn.setAttribute('aria-label', away ? 'Can’t play: needs home server. Check again' : audio.paused ? 'Play' : 'Pause');
    btn.title = away ? 'Needs home server' : audio.paused ? 'Play' : 'Pause';
  }

  /** force (true only, not an event): update the player's readouts though Books isn't showing yet. */
  function renderDynamic(force) {
    document.querySelectorAll('button[data-mode="books"]').forEach((b) => b.classList.toggle('playing', !!cur && !audio.paused));
    renderStrip();
    if (!cur || bs.view !== 'listen' || !(isVisible() || force === true)) return;
    const idx = navIndex();
    const n = cur.nav[idx] || { start: 0, end: null, title: '' };
    const t = position();
    const end = n.end ?? (Number.isFinite(fileLength()) ? fileLength() : null);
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
    // Same label as the chapter list. "Part 3 of 12" when the name is just its number;
    // otherwise its name and where it sits.
    const label = n.title || `Chapter ${idx + 1}`;
    const num = /^(?:chapter|part|track|kapitel|chapitre)\s*0*(\d+)$/i.exec(label.trim());
    const chapter = cur.nav.length > 1 ? (num && Number(num[1]) === idx + 1 ? `${label} of ${cur.nav.length}` : `${label} · ${idx + 1} of ${cur.nav.length}`) : '';
    set('bkChapter', chapter);
    $('#bkChapter')?.setAttribute('aria-label', chapter ? `${chapter}. Show chapters` : 'Chapters');
    const p = { ...prog(cur.book.id), track: cur.track, pos: t, finished: false };
    const s = stats(cur.book, p);
    set('bkBookLeft', s.left != null ? `${fmtLeft(s.left / rate)} in book · ${Math.round(s.frac * 100)}%` : `${Math.round(s.frac * 100)}% of book`);
    setPlayButton($('#bkPlayBtn'));
    set('bkSpeedText', fmtSpeed(rate));
    $('#bkSpeedBtn')?.setAttribute('aria-label', `Playback speed ${fmtSpeed(rate)}`);
    const sleepText = sleep?.until ? fmtTime((sleep.until - Date.now()) / 1000) : sleep?.chapter ? 'End of chapter' : 'Sleep';
    set('bkSleepText', sleepText);
    $('#bkSleepBtn')?.setAttribute('aria-label', sleep ? `Sleep timer: ${sleep.chapter ? 'end of chapter' : `${sleepText} left`}` : 'Sleep timer');
    $('#bkSleepBtn')?.classList.toggle('on', !!sleep);
  }

  /** Mini player and now-playing strip share their controls: skip back (with its number) and play/pause. */
  const miniButtons = (playId) => `<button class="bk-mini-btn bk-skip" data-act="back" aria-label="Back ${skipBack()} seconds" title="Back ${skipBack()} seconds">${ICON.back}<small aria-hidden="true">${skipBack()}</small></button>
        <button class="bk-mini-btn bk-mini-play" data-act="toggle" id="${playId}"></button>`;

  /**
   * The now-playing strip: skip back, play/pause and a tap to open the player. It stays put at the
   * bottom of the screen while the sections slide (js/ui.js initChrome). In the Books library it's
   * the mini player and shows whenever a book is loaded; on the player itself it steps aside; in
   * Notes and Workouts it shows while a book plays or has played this session.
   */
  let stripKey = '';
  function renderStrip() {
    const show = !!cur && (isVisible() ? bs.view !== 'listen' : !audio.paused || (playedThisSession && !isFinished(cur.book.id)));
    if (strip.hidden !== !show) strip.hidden = !show;
    if (!show) return;
    const n = cur.nav[navIndex()];
    const key = `${cur.book.id}|${cur.track}|${navIndex()}|${skipBack()}`;
    if (key !== stripKey) {
      stripKey = key;
      strip.innerHTML = `<button class="bk-mini-main" data-act="player" aria-label="Open player: ${esc(cur.book.title)}">
          ${coverHTML(cur.book, 'tiny')}
          <span class="bk-mini-text" aria-hidden="true"><b>${esc(cur.book.title)}</b><span class="muted">${esc(n && cur.nav.length > 1 ? n.title : cur.book.author)}</span></span>
        </button>
        ${miniButtons('npPlay')}
        <div class="bk-mini-bar" aria-hidden="true"><i id="npFill"></i></div>`;
    }
    setPlayButton($('#npPlay'));
    const s = stats(cur.book, { ...prog(cur.book.id), track: cur.track, pos: position(), finished: false });
    $('#npFill').style.width = `${(s.frac * 100).toFixed(2)}%`;
  }
  strip.addEventListener('click', (e) => { const el = e.target.closest('[data-act]'); if (el) act(el); });

  /* ---------- sheets ---------- */
  function openSheet(html) {
    modalCard.innerHTML = html;
    modal.hidden = false;
    modalCard.querySelector('.on')?.scrollIntoView({ block: 'center' });
  }
  const closeSheet = () => { modal.hidden = true; modalCard.innerHTML = ''; };
  const sheetHead = (title) => `<div class="modal-head"><h2>${title}</h2><button class="icon-btn" data-act="close" aria-label="Close" title="Close">${icon('close')}</button></div>`;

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
  /** The player's ⋯: a popup menu like every other ⋯ in the app. Skip lengths live in Settings. */
  function moreMenu(anchor) {
    const b = cur.book;
    const s = stats(b);
    const st = b.source === 'pi' ? dl.status(b.id) : { state: 'none' };
    const where = b.source !== 'pi' ? 'Stored on this device'
      : b.offline || !onServer(b.id) ? (st.state === 'done' ? 'Downloaded · not on your home server right now' : 'Not on your home server right now')
      : `On your home server${st.state === 'done' ? ' · Downloaded' : ''}`;
    const note = `${where} · ${b.tracks.length} file${b.tracks.length === 1 ? '' : 's'} · ${fmtSize(b.size || 0)}${s.total ? ` · ${fmtDur(s.total)}` : ''}`;
    const dlItems = b.source !== 'pi' ? []
      : st.state === 'none' ? (onServer(b.id) && !needsServer(b) ? [{ label: 'Download to this device', icon: 'download', onSelect: () => startDownload(b) }] : [])
      : st.state === 'done' ? [{ label: `Remove download (${fmtSize(st.bytes)})`, icon: 'trash', danger: true, onSelect: () => removeDownload(b) }]
      : [
        st.state === 'paused' && { label: 'Resume download', icon: 'download', onSelect: () => dl.resume(b.id) },
        { label: 'Cancel download', icon: 'close', onSelect: () => cancelDownload(b.id) },
      ];
    popMenu(anchor, [
      ...dlItems,
      { label: 'Start from the beginning', icon: 'restart', onSelect: () => { setProgress(cur.book, { finished: false }); loadTrack(0, 0, true); } },
      { label: 'Mark as finished', icon: 'check', onSelect: () => { pause(); finishBook(); } },
      b.source === 'device' && { label: 'Edit title and author', icon: 'edit', onSelect: editSheet },
      'sep',
      ctx.openSettings && { label: 'Skip buttons…', icon: 'settings', onSelect: () => ctx.openSettings('books') },
      { label: 'Stop and close player', icon: 'stop', onSelect: () => { closePlayer(); showView('books'); } },
      b.source === 'device' && { label: 'Remove from this device', icon: 'trash', danger: true, onSelect: () => removeDeviceBook(b) },
    ], { label: `${b.title}: more options`, note });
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
        <button class="primary" data-act="add-files">${icon('plus', { size: 18 })}Choose files</button>
        <button class="ghost" data-act="add-folder">${icon('folder', { size: 18 })}Choose a folder</button>
      </div>
      <p class="small muted">Books added here are stored in this browser on this device only.${bs.piState === 'ok' ? ` To have a book on every device, copy it to the audiobooks folder on your Pi instead.` : ''}</p>`);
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
      case 'more': return cur && moreMenu(el);
      case 'close': return closeSheet();
      case 'goto': closeSheet(); return goChapter(Number(el.dataset.i), true);
      case 'set-speed': closeSheet(); return setSpeed(Number(el.dataset.v));
      case 'set-sleep': closeSheet(); return setSleep(el.dataset.v === 'chapter' ? 'chapter' : Number(el.dataset.v));
      case 'dl-start': closeSheet(); return startDownload(bookById(el.dataset.id) || cur?.book);
      case 'dl-cancel': closeSheet(); return cancelDownload(el.dataset.id);
      case 'dl-resume': closeSheet(); return dl.resume(el.dataset.id);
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
    // The open player shows the title and author too: redraw it with the new details.
    if (bs.view === 'listen' && isVisible()) render();
    nowPlaying();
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
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return; // e.g. Alt+Left goes back
    // Space on a button or link presses it.
    if (e.key === ' ' && e.target.closest?.('button, a[href], summary, [role="button"], [role^="menuitem"]')) return;
    if (!isVisible() || !modal.hidden || e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (e.key === ' ' && cur) { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowLeft' && cur) { e.preventDefault(); skip(-skipBack()); }
    else if (e.key === 'ArrowRight' && cur) { e.preventDefault(); skip(skipFwd()); }
  });

  /**
   * keep: a finger has just dragged Books into view (prepare() drew it then), so leave the page as
   * it is rather than redraw it under the finger.
   */
  function showView(view, { keep = false } = {}) {
    if (!VIEWS.includes(view)) view = 'books';
    bs.view = view;
    if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
    ctx.openBooks({ swipe: keep });
    ctx.afterMode(() => {
      if (keep && content.dataset.view === view) { renderDynamic(); renderDownloads(); }
      else { render(); content.scrollTop = 0; }
    });
  }

  /** A finger is about to drag Books into view: draw it as it will look, from the top. */
  function prepare() {
    if (content.dataset.view !== bs.view || !content.firstChild || bs.view === 'listen' || libraryKey() !== libKey) render(true);
    content.scrollTop = 0;
  }

  // Refresh the home-server library whenever the app comes back to the foreground.
  // Re-check the home server whenever the app comes back to the foreground (it may have been unreachable).
  // Downloads stopped by a lost connection (or iOS suspending the app) carry on at the same time.
  const comeBack = () => loadPi({ recheck: true }).then(() => { update(); if (bs.piState === 'ok') dl.resume(null, { networkOnly: true }); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') comeBack(); });
  window.addEventListener('online', comeBack);

  return {
    views: VIEWS,
    reload,
    render,
    show: showView,
    prepare,
    view: () => bs.view,
    /** Strip, playing dot and player readouts: the bits that follow the audio. */
    refresh: () => renderDynamic(),
    refreshServer: () => reload({ pi: true }),
    isPlaying: () => !!cur && !audio.paused,
    /** Settings → Audiobooks → Keep ready for the car. */
    carReady: {
      supported: !!keep,
      get: carReady,
      set: (on) => { ls.set('bn.carReady', on ? 'on' : 'off'); log(`keep ready ${on ? 'on' : 'off'}`); keep?.update(); },
    },
    downloads: { usage: () => dl.usage(), removeAll: removeAllDownloads },
  };
}
