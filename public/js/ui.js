// Shared UI pieces used by every mode: toast with undo, confirm/prompt sheets, popup menus,
// and the bottom-chrome layout that keeps the timer bar, toast and now-playing strip from
// covering tabs or content.
import { icon } from './icons.js';
import { escapeHTML as esc } from './sanitize.js';

const $ = (s) => document.querySelector(s);

/* ---------------- Toast ---------------- */

let toastTimer = 0;
let toastLeft = 0;
let toastStarted = 0;

/**
 * Show a short message at the bottom of the screen, above the timer bar and tabs.
 *   toast('Saved')
 *   toast('Saved', 4000)                                   // old signature: duration in ms
 *   toast('Moved to trash', { action: 'Undo', onAction })  // visible action button, longer duration
 * @returns {{ close: () => void }}
 */
export function toast(message, opts = {}) {
  if (typeof opts === 'number') opts = { duration: opts };
  const { action = '', onAction = null, duration } = opts;
  const region = $('#toast');
  if (!region) return { close() {} };
  const ms = duration ?? (action ? 6000 : 2600);
  region.innerHTML = `<div class="toast-card${action ? ' has-action' : ''}"><span class="toast-msg">${esc(message)}</span>${action ? `<button type="button" class="toast-action">${esc(action)}</button>` : ''}</div>`;
  const card = region.firstElementChild;
  const close = () => {
    clearTimeout(toastTimer);
    if (region.firstElementChild === card) region.innerHTML = '';
  };
  if (action) {
    card.querySelector('.toast-action').addEventListener('click', () => { close(); onAction?.(); });
    // Don't let the action vanish while someone is reaching for it.
    const pause = () => { clearTimeout(toastTimer); toastLeft = Math.max(1500, toastLeft - (Date.now() - toastStarted)); };
    const resume = () => { clearTimeout(toastTimer); toastStarted = Date.now(); toastTimer = setTimeout(close, toastLeft); };
    card.addEventListener('pointerenter', pause);
    card.addEventListener('pointerleave', resume);
    card.addEventListener('focusin', pause);
    card.addEventListener('focusout', resume);
  }
  clearTimeout(toastTimer);
  toastLeft = ms;
  toastStarted = Date.now();
  toastTimer = setTimeout(close, ms);
  return { close };
}

/** Close whatever toast is showing (e.g. when switching modes, where it no longer applies). */
export function closeToast() {
  clearTimeout(toastTimer);
  const region = $('#toast');
  if (region) region.innerHTML = '';
}

/* ---------------- Confirm and prompt sheets ---------------- */

let sheetSeq = 0;

function openSheetDialog(inner, { focus, onClose }) {
  const prev = document.activeElement;
  const dlg = document.createElement('dialog');
  dlg.className = 'sheet-dialog';
  const id = `sheet${++sheetSeq}`;
  dlg.setAttribute('aria-labelledby', `${id}-title`);
  dlg.innerHTML = inner(id);
  document.body.append(dlg);
  // Esc is handled by <dialog> itself (cancel). Keep it from also closing a sheet underneath.
  dlg.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.stopPropagation(); });
  // A tap on the backdrop cancels. The dialog has no padding, so only the backdrop hits it.
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg || e.target.closest('[data-cancel]')) dlg.close('cancel');
  });
  dlg.addEventListener('close', () => {
    onClose(dlg);
    dlg.remove();
    if (prev && document.contains(prev)) prev.focus?.({ preventScroll: true });
  });
  dlg.showModal();
  dlg.querySelector(focus)?.focus();
  return dlg;
}

/**
 * In-app replacement for confirm(). Esc, Cancel and a backdrop tap resolve false.
 * @param {{title: string, body?: string, confirmLabel?: string, cancelLabel?: string, danger?: boolean}} o
 * @returns {Promise<boolean>}
 */
export function confirmSheet({ title, body = '', confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false } = {}) {
  return new Promise((resolve) => {
    openSheetDialog((id) => `<form method="dialog" class="sheet">
        <h2 id="${id}-title" class="sheet-title">${esc(title)}</h2>
        ${body ? `<p class="sheet-body">${esc(body)}</p>` : ''}
        <div class="sheet-actions">
          <button type="button" data-cancel class="ghost sheet-cancel">${esc(cancelLabel)}</button>
          <button type="submit" value="ok" class="${danger ? 'danger' : 'primary'} sheet-ok">${esc(confirmLabel)}</button>
        </div>
      </form>`, {
      // For something destructive, the safe choice gets focus.
      focus: danger ? '.sheet-cancel' : '.sheet-ok',
      onClose: (dlg) => resolve(dlg.returnValue === 'ok'),
    });
  });
}

