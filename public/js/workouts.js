// Workouts: log sets, routines, history, exercise library and the set/rest timer.
import { db, unsaved } from './db.js';
import { escapeHTML as esc } from './sanitize.js';
import { CATEGORIES, EXERCISES, BUILTIN_ROUTINES } from './exercises.js';
import { timer, fmtClock } from './timer.js';
import { pushStatus, enablePush, disablePush, schedulePush } from './push.js';
import { icon } from './icons.js';
import { confirmSheet, choiceSheet, popMenu, chipFade } from './ui.js';
import { createRecords, LABELS, fmtValue, fmtSetValues, fmtNum, fmtSecs, fmtDuration, bestSet, sessionPRs, HINT_DEC } from './records.js';
import { lineChart } from './chart.js';

const $ = (s) => document.querySelector(s);
const REST_OPTIONS = [0, 30, 45, 60, 75, 90, 120, 150, 180, 240, 300];
const VIEWS = ['workout', 'timer', 'history', 'routines', 'exercises'];

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const hasIds = (...lists) => lists.every((l) => Array.isArray(l) && l.every((x) => isObj(x) && 'id' in x));

/**
 * Three-way merge of a record changed here (`local`) and by a sync (`remote`) since `base`.
 * Field by field: whichever side changed a field wins; lists of objects with ids (entries,
 * sets) merge item by item. A field changed on both sides keeps the local value and sets
 * `conflict`. `updatedAt` is left to the caller.
 */
