// Note reminders: a note may carry `reminder: { at: <epoch ms>, done?: boolean }` (synced with
// the note). The home server sends a Web Push to every device with alerts on when `at` passes;
// while the app is open, this device also shows a toast on its own clock (see createReminderClock).
// This module holds the pure helpers (validation, wording, quick picks), the "Remind me" sheet and
// the in-app clock. js/app.js owns the notes and writes the changes.
import { icon } from './icons.js';
import { escapeHTML as esc } from './sanitize.js';
import { openSheet } from './ui.js';
import { pushStatus, enablePush } from './push.js';

const DAY = 864e5;
/** A reminder this late when the app opens still gets a toast (matches the server's push grace). */
const GRACE = DAY;

/* ---------------- Records ---------------- */

/** A usable reminder object, or null (absent, malformed, from an older or foreign record). */
export function validReminder(r) {
  if (!r || typeof r !== 'object') return null;
  const at = Number(r.at);
  // Within what a Date can hold (±8.64e15 ms), so it can be shown and scheduled.
  if (typeof r.at !== 'number' || !Number.isFinite(at) || at <= 0 || at > 8.64e15 || Number.isNaN(new Date(at).getTime())) return null;
  return r.done === true ? { at, done: true } : { at, done: false };
}

/** Set and not done: shown in lists, counted, fired. A trashed note's reminder is not active. */
export const isActive = (n) => !!n && !n.trashed && !!validReminder(n.reminder) && n.reminder.done !== true;
export const isOverdue = (n, now = Date.now()) => isActive(n) && n.reminder.at <= now;

/* ---------------- Wording ---------------- */

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const dayDiff = (at, now) => Math.round((startOfDay(new Date(at)) - startOfDay(new Date(now))) / DAY);
const cap = (s) => s.charAt(0).toLocaleUpperCase() + s.slice(1);

let rtf = null;
/** "Today" / "Tomorrow" / "Yesterday" in the device's language. */
function relDay(diff) {
  try {
    rtf ||= new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    return cap(rtf.format(diff, 'day'));
  } catch {
    return ['Yesterday', 'Today', 'Tomorrow'][diff + 1];
  }
}

/** "3:00 PM" or "15:00", whichever the device's locale uses. */
export const fmtTime = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/**
 * When a reminder is, in words: "Today 3:00 PM", "Tomorrow 9:00 AM", "Mon 9:00 AM",
 * "Mar 4, 9:00 AM" (a year is added when it isn't this year). Stored times are absolute (epoch
 * ms), so this always reads in the device's own time zone.
 */
export function fmtWhen(at, now = Date.now()) {
  const diff = dayDiff(at, now);
  const time = fmtTime(at);
  if (diff >= -1 && diff <= 1) return `${relDay(diff)} ${time}`;
  const d = new Date(at);
  if (diff > 1 && diff < 7) return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date(now).getFullYear()) opts.year = 'numeric';
  return `${d.toLocaleDateString([], opts)}, ${time}`;
}

/** Full wording for a reminder's state: "Tomorrow 9:00 AM", "Overdue · Today 3:00 PM", "Done · …". */
export function describe(r, now = Date.now()) {
  if (!r) return '';
  const when = fmtWhen(r.at, now);
  if (r.done) return `Done · ${when}`;
  return r.at <= now ? `Overdue · ${when}` : when;
}

/* ---------------- Quick picks ---------------- */

const at = (base, dayOffset, h, m = 0) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, h, m).getTime();

/**
 * The one-tap choices, earliest first, each at least 30 minutes away:
 *   Later today      three hours from now, rounded up to the half hour, while that is by 9 PM
 *   This evening     6 PM, until 5 PM
 *   Tomorrow         9 AM
 *   Next Monday      9 AM on the coming Monday (skipped on a Sunday, when it is Tomorrow)
 * A choice that lands on the same minute as an earlier one is left out.
 */
export function quickPicks(nowMs = Date.now()) {
  const now = new Date(nowMs);
  const picks = [];
  const later = new Date(nowMs + 3 * 3600e3);
  later.setSeconds(0, 0);
  const mins = later.getMinutes();
  if (mins % 30) later.setMinutes(mins + (30 - (mins % 30)));
  if (startOfDay(later) === startOfDay(now) && later.getTime() <= at(now, 0, 21)) picks.push({ key: 'later', label: 'Later today', at: later.getTime() });
  const evening = at(now, 0, 18);
  if (evening - nowMs >= 3600e3) picks.push({ key: 'evening', label: 'This evening', at: evening });
  picks.push({ key: 'tomorrow', label: 'Tomorrow', at: at(now, 1, 9) });
  const toMonday = ((8 - now.getDay()) % 7) || 7; // days until the next Monday (a week on a Monday)
  picks.push({ key: 'monday', label: 'Next Monday', at: at(now, toMonday, 9) });
  const seen = new Set();
  return picks.filter((p) => p.at - nowMs >= 30 * 60e3 && !seen.has(p.at) && seen.add(p.at));
}

