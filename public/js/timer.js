// Workout timer engine: rest countdowns, custom countdowns, intervals (Tabata/EMOM) and a
// stopwatch. Time is computed from timestamps, so it stays accurate when the screen sleeps,
// and state is saved so the timer survives the app being closed and reopened.
import { schedulePush, cancelPush, pushEnabled } from './push.js';

const SAVE_KEY = 'bn.timer';
// A timer found finished on reopen (or after the phone slept) alerts only if it ended this recently.
// Older than SHOW_DONE_MS, it isn't shown as "Rest over" at all: the push alert already told you.
const ALERT_GRACE_MS = 5000;
const SHOW_DONE_MS = 10000;
const listeners = new Set();
let loop = null;
let audio = null;
let wakeLock = null;

const s = {
  kind: null, // 'countdown' | 'intervals' | 'stopwatch' | null
  label: '',
  note: '', // optional second line, e.g. the next set during a rest ("Set 2 · 95 × 8")
  rest: false, // a rest between sets (alerts say "Rest over")
  phases: [], // [{ label, secs, kind: 'prep'|'work'|'rest', round, rounds }]
  idx: 0,
  phaseEnd: 0, // ms timestamp while running
  remaining: 0, // ms, while paused
  running: false,
  finishedAt: 0,
  swStart: 0,
  swElapsed: 0,
  lastBeep: '',
};

export const fmtClock = (ms) => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};

const soundOn = () => { try { return localStorage.getItem('bn.sound') !== 'off'; } catch { return true; } };

// The page has one audio session, shared with the audiobook player. An audio context left running
// can keep it (and the lock screen and car buttons) from the book, so it only runs while it may be
// needed: from the tap that starts a timer until the last beep. Not suspended in between, because
// iOS may refuse to wake it without a tap.
let idleTimer = null;
const mayBeep = () => s.running && s.kind !== 'stopwatch' && soundOn();
function restAudio() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!mayBeep() && audio && audio.state !== 'suspended') audio.suspend().catch(() => {}); }, 1500);
}
// Not just 'suspended': after a phone call or Siri, iOS leaves it 'interrupted'.
const wakeAudio = () => { if (audio && audio.state !== 'running') audio.resume().catch(() => {}); };

function unlockAudio() {
  try {
    if (!audio) {
      audio = new (window.AudioContext || window.webkitAudioContext)();
      // iOS starts it again by itself after a call: not wanted once the timer is over.
      audio.addEventListener('statechange', restAudio);
    }
    wakeAudio();
    restAudio();
  } catch { /* no audio */ }
}

function beep(freq = 880, ms = 140, delay = 0) {
  if (!audio || !soundOn()) return;
  wakeAudio();
  restAudio();
  const t0 = audio.currentTime + delay;
  const o = audio.createOscillator();
  const g = audio.createGain();
  o.type = 'sine';
  o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(0.35, t0 + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + ms / 1000);
  o.connect(g).connect(audio.destination);
  o.start(t0);
  o.stop(t0 + ms / 1000 + 0.05);
}

async function setWake(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* not supported / denied */ }
}

function save() {
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}

function emit() {
  listeners.forEach((fn) => fn(s));
}

function startLoop() {
  if (!loop) loop = setInterval(tick, 200);
}
function stopLoop() {
  clearInterval(loop);
  loop = null;
  restAudio();
}

function phaseTitle(i) {
  const p = s.phases[i];
  if (!p) return '';
  if (s.kind === 'intervals') return p.kind === 'work' ? `Work! Round ${p.round}/${p.rounds}` : p.kind === 'rest' ? `Rest. Round ${p.round}/${p.rounds} done` : p.label;
  return p.label;
}

/** Tell the home server when each upcoming phase ends, so the phone/watch buzzes. */
function syncPush() {
  if (!pushEnabled()) return;
  if (!s.running || s.kind === 'stopwatch') return cancelPush();
  const now = Date.now();
  const jobs = [];
  let end = s.phaseEnd;
  for (let i = s.idx; i < s.phases.length; i++) {
    if (i > s.idx) end += s.phases[i].secs * 1000;
    const last = i === s.phases.length - 1;
    jobs.push({
      delay: Math.max(0, end - now),
      title: last ? (s.rest ? 'Rest over' : s.kind === 'countdown' ? `${s.label} done` : 'Intervals complete') : phaseTitle(i + 1),
      body: last ? (s.rest ? `Next: ${s.label}${s.note ? `, ${s.note}` : ''}` : s.kind === 'countdown' ? 'Time for your next set.' : 'Nice work!') : `${s.phases[i + 1].secs}s`,
    });
  }
  schedulePush(jobs.slice(0, 60));
}