export function merge3(base, local, remote) {
  let conflict = false;
  const go = (b, l, r) => {
    if (same(l, r)) return l;
    if (same(l, b)) return r;
    if (same(r, b)) return l;
    if (hasIds(l, r, b ?? [])) {
      const bm = new Map((b ?? []).map((x) => [x.id, x]));
      const lm = new Map(l.map((x) => [x.id, x]));
      const rm = new Map(r.map((x) => [x.id, x]));
      const out = [];
      for (const x of l) {
        if (rm.has(x.id)) out.push(go(bm.get(x.id), x, rm.get(x.id)));
        else if (!bm.has(x.id)) out.push(x); // added here
        else if (!same(x, bm.get(x.id))) { conflict = true; out.push(x); } // deleted there, changed here: keep
      }
      for (const x of r) {
        if (lm.has(x.id)) continue;
        if (!bm.has(x.id)) out.push(x); // added there
        else if (!same(x, bm.get(x.id))) { conflict = true; out.push(x); } // deleted here, changed there: keep
      }
      return out;
    }
    if (isObj(l) && isObj(r)) {
      const bb = isObj(b) ? b : {};
      const out = {};
      for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
        if (k === 'updatedAt') continue;
        const v = go(bb[k], l[k], r[k]);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    conflict = true;
    return l;
  };
  return { value: go(base, local, remote), conflict };
}

export function initWorkouts(ctx) {
  const { toast, uid, settings, isVisible } = ctx;
  const pane = $('#workoutPane');
  const content = $('#wkContent');
  const modal = $('#wkModal');
  const modalCard = $('#wkModalCard');

  const ws = {
    workouts: [],
    routines: [],
    custom: [],
    view: 'workout',
    detailId: null,
    draft: null, // routine being edited
    lib: { q: '', cat: 'all' },
    picker: null, // { target: 'workout'|'routine', q, cat, added:Set }
    tmode: 'rest',
  };
  const saveTimers = new Map();
  // The active workout as last stored (loaded, saved or synced): what a sync merges against when
  // it arrives while an edit here is still waiting to be saved.
  let activeBase = null; // { id, json }
  let exMap = new Map();
  // Personal records, computed from finished workouts on demand and cached in memory. Anything
  // that changes a finished workout (finish, reopen, delete, a sync) calls records.invalidate().
  const records = createRecords({ getWorkouts: () => ws.workouts, typeOf: (id) => exById(id).type, unit: () => unit() });
  // One "New record" toast per exercise per workout: `${workoutId}|${exerciseId}`.
  const prToasted = new Set();
  // Progress chart range in the exercise sheet: '3m' | '1y' | 'all' (null: pick from the data).
  let progRange = null;
  let progFor = null; // the exercise whose sheet progRange belongs to

  /* ---------- helpers ---------- */
  const unit = () => settings().units;
  const distUnit = () => (unit() === 'kg' ? 'km' : 'mi');
  const allExercises = () => [...EXERCISES, ...ws.custom];
  const exById = (id) => exMap.get(id) || { id, name: 'Unknown exercise', type: 'strength', muscles: [], equipment: '', category: 'machine' };
  const catName = (id) => CATEGORIES.find((c) => c.id === id)?.name || 'Custom';
  const active = () => ws.workouts.find((w) => !w.endedAt);
  const routines = () => [...ws.routines.sort((a, b) => a.name.localeCompare(b.name)), ...BUILTIN_ROUTINES];
  const num = (v) => (v === '' || v == null || isNaN(+v) ? null : +v);
  const fmtDate = (ts, opts = { weekday: 'short', month: 'short', day: 'numeric' }) => new Date(ts).toLocaleDateString([], opts);
  const fmtDur = (ms) => fmtDuration(ms / 1000);

  // ±15 s on the timer screen and the timer bar: written out with the unit, so they can't be read as
  // the audiobook player's skip buttons.
  const ADJ_LESS = '<span class="adj-txt" aria-hidden="true">−15<small>s</small></span>';
  const ADJ_MORE = '<span class="adj-txt" aria-hidden="true">+15<small>s</small></span>';

  /** A name with an icon after it that never wraps onto a line of its own: it stays with the last word. */
  const nameWithIcon = (name, ico) => {
    const cut = name.trimEnd().lastIndexOf(' ');
    return `${esc(name.slice(0, cut + 1))}<span class="keep-with-icon">${esc(name.slice(cut + 1))}${ico}</span>`;
  };

  /** Switch view from inside the module, keeping the URL hash and the remembered view in step. */
  function setView(view) {
    ws.view = view;
    ls.set('bn.wview', view);
    if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  }

  function rebuildMap() {
    exMap = new Map(allExercises().map((e) => [e.id, e]));
  }

  const latestRec = (id) => ws.workouts.find((w) => w.id === id) || ws.routines.find((r) => r.id === id);
  function store(id, fallbackStore, fallback, leaving = false) {
    // A sync may have merged the record into a new object meanwhile: save that one.
    const rec = latestRec(id) || fallback;
    if (!rec) return;
    if (rec === active()) activeBase = { id, json: JSON.stringify(rec) };
    const name = ws.workouts.includes(rec) ? 'workouts' : ws.routines.includes(rec) ? 'routines' : fallbackStore;
    if (leaving) unsaved.put(id, { store: name, record: rec }); // the page may close before the write is done
    db.save(name, rec)
      .then(() => { if (leaving) unsaved.drop(id); })
      .catch((err) => { console.error(err); toast('Could not save. Your browser storage may be full.', 5000); });
  }
  function save(storeName, rec, delay = 400) {
    rec.updatedAt = Date.now();
    clearTimeout(saveTimers.get(rec.id));
    saveTimers.set(rec.id, setTimeout(() => { saveTimers.delete(rec.id); store(rec.id, storeName, rec); }, delay));
  }
  function flushSaves() {
    for (const [id, t] of saveTimers) {
      clearTimeout(t);
      store(id, 'workouts', undefined, true);
    }
    saveTimers.clear();
  }
  window.addEventListener('pagehide', flushSaves);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flushSaves());

  function fmtSet(s, type) {
    if (type === 'strength') return num(s.weight) == null ? `${num(s.reps) ?? 0} reps` : `${num(s.weight)} ${unit()} × ${num(s.reps) ?? 0}`;
    if (type === 'bodyweight') return `${num(s.reps) ?? 0} reps`;
    if (type === 'timed') return `${num(s.secs) ?? 0}s`;
    return [num(s.mins) != null && `${s.mins} min`, num(s.distance) != null && `${s.distance} ${distUnit()}`, num(s.level) != null && `L${s.level}`].filter(Boolean).join(' · ') || '—';
  }

  // A workout keeps the unit it was started in (`unit`), and its stored numbers are never converted:
  // they are shown in the current unit. A set whose weight or distance was typed after Settings
  // changed notes its own `unit`. So switching back and forth, or another device with the other
  // setting, can't change what was lifted.

  /** A workout's set with its numbers in the current unit (Settings may have changed since). */
  function inUnit(s, w) {
    const f = records.unitFactors(w, s);
    if (f.w === 1) return s;
    const conv = (v, k, dec) => (num(v) == null ? v : String(Math.round(num(v) * k * 10 ** dec) / 10 ** dec));
    return { ...s, ...('weight' in s ? { weight: conv(s.weight, f.w, HINT_DEC.w) } : {}), ...('distance' in s ? { distance: conv(s.distance, f.d, HINT_DEC.d) } : {}) };
  }

  /** Put values on the active workout's set, in the current unit (typed, or a suggestion). */
  function putValues(s, w, vals) {
    Object.assign(s, vals);
    if (!('weight' in vals || 'distance' in vals)) return;
    if (unit() === (w.unit || unit())) delete s.unit;
    else s.unit = unit();
  }

  /** Settings changed the unit: note the old one in an active workout from before workouts had one, and redo the rest timer's "next set" line. */
  let shownUnit = null;
  let restNext = null; // id of the set that line is about
  function noteUnit() {
    if (shownUnit === unit()) return;
    const w = active();
    if (w && !w.unit && shownUnit) { w.unit = shownUnit; save('workouts', w); }
    shownUnit = unit();
    const e = timer.state.rest && w?.entries.find((x) => x.sets.some((s) => s.id === restNext));
    if (e) { timer.state.note = describeSet(e, e.sets.findIndex((s) => s.id === restNext)); timer.adjust(0); } // 0 s: save it, and send it with the alert
  }

  function lastPerformance(exId, excludeId) {
    const done = ws.workouts.filter((w) => w.endedAt && w.id !== excludeId).sort((a, b) => b.startedAt - a.startedAt);
    for (const w of done) {
      const e = w.entries.find((x) => x.exerciseId === exId && x.sets.some((s) => s.done));
      if (e) return { date: w.startedAt, sets: e.sets.filter((s) => s.done).map((s) => inUnit(s, w)) };
    }
    return null;
  }

  const volume = (w) =>
    w.entries.reduce((sum, e) => sum + (exById(e.exerciseId).type === 'strength' ? e.sets.filter((s) => s.done).reduce((a, s) => a + (num(s.weight) || 0) * (num(s.reps) || 0) * records.unitFactors(w, s).w, 0) : 0), 0);
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
  const ls = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* ignore */ } },
  };
  // "Rest 1:30" / "Rest off". On a phone the chip sits in the exercise's header row and drops the
  // word "Rest" (the timer icon and its label say it).
  const restText = (secs) => `<span class="rest-word">Rest </span>${secs ? fmtClock(secs * 1000) : '<span class="rest-off">off</span>'}`;
  const doneSets = (w) => w.entries.reduce((a, e) => a + e.sets.filter((s) => s.done).length, 0);

  /* ---------- personal records ---------- */
  /** New records in workout `w`, by the set that holds them (workout-level ones by `w:<exerciseId>`). */
  function prMap(list) {
    const m = new Map();
    for (const p of list) {
      const key = p.setId || `w:${p.exId}`;
      if (!m.has(key)) m.set(key, []);
      m.get(key).push(p);
    }
    return m;
  }
  const prText = (p) => `${LABELS[p.kind]} ${fmtValue(p.kind, p.v, unit())}`;
  const prBadge = (list, size = 12) => {
    const label = `New record: ${list.map(prText).join(', ')}`;
    return `<span class="pr-badge" role="img" aria-label="${esc(label)}" title="${esc(label)}">${icon('trophy', { size })}<span aria-hidden="true">PR</span></span>`;
  };

  /** Put the PR badges on the active workout's rows for one exercise, without re-rendering. */
  function paintPRs(w, exId, list = records.prsIn(w, exId)) {
    const m = prMap(list);
    for (const e of w.entries) {
      if (e.exerciseId !== exId) continue;
      for (const s of e.sets) {
        const row = content.querySelector(`[data-set="${s.id}"]`);
        if (!row) continue;
        const old = row.querySelector('.pr-badge');
        const hold = m.get(s.id);
        if (!hold) { old?.remove(); continue; }
        const html = prBadge(hold);
        if (old) { if (old.getAttribute('aria-label') !== `New record: ${hold.map(prText).join(', ')}`) old.outerHTML = html; } else row.insertAdjacentHTML('afterbegin', html);
      }
    }
  }

  /**
   * After a set is ticked or unticked: move the badges, and if ticking it set a record, say so
   * once per exercise per workout, naming the strongest kind (Est. 1RM before heaviest, etc.).
   */
  function afterTick(w, entry, set, before) {
    const after = records.prsIn(w, entry.exerciseId);
    paintPRs(w, entry.exerciseId, after);
    if (!set.done) return;
    const key = `${w.id}|${entry.exerciseId}`;
    if (prToasted.has(key)) return;
    const fresh = after.filter((p) => p.setId === set.id || (p.workoutLevel && !before.some((b) => b.kind === p.kind && b.v === p.v)));
    if (!fresh.length) return;
    prToasted.add(key);
    toast(`New record: ${prText(fresh[0])}`);
  }

  function newSet(type, target) {
    const s = { id: uid(), done: false };
    if (type === 'strength' || type === 'bodyweight') Object.assign(s, { weight: '', reps: '', target: target ?? '' });
    else if (type === 'timed') Object.assign(s, { secs: '', target: target ?? 45 });
    else Object.assign(s, { mins: '', distance: '', level: '', target: target ?? '' });
    return s;
  }

  function newEntry(exerciseId, { sets, target, rest } = {}) {
    const ex = exById(exerciseId);
    const n = sets ?? (ex.type === 'cardio' ? 1 : 3);
    return {
      id: uid(),
      exerciseId,
      rest: rest ?? (ex.type === 'cardio' ? 0 : ex.type === 'timed' ? 30 : settings().rest),
      sets: Array.from({ length: n }, () => newSet(ex.type, target)),
    };
  }

  /** Placeholder values for a set: last time's numbers, else the routine target. */
  function hints(entry, i, prev, w = active()) {
    const ex = exById(entry.exerciseId);
    const s = entry.sets[i];
    // Carry forward the set you just did; otherwise suggest last session's numbers.
    const before = i > 0 && entry.sets[i - 1].done ? inUnit(entry.sets[i - 1], w) : null;
    const p = before || prev?.sets[Math.min(i, prev.sets.length - 1)];
    if (ex.type === 'strength' || ex.type === 'bodyweight') return { weight: p?.weight ?? '', reps: s.target || p?.reps || '' };
    if (ex.type === 'timed') return { secs: s.target || p?.secs || '' };
    return { mins: s.target || p?.mins || '', distance: p?.distance ?? '', level: p?.level ?? '' };
  }

  /* ---------- workout actions ---------- */
  async function startWorkout(routine, fromWorkout) {
    if (active()) {
      setView('workout');
      render();
      return toast('Finish or discard your current workout first.');
    }
    const now = Date.now();
    const w = {
      id: uid(),
      name: routine?.name || fromWorkout?.name || `${new Date().toLocaleDateString([], { weekday: 'long' })} Workout`,
      routineId: routine?.id || null,
      startedAt: now,
      endedAt: null,
      unit: unit(),
      notes: '',
      entries: [],
      createdAt: now,
      updatedAt: now,
    };
    if (routine) w.entries = routine.items.filter((it) => exMap.has(it.exerciseId)).map((it) => newEntry(it.exerciseId, it));
    if (fromWorkout) w.entries = fromWorkout.entries.map((e) => newEntry(e.exerciseId, { sets: e.sets.length || undefined, rest: e.rest }));
    ws.workouts.push(w);
    await db.save('workouts', w);
    ws.view = 'workout';
    ws.detailId = null;
    location.hash = 'workout';
    render();
  }

  async function finishWorkout() {
    const w = active();
    if (!w) return;
    flushPendingInput();
    const hasVal = (s) => ['weight', 'reps', 'secs', 'mins', 'distance', 'level'].some((k) => num(s[k]) != null);
    const unchecked = w.entries.flatMap((e) => e.sets.filter((s) => !s.done && hasVal(s)));
    // Decide everything before changing the workout, so backing out leaves it exactly as it was.
    let countThem = false;
    if (unchecked.length) {
      const n = unchecked.length;
      // Three real answers. Esc, a backdrop tap or "Keep logging" saves nothing and changes nothing.
      const choice = await choiceSheet({
        title: n === 1 ? '1 set isn’t checked off' : `${n} sets aren’t checked off`,
        body: n === 1 ? 'It has numbers in it. Count it as done, or leave it out of the saved workout?' : 'They have numbers in them. Count them as done, or leave them out of the saved workout?',
        choices: [
          { value: 'count', label: n === 1 ? 'Count it and finish' : 'Count them and finish', primary: true },
          { value: 'leave', label: n === 1 ? 'Leave it out and finish' : 'Leave them out and finish' },
        ],
        cancelLabel: 'Keep logging',
      });
      if (!choice || active() !== w) return;
      countThem = choice === 'count';
    }
    // Same fill and same rule as ticking each set: blanks take the suggestion shown in them, and a
    // set still missing reps (or time) after that is left out, as ticking it would refuse. Work out
    // every fill first, so each set gets the hint that was on screen; apply them only on save.
    const fills = [];
    const dropped = new Map(); // missing field -> count
    if (countThem) {
      for (const e of w.entries) {
        for (const s of e.sets) {
          if (!unchecked.includes(s)) continue;
          const filled = suggestedFill(e, s, w);
          const need = missingRequired(e, s, filled);
          if (need) dropped.set(need, (dropped.get(need) || 0) + 1);
          else fills.push([s, filled]);
        }
      }
    }
    const counted = new Set(fills.map(([s]) => s));
    const counts = (s) => s.done || counted.has(s);
    const missingText = () => 'no ' + [...dropped.keys()].map((k) => (k === 'mins' ? 'minutes or distance' : k === 'secs' ? 'seconds' : 'reps')).join(', ').replace(/, ([^,]*)$/, ' or $1');
    if (!w.entries.some((e) => e.sets.some(counts))) {
      const ok = await confirmSheet({
        title: 'Nothing to save yet',
        body: dropped.size ? `No sets are checked off, and the rest have ${missingText()}. Discard this workout?` : 'No sets are checked off. Discard this workout?',
        confirmLabel: 'Discard workout',
        cancelLabel: 'Keep going',
        danger: true,
      });
      return ok ? discardWorkout(true) : undefined;
    }
    if (active() !== w) return; // changed by another device while the sheet was open
    // Exactly as it was, for Reopen on the toast.
    const before = JSON.parse(JSON.stringify(w));
    for (const [s, filled] of fills) {
      putValues(s, w, filled);
      s.done = true;
    }
    w.entries.forEach((e) => (e.sets = e.sets.filter((s) => s.done)));
    w.entries = w.entries.filter((e) => e.sets.length);
    w.endedAt = Date.now();
    w.unit ||= unit();
    clearTimeout(saveTimers.get(w.id));
    saveTimers.delete(w.id);
    w.updatedAt = Date.now();
    await db.save('workouts', w);
    records.invalidate();
    const prCount = records.prsIn(w).length;
    if (timer.state.kind === 'countdown') timer.stop();
    setView('history');
    ws.detailId = w.id;
    render();
    content.scrollTop = 0;
    const nDropped = [...dropped.values()].reduce((a, b) => a + b, 0);
    const droppedNote = nDropped ? `. ${plural(nDropped, 'set')} left out: ${missingText()}` : '';
    toast(`Workout saved: ${plural(doneSets(w), 'set')} in ${fmtDur(w.endedAt - w.startedAt)}${prCount ? `. ${plural(prCount, 'new record')}` : ''}${droppedNote}`, { action: 'Reopen', duration: 8000, onAction: () => reopenWorkout(before) });
  }

  /** Undo Finish: put the workout back as the active one, with every set (ticked or not) it had. */
  async function reopenWorkout(before) {
    const other = active();
    if (other && other.id !== before.id) return toast('Finish or discard your current workout first.');
    const rec = { ...JSON.parse(JSON.stringify(before)), endedAt: null, updatedAt: Date.now() };
    ws.workouts = [...ws.workouts.filter((x) => x.id !== rec.id), rec];
    await db.save('workouts', rec);
    records.invalidate();
    activeBase = { id: rec.id, json: JSON.stringify(rec) };
    ws.detailId = null;
    setView('workout');
    render();
    toast('Workout reopened');
  }

  async function discardWorkout(skipConfirm) {
    const w = active();
    if (!w) return;
    if (!skipConfirm) {
      const n = doneSets(w);
      const ok = await confirmSheet({
        title: 'Discard workout?',
        body: n ? `${plural(n, 'logged set')} will be deleted. This can’t be undone.` : 'Nothing has been logged yet. This can’t be undone.',
        confirmLabel: 'Discard workout',
        cancelLabel: 'Keep workout',
        danger: true,
      });
      if (!ok || active() !== w) return;
    }
    clearTimeout(saveTimers.get(w.id));
    saveTimers.delete(w.id);
    ws.workouts = ws.workouts.filter((x) => x.id !== w.id);
    await db.remove('workouts', w.id);
    if (timer.state.rest) timer.stop();
    render();
    toast('Workout discarded');
  }

  /** The workout name and notes save as you type; make sure a half-typed value isn't lost. */
  function flushPendingInput() {
    const el = document.activeElement;
    if (el && pane.contains(el) && el.matches('input, textarea')) el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function addToWorkout(exId) {
    const w = active();
    if (!w) return;
    w.entries.push(newEntry(exId));
    save('workouts', w);
  }

  /** The next set still to do after `set`: later in the workout first, then anything skipped earlier. */
  function nextPending(w, set) {
    const order = w.entries.flatMap((e) => e.sets.map((s, i) => ({ e, s, i })));
    const k = order.findIndex((x) => x.s === set);
    return order.slice(k + 1).find((x) => !x.s.done) || order.slice(0, Math.max(0, k)).find((x) => !x.s.done) || null;
  }

  /** "Set 2 · 95 × 8": what the set will be, from typed numbers or the suggestions. */
  function describeSet(e, i) {
    const ex = exById(e.exerciseId);
    const s = inUnit(e.sets[i], active());
    const h = hints(e, i, lastPerformance(e.exerciseId, active()?.id));
    const v = (k) => num(s[k]) ?? num(h[k]);
    let what = '';
    if (ex.type === 'strength') what = v('weight') != null && v('reps') != null ? `${v('weight')} × ${v('reps')}` : v('reps') != null ? `${v('reps')} reps` : '';
    else if (ex.type === 'bodyweight') what = v('reps') != null ? `${v('reps')} reps` : '';
    else if (ex.type === 'timed') what = v('secs') != null ? `${v('secs')}s` : '';
    else what = v('mins') != null ? `${v('mins')} min` : '';
    return `Set ${i + 1}${what ? ` · ${what}` : ''}`;
  }

  /** The suggestions a set's empty fields take when it is counted as done (ticked, or "Count it and finish"). */
  function suggestedFill(entry, set, w) {
    const h = hints(entry, entry.sets.indexOf(set), lastPerformance(entry.exerciseId, w.id), w);
    const filled = {};
    for (const [k, v] of Object.entries(h)) if (num(set[k]) == null && num(v) != null) filled[k] = String(v);
    return filled;
  }

  /**
   * The one rule for whether a set can count as done: reps (or seconds; for cardio minutes or a
   * distance) must be typed or suggested. Returns the missing field ('reps' | 'secs' | 'mins'), or null if the set is fine.
   */
  function missingRequired(entry, set, filled) {
    const ex = exById(entry.exerciseId);
    if (ex.type === 'cardio' && (num(set.distance) ?? num(filled.distance)) != null) return null;
    const need = ex.type === 'cardio' ? 'mins' : ex.type === 'timed' ? 'secs' : 'reps';
    return (num(set[need]) ?? num(filled[need])) == null ? need : null;
  }

  /**
   * Check a set off (or back on). Empty fields take their suggestion: the weight and reps shown
   * as hints are exactly what gets logged. Reps (or time) are required. A weighted exercise with
   * no weight typed and none suggested (the first time you do it) is still logged, because some
   * are done unloaded, but it is saved without a weight (shown as "8 reps", not "0 lb × 8") and
   * a toast says so, so it is never silent.
   */
  function toggleSet(entry, set, w) {
    const ex = exById(entry.exerciseId);
    if (!set.done) {
      const i = entry.sets.indexOf(set);
      const filled = suggestedFill(entry, set, w);
      const need = missingRequired(entry, set, filled);
      if (need) {
        toast(`Enter ${need === 'mins' ? 'minutes or a distance' : need === 'secs' ? 'seconds' : 'reps'} for set ${i + 1} first.`);
        return false;
      }
      putValues(set, w, filled);
      set.done = true;
      if (ex.type === 'strength' && num(set.weight) == null) toast(`Set ${i + 1} logged without a weight. Type one in any time.`);
      const next = nextPending(w, set);
      if (entry.rest > 0 && next) {
        restNext = next.s.id;
        timer.countdown(entry.rest, exById(next.e.exerciseId).name, { note: describeSet(next.e, next.i), rest: true });
      }
    } else {
      set.done = false;
    }
    save('workouts', w);
    return true;
  }

  /* ---------- remove with undo ---------- */
  function removeSet(w, entry, set) {
    const idx = entry.sets.indexOf(set);
    if (idx < 0) return;
    entry.sets.splice(idx, 1);
    save('workouts', w);
    render();
    const name = exById(entry.exerciseId).name;
    toast(`Set ${idx + 1} of ${name} removed`, {
      action: 'Undo',
      onAction: () => {
        const ww = active();
        const en = ww?.id === w.id && ww.entries.find((x) => x.id === entry.id);
        if (!en) return toast('That workout has changed, so the set can’t be put back.');
        en.sets.splice(Math.min(idx, en.sets.length), 0, set);
        save('workouts', ww);
        render();
        focusIn(`[data-set="${set.id}"] .check`);
      },
    });
  }

  function removeEntry(w, entry) {
    const idx = w.entries.indexOf(entry);
    if (idx < 0) return;
    w.entries.splice(idx, 1);
    save('workouts', w);
    render();
    const logged = entry.sets.filter((s) => s.done).length;
    toast(`${exById(entry.exerciseId).name} removed${logged ? ` with ${plural(logged, 'logged set')}` : ''}`, {
      action: 'Undo',
      onAction: () => {
        const ww = active();
        if (ww?.id !== w.id) return toast('That workout has changed, so the exercise can’t be put back.');
        ww.entries.splice(Math.min(idx, ww.entries.length), 0, entry);
        save('workouts', ww);
        render();
        focusIn(`[data-entry="${entry.id}"] .entry-more`);
      },
    });
  }

  /** Re-renders replace the DOM; put keyboard focus back on the matching new control. */
  function focusIn(sel, scroll = false) {
    requestAnimationFrame(() => content.querySelector(sel)?.focus({ preventScroll: !scroll }));
  }

  /** Stop the timer, with Undo that puts back the time it had left. */
  function stopTimer(msg = 'Timer stopped') {
    const snap = timer.snapshot();
    timer.stop();
    if (!snap) return;
    toast(msg, { action: 'Undo', onAction: () => { if (!timer.state.kind) timer.restore(snap); } });
  }

  /* ---------- rendering ---------- */
  const TITLES = { workout: 'Workout', timer: 'Timer', history: 'History', routines: 'Routines', exercises: 'Exercises' };

  let lastPage = '';
  function render() {
    noteUnit();
    document.querySelectorAll('[data-wview]').forEach((b) => {
      const on = b.dataset.wview === ws.view;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    // On a phone the top bar names the page (the in-page heading is hidden there), and a
    // finished workout's page gets a back button in place of the menu.
    const detail = ws.view === 'history' && ws.detailId && ws.workouts.find((x) => x.id === ws.detailId);
    $('#wkTopTitle').textContent = detail ? detail.name : ws.view === 'routines' && ws.draft ? (ws.draft.isNew ? 'New routine' : 'Edit routine') : TITLES[ws.view];
    const back = $('#wkTopBack');
    if (back) { back.hidden = !detail; $('#wkMenuBtn').hidden = !!detail; }
    let html = '';
    if (ws.view === 'workout') html = active() ? renderActive() : renderStart();
    else if (ws.view === 'timer') html = renderTimer();
    else if (ws.view === 'history') html = ws.detailId ? renderDetail() : renderHistory();
    else if (ws.view === 'routines') html = ws.draft ? renderDraft() : renderRoutines();
    else html = renderLibrary();
    content.innerHTML = html;
    // A different page (not a refresh of the same one) starts at the top.
    const pageKey = `${ws.view}|${!!ws.draft}|${ws.detailId || ''}|${ws.view === 'workout' && !!active()}`;
    if (pageKey !== lastPage) { lastPage = pageKey; content.scrollTop = 0; }
    if (ws.view === 'timer') { updateTimerUI(); refreshPushCard(); }
    if (ws.view === 'exercises') renderLibList();
    content.querySelectorAll('.chips').forEach(chipFade);
    updateElapsed();
    updateBar();
  }

  /** The shared empty state (as in Audiobooks): icon, optional title, a line of text, optional action. */
  const emptyState = (ic, text, action = '', title = '') => `<div class="empty-card"><span class="empty-icon">${icon(ic, { size: 28 })}</span>${title ? `<h2 class="empty-title">${esc(title)}</h2>` : ''}<p class="muted">${text}</p>${action}</div>`;

  function renderStart() {
    const done = ws.workouts.filter((w) => w.endedAt);
    const weekStart = new Date();
    weekStart.setHours(0, 0, 0, 0);
    weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
    const thisWeek = done.filter((w) => w.startedAt >= weekStart.getTime()).length;
    const last = [...done].sort((a, b) => b.startedAt - a.startedAt)[0];
    const mine = [...ws.routines].sort((a, b) => a.name.localeCompare(b.name));
    // The owner's own last workouts (one per routine or name), ready to do again.
    const recent = [];
    const seen = new Set();
    for (const w of [...done].sort((a, b) => b.startedAt - a.startedAt)) {
      const key = w.routineId || (w.name || '').trim().toLowerCase();
      if (seen.has(key) || !w.entries.length) continue;
      seen.add(key);
      recent.push(w);
      if (recent.length === 3) break;
    }
    const recentRow = (w) => {
      const names = [...new Set(w.entries.map((e) => exById(e.exerciseId).name))];
      return `<div class="recent-wk">
        <button class="hist-item" data-action="open-past" data-id="${esc(w.id)}" aria-label="${esc(`${w.name}, ${fmtDate(w.startedAt)}: open in History`)}">
          <span class="hist-main"><span class="card-title">${esc(w.name)}</span><span class="muted small hist-date">${esc(fmtDate(w.startedAt))} · ${esc(plural(names.length, 'exercise'))}</span></span>
        </button>
        <button class="ghost with-icon recent-repeat" data-action="repeat-workout" data-id="${esc(w.id)}" aria-label="${esc(`Repeat ${w.name}`)}">${icon('restart', { size: 18 })}Repeat</button>
      </div>`;
    };
    return `<div class="wk-page">
      <h1 class="wk-h1 dup-title">Ready to train?</h1>
      <div class="stat-row">
        <div class="stat"><b>${thisWeek}</b><span>this week</span></div>
        <div class="stat"><b>${done.length}</b><span>${done.length === 1 ? 'workout' : 'workouts'} in total</span></div>
        <div class="stat"><b>${last ? esc(fmtDate(last.startedAt, { month: 'short', day: 'numeric' })) : '—'}</b><span>last workout</span></div>
      </div>
      <button class="primary big with-icon" data-action="start-empty">${icon('plus')}Start empty workout</button>
      ${recent.length ? `<h2 class="wk-h2">Recent</h2><div class="row-group">${recent.map(recentRow).join('')}</div>` : ''}
      ${mine.length ? `<h2 class="wk-h2">My routines</h2><div class="card-grid">${mine.map((r) => routineCard(r)).join('')}</div>` : ''}
      <h2 class="wk-h2">${mine.length ? 'Built-in routines' : 'Start from a routine'}</h2>
      <div class="card-grid">${BUILTIN_ROUTINES.map((r) => routineCard(r)).join('')}</div>
    </div>`;
  }

  /** The card itself starts the routine; managing it lives in the ⋯ menu. */
  function routineCard(r, opts = {}) {
    const uniq = [...new Set(r.items.map((it) => exById(it.exerciseId).name))];
    const sets = r.items.reduce((a, it) => a + (num(it.sets) || 0), 0);
    return `<div class="card rt-card">
      <button class="rt-main" data-action="start-routine" data-id="${esc(r.id)}" aria-label="Start ${esc(r.name)}">
        <span class="card-title">${esc(r.name)}</span>
        ${r.description ? `<span class="muted small rt-desc">${esc(r.description)}</span>` : ''}
        <span class="small ex-names">${uniq.slice(0, 5).map(esc).join(' · ')}${uniq.length > 5 ? ` +${uniq.length - 5} more` : ''}</span>
        <span class="rt-foot"><span class="muted small">${plural(uniq.length, 'exercise')} · ${plural(sets, 'set')}</span><span class="rt-start">${icon('play', { size: 14 })}Start</span></span>
      </button>
      ${opts.manage ? `<button class="icon-btn rt-more" data-action="routine-menu" data-id="${esc(r.id)}" aria-label="Options for ${esc(r.name)}" title="Options" aria-haspopup="menu" aria-expanded="false">${icon('more')}</button>` : ''}
    </div>`;
  }

  function renderActive() {
    const w = active();
    return `<div class="wk-page">
      <div class="wk-head">
        <div class="wk-head-main">
          <input class="wk-name" data-field="wname" value="${esc(w.name)}" aria-label="Workout name">
          <div class="muted small wk-meta"><span id="wkElapsed">0:00</span> · <span id="wkSummary">${summary(w)}</span></div>
        </div>
        <button class="icon-btn" data-action="open-timer" aria-label="Open timer" title="Timer">${icon('timer', { size: 22 })}</button>
        <button class="icon-btn" data-action="workout-menu" aria-label="Workout options" title="Workout options" aria-haspopup="menu" aria-expanded="false">${icon('more', { size: 22 })}</button>
      </div>
      ${w.entries.length ? '' : emptyState('workouts', 'Add your first exercise to get started.')}
      ${w.entries.map((e, i) => renderEntry(w, e, i)).join('')}
      <button class="${w.entries.length ? 'ghost' : 'primary'} wide with-icon" data-action="add-exercise">${icon('plus')}Add exercise</button>
      <textarea class="wk-notes" data-field="wnotes" aria-label="Workout notes" placeholder="Workout notes: how did it feel?">${esc(w.notes || '')}</textarea>
      <button class="${w.entries.length ? 'primary' : 'ghost'} big with-icon wk-finish" data-action="finish">${icon('check')}Finish workout</button>
    </div>`;
  }

  const summary = (w) => `${plural(doneSets(w), 'set')} · ${Math.round(volume(w)).toLocaleString()} ${unit()}`;

  function setCols(ex) {
    return {
      strength: [['weight', unit(), 'decimal', `weight, ${unit()}`], ['reps', 'Reps', 'numeric', 'reps']],
      bodyweight: [['reps', 'Reps', 'numeric', 'reps']],
      timed: [['secs', 'Sec', 'numeric', 'seconds']],
      cardio: [['mins', 'Min', 'decimal', 'minutes'], ['distance', distUnit(), 'decimal', `distance, ${distUnit()}`], ['level', 'Level', 'decimal', 'level']],
    }[ex.type] || [['reps', 'Reps', 'numeric', 'reps']];
  }

  function renderEntry(w, e) {
    const ex = exById(e.exerciseId);
    const prev = lastPerformance(e.exerciseId, w.id);
    const cols = setCols(ex);
    const timed = ex.type === 'timed';
    const live = prMap(records.prsIn(w, e.exerciseId));
    const sub = [ex.equipment, ex.muscles.join(', ')].filter(Boolean).join(' · ');
    return `<section class="entry" data-entry="${esc(e.id)}" aria-label="${esc(ex.name)}">
      <header class="entry-head">
        <button class="entry-title" data-action="ex-info" data-id="${esc(ex.id)}" aria-label="${esc(ex.name)}: details and history">
          <span class="entry-name">${nameWithIcon(ex.name, icon('info', { size: 16, cls: 'entry-info' }))}</span>
          ${sub ? `<span class="muted small">${esc(sub)}</span>` : ''}
        </button>
        <button class="rest-chip" data-action="rest-menu" aria-label="Rest timer after each set: ${e.rest ? fmtClock(e.rest * 1000) : 'off'}" title="Rest timer after each set" aria-haspopup="menu" aria-expanded="false">${icon('timer', { size: 16 })}<span class="rest-val">${restText(e.rest)}</span></button>
        <button class="icon-btn entry-more" data-action="entry-menu" aria-label="Options for ${esc(ex.name)}" title="Exercise options" aria-haspopup="menu" aria-expanded="false">${icon('more')}</button>
      </header>
      ${prev ? `<div class="prev-line muted small">Last time (${esc(fmtDate(prev.date, { month: 'short', day: 'numeric' }))}): ${prev.sets.map((s) => esc(fmtSet(s, ex.type))).join(', ')}</div>` : ''}
      <div class="sets${timed ? ' timed' : ''}" style="--cols:${cols.length}">
        <div class="set-row set-head" aria-hidden="true"><span>Set</span>${cols.map((c) => `<span>${esc(c[1])}</span>`).join('')}${timed ? '<span></span>' : ''}<span>Done</span></div>
        ${e.sets
          .map((s, i) => {
            const h = hints(e, i, prev, w);
            const v = inUnit(s, w);
            const n = i + 1;
            return `<div class="set-row ${s.done ? 'done' : ''}" data-set="${esc(s.id)}">${live.has(s.id) ? prBadge(live.get(s.id)) : ''}
              <button class="set-num" data-action="set-menu" aria-label="Set ${n} options" title="Set options" aria-haspopup="menu" aria-expanded="false"><span>${n}</span>${icon('more-vertical', { size: 14 })}</button>
              ${cols.map(([k, , mode, name]) => `<input type="text" inputmode="${mode}" data-field="${k}" value="${esc(v[k] ?? '')}" placeholder="${esc(h[k] ?? '')}" aria-label="Set ${n} ${esc(name)}" autocomplete="off">`).join('')}
              ${timed ? `<button class="set-btn" data-action="time-set" aria-label="Start set ${n} countdown" title="Start a countdown">${icon('play', { size: 18 })}</button>` : ''}
              <button class="check ${s.done ? 'on' : ''}" data-action="toggle-set" aria-pressed="${s.done}" aria-label="Set ${n} done">${icon('check', { size: 22 })}</button>
            </div>`;
          })
          .join('')}
      </div>
      <button class="ghost small add-set with-icon" data-action="add-set">${icon('plus', { size: 18 })}Add set</button>
    </section>`;
  }

  function renderHistory() {
    const done = ws.workouts.filter((w) => w.endedAt).sort((a, b) => b.startedAt - a.startedAt);
    if (!done.length) {
      return `<div class="wk-page"><h1 class="wk-h1 dup-title">History</h1>${emptyState('history', 'Finished workouts show up here, with every set you logged.', `<button class="primary with-icon" data-action="go-workout">${icon('workouts')}Start a workout</button>`, 'No workouts yet')}</div>`;
    }
    // One grouped list per month, under the month's section label.
    const months = [];
    for (const w of done) {
      const m = new Date(w.startedAt).toLocaleDateString([], { month: 'long', year: 'numeric' });
      if (months.at(-1)?.m !== m) months.push({ m, list: [] });
      months.at(-1).list.push(w);
    }
    const row = (w) => `<button class="hist-item" data-action="open-workout" data-id="${esc(w.id)}">
          <span class="hist-main"><span class="card-title">${esc(w.name)}</span><span class="muted small hist-date">${esc(fmtDate(w.startedAt))} · ${esc(fmtDur(w.endedAt - w.startedAt))}</span></span>
          <span class="hist-stats small"><span>${plural(w.entries.length, 'exercise')}</span><span>${plural(doneSets(w), 'set')}</span>${volume(w) ? `<span>${Math.round(volume(w)).toLocaleString()} ${unit()}</span>` : ''}</span>
          ${icon('chevron-right', { size: 18, cls: 'hist-go' })}
        </button>`;
    const items = months.map(({ m, list }) => `<h2 class="wk-h2">${esc(m)}</h2><div class="row-group">${list.map(row).join('')}</div>`).join('');
    return `<div class="wk-page"><h1 class="wk-h1 dup-title">History</h1>${items}</div>`;
  }

  function renderDetail() {
    const w = ws.workouts.find((x) => x.id === ws.detailId);
    if (!w) { ws.detailId = null; return renderHistory(); }
    const n = doneSets(w);
    const prs = prMap(records.prsIn(w));
    return `<div class="wk-page">
      <button class="ghost small with-icon back-link desk-only" data-action="back-history">${icon('back', { size: 18 })}History</button>
      <h1 class="wk-h1 dup-title">${esc(w.name)}</h1>
      <div class="muted">${esc(new Date(w.startedAt).toLocaleString([], { dateStyle: 'full', timeStyle: 'short' }))}</div>
      <div class="stat-row">
        <div class="stat"><b>${esc(fmtDur((w.endedAt || Date.now()) - w.startedAt))}</b><span>duration</span></div>
        <div class="stat"><b>${n}</b><span>${n === 1 ? 'set' : 'sets'}</span></div>
        <div class="stat"><b>${Math.round(volume(w)).toLocaleString()}</b><span>${unit()} volume</span></div>
      </div>
      ${w.entries
        .map((e) => {
          const ex = exById(e.exerciseId);
          const whole = prs.get(`w:${e.exerciseId}`);
          return `<div class="card">
            <button class="ex-link" data-action="ex-info" data-id="${esc(ex.id)}" aria-label="${esc(ex.name)}: progress and records"><span class="card-title">${nameWithIcon(ex.name, icon('info', { size: 16, cls: 'entry-info' }))}</span></button>
            ${whole ? `<p class="pr-line small">${prBadge(whole)}${esc(whole.map(prText).join(', '))}</p>` : ''}
            <ol class="set-list">${e.sets.map((s) => `<li>${esc(fmtSet(inUnit(s, w), ex.type))}${prs.has(s.id) ? ` ${prBadge(prs.get(s.id))}` : ''}</li>`).join('')}</ol></div>`;
        })
        .join('')}
      ${w.notes ? `<div class="card"><div class="card-title">Notes</div><p class="pre">${esc(w.notes)}</p></div>` : ''}
      <div class="card-actions detail-actions">
        <button class="primary small with-icon" data-action="repeat-workout" data-id="${esc(w.id)}">${icon('restart', { size: 18 })}Repeat workout</button>
        <button class="ghost small" data-action="save-as-routine" data-id="${esc(w.id)}">Save as routine</button>
        <button class="icon-btn detail-more" data-action="detail-menu" data-id="${esc(w.id)}" aria-label="More for this workout" title="More" aria-haspopup="menu" aria-expanded="false">${icon('more')}</button>
      </div>
    </div>`;
  }

  function renderRoutines() {
    const mine = [...ws.routines].sort((a, b) => a.name.localeCompare(b.name));
    return `<div class="wk-page">
      <div class="title-row"><h1 class="wk-h1 dup-title">Routines</h1><button class="primary small with-icon" data-action="new-routine">${icon('plus', { size: 18 })}New routine</button></div>
      ${mine.length ? `<h2 class="wk-h2">My routines</h2><div class="card-grid">${mine.map((r) => routineCard(r, { manage: true })).join('')}</div>` : ''}
      <h2 class="wk-h2">Built-in routines</h2>
      <div class="card-grid">${BUILTIN_ROUTINES.map((r) => routineCard(r, { manage: true })).join('')}</div>
    </div>`;
  }

  function renderDraft() {
    const d = ws.draft;
    return `<div class="wk-page">
      <div class="title-row"><h1 class="wk-h1 dup-title">${d.isNew ? 'New routine' : 'Edit routine'}</h1></div>
      <input class="text-input" data-field="rname" placeholder="Routine name" aria-label="Routine name" value="${esc(d.name)}">
      <input class="text-input" data-field="rdesc" placeholder="Description (optional)" aria-label="Description" value="${esc(d.description || '')}">
      <div class="draft-items">
        ${d.items.length ? `<div class="draft-row draft-head small muted" aria-hidden="true"><span>Exercise</span><span>Sets</span><span>Target</span><span>Rest</span><span></span></div>` : emptyState('routines', 'Add the exercises for this routine. You can set sets, a target and rest for each.')}
        ${d.items
          .map((it, i) => {
            const ex = exById(it.exerciseId);
            const tl = ex.type === 'cardio' ? 'min' : ex.type === 'timed' ? 'sec' : 'reps';
            const nm = esc(ex.name);
            return `<div class="draft-row" data-idx="${i}">
              <span class="draft-name">${nm}</span>
              <input type="text" inputmode="numeric" data-field="isets" value="${esc(it.sets)}" aria-label="${nm} sets">
              <label class="unit-input"><input type="text" inputmode="numeric" data-field="itarget" value="${esc(it.target ?? '')}" aria-label="${nm} target ${tl}"><small aria-hidden="true">${tl}</small></label>
              <select data-field="irest" aria-label="${nm} rest">${REST_OPTIONS.map((r) => `<option value="${r}" ${r === +it.rest ? 'selected' : ''}>${r ? fmtClock(r * 1000) : 'Off'}</option>`).join('')}</select>
              <span class="draft-tools">
                <button class="icon-btn" data-action="item-up" aria-label="Move ${nm} up" title="Move up" ${i === 0 ? 'disabled' : ''}>${icon('chevron-up')}</button>
                <button class="icon-btn" data-action="item-down" aria-label="Move ${nm} down" title="Move down" ${i === d.items.length - 1 ? 'disabled' : ''}>${icon('chevron-down')}</button>
                <button class="icon-btn" data-action="item-remove" aria-label="Remove ${nm}" title="Remove">${icon('close')}</button>
              </span>
            </div>`;
          })
          .join('')}
      </div>
      <button class="ghost wide with-icon" data-action="add-item">${icon('plus')}Add exercise</button>
      <div class="card-actions"><button class="primary" data-action="save-draft">Save routine</button><button class="ghost" data-action="cancel-draft">Cancel</button></div>
    </div>`;
  }

  /* ---------- exercise library ---------- */
  function filterExercises(q, cat) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return allExercises().filter((e) => {
      if (cat !== 'all' && (cat === 'custom' ? !e.custom : e.category !== cat)) return false;
      const hay = `${e.name} ${e.equipment} ${e.muscles.join(' ')} ${catName(e.category)}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  function catChips(current, action, label) {
    const cats = [{ id: 'all', name: 'All' }, ...CATEGORIES, ...(ws.custom.length ? [{ id: 'custom', name: 'My exercises' }] : [])];
    return `<div class="chips" role="group" aria-label="${esc(label)}">${cats.map((c) => `<button class="chip-btn ${c.id === current ? 'on' : ''}" data-action="${action}" data-id="${c.id}" aria-pressed="${c.id === current}">${esc(c.name)}</button>`).join('')}</div>`;
  }


  function exItem(e, action, added) {
    const on = added.has(e.id);
    const trail = on ? icon('check') : action === 'pick' ? icon('plus') : icon('chevron-right', { size: 18 });
    const sub = [e.equipment, e.muscles.join(', ')].filter(Boolean).join(' · ');
    return `<button class="ex-item ${on ? 'added' : ''}" data-action="${action}" data-id="${esc(e.id)}"${action === 'pick' ? ` aria-pressed="${on}"` : ''}>
          <span><span class="ex-name">${esc(e.name)}${e.custom ? ' <span class="badge">Custom</span>' : ''}</span><span class="muted small">${esc(sub)}</span></span>
          <span class="ex-add">${trail}</span>
        </button>`;
  }

  /** `level`: the category labels' heading level, one below the page or sheet title they sit under. */
  function exerciseListHTML(list, action, added = new Set(), recent = [], level = 3) {
    if (!list.length) return emptyState('search', 'No exercises match. Try a machine name or a muscle, or add a custom exercise.');
    // One grouped list per category (and Recent first), each under its section label.
    const groups = recent.length ? [{ name: 'Recent', list: recent }] : [];
    let cat = null;
    for (const e of list) {
      if (e.category !== cat) groups.push({ name: catName((cat = e.category)), list: [] });
      groups.at(-1).list.push(e);
    }
    return groups.map((g) => `<h${level} class="list-cat">${esc(g.name)}</h${level}><div class="row-group">${g.list.map((e) => exItem(e, action, added)).join('')}</div>`).join('');
  }

  /** Exercises from finished workouts, most recent first, each once. */
  function recentExercises(limit = 8) {
    const out = [];
    const seen = new Set();
    for (const w of ws.workouts.filter((x) => x.endedAt).sort((a, b) => b.startedAt - a.startedAt)) {
      for (const e of w.entries) {
        if (seen.has(e.exerciseId) || !exMap.has(e.exerciseId)) continue;
        seen.add(e.exerciseId);
        out.push(exMap.get(e.exerciseId));
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  function renderLibrary() {
    return `<div class="wk-page">
      <div class="title-row"><h1 class="wk-h1 dup-title">Exercises</h1><button class="ghost small with-icon" data-action="new-exercise">${icon('plus', { size: 18 })}Custom exercise</button></div>
      <input class="text-input" type="search" data-field="libq" aria-label="Search exercises" placeholder="Search name, machine or muscle" value="${esc(ws.lib.q)}">
      ${catChips(ws.lib.cat, 'lib-cat', 'Exercise category')}
      <div id="libList"></div>
    </div>`;
  }
  function renderLibList() {
    const el = $('#libList');
    if (el) el.innerHTML = exerciseListHTML(filterExercises(ws.lib.q, ws.lib.cat), 'open-ex', undefined, [], 2);
  }

  /* ---------- modal ---------- */
  let modalReturn = null;
  function openModal(html, focusSel) {
    if (modal.hidden) modalReturn = document.activeElement;
    modalCard.innerHTML = html;
    const h = modalCard.querySelector('h2');
    if (h) { h.id = 'wkModalTitle'; modalCard.setAttribute('aria-labelledby', 'wkModalTitle'); }
    modal.hidden = false;
    modalCard.scrollTop = 0;
    requestAnimationFrame(() => (modalCard.querySelector(focusSel || '[data-action="close-modal"]') || modalCard.querySelector('button, input'))?.focus({ preventScroll: true }));
    modalCard.querySelectorAll('.chips').forEach(chipFade);
  }
  function closeModal() {
    modal.hidden = true;
    progFor = null;
    modalCard.innerHTML = '';
    ws.picker = null;
    if (modalReturn && document.contains(modalReturn)) modalReturn.focus({ preventScroll: true });
    modalReturn = null;
  }

  function openPicker(target) {
    ws.picker = { target, q: '', cat: 'all', added: new Set() };
    openModal(`<div class="modal-head"><h2>Add exercises</h2><button class="primary small" data-action="close-modal">Done</button></div>
      <input class="text-input" type="search" data-field="pickq" aria-label="Search exercises" placeholder="Search name, machine or muscle">
      <div id="pickChips"></div>
      <div id="pickList" class="modal-list"></div>`, '[data-field="pickq"]');
    renderPickList();
  }
  function renderPickList() {
    const p = ws.picker;
    $('#pickChips').innerHTML = catChips(p.cat, 'pick-cat', 'Exercise category');
    chipFade($('#pickChips .chips'));
    const recent = !p.q.trim() && p.cat === 'all' ? recentExercises() : [];
    $('#pickList').innerHTML = exerciseListHTML(filterExercises(p.q, p.cat), 'pick', p.added, recent);
  }

  /* ---------- progress and records (exercise sheet) ---------- */
  const RANGES = [['3m', '3 months', 91], ['1y', '1 year', 365], ['all', 'All', 0]];
  const CHART_NAME = { e1rm: 'Est. 1RM', heavy: 'Heaviest weight', reps: 'Most reps in a set', secs: 'Longest time', dist: 'Distance', mins: 'Minutes' };
  const sessDate = (t) => fmtDate(t, new Date(t).getFullYear() === new Date().getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });

  /** What a record was set with, under its value: "185 lb × 6", "at 95 lb". */
  function recordDetail(kind, r, type) {
    if (!r.set) return '';
    if (kind === 'e1rm' || kind === 'vol') return `${fmtNum(r.set.w)} × ${r.set.reps}`;
    if (kind === 'heavy') return plural(r.set.reps, 'rep');
    if (kind === 'reps' && type === 'strength') return r.set.w > 0 ? `at ${fmtNum(r.set.w)} ${unit()}` : 'no weight';
    if (kind === 'pace') return fmtSetValues(r.set, type, unit());
    return '';
  }

  function progressHTML(exId) {
    const sum = records.summary(exId);
    const n = sum.sessions.length;
    if (!n) {
      return `<section class="prog" aria-labelledby="progH"><h3 class="wk-h3" id="progH">Progress</h3>
        <div class="empty-card prog-empty"><span class="empty-icon">${icon('trophy', { size: 28 })}</span><p class="muted">Log this exercise to see progress. Your records and a chart of each workout show up here.</p></div></section>`;
    }
    const recRows = sum.kinds.filter((k) => sum.records[k]).map((k) => {
      const r = sum.records[k];
      const detail = recordDetail(k, r, sum.type);
      return `<div class="rec-row"><dt>${esc(LABELS[k])}</dt><dd><b>${esc(fmtValue(k, r.v, unit()))}</b><span class="muted small">${esc([detail, sessDate(r.date)].filter(Boolean).join(' · '))}</span></dd></div>`;
    }).join('');
    const recent = sum.sessions.map((x, i) => ({ x, i })).slice(-6).reverse().map(({ x, i }) => {
      const pr = sessionPRs(sum, i);
      const label = `${sessDate(x.date)}: best set ${fmtSetValues(bestSet(x, sum.chart), sum.type, unit())}${pr.length ? `, ${plural(pr.length, 'new record')}` : ''}. Open workout`;
      return `<li><button class="sess-item" data-action="open-session" data-id="${esc(x.id)}" aria-label="${esc(label)}">
        <span class="sess-date muted">${esc(sessDate(x.date))}</span><span class="sess-best">${esc(fmtSetValues(bestSet(x, sum.chart), sum.type, unit()))}</span>
        ${pr.length ? `<span class="pr-badge" aria-hidden="true">${icon('trophy', { size: 12 })}PR</span>` : ''}${icon('chevron-right', { size: 18, cls: 'hist-go' })}</button></li>`;
    }).join('');
    return `<section class="prog" aria-labelledby="progH">
      <h3 class="wk-h3" id="progH">Records</h3>
      <dl class="rec-list">${recRows}</dl>
      <div class="prog-head"><h3 class="wk-h3" id="progChartH">${esc(CHART_NAME[sum.chart])} per workout</h3>
        ${n > 1 ? `<div class="range-chips" role="group" aria-label="Chart range">${RANGES.map(([id, l]) => `<button class="chip-btn" data-action="prog-range" data-id="${id}" aria-pressed="false">${l}</button>`).join('')}</div>` : ''}</div>
      <div class="prog-chart" id="progChart" data-ex="${esc(exId)}"></div>
      <h3 class="wk-h3">Recent workouts</h3>
      <ul class="sess-list row-group">${recent}</ul>
    </section>`;
  }

  /** Draw the chart at the width it has, so its text stays at its real size on any screen. */
  function drawChart() {
    const box = modalCard.querySelector('#progChart');
    if (!box) return;
    const sum = records.summary(box.dataset.ex);
    const k = sum.chart;
    const all = sum.sessions.map((x, i) => ({ t: x.date, v: x.best[k]?.v, pr: sessionPRs(sum, i).includes(k) })).filter((p) => p.v != null);
    const now = Date.now();
    const inRange = (id) => { const d = RANGES.find((r) => r[0] === id)[2]; return d ? all.filter((p) => p.t >= now - d * 864e5) : all; };
    // First look: the shortest range that holds all of it, so five weeks of data fill the chart
    // instead of sitting at the right edge of a year. The chips still switch.
    const span = all.length ? now - all[0].t : 0;
    const range = progRange || (span <= 91 * 864e5 ? '3m' : span <= 365 * 864e5 ? '1y' : 'all');
    modalCard.querySelectorAll('[data-action="prog-range"]').forEach((b) => {
      b.classList.toggle('on', b.dataset.id === range);
      b.setAttribute('aria-pressed', String(b.dataset.id === range));
    });
    const pts = inRange(range);
    const fmtV = (v) => fmtValue(k, v, unit());
    const rangeName = range === 'all' ? 'all time' : range === '1y' ? 'the last year' : 'the last 3 months';
    const chips = modalCard.querySelector('.range-chips');
    if (chips) chips.hidden = all.length < 2;
    if (all.length < 2) {
      const p = all[0];
      box.innerHTML = `<div class="empty-card prog-empty"><p class="muted">${p ? `One workout so far: ${esc(fmtV(p.v))} on ${esc(sessDate(p.t))}. ` : ''}Log this exercise again to see your progress over time.</p></div>`;
      return;
    }
    if (pts.length < 2) {
      box.innerHTML = `<div class="empty-card prog-empty"><p class="muted">${pts.length ? `Only one workout in ${rangeName}: ${esc(fmtV(pts[0].v))} on ${esc(sessDate(pts[0].t))}.` : `No workouts with this exercise in ${rangeName}.`} Choose a longer range to see the trend.</p></div>`;
      return;
    }
    const first = pts[0];
    const last = pts.at(-1);
    const best = pts.reduce((a, p) => (p.v > a.v ? p : a));
    const prs = pts.filter((p) => p.pr).length;
    const label = `${CHART_NAME[k]} per workout, ${rangeName}: ${pts.length} workouts, from ${fmtV(first.v)} on ${sessDate(first.t)} to ${fmtV(last.v)} on ${sessDate(last.t)}. Highest ${fmtV(best.v)} on ${sessDate(best.t)}.${prs ? ` ${plural(prs, 'new record')} marked.` : ''}`;
    const t0 = range === 'all' ? first.t : now - RANGES.find((r) => r[0] === range)[2] * 864e5;
    const tick = (v) => (k === 'secs' ? fmtSecs(v) : fmtNum(v, k === 'dist' ? 2 : 1));
    box.innerHTML = lineChart({ points: pts, width: box.clientWidth || 320, height: box.clientWidth < 420 ? 190 : 220, t0, t1: Math.max(now, last.t), fmtTick: tick, fmtLatest: fmtV, label })
      + `<p class="chart-key muted small" aria-hidden="true"><span class="key-line"></span>Best per workout<span class="key-pr"></span>New record</p>`;
  }
  let chartFrame = 0;
  window.addEventListener('resize', () => { cancelAnimationFrame(chartFrame); chartFrame = requestAnimationFrame(() => { if (!modal.hidden) drawChart(); }); });

  function openExercise(exId) {
    const ex = exById(exId);
    // A chosen chart range holds while this exercise's sheet is open; the next one fits its own data.
    if (progFor !== exId) { progFor = exId; progRange = null; }
    const a = active();
    // Already in the open workout: point to it instead of offering a duplicate.
    const inWorkout = a?.entries.find((e) => e.exerciseId === ex.id);
    const cat = catName(ex.category);
    const sameAsCat = !ex.equipment || ex.equipment.trim().toLowerCase() === cat.toLowerCase();
    openModal(`<div class="modal-head"><h2>${esc(ex.name)}</h2><button class="icon-btn" data-action="close-modal" aria-label="Close" title="Close">${icon('close')}</button></div>
      <div class="ex-meta"><span class="badge">${esc(cat)}</span>${sameAsCat ? '' : `<span class="badge">${esc(ex.equipment)}</span>`}<span class="badge">${esc({ strength: 'Weight × reps', bodyweight: 'Reps', timed: 'Timed', cardio: 'Cardio' }[ex.type] || 'Reps')}</span></div>
      <p><b>Muscles:</b> ${esc(ex.muscles.join(', '))}</p>
      ${ex.tip ? `<p class="tip"><b>Tip:</b> ${esc(ex.tip)}</p>` : ''}
      <div class="card-actions">
        ${inWorkout ? `<span class="in-workout muted small">${icon('check', { size: 16 })}In this workout ·<button class="link-btn" data-action="goto-entry" data-id="${esc(inWorkout.id)}">Go to it</button></span>`
          : a ? `<button class="primary small with-icon" data-action="add-to-workout" data-id="${esc(ex.id)}">${icon('plus', { size: 18 })}Add to current workout</button>` : `<button class="primary small" data-action="start-with" data-id="${esc(ex.id)}">Start workout with this</button>`}
        ${ex.custom ? `<button class="ghost small with-icon danger-text" data-action="delete-custom" data-id="${esc(ex.id)}">${icon('trash', { size: 18 })}Delete exercise</button>` : ''}
      </div>
      ${progressHTML(exId)}`);
    drawChart();
  }

  function openNewExercise() {
    openModal(`<div class="modal-head"><h2>Custom exercise</h2><button class="icon-btn" data-action="close-modal" aria-label="Close" title="Close">${icon('close')}</button></div>
      <form id="customExForm" class="form">
        <label>Name<input class="text-input" name="name" required maxlength="80"></label>
        <label>Category<select name="category" class="text-input">${CATEGORIES.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></label>
        <label>Equipment<input class="text-input" name="equipment" placeholder="e.g. Cable machine"></label>
        <label>Muscles (comma separated)<input class="text-input" name="muscles" placeholder="e.g. Chest, Triceps"></label>
        <label>Tracking<select name="type" class="text-input"><option value="strength">Weight × reps</option><option value="bodyweight">Reps only</option><option value="timed">Timed (seconds)</option><option value="cardio">Cardio (minutes, distance, level)</option></select></label>
        <label>Tip / notes<input class="text-input" name="tip"></label>
        <button class="primary" type="submit">Save exercise</button>
      </form>`, '[name="name"]');
  }

  /* ---------- timer UI ---------- */
  // Which tab of the timer screen a timer belongs to. Rest presets and rests between sets are 'rest'.
  const kindOf = (st) => (st.kind === 'countdown' ? (st.rest || st.label === 'Rest' ? 'rest' : 'countdown') : st.kind);
  const KIND_NAME = { rest: 'rest', countdown: 'countdown', intervals: 'interval timer', stopwatch: 'stopwatch' };
  /** The timer screen's dial shows the timer only on its own tab; other tabs start from Ready. */
  const timerOnTab = () => !!timer.state.kind && kindOf(timer.state) === ws.tmode;
  // A timer that starts (from a set, a preset or another device's tab) selects its own tab.
  let lastKind = null;
  function followTimerKind() {
    const k = timer.state.kind ? kindOf(timer.state) : null;
    if (k && k !== lastKind && timer.state.running) ws.tmode = k;
    lastKind = k;
  }

  const REST_HINT = 'Tap a preset to start resting. Sets you check off in a workout start this timer automatically.';
  const REST_HINT_RUNNING = 'Tap a preset to start over with that time.';

  function renderTimer() {
    const tabs = [['rest', 'Rest'], ['countdown', 'Countdown'], ['intervals', 'Intervals'], ['stopwatch', 'Stopwatch']];
    const setup = {
      rest: `<p class="muted small center" id="tRestHint">${REST_HINT}</p>
        <div class="preset-grid">${[30, 45, 60, 90, 120, 180, 240, 300].map((s) => `<button class="preset" data-action="rest-preset" data-secs="${s}">${fmtClock(s * 1000)}</button>`).join('')}</div>`,
      countdown: `<div class="cd-inputs"><label><input type="text" inputmode="numeric" id="cdMin" value="5" aria-label="Minutes"><small>min</small></label><span aria-hidden="true">:</span><label><input type="text" inputmode="numeric" id="cdSec" value="00" aria-label="Seconds"><small>sec</small></label></div>
        <button class="primary wide" data-action="cd-start">Start countdown</button>`,
      intervals: `<div class="preset-grid">
          <button class="preset" data-action="int-preset" data-work="20" data-rest="10" data-rounds="8" data-label="Tabata">Tabata<small>20s / 10s × 8</small></button>
          <button class="preset" data-action="int-preset" data-work="40" data-rest="20" data-rounds="10" data-label="40 / 20">40 / 20<small>× 10 rounds</small></button>
          <button class="preset" data-action="int-preset" data-work="30" data-rest="30" data-rounds="10" data-label="30 / 30">30 / 30<small>× 10 rounds</small></button>
          <button class="preset" data-action="int-preset" data-work="60" data-rest="0" data-rounds="10" data-label="EMOM 10">EMOM 10<small>every minute × 10</small></button>
        </div>
        <div class="int-inputs">
          <label>Work (s)<input type="text" inputmode="numeric" id="intWork" value="45"></label>
          <label>Rest (s)<input type="text" inputmode="numeric" id="intRest" value="15"></label>
          <label>Rounds<input type="text" inputmode="numeric" id="intRounds" value="8"></label>
        </div>
        <button class="primary wide" data-action="int-start">Start intervals</button>`,
      stopwatch: `<button class="primary wide" data-action="sw-start">Start stopwatch</button>`,
    }[ws.tmode];
    return `<div class="wk-page timer-page">
      <div class="seg" role="group" aria-label="Timer type">${tabs.map(([id, l]) => `<button class="${ws.tmode === id ? 'on' : ''}" data-action="tmode" data-id="${id}" aria-pressed="${ws.tmode === id}">${l}</button>`).join('')}</div>
      <div class="timer-face" id="timerFace">
        <svg viewBox="0 0 120 120" class="ring" aria-hidden="true"><circle cx="60" cy="60" r="54" class="ring-bg"/><circle cx="60" cy="60" r="54" class="ring-fg" id="ringFg" pathLength="100"/></svg>
        <div class="face-text"><div id="tLabel" class="t-label">Ready</div><div id="tTime" class="t-time">0:00</div><div id="tSub" class="t-sub"></div></div>
      </div>
      <div class="t-controls" id="tControls">
        <div class="t-main">
          <button class="t-adj" data-action="t-adjust" data-delta="-15" aria-label="15 seconds less" title="15 seconds less">${ADJ_LESS}</button>
          <button class="t-play" data-action="t-toggle" id="tToggle" aria-label="Pause" title="Pause">${icon('pause', { size: 34 })}</button>
          <button class="t-adj" data-action="t-adjust" data-delta="15" aria-label="15 seconds more" title="15 seconds more">${ADJ_MORE}</button>
        </div>
        <div class="t-minor">
          <button class="t-quiet with-icon" data-action="t-skip" id="tSkip">${icon('next', { size: 16 })}<span>Skip</span></button>
          <button class="t-quiet with-icon" data-action="t-stop">${icon('restart', { size: 16 })}<span>Reset</span></button>
        </div>
      </div>
      <p id="tNote" class="muted small center" hidden></p>
      <div id="tSetup">${setup}</div>
      <div class="toggle-row"><label><input type="checkbox" data-field="sound" ${ls.get('bn.sound') !== 'off' ? 'checked' : ''}> Beeps</label></div>
      <section class="watch-card" id="pushCard" aria-label="Apple Watch and lock-screen alerts">${pushLine('Checking alerts…', false)}</section>
    </div>`;
  }

  const pushLine = (text, expandable = true) => `<button class="watch-line" ${expandable ? 'data-action="push-expand" aria-expanded="false"' : 'disabled'}>
      ${icon('watch')}<span class="watch-text">${esc(text)}</span>${expandable ? icon('chevron-down', { size: 18, cls: 'watch-chev' }) : ''}</button>`;

  /**
   * Watch and lock-screen alerts. Open with the setup steps until alerts are on; after that (or
   * once hidden) it's a one-line status you can expand again.
   */
  async function refreshPushCard() {
    const card = $('#pushCard');
    if (!card) return;
    const st = await pushStatus();
    if (!$('#pushCard')) return;
    const pref = ls.get('bn.pushCard');
    const open = pref === 'open' || (pref !== 'closed' && !st.enabled);
    if (!open) {
      card.className = 'watch-card collapsed';
      card.innerHTML = pushLine(st.enabled ? 'Watch and lock-screen alerts are on' : 'Watch and lock-screen alerts are off');
      return;
    }
    const list = st.checks.map((c) => `<li class="${c.ok ? 'ok' : 'no'}">${icon(c.ok ? 'check' : 'close', { size: 16 })}<span>${esc(c.label)}<span class="visually-hidden">${c.ok ? ': done' : ': not yet'}</span></span></li>`).join('');
    const steps = `<ol class="steps small">
        <li>Open BetterNotes from your home server over HTTPS, for example its Tailscale address.</li>
        ${st.isIOS ? '<li>On iPhone (iOS 16.4 or later), tap Share, then Add to Home Screen, and open BetterNotes from the Home Screen.</li>' : ''}
        <li>Come back to this screen, tap Turn on alerts and allow notifications.</li>
      </ol>`;
    card.className = 'card watch-card';
    card.innerHTML = `<div class="watch-head"><span class="card-title with-icon">${icon('watch')}Watch and lock-screen alerts</span>
        <button class="icon-btn" data-action="push-collapse" aria-expanded="true" aria-label="Hide alert setup" title="Hide">${icon('chevron-up')}</button></div>
      <p class="small">When a rest or interval ends, your home server sends a notification. On iPhone it taps your <b>Apple Watch</b> and shows on the lock screen, even with the app closed.</p>
      <ul class="check-list small">${list}</ul>
      ${st.enabled
        ? `<p class="small ok">Alerts are on for this device.</p><div class="card-actions"><button class="ghost small" data-action="push-test">Send a test in 5 seconds</button><button class="ghost small" data-action="push-disable">Turn off</button></div>`
        : st.ready
          ? `<div class="card-actions"><button class="primary small" data-action="push-enable">Turn on alerts</button></div>`
          : steps}
      ${st.isIOS ? '<p class="muted small">Your Watch only taps while the iPhone is locked or asleep. That’s how iOS mirrors notifications.</p>' : ''}`;
  }

  function updateTimerUI() {
    const real = timer.state;
    const mine = timerOnTab();
    // Another tab's timer (running or finished): this dial shows its own Ready state, and the
    // floating bar shows the other one (see updateBar).
    const st = mine ? real : { kind: null, phases: [], idx: 0, running: false, finishedAt: 0, rest: false, label: '', note: '' };
    const ms = mine ? timer.display() : 0;
    const face = $('#timerFace');
    if (face) {
      const note = $('#tNote');
      const other = !mine && timer.active();
      if (note) {
        note.hidden = !other;
        if (other) note.textContent = `A ${KIND_NAME[kindOf(real)]} is running. Starting this one replaces it.`;
      }
      const finished = !st.running && st.finishedAt && !ms;
      // While a rest runs (or is paused) the presets restart it; the "start resting" hint would mislead.
      const restHint = $('#tRestHint');
      const hint = mine && st.kind && !finished ? REST_HINT_RUNNING : REST_HINT;
      if (restHint && restHint.textContent !== hint) restHint.textContent = hint;
      $('#tTime').textContent = fmtClock(ms);
      $('#tLabel').textContent = !st.kind ? 'Ready' : finished ? (st.rest ? 'Rest over' : 'Done') : st.kind === 'intervals' ? st.phases[st.idx]?.label : st.rest ? 'Rest' : st.label;
      const p = st.phases[st.idx];
      $('#tSub').textContent = st.kind === 'intervals' && p?.round ? `Round ${p.round} of ${p.rounds}${st.running ? '' : ' · Paused'}`
        : st.kind && !st.running && !finished ? 'Paused'
        : st.rest ? `Next: ${st.label}${st.note ? `\n${st.note}` : ''}` : '';
      face.dataset.phase = finished ? 'done' : p?.kind || (st.kind === 'stopwatch' ? 'work' : '');
      // The ring shows the time left and drains as it runs. The stopwatch sweeps each minute.
      const left = st.kind === 'stopwatch' ? ((ms / 1000) % 60) / 60 : st.kind ? 1 - timer.progress() : 0;
      const frac = Math.min(1, Math.max(0, left));
      const ring = $('#ringFg');
      ring.style.strokeDashoffset = String(100 - frac * 100);
      ring.classList.toggle('empty', frac < 0.005 && !finished);
      const ctl = $('#tControls');
      ctl.classList.toggle('idle', !mine || !timer.active());
      ctl.classList.toggle('stopwatch', st.kind === 'stopwatch');
      const tg = $('#tToggle');
      const want = st.running ? 'pause' : 'play';
      if (tg.dataset.state !== want) {
        tg.dataset.state = want;
        tg.innerHTML = icon(want, { size: 34 });
        tg.setAttribute('aria-label', st.running ? 'Pause' : 'Resume');
        tg.title = st.running ? 'Pause' : 'Resume';
      }
      const skip = $('#tSkip span');
      if (skip) skip.textContent = st.kind === 'intervals' ? 'Next phase' : st.rest ? 'Skip rest' : 'Skip';
    }
    updateBar();
  }

  let barKey = '';
  let barHideTimer;
  function updateBar() {
    const bar = $('#timerBar');
    const st = timer.state;
    const recentDone = st.kind && !st.running && st.finishedAt && Date.now() - st.finishedAt < 10000;
    // On the timer screen the dial shows the timer, unless another tab is selected: then the bar does.
    const onTimerView = isVisible() && ws.view === 'timer' && (!st.kind || kindOf(st) === ws.tmode);
    const show = !!st.kind && (timer.active() || recentDone) && !onTimerView;
    bar.hidden = !show;
    if (!show) return;
    const key = `${st.kind}|${st.running}|${!!recentDone}|${st.label}|${st.note}`;
    const intervalLabel = () => {
      const p = st.phases[st.idx];
      return `${p?.label || ''}${p?.round ? ` ${p.round}/${p.rounds}` : ''}`;
    };
    if (key !== barKey) {
      barKey = key;
      bar.classList.toggle('done', !!recentDone);
      const adj = st.kind !== 'stopwatch';
      if (recentDone) {
        const msg = st.rest ? 'Rest over' : `${st.label} done`;
        const next = st.rest ? `${st.label}${st.note ? ` · ${st.note}` : ''}` : '';
        bar.innerHTML = `<button class="tb-main" data-t="open" aria-label="${esc(`${msg}. ${next ? `Next: ${next}. ` : ''}Open timer`)}">${icon('check', { size: 20 })}<span class="tb-text"><span class="tb-name">${esc(msg)}</span>${next ? `<span class="tb-next">${esc(next)}</span>` : ''}</span></button>
          <span class="tb-div" aria-hidden="true"></span><button data-t="dismiss" class="tb-stop" aria-label="Dismiss" title="Dismiss">${icon('close', { size: 18 })}</button>`;
        clearTimeout(barHideTimer);
        barHideTimer = setTimeout(updateBar, Math.max(100, 10100 - (Date.now() - st.finishedAt)));
      } else {
        bar.innerHTML = `<button class="tb-main" data-t="open" id="tbMain"><span class="tb-time" id="tbTime"></span><span class="tb-text"><span class="tb-name" id="tbName"></span><span class="tb-next" id="tbNext"></span></span></button>
           ${adj ? `<button data-t="-15" class="tb-adj" aria-label="15 seconds less" title="15 seconds less">${ADJ_LESS}</button>` : ''}
           <button data-t="toggle" aria-label="${st.running ? 'Pause' : 'Resume'}" title="${st.running ? 'Pause' : 'Resume'}">${icon(st.running ? 'pause' : 'play', { size: 22 })}</button>
           ${adj ? `<button data-t="+15" class="tb-adj" aria-label="15 seconds more" title="15 seconds more">${ADJ_MORE}</button>` : ''}
           <span class="tb-div" aria-hidden="true"></span>
           <button data-t="stop" class="tb-stop" aria-label="Stop timer" title="Stop timer">${icon('close', { size: 18 })}</button>`;
      }
    }
    if (!recentDone) {
      const name = st.kind === 'intervals' ? intervalLabel() : st.label;
      const sub = !st.running ? 'Paused' : st.kind === 'intervals' ? st.label : st.note || '';
      $('#tbName').textContent = name;
      $('#tbNext').textContent = sub;
      $('#tbNext').hidden = !$('#tbNext').textContent;
      const t = fmtClock(timer.display());
      $('#tbTime').textContent = t;
      $('#tbMain').setAttribute('aria-label', `${st.rest ? 'Rest' : name}, ${t}${st.kind === 'stopwatch' ? '' : ' left'}${st.rest && st.note ? `. Next: ${st.label}, ${st.note}` : ''}. Open timer`);
    }
  }

  $('#timerBar').addEventListener('click', (e) => {
    const t = e.target.closest('[data-t]')?.dataset.t;
    if (!t) return;
    if (t === 'open') { if (timer.state.kind) ws.tmode = kindOf(timer.state); ctx.openWorkouts('timer'); }
    else if (t === 'toggle') timer.toggle();
    else if (t === 'stop') stopTimer(timer.state.rest ? 'Rest stopped' : 'Timer stopped');
    else if (t === 'dismiss') timer.stop();
    else timer.adjust(+t);
  });

  timer.subscribe(() => {
    const was = ws.tmode;
    followTimerKind();
    if (ws.view === 'timer' && isVisible()) {
      if (was !== ws.tmode) render(); // a timer of another kind started: show its tab
      else updateTimerUI();
    } else updateBar();
  });

  function updateElapsed() {
    const el = $('#wkElapsed');
    const w = active();
    if (el && w) el.textContent = fmtClock(Date.now() - w.startedAt);
  }
  setInterval(updateElapsed, 1000);

  /** Update placeholder suggestions after a set changes (e.g. carry the weight forward). */
  function refreshHints(w, entry, entryEl) {
    const prev = lastPerformance(entry.exerciseId, w.id);
    entry.sets.forEach((s, i) => {
      const h = hints(entry, i, prev, w);
      entryEl.querySelectorAll(`[data-set="${s.id}"] input`).forEach((inp) => { inp.placeholder = h[inp.dataset.field] ?? ''; });
    });
  }

  function refreshSummary(w) {
    const el = $('#wkSummary');
    if (el) el.textContent = summary(w);
  }

  /* ---------- events ---------- */
  function findSet(el) {
    const w = active();
    const entryEl = el.closest('[data-entry]');
    const entry = w?.entries.find((x) => x.id === entryEl?.dataset.entry);
    const setEl = el.closest('[data-set]');
    const set = entry?.sets.find((x) => x.id === setEl?.dataset.set);
    return { w, entry, set, entryEl, setEl };
  }

  /** Runs a [data-action] control, or (from a menu) an action by name with `el` null. */
  async function handleAction(el, act, actId) {
    const a = act || el.dataset.action;
    const id = actId ?? el?.dataset.id;
    const { w, entry, set, setEl } = el ? findSet(el) : {};
    switch (a) {
      case 'start-empty': return startWorkout(null);
      case 'start-routine': return startWorkout(routines().find((r) => r.id === id));
      case 'finish': return finishWorkout();
      case 'discard': return discardWorkout();
      case 'open-timer': return show('timer');
      case 'add-exercise': return openPicker('workout');
      case 'ex-info':
      case 'open-ex': return openExercise(id);
      case 'workout-menu':
        return popMenu(el, [
          { label: 'Open timer', icon: 'timer', onSelect: () => show('timer') },
          { label: 'Finish workout', icon: 'check', onSelect: finishWorkout },
          'sep',
          { label: 'Discard workout…', icon: 'trash', danger: true, onSelect: () => discardWorkout() },
        ], { label: 'Workout options' });
      case 'entry-menu': {
        const i = w.entries.indexOf(entry);
        const move = (d) => () => {
          const j = i + d;
          if (j < 0 || j >= w.entries.length) return;
          [w.entries[i], w.entries[j]] = [w.entries[j], w.entries[i]];
          save('workouts', w);
          render();
          focusIn(`[data-entry="${entry.id}"] .entry-more`);
        };
        return popMenu(el, [
          { label: 'Move up', icon: 'chevron-up', disabled: i === 0, onSelect: move(-1) },
          { label: 'Move down', icon: 'chevron-down', disabled: i === w.entries.length - 1, onSelect: move(1) },
          { label: 'Exercise details', icon: 'info', onSelect: () => openExercise(entry.exerciseId) },
          'sep',
          { label: 'Remove exercise', icon: 'trash', danger: true, onSelect: () => removeEntry(w, entry) },
        ], { label: `Options for ${exById(entry.exerciseId).name}` });
      }
      case 'rest-menu':
        return popMenu(el, REST_OPTIONS.map((r) => ({
          label: r ? fmtClock(r * 1000) : 'Off',
          checked: r === entry.rest,
          onSelect: () => {
            entry.rest = r;
            save('workouts', w);
            const chip = content.querySelector(`[data-entry="${entry.id}"] .rest-chip`);
            if (chip) {
              chip.querySelector('.rest-val').innerHTML = restText(r);
              chip.setAttribute('aria-label', `Rest timer after each set: ${r ? fmtClock(r * 1000) : 'off'}`);
              chip.focus({ preventScroll: true });
            }
          },
        })), { label: 'Rest after each set' });
      case 'set-menu': {
        const n = entry.sets.indexOf(set) + 1;
        return popMenu(el, [
          { label: set.done ? `Mark set ${n} not done` : `Mark set ${n} done`, icon: set.done ? 'undo' : 'check', onSelect: () => setEl.querySelector('.check')?.click() },
          'sep',
          { label: `Remove set ${n}`, icon: 'trash', danger: true, onSelect: () => removeSet(w, entry, set) },
        ], { label: `Set ${n} options`, align: 'start' });
      }
      case 'add-set': {
        const ex = exById(entry.exerciseId);
        const s = newSet(ex.type, entry.sets.at(-1)?.target);
        entry.sets.push(s);
        save('workouts', w);
        render();
        return focusIn(`[data-set="${s.id}"] input`);
      }
      case 'toggle-set': {
        const before = records.prsIn(w, entry.exerciseId);
        if (toggleSet(entry, set, w)) {
          setEl.classList.toggle('done', set.done);
          el.classList.toggle('on', set.done);
          el.setAttribute('aria-pressed', String(set.done));
          setEl.querySelectorAll('input').forEach((inp) => (inp.value = inUnit(set, w)[inp.dataset.field] ?? ''));
          refreshSummary(w);
          refreshHints(w, entry, setEl.closest('[data-entry]'));
          if (set.done) navigator.vibrate?.(30);
          afterTick(w, entry, set, before);
        }
        return;
      }
      case 'time-set': {
        const secs = num(set.secs) ?? num(setEl.querySelector('input').placeholder) ?? 45;
        set.secs = secs;
        save('workouts', w);
        timer.countdown(secs, exById(entry.exerciseId).name);
        render();
        return focusIn(`[data-set="${set.id}"] [data-action="time-set"]`);
      }
      // history
      case 'open-workout': ws.detailId = id; return render();
      case 'open-past': {
        if (!ws.workouts.some((x) => x.id === id)) return;
        setView('history');
        ws.detailId = id;
        return render();
      }
      case 'back-history': return backToHistory();
      case 'go-workout': return show('workout');
      case 'delete-workout': {
        const dw = ws.workouts.find((x) => x.id === id);
        const ok = await confirmSheet({
          title: 'Delete this workout?',
          body: `${dw ? `${dw.name}, ${fmtDate(dw.startedAt)}: ${plural(doneSets(dw), 'set')}` : 'This workout'} will be removed from your history on every device.`,
          confirmLabel: 'Delete workout',
          danger: true,
        });
        if (!ok) return;
        ws.workouts = ws.workouts.filter((x) => x.id !== id);
        records.invalidate();
        await db.remove('workouts', id);
        ws.detailId = null;
        render();
        return toast('Workout deleted');
      }
      case 'detail-menu': {
        // Delete sits behind ⋯ here, as it does on routine cards: never next to Repeat.
        const dw = ws.workouts.find((x) => x.id === id);
        if (!dw) return;
        return popMenu(el, [
          { label: 'Delete workout…', icon: 'trash', danger: true, onSelect: () => handleAction(null, 'delete-workout', id) },
        ], { label: `Options for ${dw.name}` });
      }
      case 'repeat-workout': return startWorkout(null, ws.workouts.find((x) => x.id === id));
      case 'save-as-routine': {
        const src = ws.workouts.find((x) => x.id === id);
        ws.draft = {
          isNew: true,
          id: uid(),
          name: src.name,
          description: '',
          items: src.entries.map((e) => ({ exerciseId: e.exerciseId, sets: e.sets.length, target: num(e.sets[0]?.reps ?? e.sets[0]?.secs ?? e.sets[0]?.mins) ?? '', rest: e.rest })),
        };
        setView('routines');
        return render();
      }
      // routines
      case 'new-routine': ws.draft = { isNew: true, id: uid(), name: '', description: '', items: [] }; return render();
      case 'edit-routine': {
        const r = ws.routines.find((x) => x.id === id);
        ws.draft = JSON.parse(JSON.stringify(r));
        ws.draftBase = JSON.parse(JSON.stringify(r)); // to merge with changes synced while editing
        return render();
      }
      case 'copy-routine': {
        const r = BUILTIN_ROUTINES.find((x) => x.id === id);
        ws.draft = { ...JSON.parse(JSON.stringify(r)), builtIn: false, isNew: true, id: uid(), name: `${r.name} (my version)` };
        return render();
      }
      case 'routine-menu': {
        const r = routines().find((x) => x.id === id);
        if (!r) return;
        return popMenu(el, r.builtIn
          ? [
            { label: 'Start routine', icon: 'play', onSelect: () => startWorkout(r) },
            { label: 'Copy and edit', icon: 'edit', onSelect: () => handleAction(null, 'copy-routine', id) },
          ]
          : [
            { label: 'Start routine', icon: 'play', onSelect: () => startWorkout(r) },
            { label: 'Edit routine', icon: 'edit', onSelect: () => handleAction(null, 'edit-routine', id) },
            'sep',
            { label: 'Delete routine…', icon: 'trash', danger: true, onSelect: () => handleAction(null, 'delete-routine', id) },
          ], { label: `Options for ${r.name}` });
      }
      case 'delete-routine': {
        const r = ws.routines.find((x) => x.id === id);
        const ok = await confirmSheet({ title: `Delete “${r?.name || 'this routine'}”?`, body: 'Workouts you already logged with it stay in your history.', confirmLabel: 'Delete routine', danger: true });
        if (!ok) return;
        ws.routines = ws.routines.filter((x) => x.id !== id);
        await db.remove('routines', id);
        render();
        return toast('Routine deleted');
      }
      case 'add-item': return openPicker('routine');
      case 'item-up':
      case 'item-down':
      case 'item-remove': {
        const i = +el.closest('[data-idx]').dataset.idx;
        const items = ws.draft.items;
        if (a === 'item-remove') items.splice(i, 1);
        else {
          const j = a === 'item-up' ? i - 1 : i + 1;
          if (j >= 0 && j < items.length) [items[i], items[j]] = [items[j], items[i]];
        }
        return render();
      }
      case 'save-draft': {
        const d = ws.draft;
        if (!d.name.trim()) return toast('Give your routine a name.');
        if (!d.items.length) return toast('Add at least one exercise.');
        const now = Date.now();
        let r = { id: d.id, name: d.name.trim(), description: d.description || '', items: d.items.map((it) => ({ exerciseId: it.exerciseId, sets: Math.max(1, num(it.sets) || 1), target: num(it.target) ?? '', rest: num(it.rest) ?? 0 })), createdAt: d.createdAt || now, updatedAt: now };
        // Changed on another device while this draft was open: keep its changes to the fields
        // not edited here. If both changed the same field, theirs is kept as a separate routine.
        const base = d.isNew ? null : ws.draftBase;
        const latest = base && (await db.get('routines', d.id));
        let copied = false;
        if (latest && (latest.updatedAt || 0) !== (base.updatedAt || 0)) {
          const { value, conflict } = merge3(base, r, latest);
          r = { ...value, id: d.id, updatedAt: Math.max(now, (latest.updatedAt || 0) + 1) };
          if (conflict) {
            const copy = { ...latest, id: uid(), name: `${latest.name} (conflicting copy from ${new Date(latest.updatedAt || now).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })})`, createdAt: now, updatedAt: now };
            ws.routines = ws.routines.filter((x) => x.id !== copy.id).concat(copy);
            await db.save('routines', copy);
            copied = true;
          }
        }
        ws.routines = ws.routines.filter((x) => x.id !== r.id).concat(r);
        await db.save('routines', r);
        ws.draft = null;
        ws.draftBase = null;
        toast(copied ? 'Routine saved. It was also changed on another device; that version is kept as a copy.' : 'Routine saved', copied ? 6000 : undefined);
        return render();
      }
      case 'cancel-draft': ws.draft = null; ws.draftBase = null; return render();
      // library
      case 'lib-cat': ws.lib.cat = id; return render();
      case 'new-exercise': return openNewExercise();
      // modal
      case 'close-modal': {
        const target = ws.picker?.target;
        closeModal();
        if (target) render();
        return;
      }
      case 'pick-cat': ws.picker.cat = id; return renderPickList();
      case 'prog-range': progRange = id; drawChart(); return el.focus({ preventScroll: true });
      case 'open-session': {
        if (!ws.workouts.some((x) => x.id === id)) return;
        modalReturn = null;
        closeModal();
        ws.detailId = id;
        setView('history');
        render();
        // Keyboard focus to the way back: the top bar's back button on a phone, the link on a desk.
        return requestAnimationFrame(() => {
          const back = $('#wkTopBack');
          (back && back.offsetParent ? back : content.querySelector('.back-link'))?.focus({ preventScroll: true });
        });
      }
      case 'pick': {
        if (ws.picker.target === 'workout') addToWorkout(id);
        else ws.draft.items.push({ exerciseId: id, sets: exById(id).type === 'cardio' ? 1 : 3, target: exById(id).type === 'cardio' ? 20 : exById(id).type === 'timed' ? 45 : 10, rest: exById(id).type === 'cardio' ? 0 : settings().rest });
        ws.picker.added.add(id);
        el.classList.add('added');
        el.setAttribute('aria-pressed', 'true');
        el.querySelector('.ex-add').innerHTML = icon('check');
        return;
      }
      case 'add-to-workout': addToWorkout(id); closeModal(); toast('Added to workout'); setView('workout'); return render();
      case 'goto-entry': {
        modalReturn = null;
        closeModal();
        setView('workout');
        render();
        const entryEl = content.querySelector(`[data-entry="${CSS.escape(id)}"]`);
        if (!entryEl) return;
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        entryEl.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
        return entryEl.querySelector('.entry-title')?.focus({ preventScroll: true });
      }
      case 'start-with': {
        closeModal();
        await startWorkout(null);
        addToWorkout(id);
        return render();
      }
      case 'delete-custom': {
        const ok = await confirmSheet({ title: `Delete “${exById(id).name}”?`, body: 'Workouts you already logged keep their numbers.', confirmLabel: 'Delete exercise', danger: true });
        if (!ok) return;
        ws.custom = ws.custom.filter((x) => x.id !== id);
        await db.remove('exercises', id);
        rebuildMap();
        records.invalidate();
        closeModal();
        return render();
      }
      // timer
      case 'tmode': ws.tmode = id; return render();
      case 'rest-preset': return timer.countdown(+el.dataset.secs, 'Rest');
      case 'cd-start': {
        const secs = (num($('#cdMin').value) || 0) * 60 + (num($('#cdSec').value) || 0);
        if (secs > 0) timer.countdown(secs, 'Countdown');
        return;
      }
      case 'int-preset': return timer.intervals({ work: +el.dataset.work, rest: +el.dataset.rest, rounds: +el.dataset.rounds, label: el.dataset.label });
      case 'int-start': {
        const work = num($('#intWork').value);
        const rounds = num($('#intRounds').value);
        if (!work || !rounds) return toast('Enter work seconds and rounds.');
        return timer.intervals({ work, rest: num($('#intRest').value) || 0, rounds });
      }
      case 'sw-start': return timer.stopwatch();
      case 't-toggle': return timer.toggle();
      case 't-adjust': return timer.adjust(+el.dataset.delta);
      case 't-skip': {
        const snap = timer.snapshot();
        timer.skip();
        if (snap && !timer.state.kind) toast(snap.rest ? 'Rest skipped' : 'Timer ended', { action: 'Undo', onAction: () => { if (!timer.state.kind) timer.restore(snap); } });
        return;
      }
      case 't-stop': return stopTimer('Timer reset');
      case 'push-expand': ls.set('bn.pushCard', 'open'); await refreshPushCard(); return $('#pushCard [data-action="push-collapse"]')?.focus();
      case 'push-collapse': ls.set('bn.pushCard', 'closed'); await refreshPushCard(); return $('#pushCard .watch-line')?.focus();
      case 'push-enable':
        try { await enablePush(); ls.set('bn.pushCard', 'open'); toast('Alerts are on. Send a test to try them.'); } catch (err) { toast(err.message, 5000); }
        return refreshPushCard();
      case 'push-disable': await disablePush(); return refreshPushCard();
      case 'push-test':
        schedulePush([{ delay: 5000, title: 'BetterNotes test alert', body: 'Your timer alerts are working. Lock your phone to feel it on your watch.' }]);
        return toast('Test alert in 5 seconds. Lock your phone now.');
    }
  }

  function backToHistory() {
    const from = ws.detailId;
    ws.detailId = null;
    render();
    focusIn(`[data-action="open-workout"][data-id="${from}"]`, true);
  }
  $('#wkTopBack')?.addEventListener('click', backToHistory);

  function onClick(e) {
    const el = e.target.closest('[data-action]');
    if (el && !el.disabled) handleAction(el);
  }
  pane.addEventListener('click', onClick);
  modalCard.addEventListener('click', onClick);
  // Esc or a tap on the backdrop closes the sheet the same way its Done/close button does.
  // (The old code assigned to an element's read-only `dataset` and threw, so the sheet stayed open.)
  function dismissModal() {
    const target = ws.picker?.target;
    closeModal();
    if (target) render();
  }
  modal.addEventListener('click', (e) => { if (e.target === modal) dismissModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) dismissModal(); });
  document.querySelectorAll('[data-wview]').forEach((b) => b.addEventListener('click', () => show(b.dataset.wview)));

  function onInput(e) {
    const el = e.target;
    const f = el.dataset.field;
    if (!f) return;
    // Text inputs are handled on 'input'; a late 'change' (on blur) would re-render under the pointer.
    if (e.type === 'change' && el.tagName === 'INPUT' && el.type !== 'checkbox') return;
    const { w, entry, set } = findSet(el);
    if (f === 'wname') { w.name = el.value; return save('workouts', w); }
    if (f === 'wnotes') { w.notes = el.value; return save('workouts', w); }
    if (f === 'rest') { entry.rest = +el.value; return save('workouts', w); }
    if (set && f in set) {
      const v = el.value.replace(',', '.').replace(/[^\d.]/g, '');
      if (el.value !== v) el.value = v;
      if (v === inUnit(set, w)[f]) return; // nothing typed: a converted number stays what was really logged
      putValues(set, w, { [f]: v });
      if (set.done) paintPRs(w, entry.exerciseId);
      return save('workouts', w);
    }
    if (f === 'libq') { ws.lib.q = el.value; return renderLibList(); }
    if (f === 'pickq') { ws.picker.q = el.value; return renderPickList(); }
    if (f === 'rname') ws.draft.name = el.value;
    if (f === 'rdesc') ws.draft.description = el.value;
    if (f.startsWith('i')) {
      const item = ws.draft.items[+el.closest('[data-idx]').dataset.idx];
      item[{ isets: 'sets', itarget: 'target', irest: 'rest' }[f]] = el.value;
    }
    if (f === 'sound') { try { localStorage.setItem('bn.sound', el.checked ? 'on' : 'off'); } catch { /* ignore */ } timer.unlockAudio(); if (el.checked) timer.beep(); }
  }
  pane.addEventListener('input', onInput);
  pane.addEventListener('change', onInput);
  modalCard.addEventListener('input', onInput);

  modalCard.addEventListener('submit', async (e) => {
    if (e.target.id !== 'customExForm') return;
    e.preventDefault();
    const f = new FormData(e.target);
    const cat = CATEGORIES.find((c) => c.id === f.get('category'));
    const ex = {
      id: `c-${uid()}`,
      name: String(f.get('name')).trim(),
      category: cat.id,
      equipment: String(f.get('equipment')).trim() || cat.equip,
      muscles: String(f.get('muscles')).split(',').map((m) => m.trim()).filter(Boolean),
      type: f.get('type'),
      tip: String(f.get('tip')).trim(),
      custom: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (!ex.muscles.length) ex.muscles = ['Full Body'];
    ws.custom.push(ex);
    await db.save('exercises', ex);
    rebuildMap();
    closeModal();
    ws.lib.cat = 'custom';
    render();
    toast('Exercise added');
  });

  /* ---------- public ---------- */
  async function reload() {
    const [workouts, routinesList, custom] = await Promise.all([db.all('workouts'), db.all('routines'), db.all('exercises')]);
    // Unsaved edits to the active workout (a save still waiting): merge them field by field with
    // what the sync brought, so neither side's sets or notes are lost. The save then writes that.
    const pendingActive = active() && saveTimers.has(active().id) ? active() : null;
    const fixW = (w) => ({ name: 'Workout', notes: '', startedAt: w.createdAt || 0, ...w, entries: (Array.isArray(w.entries) ? w.entries : []).map((e) => ({ rest: 0, ...e, sets: Array.isArray(e.sets) ? e.sets : [] })) });
    ws.workouts = workouts.map((w) => {
      const fresh = fixW(w);
      if (!pendingActive || w.id !== pendingActive.id) return fresh;
      if (fresh.updatedAt === pendingActive.updatedAt || activeBase?.id !== w.id) return pendingActive;
      const { value } = merge3(JSON.parse(activeBase.json), pendingActive, fresh);
      return { ...value, updatedAt: Math.max(Date.now(), (fresh.updatedAt || 0) + 1) };
    });
    ws.routines = routinesList.map((r) => ({ name: 'Routine', ...r, items: Array.isArray(r.items) ? r.items : [] }));
    records.invalidate();
    shownUnit ||= unit();
    ws.custom = custom.filter((e) => e.name).map((e) => ({ category: 'machine', equipment: '', type: 'strength', ...e, muscles: Array.isArray(e.muscles) ? e.muscles : [] }));
    rebuildMap();
    const a = active();
    if (a && !saveTimers.has(a.id)) activeBase = { id: a.id, json: JSON.stringify(a) };
    else if (a && pendingActive?.id === a.id) {
      const stored = workouts.find((w) => w.id === a.id);
      if (stored) activeBase = { id: a.id, json: JSON.stringify(fixW(stored)) };
    }
    const focused = document.activeElement;
    const typing = pane.contains(focused) && focused.matches('input, textarea');
    if (isVisible() && !typing) render();
  }

  /**
   * keep: a finger has just dragged Workouts into view (prepare() drew it then), so leave the page
   * as it is rather than redraw it under the finger.
   */
  function show(view, { keep = false } = {}) {
    if (!VIEWS.includes(view)) view = 'workout';
    if (ws.view !== view) { ws.detailId = null; keep = false; }
    ws.view = view;
    try { localStorage.setItem('bn.wview', view); } catch { /* ignore */ }
    if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
    ctx.openWorkouts(null, { swipe: keep });
    // Once Workouts is the section showing (js/app.js setMode): render and start at the top.
    ctx.afterMode(() => {
      if (keep && content.firstChild) { updateBar(); if (ws.view === 'timer') updateTimerUI(); }
      else { render(); content.scrollTop = 0; }
    });
  }

  /** A finger is about to drag Workouts into view: draw it as it will look, from the top. */
  function prepare() {
    render();
    content.scrollTop = 0;
  }

  return { reload, show, prepare, view: () => ws.view, render, updateBar, views: VIEWS, hasActive: () => !!active(), exportData: () => ({ workouts: ws.workouts, routines: ws.routines, exercises: ws.custom }) };
}
