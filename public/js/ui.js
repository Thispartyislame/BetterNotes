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
 *   toast('Reminder: Gym', { actions: [{ label: 'Open', onAction }, { label: 'Done', onAction }] })
 * @returns {{ close: () => void }}
 */
export function toast(message, opts = {}) {
  if (typeof opts === 'number') opts = { duration: opts };
  const { action = '', onAction = null, duration } = opts;
  // Several actions (e.g. a reminder's Open and Done): actions: [{ label, onAction }].
  const actions = action ? [{ label: action, onAction }] : (opts.actions || []).filter((a) => a?.label);
  const region = $('#toast');
  if (!region) return { close() {} };
  const ms = duration ?? (actions.length ? 6000 : 2600);
  region.innerHTML = `<div class="toast-card${actions.length ? ' has-action' : ''}"><span class="toast-msg">${esc(message)}</span>${actions.map((a, i) => `<button type="button" class="toast-action" data-i="${i}">${esc(a.label)}</button>`).join('')}</div>`;
  const card = region.firstElementChild;
  const close = () => {
    clearTimeout(toastTimer);
    if (region.firstElementChild === card) region.innerHTML = '';
  };
  if (actions.length) {
    card.querySelectorAll('.toast-action').forEach((b) => b.addEventListener('click', () => { close(); actions[Number(b.dataset.i)].onAction?.(); }));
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

/**
 * Open a sheet (a modal <dialog>) built by inner(id); the sheet's title should carry id + '-title'.
 * Esc, a backdrop tap or a [data-cancel] button close it with returnValue 'cancel'. Focus goes to
 * `focus` and returns to what had it when the sheet closes. Used by the sheets below and by
 * feature sheets (e.g. js/reminders.js).
 */
export function openSheet(inner, opts) { return openSheetDialog(inner, opts); }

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
// The section pages slide (js/pages.js); the timer pill and the now-playing strip don't. They are
// fixed to the screen and sit above whatever bottom chrome the current page has. Each page marks
// its own tab bar with [data-bottom-chrome] and keeps an empty .np-slot where the strip goes: the
// slot holds the strip's room in the page's flow, and the strip is lifted to sit over it.
// We measure the current page and publish:
//   --bottom-chrome   px from the bottom of the viewport to the top of that chrome (0 when none)
//   --timer-h         height of the floating timer bar when it's showing, else 0
//   --timer-stack     room the toast and the New-note button leave for the timer bar
//   --overlay-clear   bottom padding scroll areas need so nothing hides behind the timer bar
//   --timer-dock      height of the timer while it's docked in Books (the player's cover gives way)
//   --pane-center     x centre of the active content pane (the timer pill centres on it)
//   --pane-width      width of that pane
//   --np-h            height of the now-playing strip while it shows (each page's .np-slot)
//   --np-lift         how far the strip sits above the bottom of the screen (the page's tab bar)
//   --pages-left      left edge of the sliding pages (the strip spans them, not the sidebar)

export function initChrome() {
  const root = document.documentElement;
  const app = $('#app');
  const bar = $('#timerBar');
  const strip = $('#nowStrip');
  const viewport = $('#pages');
  let queued = false;
  let sa = null;
  const pageOf = (mode) => document.querySelector(`.page[data-page="${mode || 'notes'}"]`);
  const set = (k, v) => { if (root.style.getPropertyValue(k) !== v) root.style.setProperty(k, v); };
  const shown = (el) => el && !el.hidden && el.getClientRects().length > 0;

  /** env(safe-area-inset-bottom) in px: the floating timer never sits lower than that. */
  function safeBottom() {
    if (sa == null) {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;bottom:0;height:env(safe-area-inset-bottom,0px);visibility:hidden;pointer-events:none';
      document.body.append(probe);
      sa = probe.offsetHeight;
      probe.remove();
    }
    return sa;
  }

  // In Books the timer is a slim row docked in the page's own flow, just above the strip and
  // tabs: it shrinks the page instead of floating over the player's controls, and it takes less
  // height than a floating pill plus its gap. Everywhere else it floats as a pill.
  function placeTimer() {
    const pane = $('#booksPane');
    const slot = pane?.querySelector('.np-slot');
    const dock = app.dataset.mode === 'books' && pane && slot;
    if (dock && bar.nextElementSibling !== slot) slot.before(bar);
    else if (!dock && bar.parentElement !== document.body) document.body.append(bar);
    if (bar.classList.contains('docked') !== !!dock) {
      bar.classList.toggle('docked', !!dock);
      bar.style.transform = '';
    }
  }

  /**
   * Where the bottom chrome sits on a page (the current one, or one a finger is dragging in):
   * lift = the strip's distance above the screen bottom; bottom = height of strip + tabs (+ dock).
   */
  function geometry(mode) {
    const page = pageOf(mode);
    const vh = innerHeight;
    const sh = strip.hidden ? 0 : strip.offsetHeight;
    let lift = 0;
    let top = vh;
    if (sh) {
      const slot = page?.querySelector('.np-slot');
      const r = slot?.getBoundingClientRect();
      if (r && r.height) lift = Math.max(0, Math.round(vh - r.top - sh));
      top = vh - lift - sh;
    }
    page?.querySelectorAll('[data-bottom-chrome], #timerBar.docked').forEach((el) => {
      if (!shown(el)) return;
      const r = el.getBoundingClientRect();
      if (r.height && r.bottom > vh / 2) top = Math.min(top, r.top);
    });
    return { lift, bottom: Math.max(0, Math.round(vh - top)) };
  }

  /** The pane the timer pill centres on, where it will be once the track has landed. */
  function paneBox() {
    const mode = app.dataset.mode;
    const page = pageOf(mode);
    let pane = mode === 'workouts' ? $('#workoutPane') : mode === 'books' ? $('#booksPane') : null;
    if (!pane) {
      const ed = $('#editorPane');
      pane = ed.getClientRects().length ? ed : $('#listPane');
    }
    const pr = pane?.getBoundingClientRect();
    const gr = page?.getBoundingClientRect();
    const vr = viewport.getBoundingClientRect();
    if (!pr || !pr.width || !gr) return null;
    return { left: vr.left + (pr.left - gr.left), width: pr.width };
  }

  function measure() {
    queued = false;
    placeTimer();
    const vr = viewport.getBoundingClientRect();
    set('--pages-left', `${Math.round(vr.left)}px`);
    const sh = strip.hidden ? 0 : strip.offsetHeight;
    set('--np-h', `${sh}px`);
    app.classList.toggle('has-np', !!sh);
    const g = geometry(app.dataset.mode);
    set('--np-lift', `${g.lift}px`);
    set('--bottom-chrome', `${g.bottom}px`);
    const docked = bar.classList.contains('docked');
    // A docked timer is part of the bottom chrome above; only a floating one needs room of its own.
    const th = !docked && shown(bar) ? bar.offsetHeight : 0;
    set('--timer-h', `${th}px`);
    // Docked in Books: the player's cover gives up that height so its controls still fit.
    set('--timer-dock', docked && shown(bar) ? `${bar.offsetHeight}px` : '0px');
    set('--timer-stack', th ? `${th + 10}px` : '0px');
    set('--overlay-clear', th ? `${th + 24}px` : '0px');
    const box = paneBox();
    set('--pane-center', box ? `${Math.round(box.left + box.width / 2)}px` : '50vw');
    set('--pane-width', box ? `${Math.round(box.width)}px` : '100vw');
  }
  const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(measure); } };

  /* While a finger drags the pages, the strip and the timer pill ease between where they sit on
     the page that's leaving and where they will sit on the one coming in. */
  let drag = null;
  function dragTo(fromMode, toMode, frac) {
    if (!drag || drag.from !== fromMode || drag.to !== toMode) {
      drag = { from: fromMode, to: toMode, a: geometry(fromMode), b: geometry(toMode) };
    }
    const { a, b } = drag;
    const f = Math.max(0, Math.min(1, frac));
    if (!strip.hidden) strip.style.transform = `translate3d(0, ${-(a.lift + (b.lift - a.lift) * f)}px, 0)`;
    if (!bar.hidden && !bar.classList.contains('docked')) {
      const s = safeBottom();
      const dy = (Math.max(b.bottom, s) - Math.max(a.bottom, s)) * f;
      bar.style.transform = `translate(-50%, ${-dy}px)`;
    }
  }

  /** Before a switch: where the strip and the timer are on screen right now. */
  function snapshot() {
    return {
      strip: shown(strip) ? strip.getBoundingClientRect() : null,
      bar: shown(bar) && !bar.classList.contains('docked') ? bar.getBoundingClientRect() : null,
    };
  }

  /**
   * After a switch (or a swipe that went back): measure the new page, then let the strip and the
   * timer glide from where they were to where they now belong, in step with the pages (FLIP).
   */
  function settle(before, timing) {
    drag = null;
    for (const el of [strip, bar]) {
      el.getAnimations?.().forEach((a) => a.cancel());
      el.style.transform = '';
    }
    measure();
    if (!before || !timing?.duration) return;
    const glide = (el, from) => {
      if (!from || !shown(el) || (el === bar && bar.classList.contains('docked'))) return;
      const to = el.getBoundingClientRect();
      const dy = from.top - to.top;
      const dx = el === bar ? from.left + from.width / 2 - (to.left + to.width / 2) : 0;
      if (Math.abs(dy) < 1 && Math.abs(dx) < 1) return;
      const base = getComputedStyle(el).transform;
      const end = base === 'none' ? 'translate(0, 0)' : base;
      el.animate([{ transform: `translate(${dx}px, ${dy}px) ${base === 'none' ? '' : base}`.trim() }, { transform: end }], { duration: timing.duration, easing: timing.easing });
    };
    glide(strip, before.strip);
    glide(bar, before.bar);
  }

  const ro = new ResizeObserver(schedule);
  document.querySelectorAll('[data-bottom-chrome], #timerBar, #nowStrip, #editorPane, #listPane, #workoutPane, #booksPane, #pages').forEach((el) => ro.observe(el));
  const mo = new MutationObserver(schedule);
  mo.observe(app, { attributes: true, attributeFilter: ['data-mode', 'data-pane', 'data-npane'] });
  document.querySelectorAll('[data-bottom-chrome], #timerBar, #nowStrip').forEach((el) => mo.observe(el, { attributes: true, attributeFilter: ['hidden', 'class'] }));
  addEventListener('resize', () => { sa = null; schedule(); });
  measure();
  // now(): place and measure at once. snapshot()/settle(): glide the strip and timer through a
  // section switch. dragTo(): follow a finger dragging the pages.
  return { update: schedule, now: measure, snapshot, settle, dragTo };
}
