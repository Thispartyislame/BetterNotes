// Keep ready for the car (iPhone and iPad). iOS suspends the page seconds after sound stops, and
// then the Play button in the car or on the lock screen only reaches it once the phone is unlocked.
// So while a book is paused with the app in the background, this plays a silent file, for a while.
//
// The silent player only runs while the book is paused, not alongside it: two players at once leave
// iOS to choose which one Now Playing and the car's buttons belong to, and when the car disconnects
// both would be stopped together anyway. iOS may refuse a player that was never started by a tap,
// so prime() starts and stops it once, in the tap that plays a book.
//
// The lock screen and car don't go by mediaSession.playbackState. WebKit shows the player that a tap
// or button last started or paused, and whether *that one* plays. If that's the silence, Play and
// Pause are swapped and each press asks for what the book already does. So every time the silence is
// started or paused, the book must be touched right after it, in the same press: bookLast().
const LIMIT = 30 * 60_000; // from when the book was paused
const RETRY = [1500, 6000]; // stopped or refused: try again this much later, then leave it
const STEADY = 60_000; // it ran this long: being stopped after that is a new event, with new retries
const MAX_STARTS = 12; // for one pause of the book, whatever happens
const SECONDS = 30; // long, so it seldom loops

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const keepAliveSupported = isIOS && 'audioSession' in navigator && 'mediaSession' in navigator;

/** A WAV file with nothing but zero samples: 16-bit mono, 8 kHz. */
function silentWav() {
  const rate = 8000;
  const bytes = rate * 2 * SECONDS;
  const v = new DataView(new ArrayBuffer(44 + bytes));
  const str = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, bytes, true);
  return new Blob([v], { type: 'audio/wav' });
}

/**
 * @param {{ enabled: () => boolean, bookGoing: () => boolean, bookLast: () => void, onStart: () => void, log: (text: string) => void }} o
 *   bookGoing: the book plays, or is about to. bookLast: start or pause the book again, as it already
 *   is, so that the lock screen and car show it and not the silence. onStart: the silence started or stopped by itself,
 *   so what the lock screen shows should be set again.
 */
export function createKeepAlive({ enabled, bookGoing, bookLast, onStart, log }) {
  const session = navigator.audioSession;
  const interrupted = () => session?.state === 'interrupted';
  let el = null;
  let primed = false;
  let priming = false;
  let since = 0; // when the book was paused; 0: nothing to keep ready for
  let on = false; // we want the silence playing now
  let startedAt = 0;
  let starts = 0;
  let tries = 0;
  let gaveUp = false; // another app has the sound, or iOS says no: leave it until the book plays again
  let waiting = false; // for a call to end
  let retryTimer = 0;
  let limitTimer = 0;

  function player() {
    if (el) return el;
    el = document.createElement('audio');
    el.loop = true;
    el.preload = 'auto';
    el.setAttribute('playsinline', '');
    el.src = URL.createObjectURL(silentWav());
    el.addEventListener('pause', () => {
      if (!on || !el.paused) return; // we stopped it ourselves
      on = false;
      log('silence stopped by the system');
      if (startedAt && Date.now() - startedAt > STEADY) tries = 0;
      again();
    });
    // iOS may resume by itself, after a call, what it had stopped.
    el.addEventListener('play', () => {
      if (on || priming || el.paused) return;
      if (wanted() && !bookGoing()) { on = true; startedAt = Date.now(); log('silence resumed by the system'); onStart(); }
      else pauseSilence();
    });
    return el;
  }

  // Every start and pause of the silence goes through these two (see the top).
  function playSilence() {
    const started = player().play();
    bookLast();
    return Promise.resolve(started);
  }
  function pauseSilence() {
    el.pause();
    bookLast();
  }

  /** In the tap that plays a book, after the book's own play(). */
  function prime() {
    if (primed || priming || on || !enabled()) return;
    priming = true;
    playSilence().then(() => {
      priming = false;
      primed = true;
      if (!on) pauseSilence();
      log('silence ready');
    }, (err) => {
      priming = false;
      log(`silence not ready: ${err.name}`);
    });
  }

  const wanted = () => !!since && !gaveUp && enabled() && document.visibilityState === 'hidden' && Date.now() < since + LIMIT;

  function start() {
    if (interrupted()) {
      if (!waiting) log('silence waits for the call or other app to finish');
      waiting = true;
      return;
    }
    // Given back for the workout timer's beeps (js/books.js releaseSession): taking it again would
    // stop music from another app.
    if (session && session.type !== 'playback') return;
    if (starts >= MAX_STARTS) return giveUp();
    starts++;
    waiting = false;
    on = true;
    startedAt = 0;
    playSilence().then(() => {
      if (!on) { if (!priming) pauseSilence(); return; }
      primed = true;
      startedAt = Date.now();
      log('silence started');
      onStart();
    }, (err) => {
      if (!on) return; // stopped meanwhile, by us or by the system (its 'pause' event deals with that)
      on = false;
      log(`silence refused: ${err.name}`);
      again();
    });
  }

  function giveUp() {
    gaveUp = true;
    log('silence given up until the book plays again');
  }

  /** The system stopped or refused it. No fighting: another app may have the sound now. */
  function again() {
    onStart();
    if (!wanted()) return;
    if (interrupted()) return start(); // notes that it's waiting
    if (tries >= RETRY.length) return giveUp();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = 0; update(); }, RETRY[tries++]);
  }

  function stop(why) {
    clearTimeout(retryTimer);
    retryTimer = 0;
    waiting = false;
    if (!on) return;
    on = false;
    pauseSilence();
    log(`silence stopped: ${why}`);
  }

  /** Start or stop the silence as things are now. Safe to call at any time. */
  function update() {
    if (since && Date.now() >= since + LIMIT) return end(`${LIMIT / 60_000} minutes are over`);
    if (!wanted()) {
      return stop(!since ? 'not needed' : !enabled() ? 'switched off' : document.visibilityState !== 'hidden' ? 'app visible' : 'given up');
    }
    // While the book is only starting, the silence goes on until sound comes (bookPlaying).
    if (on || retryTimer || bookGoing()) return;
    start();
  }

  /** The book was paused, by anyone, and may be wanted again. */
  function bookPaused() {
    if (!since) {
      since = Date.now();
      starts = 0;
      tries = 0;
      gaveUp = false;
      clearTimeout(limitTimer);
      limitTimer = setTimeout(update, LIMIT + 100);
    }
    update();
  }

  /** Nothing to keep ready for: closed, finished, asleep, or the book plays. */
  function end(why) {
    since = 0;
    clearTimeout(limitTimer);
    stop(why);
  }

  /** A call or another app gave the audio session back. */
  function sessionBack() {
    if (!since) return;
    clearTimeout(retryTimer);
    retryTimer = 0;
    tries = 0;
    gaveUp = false;
    update();
  }

  return { prime, update, bookPaused, bookPlaying: () => end('the book plays'), end, sessionBack, primed: () => primed };
}
