// Personal records and progress per exercise, computed from logged workouts. Pure functions and
// an in-memory cache: no DOM and nothing stored, so it can be tested in Node and can never
// disagree with the workouts it was computed from.
//
// What counts:
//   - Only sets that are checked off (`done`), in finished workouts (`endedAt`), make records.
//   - A set in a workout is a new record (PR) when it beats the best of every finished workout
//     that started EARLIER. The first time you log an exercise (or the first time a kind of
//     record has a value, e.g. the first weighted set) there is nothing to beat, so it is not a
//     PR: it becomes the record that later workouts have to beat. Ties are not records.
//   - Within one workout, each kind of record is credited to the first set that reached that
//     workout's best, so two sets never both claim "heaviest weight".
//
// Units: sets hold plain numbers, typed in whatever unit Settings had at the time. Workouts
// finished from this version on carry `unit` ('lb' or 'kg'; distance is mi or km with it), and
// their numbers are converted to the current setting here. A set typed after Settings changed
// mid-workout carries its own `unit`. Older workouts have no unit. They
// are taken to be in the unit of the oldest workout that has one (the setting when this version
// arrived), or, before any workout has one, in the current unit, as the rest of the app shows them.

export const KG_PER_LB = 0.45359237;
export const KM_PER_MI = 1.609344;

/** Record kinds per exercise type, strongest first (the toast names the strongest one broken). */
export const KINDS = {
  strength: ['e1rm', 'heavy', 'vol', 'reps'],
  bodyweight: ['reps', 'total'],
  timed: ['secs'],
  cardio: ['dist', 'pace', 'mins'],
};
/** Records that belong to a whole workout rather than one set. */
const WORKOUT_LEVEL = new Set(['total']);
/** Lower is better. */
const LOWER = new Set(['pace']);

export const LABELS = {
  e1rm: 'Est. 1RM',
  heavy: 'Heaviest weight',
  vol: 'Best set volume',
  reps: 'Most reps',
  total: 'Most reps in a workout',
  secs: 'Longest time',
  dist: 'Longest distance',
  pace: 'Best pace',
  mins: 'Longest time',
};

const num = (v) => (v === '' || v == null || isNaN(+v) ? null : +v);
const EPS = 1e-6;
const better = (k, a, b, tol = EPS) => (b == null ? a != null : a != null && (LOWER.has(k) ? a < b - tol : a > b + tol));

/** Suggestions converted from the other unit are rounded to these decimals (js/workouts.js inUnit). */
export const HINT_DEC = { w: 1, d: 2 };
const HALF = { w: 0.5 / 10 ** HINT_DEC.w, d: 0.5 / 10 ** HINT_DEC.d };
/** How much of a set's value may be that rounding: half a step, in the unit the set was logged in. */
function rounding(k, v, f) {
  const w = HALF.w * f.w;
  if (k === 'heavy') return w;
  if (k === 'vol') return w * v.reps;
  if (k === 'e1rm') return epley(w, v.reps);
  if (k === 'dist') return HALF.d * f.d;
  if (k === 'pace') return v.dist > HALF.d * f.d ? v.mins / (v.dist - HALF.d * f.d) - v.pace : 0;
  return 0;
}
/**
 * Does best `a` ({ v, u: unit logged in, tol }) beat the earlier `b`? Logged in different units,
 * a difference that is only the rounding of the converted suggestion doesn't count.
 */
const beats = (k, a, b) => better(k, a?.v, b?.v, a && b && a.u !== b.u ? a.tol + EPS : EPS);

/**
 * Estimated one-rep max (Epley): w × (1 + reps / 30), for 1–12 reps; past 12 it isn't
 * meaningful. A single is its own 1RM (Epley would add 3%).
 */
export function epley(w, reps) {
  if (!(w > 0) || !(reps >= 1) || reps > 12) return null;
  return reps === 1 ? w : w * (1 + reps / 30);
}

/** Factor to turn numbers logged in `from` ('lb'|'kg') into `to`. Distance follows the same setting. */
export function factors(from, to) {
  if (!from || from === to) return { w: 1, d: 1 };
  return to === 'kg' ? { w: KG_PER_LB, d: KM_PER_MI } : { w: 1 / KG_PER_LB, d: 1 / KM_PER_MI };
}

/** Values of one done set, in the current unit. Only the kinds that apply are present. */
export function setValues(s, type, f = { w: 1, d: 1 }) {
  const v = {};
  if (type === 'strength') {
    const reps = num(s.reps);
    const w = num(s.weight) == null ? null : num(s.weight) * f.w;
    if (reps > 0) v.reps = reps;
    if (w > 0 && reps > 0) {
      v.heavy = w;
      v.vol = w * reps;
      const e = epley(w, reps);
      if (e != null) v.e1rm = e;
    }
    v.w = w;
  } else if (type === 'bodyweight') {
    const reps = num(s.reps);
    if (reps > 0) v.reps = reps;
  } else if (type === 'timed') {
    const secs = num(s.secs);
    if (secs > 0) v.secs = secs;
  } else {
    const mins = num(s.mins);
    const dist = num(s.distance) == null ? null : num(s.distance) * f.d;
    if (mins > 0) v.mins = mins;
    if (dist > 0) v.dist = dist;
    if (mins > 0 && dist > 0) v.pace = mins / dist;
  }
  return v;
}