// Chrome refuses (and logs) vibrate() before the first tap on the page, e.g. right after a reload.
const buzz = (pattern) => { if (navigator.userActivation?.hasBeenActive !== false) navigator.vibrate?.(pattern); };

async function localNotify(title, body) {
  if (pushEnabled() || document.visibilityState === 'visible') return; // server push covers it
  try {
    if (Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker?.ready;
    reg?.showNotification(title, { body, tag: 'bn-timer', renotify: true, icon: 'icon.svg' });
  } catch { /* ignore */ }
}

function onPhaseEnd(final) {
  if (final) {
    beep(1046, 220); beep(1318, 220, 0.25); beep(1568, 400, 0.5);
    buzz([300, 120, 300, 120, 500]);
    localNotify(s.rest ? 'Rest over' : s.kind === 'countdown' ? `${s.label} done` : 'Intervals complete', s.rest ? `Next: ${s.label}${s.note ? `, ${s.note}` : ''}` : 'Time for your next set.');
  } else {
    const next = s.phases[s.idx];
    beep(next.kind === 'work' ? 1318 : 660, 350);
    buzz([250, 100, 250]);
    localNotify(phaseTitle(s.idx), `${next.secs}s`);
  }
}

function tick() {
  if (!s.running) return stopLoop();
  if (s.kind !== 'stopwatch') {
    const now = Date.now();
    while (s.running && now >= s.phaseEnd) {
      if (s.idx + 1 >= s.phases.length) {
        // When it really ended, not when we noticed (the app may have been closed or asleep).
        const endedAt = s.phaseEnd;
        s.running = false;
        s.finishedAt = endedAt;
        s.remaining = 0;
        stopLoop();
        setWake(false);
        if (now - endedAt < ALERT_GRACE_MS) onPhaseEnd(true);
        else if (now - endedAt >= SHOW_DONE_MS) Object.assign(s, { kind: null, label: '', note: '', rest: false, phases: [], idx: 0, finishedAt: 0, swElapsed: 0 });
      } else {
        s.idx += 1;
        s.phaseEnd += s.phases[s.idx].secs * 1000;
        if (now < s.phaseEnd) onPhaseEnd(false);
      }
    }
    if (s.running) {
      const left = Math.ceil((s.phaseEnd - now) / 1000);
      const key = `${s.idx}:${left}`;
      if (left >= 1 && left <= 3 && s.lastBeep !== key && document.visibilityState === 'visible') {
        s.lastBeep = key;
        beep(880, 120);
      }
    }
    save();
  }
  emit();
}

function begin(kind, label, phases, { note = '', rest = false } = {}) {
  Object.assign(s, { kind, label, note, rest, phases, idx: 0, running: true, finishedAt: 0, lastBeep: '', remaining: 0 });
  s.phaseEnd = Date.now() + phases[0].secs * 1000;
  save();
  startLoop();
  setWake(true);
  syncPush();
  emit();
  unlockAudio(); // after emit: a paused book gives up the audio session first
}

export const timer = {
  state: s,

  subscribe(fn) {
    listeners.add(fn);
    fn(s);
    return () => listeners.delete(fn);
  },

  /** Seconds left in the current phase (countdown/intervals) or elapsed (stopwatch), in ms. */
  display() {
    if (s.kind === 'stopwatch') return s.swElapsed + (s.running ? Date.now() - s.swStart : 0);
    if (!s.kind) return 0;
    return s.running ? Math.max(0, s.phaseEnd - Date.now()) : s.remaining;
  },

  /** 0..1 progress of current phase. */
  progress() {
    if (s.kind === 'stopwatch' || !s.kind) return 0;
    const p = s.phases[s.idx];
    return p ? 1 - timer.display() / (p.secs * 1000) : 1;
  },

  active: () => !!s.kind && (s.running || s.remaining > 0 || s.kind === 'stopwatch'),

  /** opts: { note: second line such as the next set, rest: true for a rest between sets } */
  countdown(secs, label = 'Rest', opts = {}) {
    begin('countdown', label, [{ label, secs, kind: 'rest' }], opts);
  },

  intervals({ work, rest = 0, rounds = 8, prep = 10, label = 'Intervals' }) {
    const phases = [];
    if (prep > 0) phases.push({ label: 'Get ready', secs: prep, kind: 'prep' });
    for (let r = 1; r <= rounds; r++) {
      phases.push({ label: 'Work', secs: work, kind: 'work', round: r, rounds });
      if (rest > 0 && r < rounds) phases.push({ label: 'Rest', secs: rest, kind: 'rest', round: r, rounds });
    }
    begin('intervals', label, phases);
  },

  stopwatch() {
    Object.assign(s, { kind: 'stopwatch', label: 'Stopwatch', note: '', rest: false, phases: [], idx: 0, running: true, swStart: Date.now(), swElapsed: 0, finishedAt: 0 });
    save();
    startLoop();
    setWake(true);
    cancelPush();
    emit();
  },

  pause() {
    if (!s.running) return;
    if (s.kind === 'stopwatch') s.swElapsed += Date.now() - s.swStart;
    else s.remaining = Math.max(0, s.phaseEnd - Date.now());
    s.running = false;
    stopLoop();
    setWake(false);
    cancelPush();
    save();
    emit();
  },

  resume() {
    if (s.running || !s.kind) return;
    if (s.kind === 'stopwatch') s.swStart = Date.now();
    else {
      if (s.remaining <= 0) return;
      s.phaseEnd = Date.now() + s.remaining;
      s.remaining = 0;
    }
    s.running = true;
    startLoop();
    setWake(true);
    syncPush();
    save();
    emit();
    unlockAudio();
  },

  toggle() {
    s.running ? timer.pause() : timer.resume();
  },

  /** Add or remove seconds from the current phase. */
  adjust(delta) {
    if (!s.kind || s.kind === 'stopwatch') return;
    if (s.running) s.phaseEnd = Math.max(Date.now() + 1000, s.phaseEnd + delta * 1000);
    else if (s.remaining > 0) s.remaining = Math.max(1000, s.remaining + delta * 1000);
    else return;
    const p = s.phases[s.idx];
    p.secs = Math.max(p.secs, Math.ceil(timer.display() / 1000));
    syncPush();
    save();
    emit();
  },

  /** Jump to the next phase (or end a countdown) without an alarm. */
  skip() {
    if (!s.kind || s.kind === 'stopwatch') return timer.stop();
    if (s.idx + 1 >= s.phases.length) return timer.stop();
    s.idx += 1;
    s.phaseEnd = Date.now() + s.phases[s.idx].secs * 1000;
    if (!s.running) { s.remaining = s.phases[s.idx].secs * 1000; }
    syncPush();
    save();
    emit();
  },

  stop() {
    Object.assign(s, { kind: null, label: '', note: '', rest: false, phases: [], idx: 0, running: false, remaining: 0, finishedAt: 0, swElapsed: 0 });
    stopLoop();
    setWake(false);
    cancelPush();
    save();
    emit();
  },

  /** A copy of the running timer, to hand back to restore() (Undo after Stop). null when idle. */
  snapshot() {
    if (!s.kind) return null;
    return { ...JSON.parse(JSON.stringify(s)), left: timer.display() };
  },

  /** Put a snapshot back with the time it had left (or had counted, for the stopwatch). */
  restore(snap) {
    if (!snap?.kind) return;
    const { left, ...rest } = snap;
    stopLoop();
    Object.assign(s, rest, { finishedAt: 0, lastBeep: '' });
    if (s.kind === 'stopwatch') { s.swElapsed = left; s.swStart = Date.now(); }
    else if (s.running) { s.phaseEnd = Date.now() + Math.max(1000, left); s.remaining = 0; }
    else s.remaining = Math.max(1000, left);
    if (s.running) { startLoop(); setWake(true); }
    syncPush();
    save();
    emit();
    unlockAudio(); // Undo is a tap
  },

  phaseTitle: () => phaseTitle(s.idx),
  unlockAudio,
  beep,
};

// Restore a timer that was running when the app was closed.
try {
  const saved = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null');
  if (saved && saved.kind) {
    Object.assign(s, saved);
    if (s.running) {
      startLoop();
      tick();
      // Sound needs a tap first: without this, a timer carried over from last time ends in silence.
      if (mayBeep()) document.addEventListener('click', () => { if (mayBeep()) unlockAudio(); }, { once: true, capture: true });
    }
    // Finished before the app was closed: nothing left to show once the "done" moment has passed.
    else if (s.finishedAt && !s.remaining && Date.now() - s.finishedAt >= SHOW_DONE_MS) Object.assign(s, { kind: null, label: '', note: '', rest: false, phases: [], idx: 0, finishedAt: 0 });
  }
} catch { /* ignore */ }

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && s.running) { setWake(true); if (mayBeep()) wakeAudio(); tick(); }
});