/**
 * A sheet with several answers, for when "Cancel" alone would be ambiguous. Each choice is a
 * button; Esc, a backdrop tap and the cancel button resolve null, so dismissing never picks one.
 *   choiceSheet({ title, body, choices: [{ value: 'count', label: 'Count them', primary: true }, …], cancelLabel: 'Keep logging' })
 * @returns {Promise<string|null>}
 */
export function choiceSheet({ title, body = '', choices = [], cancelLabel = 'Cancel' } = {}) {
  return new Promise((resolve) => {
    openSheetDialog((id) => `<form method="dialog" class="sheet">
        <h2 id="${id}-title" class="sheet-title">${esc(title)}</h2>
        ${body ? `<p class="sheet-body">${esc(body)}</p>` : ''}
        <div class="sheet-actions sheet-choices">
          ${choices.map((c) => `<button type="submit" value="${esc(c.value)}" class="${c.danger ? 'danger' : c.primary ? 'primary' : 'ghost'}">${esc(c.label)}</button>`).join('')}
          <button type="button" data-cancel class="sheet-cancel sheet-quiet">${esc(cancelLabel)}</button>
        </div>
      </form>`, {
      focus: '.primary, .sheet-cancel',
      onClose: (dlg) => {
        const v = dlg.returnValue;
        resolve(choices.some((c) => String(c.value) === v) ? v : null);
      },
    });
  });
}

/**
 * In-app replacement for prompt(). Resolves the trimmed text, or null when cancelled or empty.
 * @param {{title: string, label?: string, value?: string, placeholder?: string, confirmLabel?: string, type?: string, inputmode?: string}} o
 * @returns {Promise<string|null>}
 */
export function promptSheet({ title, label = '', value = '', placeholder = '', confirmLabel = 'Save', type = 'text', inputmode = '' } = {}) {
  return new Promise((resolve) => {
    let result = null;
    const dlg = openSheetDialog((id) => `<form method="dialog" class="sheet">
        <h2 id="${id}-title" class="sheet-title">${esc(title)}</h2>
        <label class="sheet-field">${label ? `<span>${esc(label)}</span>` : ''}<input class="text-input" name="v" type="${esc(type)}"${inputmode ? ` inputmode="${esc(inputmode)}"` : ''} value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" ${label ? '' : `aria-label="${esc(title)}"`}></label>
        <div class="sheet-actions">
          <button type="button" data-cancel class="ghost sheet-cancel">Cancel</button>
          <button type="submit" value="ok" class="primary sheet-ok">${esc(confirmLabel)}</button>
        </div>
      </form>`, {
      focus: 'input',
      onClose: (d) => resolve(d.returnValue === 'ok' ? result : null),
    });
    const input = dlg.querySelector('input');
    input.select();
    // Enter in the field submits with the first submit button, which is Save.
    dlg.querySelector('form').addEventListener('submit', () => { result = input.value.trim() || null; });
  });
}

/* ---------------- Popup menu ---------------- */

let openMenuEl = null;

/** Close the open popup menu, if any. */
export function closeMenu(returnFocus = false) {
  if (!openMenuEl) return;
  const { anchor } = openMenuEl;
  openMenuEl.remove();
  openMenuEl = null;
  anchor?.setAttribute('aria-expanded', 'false');
  if (returnFocus) anchor?.focus({ preventScroll: true });
}

/**
 * A small menu next to `anchor`, positioned fixed so scrolling containers can't clip it.
 * Items: { label, icon?, danger?, checked?, disabled?, onSelect } or 'sep'.
 * `note` is an optional line of plain text above the items (facts about the thing the menu acts on).
 * Keyboard: arrows move, Enter/Space choose, Esc or Tab closes and returns focus.
 */