/** The unit a workout's numbers are in; null if it was never noted (then: the current one). */
const loggedUnit = (w, legacyUnit) => w.unit || (w.endedAt ? legacyUnit : null);

/**
 * One workout's sets of one exercise (every entry of it), with the best of each kind.
 * `sets` are the done sets; `best[k]` = { v, i } (i: index into sets, -1 for workout-level).
 */
export function session(w, exId, type, unit, legacyUnit = null) {
  const from = loggedUnit(w, legacyUnit) || unit;
  const sets = [];
  for (const e of w.entries || []) {
    if (e.exerciseId !== exId) continue;
    for (const s of e.sets || []) if (s.done) { const u = s.unit || from; const f = factors(u, unit); sets.push({ s, u, f, v: setValues(s, type, f) }); }
  }
  if (!sets.length) return null;
  const best = {};
  for (const k of KINDS[type] || KINDS.strength) {
    if (k === 'total') {
      const t = sets.reduce((a, x) => a + (x.v.reps || 0), 0);
      if (t > 0) best.total = { v: t, i: -1 };
      continue;
    }
    sets.forEach((x, i) => {
      if (x.v[k] == null) return;
      const a = { v: x.v[k], i, u: x.u, tol: rounding(k, x.v, x.f) };
      if (beats(k, a, best[k])) best[k] = a;
    });
  }
  return { id: w.id, date: w.startedAt || 0, sets, best };
}

/**
 * The main number to chart for an exercise: Est. 1RM for weight × reps (or heaviest weight,
 * then reps, when no set qualifies), reps for reps-only, time for timed, distance for cardio
 * (or minutes when no distance was ever logged).
 */
export function chartKind(type, sessions) {
  const has = (k) => sessions.some((x) => x.best[k]);
  if (type === 'strength') return has('e1rm') ? 'e1rm' : has('heavy') ? 'heavy' : 'reps';
  if (type === 'bodyweight') return 'reps';
  if (type === 'timed') return 'secs';
  return has('dist') ? 'dist' : 'mins';
}

/**
 * Records with an in-memory cache. `invalidate()` after finished workouts change (finish,
 * reopen, delete, sync); the active workout never goes in the cache, it is compared live.
 *   getWorkouts(): all workout records    typeOf(exId): 'strength'|'bodyweight'|'timed'|'cardio'
 *   unit(): 'lb'|'kg'
 */
export function createRecords({ getWorkouts, typeOf, unit }) {
  let byEx = null; // exId -> finished workouts that have it, oldest first
  let legacy = null; // unit assumed for finished workouts saved without one
  const cache = new Map(); // `${exId}|${unit}` -> summary

  function index() {
    if (byEx) return byEx;
    byEx = new Map();
    const done = getWorkouts().filter((w) => w.endedAt).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    legacy = done.find((w) => w.unit === 'lb' || w.unit === 'kg')?.unit || null;
    for (const w of done) {
      const seen = new Set();
      for (const e of w.entries || []) {
        if (seen.has(e.exerciseId) || !(e.sets || []).some((s) => s.done)) continue;
        seen.add(e.exerciseId);
        if (!byEx.has(e.exerciseId)) byEx.set(e.exerciseId, []);
        byEx.get(e.exerciseId).push(w);
      }
    }
    return byEx;
  }

  /**
   * Everything about one exercise: sessions oldest first, all-time records, and `before[i]`,
   * the best of each kind over sessions[0..i-1] (what session i had to beat).
   */
  function summary(exId) {
    const u = unit();
    const key = `${exId}|${u}`;
    if (cache.has(key)) return cache.get(key);
    const type = typeOf(exId);
    const kinds = KINDS[type] || KINDS.strength;
    const sessions = (index().get(exId) || []).map((w) => session(w, exId, type, u, legacy)).filter(Boolean);
    const before = [];
    const records = {};
    sessions.forEach((x) => {
      before.push({ ...records });
      for (const k of kinds) {
        const b = x.best[k];
        if (b && beats(k, b, records[k])) records[k] = { v: b.v, u: b.u, date: x.date, id: x.id, set: b.i >= 0 ? x.sets[b.i].v : null };
      }
    });
    const out = { exId, type, kinds, sessions, records, before, chart: chartKind(type, sessions) };
    cache.set(key, out);
    return out;
  }

  /** What a workout starting at `date` (not yet in the cache, e.g. the active one) has to beat. */
  function priorBest(exId, date, excludeId) {
    const s = summary(exId);
    let i = 0;
    while (i < s.sessions.length && s.sessions[i].date < date && s.sessions[i].id !== excludeId) i++;
    // sessions are oldest first: everything before i started earlier
    if (i === s.sessions.length) return s.records;
    return s.before[i] || {};
  }

  /**
   * New records set in workout `w` (finished or active).
   * Returns [{ exId, kind, v, setId|null }], strongest kind first within each exercise.
   */
  function prsIn(w, onlyExId) {
    const out = [];
    const ids = [...new Set((w.entries || []).map((e) => e.exerciseId))].filter((id) => !onlyExId || id === onlyExId);
    for (const exId of ids) {
      const type = typeOf(exId);
      index();
      const x = session(w, exId, type, unit(), legacy);
      if (!x) continue;
      const prior = priorBest(exId, w.startedAt || 0, w.id);
      for (const k of KINDS[type] || KINDS.strength) {
        const b = x.best[k];
        if (!b || !prior[k]) continue; // nothing earlier to beat: a first is not a record
        if (beats(k, b, prior[k])) out.push({ exId, kind: k, v: b.v, setId: WORKOUT_LEVEL.has(k) ? null : x.sets[b.i].s.id, workoutLevel: WORKOUT_LEVEL.has(k) });
      }
    }
    return out;
  }

  /** Factors from the unit set `s` of workout `w` was logged in to the current one. */
  function unitFactors(w, s) {
    index();
    return factors(s.unit || loggedUnit(w, legacy), unit());
  }

  return {
    summary,
    prsIn,
    unitFactors,
    invalidate() { byEx = null; cache.clear(); },
  };
}

