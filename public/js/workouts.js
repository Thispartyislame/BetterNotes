// Workouts: log sets, routines, history, exercise library and the set/rest timer.
import { db } from './db.js';
import { escapeHTML as esc } from './sanitize.js';
import { CATEGORIES, EXERCISES, BUILTIN_ROUTINES } from './exercises.js';
import { timer, fmtClock } from './timer.js';
import { pushStatus, enablePush, disablePush, schedulePush } from './push.js';

const $ = (s) => document.querySelector(s);
const REST_OPTIONS = [0, 30, 45, 60, 75, 90, 120, 150, 180, 240, 300];
const VIEWS = ['workout', 'timer', 'history', 'routines', 'exercises'];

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
  let exMap = new Map();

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
  const fmtDur = (ms) => {
    const m = Math.round(ms / 60000);
    return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m} min`;
  };

  function rebuildMap() {
    exMap = new Map(allExercises().map((e) => [e.id, e]));
  }

  function save(store, rec, delay = 400) {
    rec.updatedAt = Date.now();
    clearTimeout(saveTimers.get(rec.id));
    saveTimers.set(rec.id, setTimeout(() => { saveTimers.delete(rec.id); db.save(store, rec); }, delay));
  }
  function flushSaves() {
    for (const [id, t] of saveTimers) {
      clearTimeout(t);
      const rec = ws.workouts.find((w) => w.id === id) || ws.routines.find((r) => r.id === id);
      if (rec) db.save(ws.workouts.includes(rec) ? 'workouts' : 'routines', rec);
    }
    saveTimers.clear();
  }
  window.addEventListener('pagehide', flushSaves);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flushSaves());

  function fmtSet(s, type) {
    if (type === 'strength') return `${num(s.weight) ?? 0} ${unit()} × ${num(s.reps) ?? 0}`;
    if (type === 'bodyweight') return `${num(s.reps) ?? 0} reps`;
    if (type === 'timed') return `${num(s.secs) ?? 0}s`;
    return [num(s.mins) != null && `${s.mins} min`, num(s.distance) != null && `${s.distance} ${distUnit()}`, num(s.level) != null && `L${s.level}`].filter(Boolean).join(' · ') || '—';
  }

  function lastPerformance(exId, excludeId) {
    const done = ws.workouts.filter((w) => w.endedAt && w.id !== excludeId).sort((a, b) => b.startedAt - a.startedAt);
    for (const w of done) {
      const e = w.entries.find((x) => x.exerciseId === exId && x.sets.some((s) => s.done));
      if (e) return { date: w.startedAt, sets: e.sets.filter((s) => s.done) };
    }
    return null;
  }

  const volume = (w) =>
    w.entries.reduce((sum, e) => sum + (exById(e.exerciseId).type === 'strength' ? e.sets.filter((s) => s.done).reduce((a, s) => a + (num(s.weight) || 0) * (num(s.reps) || 0), 0) : 0), 0);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const doneSets = (w) => w.entries.reduce((a, e) => a + e.sets.filter((s) => s.done).length, 0);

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
  function hints(entry, i, prev) {
    const ex = exById(entry.exerciseId);
    const s = entry.sets[i];
    // Carry forward the set you just did; otherwise suggest last session's numbers.
    const before = i > 0 && entry.sets[i - 1].done ? entry.sets[i - 1] : null;
    const p = before || prev?.sets[Math.min(i, prev.sets.length - 1)];
    if (ex.type === 'strength' || ex.type === 'bodyweight') return { weight: p?.weight ?? '', reps: s.target || p?.reps || '' };
    if (ex.type === 'timed') return { secs: s.target || p?.secs || '' };
    return { mins: s.target || p?.mins || '', distance: p?.distance ?? '', level: p?.level ?? '' };
  }

  /* ---------- workout actions ---------- */
  async function startWorkout(routine, fromWorkout) {
    if (active()) {
      ws.view = 'workout';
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
    const hasVal = (s) => ['weight', 'reps', 'secs', 'mins', 'distance'].some((k) => num(s[k]) != null);
    const unchecked = w.entries.flatMap((e) => e.sets.filter((s) => !s.done && hasVal(s)));
    if (unchecked.length && confirm(`${unchecked.length} set(s) have numbers but aren’t checked off. Count them as done?`)) unchecked.forEach((s) => (s.done = true));
    w.entries.forEach((e) => (e.sets = e.sets.filter((s) => s.done)));
    w.entries = w.entries.filter((e) => e.sets.length);
    if (!w.entries.length) {
      if (!confirm('No completed sets. Discard this workout?')) return render();
      return discardWorkout(true);
    }
    w.endedAt = Date.now();
    clearTimeout(saveTimers.get(w.id));
    saveTimers.delete(w.id);
    w.updatedAt = Date.now();
    await db.save('workouts', w);
    if (timer.state.kind === 'countdown') timer.stop();
    ws.view = 'history';
    ws.detailId = w.id;
    render();
    toast(`Workout saved. ${doneSets(w)} sets in ${fmtDur(w.endedAt - w.startedAt)} 💪`);
  }

  async function discardWorkout(skipConfirm) {
    const w = active();
    if (!w || (!skipConfirm && !confirm('Discard this workout? Logged sets will be lost.'))) return;
    clearTimeout(saveTimers.get(w.id));
    saveTimers.delete(w.id);
    ws.workouts = ws.workouts.filter((x) => x.id !== w.id);
    await db.remove('workouts', w.id);
    render();
  }

  function addToWorkout(exId) {
    const w = active();
    if (!w) return;
    w.entries.push(newEntry(exId));
    save('workouts', w);
  }

  function toggleSet(entry, set, w) {
    const ex = exById(entry.exerciseId);
    if (!set.done) {
      const i = entry.sets.indexOf(set);
      const h = hints(entry, i, lastPerformance(entry.exerciseId, w.id));
      for (const [k, v] of Object.entries(h)) if (num(set[k]) == null && v !== '' && v != null) set[k] = v;
      const need = ex.type === 'cardio' ? 'mins' : ex.type === 'timed' ? 'secs' : 'reps';
      if (num(set[need]) == null) { toast(`Enter ${need === 'mins' ? 'minutes' : need === 'secs' ? 'seconds' : 'reps'} first.`); return false; }
      set.done = true;
      const isLast = w.entries.at(-1) === entry && entry.sets.at(-1) === set;
      if (entry.rest > 0 && !isLast) timer.countdown(entry.rest, `Rest · ${ex.name}`);
    } else {
      set.done = false;
    }
    save('workouts', w);
    return true;
  }

  /* ---------- rendering ---------- */
  function render() {
    document.querySelectorAll('[data-wview]').forEach((b) => b.classList.toggle('active', b.dataset.wview === ws.view));
    $('#wkTopTitle').textContent = { workout: 'Workout', timer: 'Timer', history: 'History', routines: 'Routines', exercises: 'Exercises' }[ws.view];
    let html = '';
    if (ws.view === 'workout') html = active() ? renderActive() : renderStart();
    else if (ws.view === 'timer') html = renderTimer();
    else if (ws.view === 'history') html = ws.detailId ? renderDetail() : renderHistory();
    else if (ws.view === 'routines') html = ws.draft ? renderDraft() : renderRoutines();
    else html = renderLibrary();
    content.innerHTML = html;
    if (ws.view === 'timer') { updateTimerUI(); refreshPushCard(); }
    if (ws.view === 'exercises') renderLibList();
    updateElapsed();
    updateBar();
  }

  function renderStart() {
    const done = ws.workouts.filter((w) => w.endedAt);
    const weekStart = new Date();
    weekStart.setHours(0, 0, 0, 0);
    weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
    const thisWeek = done.filter((w) => w.startedAt >= weekStart.getTime()).length;
    const last = [...done].sort((a, b) => b.startedAt - a.startedAt)[0];
    return `<div class="wk-page">
      <h1 class="wk-h1">Ready to train?</h1>
      <div class="stat-row">
        <div class="stat"><b>${thisWeek}</b><span>this week</span></div>
        <div class="stat"><b>${done.length}</b><span>total workouts</span></div>
        <div class="stat"><b>${last ? esc(fmtDate(last.startedAt, { month: 'short', day: 'numeric' })) : '—'}</b><span>last workout</span></div>
      </div>
      <button class="primary big" data-action="start-empty">＋ Start empty workout</button>
      <h2 class="wk-h2">Start from a routine</h2>
      <div class="card-grid">${routines().map(routineCard).join('')}</div>
    </div>`;
  }

  function routineCard(r, opts = {}) {
    const names = r.items.map((it) => exById(it.exerciseId).name);
    const uniq = [...new Set(names)];
    return `<div class="card">
      <div class="card-title">${esc(r.name)} ${r.builtIn ? '<span class="badge">Built-in</span>' : ''}</div>
      ${r.description ? `<p class="muted small">${esc(r.description)}</p>` : ''}
      <p class="small ex-names">${uniq.slice(0, 5).map(esc).join(' · ')}${uniq.length > 5 ? ` +${uniq.length - 5} more` : ''}</p>
      <div class="card-actions">
        <button class="primary small" data-action="start-routine" data-id="${esc(r.id)}">Start</button>
        ${opts.manage ? (r.builtIn ? `<button class="ghost small" data-action="copy-routine" data-id="${esc(r.id)}">Copy & edit</button>` : `<button class="ghost small" data-action="edit-routine" data-id="${esc(r.id)}">Edit</button><button class="ghost small danger-text" data-action="delete-routine" data-id="${esc(r.id)}">Delete</button>`) : ''}
      </div>
    </div>`;
  }

  function renderActive() {
    const w = active();
    return `<div class="wk-page">
      <div class="wk-head">
        <div class="wk-head-main">
          <input class="wk-name" data-field="wname" value="${esc(w.name)}" aria-label="Workout name">
          <div class="muted small"><span id="wkElapsed">0:00</span> · <span id="wkSummary">${plural(doneSets(w), 'set')} · ${Math.round(volume(w)).toLocaleString()} ${unit()}</span></div>
        </div>
        <div class="wk-head-actions">
          <button class="ghost small" data-action="open-timer" title="Timer">⏱</button>
          <button class="ghost small danger-text" data-action="discard">Discard</button>
          <button class="primary small" data-action="finish">Finish</button>
        </div>
      </div>
      ${w.entries.length ? '' : '<div class="empty-card muted">Add your first exercise to get started.</div>'}
      ${w.entries.map((e, i) => renderEntry(w, e, i)).join('')}
      <button class="primary wide" data-action="add-exercise">＋ Add exercise</button>
      <textarea class="wk-notes" data-field="wnotes" aria-label="Workout notes" placeholder="Workout notes: how did it feel?">${esc(w.notes || '')}</textarea>
    </div>`;
  }

  function renderEntry(w, e, idx) {
    const ex = exById(e.exerciseId);
    const prev = lastPerformance(e.exerciseId, w.id);
    const cols = {
      strength: [['weight', unit(), 'decimal'], ['reps', 'Reps', 'numeric']],
      bodyweight: [['reps', 'Reps', 'numeric']],
      timed: [['secs', 'Sec', 'numeric']],
      cardio: [['mins', 'Min', 'decimal'], ['distance', distUnit(), 'decimal'], ['level', 'Level', 'decimal']],
    }[ex.type];
    return `<section class="entry" data-entry="${e.id}">
      <header class="entry-head">
        <button class="entry-title" data-action="ex-info" data-id="${esc(ex.id)}">
          <span class="entry-name">${esc(ex.name)}</span>
          <span class="muted small">${esc(ex.equipment)} · ${esc(ex.muscles.join(', '))}</span>
        </button>
        <div class="entry-tools">
          <label class="rest-pick" title="Rest timer after each set">⏱<select data-field="rest">${REST_OPTIONS.map((r) => `<option value="${r}" ${r === e.rest ? 'selected' : ''}>${r ? fmtClock(r * 1000) : 'Off'}</option>`).join('')}</select></label>
          <button class="icon-btn" data-action="entry-up" title="Move up" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button class="icon-btn" data-action="entry-down" title="Move down" ${idx === w.entries.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="icon-btn" data-action="remove-entry" title="Remove exercise">✕</button>
        </div>
      </header>
      ${prev ? `<div class="prev-line muted small">Last time (${esc(fmtDate(prev.date, { month: 'short', day: 'numeric' }))}): ${prev.sets.map((s) => esc(fmtSet(s, ex.type))).join(', ')}</div>` : ''}
      <div class="sets" style="--cols:${cols.length}">
        <div class="set-row set-head"><span>Set</span>${cols.map((c) => `<span>${esc(c[1])}</span>`).join('')}<span></span><span></span></div>
        ${e.sets
          .map((s, i) => {
            const h = hints(e, i, prev);
            return `<div class="set-row ${s.done ? 'done' : ''}" data-set="${s.id}">
              <span class="set-num">${i + 1}</span>
              ${cols.map(([k, , mode]) => `<input type="text" inputmode="${mode}" data-field="${k}" value="${esc(s[k] ?? '')}" placeholder="${esc(h[k] ?? '')}" aria-label="${k}">`).join('')}
              ${ex.type === 'timed' ? `<button class="set-btn" data-action="time-set" title="Start a countdown">▶</button>` : `<button class="set-btn" data-action="remove-set" title="Remove set">×</button>`}
              <button class="check ${s.done ? 'on' : ''}" data-action="toggle-set" title="Mark set done">✓</button>
            </div>`;
          })
          .join('')}
      </div>
      <button class="ghost small add-set" data-action="add-set">＋ Add set</button>
    </section>`;
  }

  function renderHistory() {
    const done = ws.workouts.filter((w) => w.endedAt).sort((a, b) => b.startedAt - a.startedAt);
    if (!done.length) return `<div class="wk-page"><h1 class="wk-h1">History</h1><div class="empty-card muted">Finished workouts will show up here.</div></div>`;
    let month = '';
    const items = done
      .map((w) => {
        const m = new Date(w.startedAt).toLocaleDateString([], { month: 'long', year: 'numeric' });
        const head = m !== month ? `<h2 class="wk-h2">${esc((month = m))}</h2>` : '';
        return `${head}<button class="hist-item" data-action="open-workout" data-id="${esc(w.id)}">
          <div><div class="card-title">${esc(w.name)}</div><div class="muted small">${esc(fmtDate(w.startedAt))} · ${fmtDur(w.endedAt - w.startedAt)}</div></div>
          <div class="hist-stats small"><span>${w.entries.length} exercises</span><span>${doneSets(w)} sets</span>${volume(w) ? `<span>${Math.round(volume(w)).toLocaleString()} ${unit()}</span>` : ''}</div>
        </button>`;
      })
      .join('');
    return `<div class="wk-page"><h1 class="wk-h1">History</h1>${items}</div>`;
  }

  function renderDetail() {
    const w = ws.workouts.find((x) => x.id === ws.detailId);
    if (!w) { ws.detailId = null; return renderHistory(); }
    return `<div class="wk-page">
      <button class="ghost small" data-action="back-history">← History</button>
      <h1 class="wk-h1">${esc(w.name)}</h1>
      <div class="muted">${esc(new Date(w.startedAt).toLocaleString([], { dateStyle: 'full', timeStyle: 'short' }))}</div>
      <div class="stat-row">
        <div class="stat"><b>${fmtDur((w.endedAt || Date.now()) - w.startedAt)}</b><span>duration</span></div>
        <div class="stat"><b>${doneSets(w)}</b><span>sets</span></div>
        <div class="stat"><b>${Math.round(volume(w)).toLocaleString()}</b><span>${unit()} volume</span></div>
      </div>
      ${w.entries
        .map((e) => {
          const ex = exById(e.exerciseId);
          return `<div class="card"><div class="card-title">${esc(ex.name)}</div><ol class="set-list">${e.sets.map((s) => `<li>${esc(fmtSet(s, ex.type))}</li>`).join('')}</ol></div>`;
        })
        .join('')}
      ${w.notes ? `<div class="card"><div class="card-title">Notes</div><p class="pre">${esc(w.notes)}</p></div>` : ''}
      <div class="card-actions">
        <button class="primary small" data-action="repeat-workout" data-id="${esc(w.id)}">Repeat workout</button>
        <button class="ghost small" data-action="save-as-routine" data-id="${esc(w.id)}">Save as routine</button>
        <button class="ghost small danger-text" data-action="delete-workout" data-id="${esc(w.id)}">Delete</button>
      </div>
    </div>`;
  }

  function renderRoutines() {
    return `<div class="wk-page">
      <div class="title-row"><h1 class="wk-h1">Routines</h1><button class="primary small" data-action="new-routine">＋ New routine</button></div>
      ${ws.routines.length ? `<h2 class="wk-h2">My routines</h2><div class="card-grid">${[...ws.routines].sort((a, b) => a.name.localeCompare(b.name)).map((r) => routineCard(r, { manage: true })).join('')}</div>` : ''}
      <h2 class="wk-h2">Built-in routines</h2>
      <div class="card-grid">${BUILTIN_ROUTINES.map((r) => routineCard(r, { manage: true })).join('')}</div>
    </div>`;
  }

  function renderDraft() {
    const d = ws.draft;
    return `<div class="wk-page">
      <div class="title-row"><h1 class="wk-h1">${d.isNew ? 'New routine' : 'Edit routine'}</h1></div>
      <input class="text-input" data-field="rname" placeholder="Routine name" value="${esc(d.name)}">
      <input class="text-input" data-field="rdesc" placeholder="Description (optional)" value="${esc(d.description || '')}">
      <div class="draft-items">
        ${d.items.length ? `<div class="draft-row draft-head small muted"><span>Exercise</span><span>Sets</span><span>Target</span><span>Rest</span><span></span></div>` : '<div class="empty-card muted">Add exercises to this routine.</div>'}
        ${d.items
          .map((it, i) => {
            const ex = exById(it.exerciseId);
            const tl = ex.type === 'cardio' ? 'min' : ex.type === 'timed' ? 'sec' : 'reps';
            return `<div class="draft-row" data-idx="${i}">
              <span class="draft-name">${esc(ex.name)}</span>
              <input type="text" inputmode="numeric" data-field="isets" value="${esc(it.sets)}" aria-label="Sets">
              <label class="unit-input"><input type="text" inputmode="numeric" data-field="itarget" value="${esc(it.target ?? '')}" aria-label="Target"><small>${tl}</small></label>
              <select data-field="irest">${REST_OPTIONS.map((r) => `<option value="${r}" ${r === +it.rest ? 'selected' : ''}>${r ? fmtClock(r * 1000) : 'Off'}</option>`).join('')}</select>
              <span class="draft-tools"><button class="icon-btn" data-action="item-up" ${i === 0 ? 'disabled' : ''}>↑</button><button class="icon-btn" data-action="item-down" ${i === d.items.length - 1 ? 'disabled' : ''}>↓</button><button class="icon-btn" data-action="item-remove">✕</button></span>
            </div>`;
          })
          .join('')}
      </div>
      <button class="ghost wide" data-action="add-item">＋ Add exercise</button>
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

  function catChips(current, action) {
    const cats = [{ id: 'all', name: 'All', icon: '' }, ...CATEGORIES, ...(ws.custom.length ? [{ id: 'custom', name: 'My exercises', icon: '⭐' }] : [])];
    return `<div class="chips">${cats.map((c) => `<button class="chip-btn ${c.id === current ? 'on' : ''}" data-action="${action}" data-id="${c.id}">${c.icon} ${esc(c.name)}</button>`).join('')}</div>`;
  }

  function exerciseListHTML(list, action, added = new Set()) {
    if (!list.length) return '<div class="empty-card muted">No exercises match.</div>';
    let cat = '';
    return list
      .map((e) => {
        const head = e.category !== cat ? `<h3 class="list-cat">${esc(catName((cat = e.category)))}</h3>` : '';
        return `${head}<button class="ex-item ${added.has(e.id) ? 'added' : ''}" data-action="${action}" data-id="${esc(e.id)}">
          <span><span class="ex-name">${esc(e.name)}${e.custom ? ' ⭐' : ''}</span><span class="muted small">${esc(e.equipment)} · ${esc(e.muscles.join(', '))}</span></span>
          <span class="ex-add">${added.has(e.id) ? '✓' : action === 'pick' ? '＋' : '›'}</span>
        </button>`;
      })
      .join('');
  }

  function renderLibrary() {
    return `<div class="wk-page">
      <div class="title-row"><h1 class="wk-h1">Exercises</h1><button class="ghost small" data-action="new-exercise">＋ Custom exercise</button></div>
      <input class="text-input" type="search" data-field="libq" aria-label="Search exercises" placeholder="Search ${allExercises().length} exercises, machines or muscles…" value="${esc(ws.lib.q)}">
      ${catChips(ws.lib.cat, 'lib-cat')}
      <div id="libList"></div>
    </div>`;
  }
  function renderLibList() {
    const el = $('#libList');
    if (el) el.innerHTML = exerciseListHTML(filterExercises(ws.lib.q, ws.lib.cat), 'open-ex');
  }

  /* ---------- modal ---------- */
  function openModal(html) {
    modalCard.innerHTML = html;
    modal.hidden = false;
  }
  function closeModal() {
    modal.hidden = true;
    modalCard.innerHTML = '';
    ws.picker = null;
  }

  function openPicker(target) {
    ws.picker = { target, q: '', cat: 'all', added: new Set() };
    openModal(`<div class="modal-head"><h2>Add exercises</h2><button class="primary small" data-action="close-modal">Done</button></div>
      <input class="text-input" type="search" data-field="pickq" aria-label="Search exercises" placeholder="Search exercises, machines or muscles…" autofocus>
      <div id="pickChips">${catChips('all', 'pick-cat')}</div>
      <div id="pickList" class="modal-list"></div>`);
    renderPickList();
    setTimeout(() => modalCard.querySelector('[data-field="pickq"]')?.focus(), 50);
  }
  function renderPickList() {
    const p = ws.picker;
    $('#pickChips').innerHTML = catChips(p.cat, 'pick-cat');
    $('#pickList').innerHTML = exerciseListHTML(filterExercises(p.q, p.cat), 'pick', p.added);
  }

  function exerciseStats(exId) {
    const ex = exById(exId);
    const sessions = ws.workouts
      .filter((w) => w.endedAt)
      .map((w) => ({ w, sets: w.entries.filter((e) => e.exerciseId === exId).flatMap((e) => e.sets.filter((s) => s.done)) }))
      .filter((x) => x.sets.length)
      .sort((a, b) => b.w.startedAt - a.w.startedAt);
    let best = '';
    if (ex.type === 'strength') {
      const all = sessions.flatMap((x) => x.sets);
      const heaviest = Math.max(0, ...all.map((s) => num(s.weight) || 0));
      const e1rm = Math.max(0, ...all.map((s) => (num(s.weight) || 0) * (1 + (num(s.reps) || 0) / 30)));
      if (all.length) best = `<div class="stat-row"><div class="stat"><b>${heaviest}</b><span>${unit()} heaviest</span></div><div class="stat"><b>${Math.round(e1rm)}</b><span>${unit()} est. 1-rep max</span></div><div class="stat"><b>${sessions.length}</b><span>sessions</span></div></div>`;
    } else if (sessions.length) best = `<div class="stat-row"><div class="stat"><b>${sessions.length}</b><span>sessions</span></div></div>`;
    const recent = sessions.slice(0, 6).map((x) => `<li><span class="muted">${esc(fmtDate(x.w.startedAt, { month: 'short', day: 'numeric' }))}</span> ${x.sets.map((s) => esc(fmtSet(s, ex.type))).join(', ')}</li>`).join('');
    return best + (recent ? `<h3 class="wk-h3">Recent</h3><ul class="recent-list">${recent}</ul>` : '<p class="muted small">You haven’t logged this exercise yet.</p>');
  }

  function openExercise(exId) {
    const ex = exById(exId);
    const a = active();
    openModal(`<div class="modal-head"><h2>${esc(ex.name)}</h2><button class="icon-btn" data-action="close-modal">✕</button></div>
      <div class="ex-meta"><span class="badge">${esc(catName(ex.category))}</span><span class="badge">${esc(ex.equipment)}</span><span class="badge">${esc({ strength: 'Weight × reps', bodyweight: 'Reps', timed: 'Timed', cardio: 'Cardio' }[ex.type])}</span></div>
      <p><b>Muscles:</b> ${esc(ex.muscles.join(', '))}</p>
      ${ex.tip ? `<p class="tip">💡 ${esc(ex.tip)}</p>` : ''}
      ${exerciseStats(exId)}
      <div class="card-actions">
        ${a ? `<button class="primary small" data-action="add-to-workout" data-id="${esc(ex.id)}">Add to current workout</button>` : `<button class="primary small" data-action="start-with" data-id="${esc(ex.id)}">Start workout with this</button>`}
        ${ex.custom ? `<button class="ghost small danger-text" data-action="delete-custom" data-id="${esc(ex.id)}">Delete exercise</button>` : ''}
      </div>`);
  }

  function openNewExercise() {
    openModal(`<div class="modal-head"><h2>Custom exercise</h2><button class="icon-btn" data-action="close-modal">✕</button></div>
      <form id="customExForm" class="form">
        <label>Name<input class="text-input" name="name" required maxlength="80"></label>
        <label>Category<select name="category" class="text-input">${CATEGORIES.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></label>
        <label>Equipment<input class="text-input" name="equipment" placeholder="e.g. Cable machine"></label>
        <label>Muscles (comma separated)<input class="text-input" name="muscles" placeholder="e.g. Chest, Triceps"></label>
        <label>Tracking<select name="type" class="text-input"><option value="strength">Weight × reps</option><option value="bodyweight">Reps only</option><option value="timed">Timed (seconds)</option><option value="cardio">Cardio (minutes, distance, level)</option></select></label>
        <label>Tip / notes<input class="text-input" name="tip"></label>
        <button class="primary" type="submit">Save exercise</button>
      </form>`);
  }

  /* ---------- timer UI ---------- */
  function renderTimer() {
    const tabs = [['rest', 'Rest'], ['countdown', 'Countdown'], ['intervals', 'Intervals'], ['stopwatch', 'Stopwatch']];
    const setup = {
      rest: `<p class="muted small center">Tap a preset to start resting. Sets you check off in a workout start this timer automatically.</p>
        <div class="preset-grid">${[30, 45, 60, 90, 120, 180, 240, 300].map((s) => `<button class="preset" data-action="rest-preset" data-secs="${s}">${fmtClock(s * 1000)}</button>`).join('')}</div>`,
      countdown: `<div class="cd-inputs"><label><input type="text" inputmode="numeric" id="cdMin" value="5"><small>min</small></label><span>:</span><label><input type="text" inputmode="numeric" id="cdSec" value="00"><small>sec</small></label></div>
        <button class="primary wide" data-action="cd-start">Start countdown</button>`,
      intervals: `<div class="preset-grid">
          <button class="preset" data-action="int-preset" data-work="20" data-rest="10" data-rounds="8">Tabata<small>20s / 10s × 8</small></button>
          <button class="preset" data-action="int-preset" data-work="40" data-rest="20" data-rounds="10">40 / 20<small>× 10 rounds</small></button>
          <button class="preset" data-action="int-preset" data-work="30" data-rest="30" data-rounds="10">30 / 30<small>× 10 rounds</small></button>
          <button class="preset" data-action="int-preset" data-work="60" data-rest="0" data-rounds="10">EMOM 10<small>every minute × 10</small></button>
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
      <div class="seg">${tabs.map(([id, l]) => `<button class="${ws.tmode === id ? 'on' : ''}" data-action="tmode" data-id="${id}">${l}</button>`).join('')}</div>
      <div class="timer-face" id="timerFace">
        <svg viewBox="0 0 120 120" class="ring"><circle cx="60" cy="60" r="54" class="ring-bg"/><circle cx="60" cy="60" r="54" class="ring-fg" id="ringFg" pathLength="100"/></svg>
        <div class="face-text"><div id="tLabel" class="t-label">Ready</div><div id="tTime" class="t-time">0:00</div><div id="tSub" class="t-sub"></div></div>
      </div>
      <div class="t-controls" id="tControls">
        <button data-action="t-adjust" data-delta="-15">−15s</button>
        <button data-action="t-toggle" id="tToggle" class="primary">Pause</button>
        <button data-action="t-adjust" data-delta="15">+15s</button>
        <button data-action="t-skip">Skip</button>
        <button data-action="t-stop">Reset</button>
      </div>
      <div id="tSetup">${setup}</div>
      <div class="toggle-row"><label><input type="checkbox" data-field="sound" ${localStorage.getItem('bn.sound') !== 'off' ? 'checked' : ''}> Beeps</label></div>
      <section class="card watch-card" id="pushCard"><div class="card-title">⌚ Apple Watch & lock-screen alerts</div><p class="muted small">Checking…</p></section>
    </div>`;
  }

  async function refreshPushCard() {
    const card = $('#pushCard');
    if (!card) return;
    const st = await pushStatus();
    if (!$('#pushCard')) return;
    const list = st.checks.map((c) => `<li class="${c.ok ? 'ok' : 'no'}">${c.ok ? '✓' : '✗'} ${esc(c.label)}</li>`).join('');
    card.innerHTML = `<div class="card-title">⌚ Apple Watch & lock-screen alerts</div>
      <p class="small">When a rest or interval ends, your home server sends a push notification. On iPhone it buzzes your <b>Apple Watch</b> (and shows on the lock screen) even with the app closed.</p>
      <ul class="check-list small">${list}</ul>
      ${st.enabled
        ? `<p class="small ok">Alerts are on for this device.</p><div class="card-actions"><button class="ghost small" data-action="push-test">Send test (5 s)</button><button class="ghost small" data-action="push-disable">Turn off</button></div>`
        : st.ready
          ? `<button class="primary small" data-action="push-enable">Turn on alerts</button>`
          : `<p class="muted small">Finish the steps above to enable alerts. See docs/HOME-SERVER.md for the full setup.</p>`}
      ${st.isIOS ? '<p class="muted small">Tip: your Watch only buzzes while the iPhone is locked or asleep. That’s how iOS mirrors notifications.</p>' : ''}`;
  }

  function updateTimerUI() {
    const st = timer.state;
    const ms = timer.display();
    const face = $('#timerFace');
    if (face) {
      $('#tTime').textContent = fmtClock(ms);
      const finished = !st.running && st.finishedAt && !timer.display();
      $('#tLabel').textContent = !st.kind ? 'Ready' : finished ? 'Done!' : st.kind === 'intervals' ? st.phases[st.idx]?.label : st.label;
      const p = st.phases[st.idx];
      $('#tSub').textContent = st.kind === 'intervals' && p?.round ? `Round ${p.round} of ${p.rounds}` : st.kind && !st.running && !finished ? 'Paused' : '';
      face.dataset.phase = finished ? 'done' : p?.kind || (st.kind === 'stopwatch' ? 'work' : '');
      const prog = st.kind === 'stopwatch' ? ((ms / 1000) % 60) / 60 : timer.progress();
      const ring = $('#ringFg');
      ring.style.strokeDashoffset = String(100 - Math.min(1, Math.max(0, prog)) * 100);
      ring.classList.toggle('empty', prog < 0.005 && !finished);
      const ctl = $('#tControls');
      ctl.classList.toggle('idle', !timer.active());
      $('#tToggle').textContent = st.running ? 'Pause' : 'Resume';
      ctl.classList.toggle('stopwatch', st.kind === 'stopwatch');
    }
    updateBar();
  }

  let barKey = '';
  let barHideTimer;
  function updateBar() {
    const bar = $('#timerBar');
    const st = timer.state;
    const recentDone = st.kind && !st.running && st.finishedAt && Date.now() - st.finishedAt < 10000;
    const onTimerView = isVisible() && ws.view === 'timer';
    const show = !!st.kind && (timer.active() || recentDone) && !onTimerView;
    bar.hidden = !show;
    if (!show) return;
    const key = `${st.kind}|${st.running}|${!!recentDone}`;
    if (key !== barKey) {
      barKey = key;
      bar.classList.toggle('done', !!recentDone);
      bar.innerHTML = recentDone
        ? `<button class="tb-main" data-t="open"><span class="tb-label">✓ ${esc(st.label)} done</span></button><button data-t="stop">Dismiss</button>`
        : `<button class="tb-main" data-t="open"><span class="tb-label" id="tbLabel"></span><span class="tb-time" id="tbTime"></span></button>
           ${st.kind !== 'stopwatch' ? '<button data-t="-15">−15</button>' : ''}
           <button data-t="toggle" title="${st.running ? 'Pause' : 'Resume'}">${st.running ? '❚❚' : '▶'}</button>
           ${st.kind !== 'stopwatch' ? '<button data-t="+15">+15</button>' : ''}
           <button data-t="stop" title="Stop">✕</button>`;
      if (recentDone) { clearTimeout(barHideTimer); barHideTimer = setTimeout(updateBar, 10100); }
    }
    if (!recentDone) {
      $('#tbLabel').textContent = st.kind === 'intervals' ? `${st.phases[st.idx]?.label || ''}${st.phases[st.idx]?.round ? ` ${st.phases[st.idx].round}/${st.phases[st.idx].rounds}` : ''}` : st.label;
      $('#tbTime').textContent = fmtClock(timer.display());
    }
  }

  $('#timerBar').addEventListener('click', (e) => {
    const t = e.target.closest('[data-t]')?.dataset.t;
    if (!t) return;
    if (t === 'open') ctx.openWorkouts('timer');
    else if (t === 'toggle') timer.toggle();
    else if (t === 'stop') timer.stop();
    else timer.adjust(+t);
  });

  timer.subscribe(() => (ws.view === 'timer' && isVisible() ? updateTimerUI() : updateBar()));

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
      const h = hints(entry, i, prev);
      entryEl.querySelectorAll(`[data-set="${s.id}"] input`).forEach((inp) => { inp.placeholder = h[inp.dataset.field] ?? ''; });
    });
  }

  function refreshSummary(w) {
    const el = $('#wkSummary');
    if (el) el.textContent = `${plural(doneSets(w), 'set')} · ${Math.round(volume(w)).toLocaleString()} ${unit()}`;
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

  async function handleAction(el) {
    const a = el.dataset.action;
    const id = el.dataset.id;
    const { w, entry, set, setEl } = findSet(el);
    switch (a) {
      case 'start-empty': return startWorkout(null);
      case 'start-routine': return startWorkout(routines().find((r) => r.id === id));
      case 'finish': return finishWorkout();
      case 'discard': return discardWorkout();
      case 'open-timer': return show('timer');
      case 'add-exercise': return openPicker('workout');
      case 'ex-info':
      case 'open-ex': return openExercise(id);
      case 'remove-entry':
        if (entry.sets.some((s) => s.done) && !confirm('Remove this exercise and its logged sets?')) return;
        w.entries = w.entries.filter((x) => x !== entry);
        save('workouts', w);
        return render();
      case 'entry-up':
      case 'entry-down': {
        const i = w.entries.indexOf(entry);
        const j = a === 'entry-up' ? i - 1 : i + 1;
        if (j < 0 || j >= w.entries.length) return;
        [w.entries[i], w.entries[j]] = [w.entries[j], w.entries[i]];
        save('workouts', w);
        return render();
      }
      case 'add-set': {
        const ex = exById(entry.exerciseId);
        entry.sets.push(newSet(ex.type, entry.sets.at(-1)?.target));
        save('workouts', w);
        return render();
      }
      case 'remove-set':
        entry.sets = entry.sets.filter((x) => x !== set);
        save('workouts', w);
        return render();
      case 'toggle-set':
        if (toggleSet(entry, set, w)) {
          setEl.classList.toggle('done', set.done);
          el.classList.toggle('on', set.done);
          setEl.querySelectorAll('input').forEach((inp) => (inp.value = set[inp.dataset.field] ?? ''));
          refreshSummary(w);
          refreshHints(w, entry, setEl.closest('[data-entry]'));
          if (set.done) navigator.vibrate?.(30);
        }
        return;
      case 'time-set': {
        const secs = num(set.secs) ?? num(setEl.querySelector('input').placeholder) ?? 45;
        set.secs = secs;
        save('workouts', w);
        timer.countdown(secs, exById(entry.exerciseId).name);
        return render();
      }
      // history
      case 'open-workout': ws.detailId = id; return render();
      case 'back-history': ws.detailId = null; return render();
      case 'delete-workout':
        if (!confirm('Delete this workout from your history?')) return;
        ws.workouts = ws.workouts.filter((x) => x.id !== id);
        await db.remove('workouts', id);
        ws.detailId = null;
        return render();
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
        ws.view = 'routines';
        return render();
      }
      // routines
      case 'new-routine': ws.draft = { isNew: true, id: uid(), name: '', description: '', items: [] }; return render();
      case 'edit-routine': {
        const r = ws.routines.find((x) => x.id === id);
        ws.draft = JSON.parse(JSON.stringify(r));
        return render();
      }
      case 'copy-routine': {
        const r = BUILTIN_ROUTINES.find((x) => x.id === id);
        ws.draft = { ...JSON.parse(JSON.stringify(r)), builtIn: false, isNew: true, id: uid(), name: `${r.name} (my version)` };
        return render();
      }
      case 'delete-routine':
        if (!confirm('Delete this routine?')) return;
        ws.routines = ws.routines.filter((x) => x.id !== id);
        await db.remove('routines', id);
        return render();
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
        const r = { id: d.id, name: d.name.trim(), description: d.description || '', items: d.items.map((it) => ({ exerciseId: it.exerciseId, sets: Math.max(1, num(it.sets) || 1), target: num(it.target) ?? '', rest: num(it.rest) ?? 0 })), createdAt: d.createdAt || now, updatedAt: now };
        ws.routines = ws.routines.filter((x) => x.id !== r.id).concat(r);
        await db.save('routines', r);
        ws.draft = null;
        toast('Routine saved');
        return render();
      }
      case 'cancel-draft': ws.draft = null; return render();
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
      case 'pick': {
        if (ws.picker.target === 'workout') addToWorkout(id);
        else ws.draft.items.push({ exerciseId: id, sets: exById(id).type === 'cardio' ? 1 : 3, target: exById(id).type === 'cardio' ? 20 : exById(id).type === 'timed' ? 45 : 10, rest: exById(id).type === 'cardio' ? 0 : settings().rest });
        ws.picker.added.add(id);
        el.classList.add('added');
        el.querySelector('.ex-add').textContent = '✓';
        return;
      }
      case 'add-to-workout': addToWorkout(id); closeModal(); toast('Added to workout'); ws.view = 'workout'; return render();
      case 'start-with': {
        closeModal();
        await startWorkout(null);
        addToWorkout(id);
        return render();
      }
      case 'delete-custom':
        if (!confirm('Delete this custom exercise? Past logs keep their numbers.')) return;
        ws.custom = ws.custom.filter((x) => x.id !== id);
        await db.remove('exercises', id);
        rebuildMap();
        closeModal();
        return render();
      // timer
      case 'tmode': ws.tmode = id; return render();
      case 'rest-preset': return timer.countdown(+el.dataset.secs, 'Rest');
      case 'cd-start': {
        const secs = (num($('#cdMin').value) || 0) * 60 + (num($('#cdSec').value) || 0);
        if (secs > 0) timer.countdown(secs, 'Countdown');
        return;
      }
      case 'int-preset': return timer.intervals({ work: +el.dataset.work, rest: +el.dataset.rest, rounds: +el.dataset.rounds, label: el.firstChild.textContent.trim() });
      case 'int-start': {
        const work = num($('#intWork').value);
        const rounds = num($('#intRounds').value);
        if (!work || !rounds) return toast('Enter work seconds and rounds.');
        return timer.intervals({ work, rest: num($('#intRest').value) || 0, rounds });
      }
      case 'sw-start': return timer.stopwatch();
      case 't-toggle': return timer.toggle();
      case 't-adjust': return timer.adjust(+el.dataset.delta);
      case 't-skip': return timer.skip();
      case 't-stop': return timer.stop();
      case 'push-enable':
        try { await enablePush(); toast('Alerts are on. Try “Send test”.'); } catch (err) { toast(err.message, 5000); }
        return refreshPushCard();
      case 'push-disable': await disablePush(); return refreshPushCard();
      case 'push-test':
        schedulePush([{ delay: 5000, title: '⏱ BetterNotes test', body: 'Your timer alerts are working. Lock your phone to feel it on your watch.' }]);
        return toast('Test alert in 5 seconds. Lock your phone now.');
    }
  }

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
    if (set && f in set) { set[f] = el.value.replace(',', '.').replace(/[^\d.]/g, ''); if (el.value !== set[f]) el.value = set[f]; return save('workouts', w); }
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
    // Keep unsaved edits to the active workout if one is pending.
    const pendingActive = active() && saveTimers.has(active().id) ? active() : null;
    const fixW = (w) => ({ name: 'Workout', notes: '', startedAt: w.createdAt || 0, ...w, entries: (Array.isArray(w.entries) ? w.entries : []).map((e) => ({ rest: 0, ...e, sets: Array.isArray(e.sets) ? e.sets : [] })) });
    ws.workouts = workouts.map((w) => (pendingActive && w.id === pendingActive.id ? pendingActive : fixW(w)));
    ws.routines = routinesList.map((r) => ({ name: 'Routine', ...r, items: Array.isArray(r.items) ? r.items : [] }));
    ws.custom = custom.filter((e) => e.name).map((e) => ({ category: 'machine', equipment: '', type: 'strength', ...e, muscles: Array.isArray(e.muscles) ? e.muscles : [] }));
    rebuildMap();
    const focused = document.activeElement;
    const typing = pane.contains(focused) && focused.matches('input, textarea');
    if (isVisible() && !typing) render();
  }

  function show(view) {
    if (!VIEWS.includes(view)) view = 'workout';
    if (ws.view !== view) ws.detailId = null;
    ws.view = view;
    try { localStorage.setItem('bn.wview', view); } catch { /* ignore */ }
    if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
    ctx.openWorkouts(null);
    render();
    content.scrollTop = 0;
  }

  return { reload, show, render, updateBar, views: VIEWS, hasActive: () => !!active(), exportData: () => ({ workouts: ws.workouts, routines: ws.routines, exercises: ws.custom }) };
}