export function popMenu(anchor, items, { label = '', align = 'end', note = '' } = {}) {
  if (openMenuEl?.anchor === anchor) return closeMenu(true);
  closeMenu();
  const m = document.createElement('div');
  m.className = 'pop-menu';
  m.setAttribute('role', 'menu');
  if (label) m.setAttribute('aria-label', label);
  const real = items.filter((it) => it && it !== 'sep');
  m.innerHTML = (note ? `<p class="pop-note">${esc(note)}</p>` : '') + items.map((it) => {
    if (it === 'sep') return '<div class="pop-sep" role="separator"></div>';
    if (!it) return '';
    const i = real.indexOf(it);
    const role = it.checked != null ? 'menuitemradio' : 'menuitem';
    return `<button type="button" role="${role}" data-i="${i}" class="${it.danger ? 'danger-text' : ''}"${it.checked != null ? ` aria-checked="${!!it.checked}"` : ''}${it.disabled ? ' disabled' : ''} tabindex="-1">
      ${it.icon ? icon(it.icon, { size: 18 }) : '<span class="pop-gap"></span>'}<span>${esc(it.label)}</span>${it.checked ? icon('check', { size: 16, cls: 'pop-check' }) : ''}</button>`;
  }).join('');
  m.anchor = anchor;
  document.body.append(m);
  openMenuEl = m;
  anchor.setAttribute('aria-expanded', 'true');

  // Position: below the anchor, flipped above when there's no room, kept on screen.
  const r = anchor.getBoundingClientRect();
  const mw = m.offsetWidth;
  const mh = m.offsetHeight;
  let left = align === 'start' ? r.left : r.right - mw;
  left = Math.max(8, Math.min(left, innerWidth - mw - 8));
  let top = r.bottom + 4;
  if (top + mh > innerHeight - 8 && r.top - mh - 4 > 8) top = r.top - mh - 4;
  m.style.left = `${left}px`;
  m.style.top = `${Math.max(8, top)}px`;

  const buttons = [...m.querySelectorAll('button:not([disabled])')];
  const move = (d) => {
    const i = buttons.indexOf(document.activeElement);
    buttons[(i + d + buttons.length) % buttons.length]?.focus();
  };
  // Keep an editor's selection while choosing from a menu.
  m.addEventListener('mousedown', (e) => e.preventDefault());
  m.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    const it = real[Number(b.dataset.i)];
    closeMenu(false);
    it?.onSelect?.();
  });
  m.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Home') { e.preventDefault(); buttons[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); buttons.at(-1)?.focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    else if (e.key === 'Tab') closeMenu(true);
  });
  // Opened by keyboard (or a tap): move focus into the menu so arrows work at once.
  (m.querySelector('[aria-checked="true"]:not([disabled])') || buttons[0])?.focus({ preventScroll: true });
  return m;
}

document.addEventListener('pointerdown', (e) => {
  if (openMenuEl && !openMenuEl.contains(e.target) && !openMenuEl.anchor.contains(e.target)) closeMenu();
}, true);
window.addEventListener('resize', () => closeMenu());
document.addEventListener('scroll', (e) => { if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu(); }, true);

/* ---------------- Chip rows ---------------- */

/** Phones scroll a row of .chips sideways; fade the edge that has more chips past it. */
export function chipFade(el) {
  if (!el) return;
  const max = el.scrollWidth - el.clientWidth;
  el.classList.toggle('fade-start', el.scrollLeft > 2);
  el.classList.toggle('fade-end', max - el.scrollLeft > 2);
}
document.addEventListener('scroll', (e) => { if (e.target.classList?.contains('chips')) chipFade(e.target); }, true);
window.addEventListener('resize', () => document.querySelectorAll('.chips').forEach(chipFade));

/* ---------------- Bottom chrome ---------------- */
// Everything pinned to the bottom of the screen (workout tabs, book tabs, mini player,
// now-playing strip) is marked with [data-bottom-chrome]. We measure it and publish:
//   --bottom-chrome   px from the bottom of the viewport to the top of that chrome (0 when none)
//   --timer-h         height of the floating timer bar when it's showing, else 0
//   --timer-stack     room the toast and the New-note button leave for the timer bar
//   --overlay-clear   bottom padding scroll areas need so nothing hides behind the timer bar
//   --pane-center     x centre of the active content pane (the timer pill centres on it)
//   --pane-width      width of that pane
//   --strip-h         height of the now-playing strip while it's pinned below the app (Notes)