/* ---------- formatting (plain strings; callers escape) ---------- */

/** 185, 102.5, 1,480: at most one decimal, grouped. */
export function fmtNum(v, dec = 1) {
  const r = Math.round(v * 10 ** dec) / 10 ** dec;
  return r.toLocaleString(undefined, { maximumFractionDigits: dec });
}
/** 45s, 1:30, 1:02:05 */
export function fmtSecs(s) {
  s = Math.round(s);
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
/**
 * A length of time in words, the one style the whole app uses (workouts and audiobooks):
 * "<1 min", "54 min", "1 h", "1 h 6 min", "12 h 4 min". Rounded to the minute.
 */
export function fmtDuration(secs) {
  if (!(secs >= 60)) return '<1 min';
  const m = Math.round(secs / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}
/** Pace in minutes per mile/km as 9:05. */
export const fmtPace = (minPer) => fmtSecs(minPer * 60).replace(/s$/, '').replace(/^(\d+)$/, '0:$1');

/** A record value with its unit: "185 lb", "15 reps", "2:15", "3.1 mi", "9:05 /mi". */
export function fmtValue(kind, v, unit) {
  const du = unit === 'kg' ? 'km' : 'mi';
  switch (kind) {
    case 'e1rm': return `${fmtNum(v, 0)} ${unit}`;
    case 'heavy': return `${fmtNum(v)} ${unit}`;
    case 'vol': return `${fmtNum(v, 0)} ${unit}`;
    case 'reps': case 'total': return `${fmtNum(v, 0)} ${v === 1 ? 'rep' : 'reps'}`;
    case 'secs': return fmtSecs(v);
    case 'dist': return `${fmtNum(v, 2)} ${du}`;
    case 'pace': return `${fmtPace(v)} /${du}`;
    case 'mins': return `${fmtNum(v)} min`;
    default: return fmtNum(v);
  }
}

/** One set as text from its converted values: "185 lb × 6", "12 reps", "45s", "20 min · 2.1 mi". */
export function fmtSetValues(v, type, unit) {
  const du = unit === 'kg' ? 'km' : 'mi';
  if (type === 'strength') return v.w > 0 ? `${fmtNum(v.w)} ${unit} × ${v.reps ?? 0}` : `${v.reps ?? 0} reps`;
  if (type === 'bodyweight') return `${v.reps ?? 0} reps`;
  if (type === 'timed') return fmtSecs(v.secs ?? 0);
  return [v.mins != null && `${fmtNum(v.mins)} min`, v.dist != null && `${fmtNum(v.dist, 2)} ${du}`].filter(Boolean).join(' · ') || '—';
}

/** The set that best represents a session: the one holding its charted kind (or its first set). */
export function bestSet(x, kind) {
  const b = x.best[kind];
  return b && b.i >= 0 ? x.sets[b.i].v : x.sets[0].v;
}

/** Kinds of record that session `i` of a summary set (beat everything before it). */
export function sessionPRs(sum, i) {
  const x = sum.sessions[i];
  const prior = sum.before[i] || {};
  return sum.kinds.filter((k) => x.best[k] && prior[k] && beats(k, x.best[k], prior[k]));
}