/** <input type="datetime-local"> value for an epoch ms, in local time ("2026-12-21T09:00"). */
export function toLocalInput(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Parse a datetime-local value as local time. NaN when empty or invalid. */
export function fromLocalInput(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v || '');
  if (!m) return NaN;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
}

/* ---------------- The "Remind me" sheet ---------------- */

/**
 * Set, change, finish or remove a note's reminder.
 * Resolves { action: 'set', at } | { action: 'done' } | { action: 'remove' } | null (cancelled).
 */
export function reminderSheet(note) {
  return new Promise((resolve) => {
    let result = null;
    const now = Date.now();
    const r = validReminder(note.reminder);
    const title = note.title || 'Untitled note';
    const picks = quickPicks(now);
    const defaultAt = r && r.at > now ? r.at : at(new Date(now), 1, 9);
    const state = r ? (r.done ? 'done' : r.at <= now ? 'overdue' : 'upcoming') : '';
    const pickRows = picks.map((p) => `<li><button type="button" class="rem-pick" data-at="${p.at}">
        <span class="rem-pick-label">${esc(p.label)}</span><span class="rem-pick-when">${esc(fmtWhen(p.at, now))}</span></button></li>`).join('');

    const dlg = openSheet((id) => `<form method="dialog" class="sheet rem-sheet" novalidate>
        <div class="rem-head">
          <h2 id="${id}-title" class="sheet-title">${r ? 'Reminder' : 'Remind me'}</h2>
          <p class="rem-note-title">${esc(title)}</p>
        </div>
        ${r ? `<div class="rem-current" data-state="${state}">
            ${icon(r.done ? 'check' : 'bell', { size: 18 })}
            <span class="rem-current-text"><span class="rem-current-when">${esc(fmtWhen(r.at, now))}</span>${state !== 'upcoming' ? `<span class="rem-current-state">${r.done ? 'Done' : 'Overdue'}</span>` : ''}</span>
          </div>
          <div class="rem-actions">
            <button type="button" class="ghost" data-act="change" aria-expanded="false" aria-controls="${id}-change">Change</button>
            ${r.done ? '' : '<button type="button" class="ghost" data-act="done">Mark done</button>'}
            <button type="button" class="ghost rem-remove" data-act="remove">Remove</button>
          </div>` : ''}
        <div id="${id}-change" class="rem-change"${r ? ' hidden' : ''}>
          <ul class="row-group rem-picks" aria-label="Quick picks">${pickRows}</ul>
          <div class="rem-custom">
            <label class="sheet-field" for="${id}-dt"><span>Pick a date and time</span></label>
            <div class="rem-custom-row">
              <input id="${id}-dt" class="text-input" type="datetime-local" value="${toLocalInput(defaultAt)}" min="${toLocalInput(now)}" aria-describedby="${id}-err">
              <button type="button" class="primary" data-act="custom">Set</button>
            </div>
            <p id="${id}-err" class="rem-error" role="alert"></p>
          </div>
        </div>
        <div class="rem-alerts" aria-live="polite"></div>
        <div class="sheet-actions">
          <button type="button" data-cancel class="ghost sheet-cancel">${r ? 'Close' : 'Cancel'}</button>
        </div>
      </form>`, {
      focus: r ? '[data-act="change"]' : '.rem-pick',
      onClose: () => resolve(result),
    });

    const finish = (res) => { result = res; dlg.close('ok'); };
    const err = dlg.querySelector('.rem-error');
    const input = dlg.querySelector('input[type="datetime-local"]');
    dlg.addEventListener('click', (e) => {
      const pick = e.target.closest('.rem-pick');
      if (pick) return finish({ action: 'set', at: Number(pick.dataset.at) });
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'change') {
        const box = dlg.querySelector('.rem-change');
        box.hidden = !box.hidden;
        b.setAttribute('aria-expanded', String(!box.hidden));
        if (!box.hidden) dlg.querySelector('.rem-pick, input')?.focus();
      } else if (act === 'done') finish({ action: 'done' });
      else if (act === 'remove') finish({ action: 'remove' });
      else if (act === 'custom') setCustom();
    });
    function setCustom() {
      const v = fromLocalInput(input.value);
      if (!Number.isFinite(v)) { err.textContent = 'Choose a date and a time.'; input.focus(); return; }
      // The minute it's set in still counts; anything earlier has already passed.
      if (v < Date.now() - 60e3) { err.textContent = 'That time has passed. Choose a later one.'; input.focus(); return; }
      finish({ action: 'set', at: v });
    }
    input.addEventListener('input', () => { err.textContent = ''; });
    // Enter in the date field sets it (and never submits the form with nothing chosen).
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); setCustom(); } });
    dlg.querySelector('form').addEventListener('submit', (e) => e.preventDefault());
    renderAlerts(dlg.querySelector('.rem-alerts'));
  });
}

