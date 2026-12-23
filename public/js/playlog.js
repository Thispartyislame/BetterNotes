// Playback log: what the audiobook player, the phone's audio session and the page itself did, for
// finding out why a book stopped or wouldn't start in the car. Kept on this device only (never
// synced), and nothing private goes in: no titles, addresses or passwords.
import { openSheet } from './ui.js';
import { escapeHTML as esc } from './sanitize.js';

export const VERSION = 'v25'; // the code that is really running: bump together with CACHE in sw.js
const KEY = 'bn.playLog';
const MAX = 300;
const BEAT = 5000;
const FROZEN = 15_000; // a longer silence than this between two beats: the page wasn't running

let entries = read(); // [time, text], oldest first
let saveTimer = 0;
let beatTimer = 0;
let lastBeat = 0; // 0: not watching
let frozen = null; // { times, longest } while the newest entry is a freeze: more of them are added to it

function read() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter((e) => Number.isFinite(e?.[0]) && typeof e[1] === 'string').slice(-MAX) : [];
  } catch { return []; }
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  try { localStorage.setItem(KEY, JSON.stringify(entries)); } catch { /* full or blocked */ }
}
function add(text) {
  entries.push([Date.now(), text]);
  if (entries.length > MAX) entries.splice(0, entries.length - MAX);
  // In the background the page can be stopped at any moment, so write at once.
  if (document.visibilityState === 'hidden') save();
  else if (!saveTimer) saveTimer = setTimeout(save, 500);
}

/** Notice that the page was stopped, before anything newer is logged. */
function beat() {
  if (!lastBeat) return;
  const gap = Date.now() - lastBeat;
  lastBeat = Date.now();
  if (gap <= FROZEN) return;
  const s = Math.round(gap / 1000);
  // A browser that only slows a paused page down would otherwise fill the log with these.
  if (frozen) {
    frozen.times++;
    frozen.longest = Math.max(frozen.longest, s);
    entries.pop();
    add(`app was frozen for ${s} s (${frozen.times} times in a row, longest ${frozen.longest} s)`);
  } else {
    add(`app was frozen for ${s} s`);
    frozen = { times: 1, longest: s };
  }
}

export function log(text) {
  beat();
  frozen = null;
  add(text);
}

/** Start logging the page's own life. `loaded()`: is there a book in the player? */
export function startLog({ loaded, note = '' }) {
  log(`app started, ${VERSION}${note ? `, ${note}` : ''}`);
  const watch = () => {
    clearInterval(beatTimer);
    lastBeat = 0;
    if (document.visibilityState !== 'hidden' || !loaded()) return;
    lastBeat = Date.now();
    beatTimer = setInterval(beat, BEAT);
  };
  // Capture: these come before what the player logs about the same event.
  document.addEventListener('visibilitychange', () => {
    log(document.visibilityState === 'hidden' ? 'app hidden (locked or in the background)' : 'app visible');
    watch();
  }, true);
  window.addEventListener('pagehide', () => { log('page closed or put away'); save(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) log('page brought back'); });
  document.addEventListener('freeze', () => { log('page frozen by the system'); save(); });
  document.addEventListener('resume', () => log('page resumed by the system'));
}

/* ---------- the dialog ---------- */
const two = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const clock = (d) => `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
function dayName(d) {
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(d) === dayKey(today)) return 'Today';
  if (dayKey(d) === dayKey(yesterday)) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}

/** Newest first, like the list on screen. */
function asText() {
  return [`BetterNotes ${VERSION} playback log, newest first`, ...[...entries].reverse().map(([t, text]) => {
    const d = new Date(t);
    return `${dayKey(d)} ${clock(d)}.${String(d.getMilliseconds()).padStart(3, '0')}  ${text}`;
  })].join('\n');
}

function listHTML() {
  if (!entries.length) return '<p class="sheet-body">Nothing logged yet. Play a book and it fills up.</p>';
  let day = '';
  let html = '';
  for (const [t, text] of [...entries].reverse()) {
    const d = new Date(t);
    if (dayKey(d) !== day) {
      html += `${day ? '</ul>' : ''}<h3 class="set-h">${esc(dayName(d))}</h3><ul>`;
      day = dayKey(d);
    }
    html += `<li><time datetime="${d.toISOString()}">${clock(d)}</time><span>${esc(text)}</span></li>`;
  }
  return `${html}</ul>`;
}

async function copy(text, host) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* not a secure address, or refused */ }
  const box = document.createElement('textarea');
  box.value = text;
  box.readOnly = true;
  box.className = 'visually-hidden';
  host.append(box); // inside the dialog: nothing outside it can be selected
  box.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* unsupported */ }
  box.remove();
  return ok;
}

export function openPlayLog() {
  const dlg = openSheet((id) => `<div class="sheet play-log">
      <h2 id="${id}-title" class="sheet-title">Playback log</h2>
      <div class="play-log-list" tabindex="0" role="region" aria-labelledby="${id}-title">${listHTML()}</div>
      <p class="play-log-status small muted" role="status" aria-live="polite">Newest first. Kept on this device only.</p>
      <div class="sheet-actions">
        <button type="button" class="ghost" data-log="clear">Clear</button>
        <button type="button" class="ghost" data-log="copy">Copy</button>
        <button type="button" class="primary" data-cancel>Done</button>
      </div>
    </div>`, { focus: '[data-cancel]', onClose: () => {} });
  const status = dlg.querySelector('.play-log-status');
  dlg.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-log]');
    if (!btn) return;
    if (btn.dataset.log === 'copy') {
      const ok = await copy(asText(), dlg);
      btn.focus();
      status.textContent = ok ? 'Copied.' : 'Couldn’t copy on this device.';
    } else {
      entries = [];
      frozen = null;
      save();
      dlg.querySelector('.play-log-list').innerHTML = listHTML();
      status.textContent = 'Log cleared.';
    }
  });
}
