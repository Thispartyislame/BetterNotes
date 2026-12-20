/*
 * Notes, Workouts and Books sit side by side in one track (#track) inside a clipped viewport
 * (#pages). Changing section moves the track with a CSS transform; a finger on a touch screen can
 * drag it sideways. Everything outside the track (the switcher at the top, the sidebar, the timer,
 * the now-playing strip, toasts and sheets) stays where it is.
 *
 *   go(i, opts)     show page i; animates when opts.animate (tap, swipe, hash change), else instant
 *   index()         the page that is showing, or about to once the track lands
 *
 * Callbacks (all optional except onSwipe):
 *   canStart(target, x)  may a swipe start on this element?
 *   onPeek(i)            a drag is about to show page i: make sure it is drawn and at the top
 *   onFrame(pos)         the track sits at fractional page pos (e.g. 0.4) during a drag
 *   onSwipe(i, timing)   the finger let go past the threshold: switch to page i (calls go)
 *   onCancel(timing)     the finger let go short of it: the track goes back
 *   onSettle(i)          the track has landed on page i
 *
 * Inactive pages are inert (no focus, hidden from screen readers) and, once the track has landed,
 * .asleep (content-visibility: hidden, so the browser skips their layout and paint).
 */

const EDGE = 16;        // px from either screen edge left alone for iOS back/forward gestures
const SLOP = 10;        // px a finger moves before the gesture picks an axis
const SNAP = 0.3;       // share of the page width past which a release switches page
const FLICK = 0.45;     // px/ms: a quicker flick switches page even when short
const DUR = 280;        // ms, tap switch
const EASE = 'cubic-bezier(.16, 1, .3, 1)';
const RELEASE_EASE = 'cubic-bezier(.22, .8, .3, 1)';

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function initPages({ viewport, track, start = 0, canStart = () => true, onPeek, onFrame, onSwipe, onCancel, onSettle }) {
  const pages = [...track.children];
  const last = pages.length - 1;
  let cur = start;
  let token = 0;
  let settleTimer = 0;
  let g = null;      // the touch being tracked
  let frame = 0;

  const width = () => viewport.clientWidth || innerWidth;
  const wake = (p) => p.classList.remove('asleep');
  function setInert(active) {
    pages.forEach((p, k) => {
      const off = k !== active;
      if (p.inert !== off) p.inert = off;
      if (off) p.setAttribute('aria-hidden', 'true'); else p.removeAttribute('aria-hidden');
    });
  }

  /** Where the track is right now, in px (mid-animation too). */
  function currentX() {
    const t = getComputedStyle(track).transform;
    if (!t || t === 'none') return 0;
    return new DOMMatrixReadOnly(t).m41;
  }

  function settle(t, i) {
    if (t !== token) return;
    clearTimeout(settleTimer);
    track.style.transition = '';
    track.style.willChange = '';
    pages.forEach((p, k) => p.classList.toggle('asleep', k !== i));
    onSettle?.(i);
  }

  function go(i, { animate = false, swipe = false, duration, easing } = {}) {
    i = Math.max(0, Math.min(last, i));
    const from = cur;
    cur = i;
    const t = ++token;
    clearTimeout(settleTimer);
    wake(pages[i]);
    setInert(i);
    let dur = 0;
    if (animate) {
      if (reduced()) dur = swipe ? 120 : 0;
      else dur = duration || (Math.abs(i - from) > 1 ? DUR + 60 : DUR);
    }
    const ease = dur && swipe ? easing || RELEASE_EASE : EASE;
    if (dur) {
      // Pages between the two (Notes to Books passes Workouts) show on the way.
      for (let k = Math.min(from, i); k <= Math.max(from, i); k++) wake(pages[k]);
      track.style.willChange = 'transform';
      track.style.transition = `transform ${dur}ms ${ease}`;
    } else track.style.transition = 'none';
    track.style.transform = `translate3d(${-i * 100}%, 0, 0)`;
    if (dur) {
      settleTimer = setTimeout(() => settle(t, i), dur + 80);
    } else {
      // Reduced motion: the page that arrives fades in briefly instead of sliding.
      if (animate && from !== i) pages[i].animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: 'ease-out' });
      settle(t, i);
    }
    return dur ? { duration: dur, easing: ease } : null;
  }

  track.addEventListener('transitionend', (e) => {
    if (e.target === track && e.propertyName === 'transform') settle(token, cur);
  });

  // A focused control in another page could scroll the clipped viewport sideways: undo that.
  viewport.addEventListener('scroll', () => { if (viewport.scrollLeft) viewport.scrollLeft = 0; });

  /* ---------- finger swipe (touch only; a mouse never drags pages) ---------- */

  const rubber = (x, w) => {
    // Past the first or last page the track gives a little and resists, like iOS.
    const d = w * 0.5;
    return Math.sign(x) * (1 - 1 / ((Math.abs(x) * 0.55) / d + 1)) * d;
  };

  function offset(s) {
    const w = width();
    let dx = s.dx;
    if ((cur === 0 && dx > 0) || (cur === last && dx < 0)) dx = rubber(dx, w);
    return Math.max(-w, Math.min(w, dx));
  }

  function paint() {
    frame = 0;
    if (!g?.locked) return;
    const w = width();
    const x = g.base + offset(g);
    track.style.transform = `translate3d(${x}px, 0, 0)`;
    onFrame?.(-x / w);
  }

  function begin(dx) {
    const w = width();
    // Caught mid-animation: carry on from where the track is.
    const x = currentX();
    token++;
    clearTimeout(settleTimer);
    track.style.transition = 'none';
    track.style.willChange = 'transform';
    g.base = Math.abs(x + cur * w) > 1 ? x : -cur * w;
    g.locked = true;
    document.documentElement.classList.add('pages-dragging');
    const next = cur + (dx < 0 ? 1 : -1);
    for (const k of [next, cur + (dx < 0 ? -1 : 1)]) {
      if (k >= 0 && k <= last && pages[k].classList.contains('asleep')) { wake(pages[k]); onPeek?.(k); }
    }
  }

  function end(cancelled) {
    const s = g;
    g = null;
    cancelAnimationFrame(frame);
    frame = 0;
    if (!s?.locked) return;
    document.documentElement.classList.remove('pages-dragging');
    const w = width();
    const dx = cancelled ? 0 : s.dx;
    // Velocity over the last ~100ms of movement.
    const now = s.samples[s.samples.length - 1];
    const then = s.samples.find((p) => now.t - p.t <= 100) || s.samples[0];
    const v = now && then && now.t > then.t ? (now.x - then.x) / (now.t - then.t) : 0;
    const dir = dx < 0 ? 1 : -1;
    let target = cur;
    const far = Math.abs(dx) > SNAP * w;
    const flick = Math.abs(v) > FLICK && Math.sign(v) === Math.sign(dx) && Math.abs(dx) > 16;
    if (!cancelled && (far || flick) && cur + dir >= 0 && cur + dir <= last) target = cur + dir;
    const x = s.base + offset(s);
    const rem = Math.abs(-target * w - x);
    const speed = Math.max(Math.abs(v), 0.9);
    const timing = { duration: Math.round(Math.max(160, Math.min(320, rem / speed))), easing: RELEASE_EASE };
    if (target !== cur) {
      // A tap that lands right after a swipe would hit whatever slid under the finger.
      swallowClick();
      onSwipe(target, timing);
    } else {
      const t = go(cur, { animate: true, swipe: true, ...timing });
      onCancel?.(t);
    }
  }

  function swallowClick() {
    const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
    addEventListener('click', stop, { capture: true, once: true });
    setTimeout(() => removeEventListener('click', stop, { capture: true }), 400);
  }

  viewport.addEventListener('touchstart', (e) => {
    if (g?.locked) return end(true);
    g = null;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX < EDGE || t.clientX > innerWidth - EDGE) return;
    if (!canStart(e.target)) return;
    g = { id: t.identifier, x0: t.clientX, y0: t.clientY, dx: 0, locked: false, samples: [] };
  }, { passive: true });

  viewport.addEventListener('touchmove', (e) => {
    if (!g) return;
    if (e.touches.length !== 1) return end(true);
    const t = [...e.changedTouches].find((x) => x.identifier === g.id);
    if (!t) return;
    const dx = t.clientX - g.x0;
    const dy = t.clientY - g.y0;
    if (!g.locked) {
      if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
      // Vertical (or diagonal-but-mostly-vertical) is a scroll: leave it to the browser.
      if (Math.abs(dy) >= Math.abs(dx)) { g = null; return; }
      begin(dx);
      // Follow the finger 1:1 from here, less the few px it took to tell the axis (no jump).
      g.x0 += Math.sign(dx) * SLOP;
    }
    g.dx = t.clientX - g.x0;
    g.samples.push({ t: e.timeStamp, x: t.clientX });
    if (g.samples.length > 12) g.samples.shift();
    if (!frame) frame = requestAnimationFrame(paint);
  }, { passive: true });

  viewport.addEventListener('touchend', (e) => { if (g && ![...e.touches].some((x) => x.identifier === g.id)) end(false); }, { passive: true });
  viewport.addEventListener('touchcancel', () => { if (g) end(true); }, { passive: true });

  go(start);

  return {
    go,
    index: () => cur,
    dragging: () => !!g?.locked,
  };
}