export function initChrome() {
  const root = document.documentElement;
  const app = $('#app');
  const bar = $('#timerBar');
  const strip = $('#nowStrip');
  let queued = false;

  function placeStrip() {
    // In Workouts the strip sits above the tabs, in the pane's own flow; elsewhere it's pinned below the app.
    const mode = app.dataset.mode;
    const tabs = $('#wkTabs');
    if (mode === 'workouts' && tabs && strip.parentElement !== tabs.parentElement) tabs.before(strip);
    else if (mode !== 'workouts' && strip.parentElement !== document.body) app.after(strip);
    strip.classList.toggle('np-pinned', strip.parentElement === document.body);
  }

  // In Books the timer is a slim row docked in the pane's own flow, just above the mini player
  // and tabs: it shrinks the page instead of floating over the player's controls, and it takes
  // less height than a floating pill plus its gap. Everywhere else it floats as a pill.
  function placeTimer() {
    const pane = $('#booksPane');
    const mini = $('#bkMini');
    const dock = app.dataset.mode === 'books' && pane && mini;
    if (dock && bar.parentElement !== pane) mini.before(bar);
    else if (!dock && bar.parentElement !== document.body) document.body.append(bar);
    if (bar.classList.contains('docked') !== !!dock) bar.classList.toggle('docked', !!dock);
  }

  function activePane() {
    const mode = app.dataset.mode;
    if (mode === 'workouts') return $('#workoutPane');
    if (mode === 'books') return $('#booksPane');
    const ed = $('#editorPane');
    return ed.getClientRects().length ? ed : $('#listPane');
  }

  function measure() {
    queued = false;
    placeStrip();
    placeTimer();
    const set = (k, v) => { if (root.style.getPropertyValue(k) !== v) root.style.setProperty(k, v); };
    const stripPinned = strip.classList.contains('np-pinned') && !strip.hidden;
    set('--strip-h', stripPinned ? `${strip.offsetHeight}px` : '0px');
    const vh = innerHeight;
    let top = vh;
    const docked = bar.classList.contains('docked');
    document.querySelectorAll(docked ? '[data-bottom-chrome], #timerBar' : '[data-bottom-chrome]').forEach((el) => {
      if (el.hidden || !el.getClientRects().length) return;
      const r = el.getBoundingClientRect();
      if (r.height && r.bottom > vh / 2) top = Math.min(top, r.top);
    });
    set('--bottom-chrome', `${Math.max(0, Math.round(vh - top))}px`);
    // A docked timer is part of the bottom chrome above; only a floating one needs room of its own.
    const th = !docked && !bar.hidden && bar.getClientRects().length ? bar.offsetHeight : 0;
    set('--timer-h', `${th}px`);
    // Docked in Books: the player's cover gives up that height so its controls still fit.
    set('--timer-dock', docked && !bar.hidden && bar.getClientRects().length ? `${bar.offsetHeight}px` : '0px');
    set('--timer-stack', th ? `${th + 10}px` : '0px');
    set('--overlay-clear', th ? `${th + 24}px` : '0px');
    const pane = activePane();
    const pr = pane?.getBoundingClientRect();
    if (pr && pr.width) {
      set('--pane-center', `${Math.round(pr.left + pr.width / 2)}px`);
      set('--pane-width', `${Math.round(pr.width)}px`);
    } else {
      set('--pane-center', '50vw');
      set('--pane-width', '100vw');
    }
  }
  const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(measure); } };

  const ro = new ResizeObserver(schedule);
  const watch = () => {
    ro.disconnect();
    document.querySelectorAll('[data-bottom-chrome], #timerBar, #editorPane, #listPane, #workoutPane, #booksPane').forEach((el) => ro.observe(el));
  };
  watch();
  const mo = new MutationObserver(schedule);
  mo.observe(app, { attributes: true, attributeFilter: ['data-mode', 'data-pane'] });
  document.querySelectorAll('[data-bottom-chrome], #timerBar').forEach((el) => mo.observe(el, { attributes: true, attributeFilter: ['hidden', 'class'] }));
  addEventListener('resize', schedule);
  measure();
  // now(): place and measure at once, e.g. inside a mode switch before its "after" snapshot.
  return { update: schedule, now: measure };
}