/**
 * Whether this device will get a notification. Reminders work without it (another device may
 * have alerts on, and an open app shows a toast), so this is a note, not a gate.
 */
async function renderAlerts(box) {
  let st;
  try { st = await pushStatus(); } catch { return; }
  if (!box.isConnected) return;
  if (st.enabled) {
    box.innerHTML = `<p class="rem-alerts-line ok">${icon('check', { size: 16 })}<span>Alerts are on for this device.</span></p>`;
    return;
  }
  const checks = st.checks.filter((c) => !c.ok);
  box.innerHTML = `<div class="rem-alerts-off">
      <p class="rem-alerts-line">${icon('bell', { size: 16 })}<span><b>Alerts are off on this device.</b> While BetterNotes is open it still shows the reminder here.</span></p>
      ${st.ready
        ? '<button type="button" class="ghost small rem-enable">Turn on alerts</button>'
        : `<ul class="check-list small">${st.checks.map((c) => `<li class="${c.ok ? 'ok' : 'no'}">${icon(c.ok ? 'check' : 'close', { size: 16 })}<span>${esc(c.label)}<span class="visually-hidden">${c.ok ? ': done' : ': not yet'}</span></span></li>`).join('')}</ul>
           ${st.isIOS && checks.some((c) => /Home Screen/.test(c.label)) ? '<p class="small muted">Then open BetterNotes from the Home Screen icon. iPhone alerts need iOS 16.4 or later.</p>' : ''}`}
      <p class="rem-alerts-err small" role="alert"></p>
    </div>`;
  box.querySelector('.rem-enable')?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = 'Turning on…';
    try {
      await enablePush();
      box.innerHTML = `<p class="rem-alerts-line ok">${icon('check', { size: 16 })}<span>Alerts are on for this device.</span></p>`;
    } catch (err) {
      b.disabled = false;
      b.textContent = 'Turn on alerts';
      box.querySelector('.rem-alerts-err').textContent = err.message || 'Alerts could not be turned on.';
    }
  });
}

/* ---------------- In-app clock ---------------- */

const SEEN_KEY = 'bn.remSeen';
const ls = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};
const seenKey = (n) => `${n.id}:${n.reminder.at}`;
const MAX_WAIT = 6 * 3600e3; // re-check at least this often (clock changes, sleep)

/**
 * One timer, armed for the next reminder due on this device's clock. When one comes due while the
 * page is visible, onDue(notes) gets every newly due note (each (id, at) once per device, also
 * across reloads and tabs). Hidden pages wait: the check runs again when the page shows.
 * Call arm() whenever notes change.
 */
export function createReminderClock({ notes, onDue }) {
  let timer = 0;
  const seen = () => { try { return JSON.parse(ls.get(SEEN_KEY) || '{}') || {}; } catch { return {}; } };

  function check() {
    clearTimeout(timer);
    timer = 0;
    const now = Date.now();
    const active = notes().filter(isActive);
    if (document.visibilityState === 'visible') {
      const s = seen();
      const due = active.filter((n) => n.reminder.at <= now && !s[seenKey(n)]);
      if (due.length) {
        due.forEach((n) => { s[seenKey(n)] = now; });
        // Forget entries for reminders that are gone or long past, so the list stays small.
        const live = new Set(active.map(seenKey));
        for (const [k, t] of Object.entries(s)) if (!live.has(k) && now - t > 2 * DAY) delete s[k];
        ls.set(SEEN_KEY, JSON.stringify(s));
        const fresh = due.filter((n) => now - n.reminder.at <= GRACE).sort((a, b) => b.reminder.at - a.reminder.at);
        if (fresh.length) onDue(fresh);
      }
    }
    // onDue may have re-armed already (it re-renders); one timer only.
    clearTimeout(timer);
    timer = 0;
    let next = Infinity;
    for (const n of active) if (n.reminder.at > now && n.reminder.at < next) next = n.reminder.at;
    if (Number.isFinite(next)) timer = setTimeout(check, Math.min(next - now + 250, MAX_WAIT));
  }

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
  return { arm: check };
}

/** Close this note's reminder notification, if one is showing (the toast or the note covers it). */
export async function closeReminderNotification(id) {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const list = (await reg?.getNotifications({ tag: `bn-reminder-${id}` })) || [];
    list.forEach((n) => n.close());
  } catch { /* not supported */ }
}
