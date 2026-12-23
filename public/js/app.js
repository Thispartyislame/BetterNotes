import { db, unsaved } from './db.js';
import { initSync, onSyncStatus, syncNow, syncState } from './sync.js';
import { getToken, setToken, serverHealth } from './api.js';
import { initWorkouts } from './workouts.js';
import { initBooks } from './books.js';
import { sanitizeHTML, htmlToText, escapeHTML as esc } from './sanitize.js';
import { parseEnex } from './enex.js';
import { icon, hydrateIcons } from './icons.js';
import { toast, closeToast, confirmSheet, promptSheet, popMenu, initChrome } from './ui.js';
import { initPages } from './pages.js';
import { validReminder, isActive, isOverdue, describe as describeReminder, fmtWhen, reminderSheet, createReminderClock, closeReminderNotification } from './reminders.js';
import { openPlayLog } from './playlog.js';
import { dashboardItems } from './dashboard.js';
import { createHistory } from './undo.js';
import { toggleList, kindAtSelection, enterOnEmptyItem, wrapLooseLine, indentList, untickEmptyAfterEnter, checklistShortcut, toggleCheckedInSelection, boxAt, setChecked } from './lists.js';

const $ = (s) => document.querySelector(s);
const app = $('#app');
const editor = $('#editor');
// The editor's own undo/redo (js/undo.js): script changes call editHistory.checkpoint() first.
const editHistory = createHistory(editor, { onChange: () => { rememberSelection(); scheduleSave(); updateToolbarState(); } });
const titleInput = $('#titleInput');

const MAX_ATTACHMENT = 25 * 1024 * 1024;
const uid = () =>
  crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);

const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

const state = {
  notes: [],
  notebooks: [],
  view: { type: 'all' },
  currentId: null,
  search: '',
  sort: store.get('bn.sort', 'updated'),
};

let saveTimer = null;
let workouts = null;
let books = null;
let savedRange = null;
// Unsaved edits to the open note, per field. A sync can change the same note underneath us;
// only the fields edited here are written back, so a remote change to another field survives.
let edits = { title: false, body: false };
const hasEdits = () => edits.title || edits.body;
// What each open (or just closed, still saving) note looked like in storage when it was opened,
// last saved or refreshed from a sync: a field that differs from this was changed elsewhere.
const bases = new Map(); // id -> { title, content, updatedAt }
const pending = new Map(); // id -> { saves, title, body }: captured edits not written yet
let saving = Promise.resolve(); // saves run one after another
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('betternotes') : null;

const current = () => state.notes.find((n) => n.id === state.currentId) || null;
const liveNotes = () => state.notes.filter((n) => !n.trashed);
const notebookName = (id) => state.notebooks.find((b) => b.id === id)?.name ?? '—';
const defaultNotebookId = () =>
  (state.notebooks.find((b) => b.id === store.get('bn.defaultNb')) || state.notebooks[0]).id;

/* ---------------- Utilities ---------------- */

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function fmtDate(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString([], opts);
}
const fmtFull = (ts) => new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function download(name, content, type = 'text/plain') {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const safeFileName = (s) => (s || 'Untitled').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 100);

function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

async function imageToDataURL(file) {
  const raw = await readAsDataURL(file);
  if (file.size < 400 * 1024 || /gif|svg/.test(file.type)) return raw;
  try {
    const img = await loadImage(raw);
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const out = c.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.85);
    return out.length < raw.length ? out : raw;
  } catch {
    return raw;
  }
}

function highlight(text, terms) {
  // One pass over the plain text, so a term never matches inside an entity or another term's tag.
  const any = terms.filter(Boolean).sort((a, b) => b.length - a.length).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!any.length) return esc(text);
  return String(text).split(new RegExp(`(${any.join('|')})`, 'gi')).map((s, i) => (i % 2 ? `<mark>${esc(s)}</mark>` : esc(s))).join('');
}

/* ---------------- Persistence ---------------- */

async function persist(note) {
  try {
    await db.save('notes', note);
    channel?.postMessage('changed');
  } catch (err) {
    console.error(err);
    setStatus('failed');
    toast('Could not save. Your browser storage may be full.', 5000);
    return false;
  }
  if (note.id === state.currentId && !hasEdits()) setStatus('saved');
  return true;
}

/* Save state of the open note ('' | 'editing' | 'saved' | 'failed'), shown with the sync state. */
let saveState = '';
function setStatus(s) {
  saveState = s;
  renderStatus();
}

function scheduleSave(field = 'body') {
  if (!current() || current().trashed) return;
  edits[field] = true;
  setStatus('editing');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 600);
}

const setBase = (n) => bases.set(n.id, { title: n.title, content: n.content, updatedAt: n.updatedAt });

/** Show the open note's unsaved title and body in its list entry. */
function showLocalEdits(n) {
  if (n.id !== state.currentId) return;
  if (edits.title) n.title = titleInput.value.trim();
  if (edits.body) { n.content = editor.innerHTML; n.text = editor.innerText.trim(); }
}

/**
 * Save the open note's edited fields. What's on screen is captured right away (the caller may
 * open another note next); the write is queued behind any save still running.
 */
function flushSave() {
  clearTimeout(saveTimer);
  const n = current();
  if (!n) edits = { title: false, body: false };
  if (!n || !hasEdits()) return saving;
  const job = { id: n.id };
  if (edits.title) job.title = titleInput.value.trim();
  if (edits.body) { job.content = editor.innerHTML; job.text = editor.innerText.trim(); }
  edits = { title: false, body: false };
  Object.assign(n, job);
  renderList();
  markPending(job, 1);
  saving = saving.then(() => writeEdits(job, n)).catch((err) => console.error(err));
  return saving;
}

/** Count fields captured for saving but not written yet: a sync must not replace them on screen. */
function markPending(job, d) {
  const p = pending.get(job.id) || { saves: 0, title: 0, body: 0 };
  p.saves += d;
  if ('title' in job) p.title += d;
  if ('content' in job) p.body += d;
  if (p.saves > 0) return pending.set(job.id, p);
  pending.delete(job.id);
  unsaved.drop(job.id);
  if (job.id !== state.currentId) bases.delete(job.id);
}

/** The page is being hidden or closed: save, and keep a copy in case the write can't finish. */
function saveOnLeave() {
  flushSave();
  for (const [id, p] of pending) {
    const n = state.notes.find((x) => x.id === id);
    if (n) unsaved.put(id, { store: 'notes', at: Date.now(), record: n, fields: { ...(p.title > 0 ? { title: n.title } : {}), ...(p.body > 0 ? { content: n.content, text: n.text } : {}) } });
  }
}

/** Store edits whose write was cut off when the page closed last time (see saveOnLeave). */
async function recoverUnsaved() {
  const left = unsaved.all();
  if (!left.length) return;
  // Missing from storage means a new record whose first write was cut off, or one deleted in
  // another tab: that deletion is still queued, or the server has it and repeats it at the next sync.
  const deleted = new Set((await db.outbox()).filter((o) => o.deleted).map((o) => o.key));
  for (const { id, store: name, at, record, fields } of left) {
    try {
      if (deleted.has(`${name}:${id}`)) { unsaved.drop(id); continue; }
      await db.update(name, id, (stored) => {
        if (name !== 'notes') return !stored || (stored.updatedAt || 0) < record.updatedAt ? record : null;
        if (!stored) return { ...fixNote(record), updatedAt: at };
        if (Object.keys(fields).every((k) => k === 'text' || stored[k] === fields[k])) return null; // it was written after all
        // Changed again since (in another tab, or by a sync): keep both.
        if ((stored.updatedAt || 0) > at) return conflictingCopy({ ...fixNote(stored), ...fields, updatedAt: at });
        return { ...stored, ...fields, updatedAt: Math.max(at, (stored.updatedAt || 0) + 1) };
      });
      unsaved.drop(id);
    } catch (err) { console.error(err); }
  }
}

const busy = (id, field) => edits[field] || !!pending.get(id)?.[field];

/** Write a captured edit over the latest stored version of the note, field by field. */
async function writeEdits(job, mem) {
  let out;
  try { out = await storeEdits(job, mem); } finally { markPending(job, -1); }
  if (!out) return;
  // Refresh the in-memory copy (whichever object the list holds now) without losing newer typing.
  const now = state.notes.find((x) => x.id === job.id);
  if (!now) return;
  Object.assign(now, out);
  if (job.id === state.currentId) refreshOpenNote(now); // also shows fields changed by a sync meanwhile
  renderList();
}

async function storeEdits(job, mem) {
  let copy = null;
  // One transaction reads the latest stored version and writes the merge, so a sync landing in
  // between can't be overwritten, and it starts at once (this also runs from pagehide).
  const written = await writeNote(job.id, (stored) => {
    // Gone from storage: deleted here (blank note discarded, deleted forever) means drop the
    // edit; deleted by a sync while it was being edited means keep it, so nothing is lost.
    if (!stored && !state.notes.some((x) => x.id === job.id)) return null;
    const latest = stored ? fixNote(stored) : { ...mem };
    if (!bases.has(job.id)) setBase(latest);
    const base = bases.get(job.id);
    const out = { ...latest };
    let conflict = false;
    if ('title' in job) {
      if (latest.title !== base.title && latest.title !== job.title) conflict = true;
      out.title = job.title;
    }
    if ('content' in job) {
      if (latest.content !== base.content && latest.content !== job.content) conflict = true;
      out.content = job.content;
      out.text = job.text;
    }
    out.updatedAt = Math.max(Date.now(), (latest.updatedAt || 0) + 1);
    if (conflict) copy = conflictingCopy(latest);
    return copy ? [out, copy] : out;
  });
  if (!written) return null;
  const out = copy ? written[0] : written;
  if (copy) {
    state.notes.push(copy);
    conflictToast();
  }
  // Only the fields written here move the base; another field changed by a sync is still to be
  // shown (refreshOpenNote), and moves it then.
  const base = bases.get(job.id);
  if (base && 'title' in job) base.title = out.title;
  if (base && 'content' in job) base.content = out.content;
  return out;
}

/** db.update for a note, with the same error handling and status as persist(). */
async function writeNote(id, fn) {
  let written;
  try {
    written = await db.update('notes', id, fn);
  } catch (err) {
    console.error(err);
    setStatus('failed');
    toast('Could not save. Your browser storage may be full.', 5000);
    return null;
  }
  if (!written) return null;
  channel?.postMessage('changed');
  if (id === state.currentId && !hasEdits()) setStatus('saved');
  return written;
}

const conflictToast = () => toast('This note was also changed on another device. Their version is kept as a separate note.', 6000);

/** The same field was changed here and on another device: theirs is kept as a separate note. */
function conflictingCopy(theirs) {
  const now = Date.now();
  // The copy has no reminder: the original keeps it, and the server would push both. The dashboard
  // project belongs to the original too.
  const { reminder, dashboard, ...rest } = theirs;
  return {
    ...rest,
    id: uid(),
    title: `${theirs.title || 'Untitled'} (conflicting copy from ${fmtFull(theirs.updatedAt || now)})`,
    tags: [...theirs.tags],
    pinned: false,
    trashed: false,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Change some fields of a note (pin, tags, notebook, trash) on top of its latest stored
 * version, so a stale in-memory copy never overwrites newer synced fields.
 * `patch(latest)` returns the fields to change. `revive: false` leaves a note deleted meanwhile alone.
 */
async function patchNote(n, patch, { revive = true } = {}) {
  await flushSave();
  const out = await writeNote(n.id, (stored) => {
    if (!stored && !revive) return null;
    const latest = stored ? fixNote(stored) : n;
    return { ...latest, ...patch(latest), updatedAt: Math.max(Date.now(), (latest.updatedAt || 0) + 1) };
  });
  if (!out) return n;
  const mem = state.notes.find((x) => x.id === n.id);
  if (mem) { Object.assign(mem, out); showLocalEdits(mem); }
  else if (revive) state.notes.push(out);
  render();
  if (n.id === state.currentId) renderEditorChrome(mem || out);
  return mem || out;
}

/** Change every note that matches, each on top of its latest stored version (see patchNote). */
async function patchNotes(match, patch) {
  await flushSave();
  for (const { id } of state.notes.filter(match)) {
    const out = await db.update('notes', id, (stored) => {
      const latest = stored && fixNote(stored);
      return latest && match(latest) ? { ...latest, ...patch(latest), updatedAt: Math.max(Date.now(), (latest.updatedAt || 0) + 1) } : null;
    });
    const mem = out && state.notes.find((x) => x.id === id);
    if (mem) { Object.assign(mem, out); showLocalEdits(mem); }
  }
}

function isBlank(n) {
  return !n.title && !n.tags.length && !validReminder(n.reminder) && !(n.text || '').trim() && !/<(img|a|table|hr)\b/i.test(n.content || '');
}

async function discardIfBlank(n) {
  await saving; // its last edit may still be on the way to storage
  if (n && n.id !== state.currentId && !n.trashed && isBlank(n)) {
    state.notes = state.notes.filter((x) => x.id !== n.id);
    await db.remove('notes', n.id);
  }
}

/* ---------------- Rendering ---------------- */

function render() {
  renderSidebar();
  renderList();
}

function renderSidebar() {
  // Rows are rebuilt below; keep keyboard focus on the same row and button.
  const f = document.activeElement;
  const fRow = f?.closest?.('#sidebar [data-notebook], #sidebar [data-tag]');
  const fSel = fRow && `[${fRow.dataset.notebook != null ? 'data-notebook' : 'data-tag'}="${CSS.escape(fRow.dataset.notebook ?? fRow.dataset.tag)}"] .${f.classList.contains('row-more') ? 'row-more' : 'side-link'}`;
  renderSidebarRows();
  if (fSel) document.querySelector(`#sidebar ${fSel}`)?.focus({ preventScroll: true });
}

function renderSidebarRows() {
  const live = liveNotes();
  const v = state.view;
  document.querySelectorAll('#sidebar [data-view]').forEach((btn) => {
    const t = btn.dataset.view;
    btn.classList.toggle('active', v.type === t);
    if (v.type === t) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
    btn.querySelector('.count').textContent =
      t === 'all' ? live.length
        : t === 'pinned' ? live.filter((n) => n.pinned).length
        : t === 'reminders' ? live.filter(isActive).length || ''
        : state.notes.length - live.length || '';
    if (t === 'reminders') btn.classList.toggle('has-overdue', live.some((n) => isOverdue(n)));
  });

  const nbs = [...state.notebooks].sort((a, b) => a.name.localeCompare(b.name));
  const row = (attr, on, ico, name, count, kind) => `<li class="side-row${on ? ' active' : ''}" ${attr}>
        <button class="side-link"${on ? ' aria-current="true"' : ''}>${icon(ico, { size: 18 })}<span class="label">${esc(name)}</span><span class="count">${count}</span></button>
        <button class="row-more" data-act="row-menu" aria-label="${esc(`${kind} options: ${name}`)}" title="Rename or delete" aria-haspopup="menu" aria-expanded="false">${icon('more', { size: 18 })}</button>
      </li>`;
  $('#notebookList').innerHTML = nbs
    .map((nb) => row(`data-notebook="${esc(nb.id)}"`, v.type === 'notebook' && v.id === nb.id, 'notebook', nb.name, live.filter((n) => n.notebookId === nb.id).length, 'Notebook'))
    .join('');

  const counts = new Map();
  live.forEach((n) => n.tags.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
  const tags = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  $('#tagList').innerHTML = tags.length
    ? tags.map((t) => row(`data-tag="${esc(t)}"`, v.type === 'tag' && v.tag === t, 'tag', t, counts.get(t), 'Tag')).join('')
    : '<li class="empty">No tags yet. Add one under a note’s title.</li>';
  $('#tagSuggestions').innerHTML = tags.map((t) => `<option value="${esc(t)}">`).join('');

  $('#notebookSelect').innerHTML = nbs.map((nb) => `<option value="${esc(nb.id)}">${esc(nb.name)}</option>`).join('');
  const n = current();
  if (n) $('#notebookSelect').value = n.notebookId;
}

function parseSearch(q) {
  const words = [];
  const tags = [];
  const re = /(tag:)?(?:"([^"]+)"|(\S+))/gi;
  let m;
  while ((m = re.exec(q))) {
    const val = (m[2] || m[3] || '').toLowerCase();
    if (val) (m[1] ? tags : words).push(val);
  }
  return { words, tags };
}

const sorters = {
  updated: (a, b) => b.updatedAt - a.updatedAt,
  created: (a, b) => b.createdAt - a.createdAt,
  title: (a, b) => (a.title || 'Untitled').localeCompare(b.title || 'Untitled'),
};

function visibleNotes() {
  const v = state.view;
  let list = state.notes.filter((n) => (v.type === 'trash' ? n.trashed : !n.trashed));
  if (v.type === 'pinned') list = list.filter((n) => n.pinned);
  if (v.type === 'reminders') list = list.filter(isActive);
  if (v.type === 'notebook') list = list.filter((n) => n.notebookId === v.id);
  if (v.type === 'tag') list = list.filter((n) => n.tags.includes(v.tag));
  const { words, tags } = parseSearch(state.search);
  if (words.length || tags.length) {
    list = list.filter((n) => {
      const lowerTags = n.tags.map((t) => t.toLowerCase());
      if (!tags.every((t) => lowerTags.includes(t))) return false;
      const hay = `${n.title} ${n.text} ${n.tags.join(' ')}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }
  // Reminders read as an agenda: overdue first, then the next one due.
  if (v.type === 'reminders') return list.sort((a, b) => a.reminder.at - b.reminder.at);
  const sort = sorters[state.sort] || sorters.updated;
  return list.sort((a, b) => (v.type !== 'trash' && Number(b.pinned) - Number(a.pinned)) || sort(a, b));
}

function viewTitle() {
  const v = state.view;
  if (v.type === 'pinned') return 'Pinned';
  if (v.type === 'reminders') return 'Reminders';
  if (v.type === 'trash') return 'Trash';
  if (v.type === 'notebook') return notebookName(v.id);
  if (v.type === 'tag') return `# ${v.tag}`;
  return 'All notes';
}

function renderList() {
  const list = visibleNotes();
  $('#listTitle').textContent = viewTitle();
  $('#listCount').textContent = plural(list.length, 'note');
  $('#emptyTrashBtn').hidden = state.view.type !== 'trash' || !list.length;
  $('#sortSelect').hidden = state.view.type === 'reminders'; // always by time
  const { words } = parseSearch(state.search);
  const showNb = state.view.type !== 'notebook' && state.notebooks.length > 1;
  const now = Date.now();
  $('#noteList').innerHTML = list.length
    ? list
        .map((n) => {
          const snippet = (n.text || '').replace(/\s+/g, ' ').slice(0, 180);
          const on = n.id === state.currentId;
          return `<li><button class="note-link${on ? ' active' : ''}" data-id="${esc(n.id)}"${on ? ' aria-current="true"' : ''}>
            <span class="note-title">${n.pinned && !n.trashed ? icon('pin', { size: 15, cls: 'pin-ico', label: 'Pinned' }) : ''}<span>${highlight(n.title || 'Untitled', words)}</span></span>
            <span class="note-snippet">${highlight(snippet, words) || '&nbsp;'}</span>
            <span class="note-meta">${isActive(n) ? remMeta(n, now) : ''}<span>${fmtDate(n.updatedAt)}</span>${showNb ? `<span class="note-nb">${icon('notebook', { size: 14 })}${esc(notebookName(n.notebookId))}</span>` : ''}${n.tags
              .slice(0, 3)
              .map((t) => `<span class="tag-pill">${esc(t)}</span>`)
              .join('')}</span>
          </button></li>`;
        })
        .join('')
    : `<li class="empty">${state.search ? 'No notes match your search.' : emptyText[state.view.type] || 'No notes here yet.'}</li>`;
  reminderClock?.arm();
}

const emptyText = {
  trash: 'Trash is empty.',
  reminders: 'No reminders. To add one, open a note and tap the bell.',
};

/** A note row's reminder: bell and when, "Overdue" in the warning colour once it has passed. */
function remMeta(n, now) {
  const over = n.reminder.at <= now;
  const text = over ? `Overdue · ${fmtWhen(n.reminder.at, now)}` : fmtWhen(n.reminder.at, now);
  return `<span class="rem-meta${over ? ' overdue' : ''}">${icon('bell', { size: 13 })}<span class="visually-hidden">Reminder: </span>${esc(text)}</span>`;
}

function renderEditorChrome(n) {
  $('#notebookSelect').value = n.notebookId;
  $('#pinBtn').classList.toggle('on', !!n.pinned);
  $('#pinBtn').title = n.pinned ? 'Unpin note' : 'Pin note';
  $('#pinBtn').setAttribute('aria-pressed', String(!!n.pinned));
  renderReminderChip(n);
  $('#tagChips').innerHTML = n.tags
    .map((t) => `<span class="chip">${esc(t)}${n.trashed ? '' : `<button data-remove-tag="${esc(t)}" title="Remove tag" aria-label="${esc(`Remove tag ${t}`)}">${icon('close', { size: 14 })}</button>`}</span>`)
    .join('');
  renderMeta(n);
}

/** The reminder under the title (and the bell in the header): opens the Remind me sheet. */
function renderReminderChip(n) {
  const chip = $('#reminderChip');
  const r = n.trashed ? null : validReminder(n.reminder);
  const bell = $('#remindBtn');
  bell.classList.toggle('on', isActive(n));
  bell.title = r ? `Reminder: ${describeReminder(r)}` : 'Remind me';
  bell.setAttribute('aria-label', r ? `Reminder: ${describeReminder(r)}. Change reminder` : 'Remind me');
  chip.hidden = !r;
  if (!r) return;
  const st = r.done ? 'done' : r.at <= Date.now() ? 'overdue' : 'upcoming';
  chip.dataset.state = st;
  const when = fmtWhen(r.at);
  chip.innerHTML = `${icon(r.done ? 'check' : 'bell', { size: 15 })}${st === 'overdue' ? '<span class="rem-chip-state">Overdue</span>' : ''}${st === 'done' ? '<span class="rem-chip-state">Done</span>' : ''}<span class="rem-chip-when">${esc(when)}</span>`;
  chip.setAttribute('aria-label', `Reminder: ${describeReminder(r)}. Change reminder`);
}

function renderMeta(n) {
  const words = (n.text || '').split(/\s+/).filter(Boolean).length;
  $('#noteMeta').innerHTML = `<span>Created ${esc(fmtFull(n.createdAt))}</span><span>Edited ${esc(fmtFull(n.updatedAt))}</span><span>${plural(words, 'word')}</span>`;
}

/**
 * pane: what shows in the content area on a phone ('list', 'editor', or 'sidebar' for the drawer).
 * npane remembers whether the Notes page shows its list or the open note, so the page looks the
 * same when it slides back in (and while a finger drags it in) as when it left.
 */
function setPane(p) {
  app.dataset.pane = p;
  if (p === 'editor') app.dataset.npane = 'editor';
  else if (p === 'list' && (app.dataset.mode === 'notes' || !state.currentId)) app.dataset.npane = 'list';
}

// Layouts (match styles.css): a phone shows one pane at a time; from 720px Notes shows the list and
// the note side by side, with the sidebar as a drawer up to 1023px; Workouts and Books keep their
// sidebar from 720px.
const PHONE = '(max-width: 719px)';
const isPhone = () => matchMedia(PHONE).matches;
/**
 * Below 1024px the sidebar is a drawer behind ☰ in every section, and the switcher pinned at the
 * top of the screen changes section. From 1024px the sidebar is a column with its own switch.
 */
const SWITCHER = '(max-width: 1023px)';
const sidebarIsDrawer = () => matchMedia(SWITCHER).matches;


/* ---------------- Notes ---------------- */

function openNote(id) {
  const prev = current();
  flushSave();
  if (prev && prev.id !== id) discardIfBlank(prev);
  const n = state.notes.find((x) => x.id === id);
  if (!n) return closeEditor();
  if (prev && prev.id !== id && !pending.has(prev.id)) bases.delete(prev.id);
  // While a save of this note is still on its way, the base it sets when done is the right one.
  if (!pending.has(id)) setBase(n);
  state.currentId = id;
  $('#emptyState').hidden = true;
  $('#editorWrap').hidden = false;
  titleInput.value = n.title;
  editor.innerHTML = sanitizeHTML(n.content || ''); // it may have come from another device
  editHistory.reset();
  const ro = !!n.trashed;
  editor.contentEditable = String(!ro);
  titleInput.readOnly = ro;
  $('#tagInput').hidden = ro;
  $('#toolbar').classList.toggle('disabled', ro);
  $('#trashBanner').hidden = !ro;
  $('#pinBtn').hidden = ro;
  $('#remindBtn').hidden = ro;
  $('#moreBtn').hidden = ro;
  $('#notebookSelect').disabled = ro;
  // What's on screen is already stored on this device; say so, and where it's synced.
  setStatus(ro ? '' : 'saved');
  savedRange = null;
  renderEditorChrome(n);
  $('#editorScroll').scrollTop = 0;
  document.querySelectorAll('#noteList .note-link').forEach((b) => {
    b.classList.toggle('active', b.dataset.id === id);
    if (b.dataset.id === id) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  });
  store.set('bn.last', id);
  setPane('editor');
}

function closeEditor() {
  flushSave();
  if (state.currentId && !pending.has(state.currentId)) bases.delete(state.currentId);
  state.currentId = null;
  $('#editorWrap').hidden = true;
  $('#emptyState').hidden = false;
  setPane('list');
}

function newNote(extra = {}) {
  const v = state.view;
  const now = Date.now();
  const n = {
    id: uid(),
    title: '',
    content: '',
    text: '',
    notebookId: v.type === 'notebook' ? v.id : defaultNotebookId(),
    tags: v.type === 'tag' ? [v.tag] : [],
    pinned: false,
    trashed: false,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
  if (v.type === 'trash' || v.type === 'pinned' || v.type === 'reminders') state.view = { type: 'all' };
  state.search = '';
  $('#search').value = '';
  // Open synchronously so nothing typed in the meantime lands in the previous note.
  state.notes.push(n);
  openNote(n.id);
  render();
  titleInput.focus();
  persist(n);
  return n;
}

let undoToast = null;

async function trashNote(n) {
  if (!n) return;
  await flushSave();
  const wasPinned = n.pinned;
  // A note in the trash shouldn't still remind you (the server would push it): mark it done.
  const wasReminder = validReminder(n.reminder);
  await patchNote(n, (l) => ({ trashed: true, pinned: false, ...stopReminder(l) }));
  closeEditor();
  undoToast = toast('Moved to trash', {
    action: 'Undo',
    onAction: async () => {
      // Deleted for good in the meantime (Empty trash, another device): nothing to bring back.
      const back = state.notes.find((x) => x.id === n.id); // a sync may have swapped the object
      if (!back || !back.trashed) return;
      await patchNote(back, (l) => ({
        trashed: false,
        pinned: wasPinned,
        notebookId: validNotebook(l.notebookId),
        // Undo also undoes "done", unless the reminder was changed elsewhere meanwhile.
        ...(wasReminder && !wasReminder.done && validReminder(l.reminder)?.at === wasReminder.at ? { reminder: wasReminder } : {}),
      }));
      openNote(back.id);
      toast('Note restored');
    },
  });
}

/** Fields that finish an active reminder (for a note going to the trash), or none. */
function stopReminder(n) {
  const r = validReminder(n.reminder);
  return r && !r.done ? { reminder: { at: r.at, done: true } } : {};
}

const validNotebook = (id) => (state.notebooks.some((b) => b.id === id) ? id : defaultNotebookId());

async function restoreNote(n) {
  await patchNote(n, (l) => ({ trashed: false, notebookId: validNotebook(l.notebookId) }));
  openNote(n.id);
  toast('Note restored');
}

async function deleteForever(n) {
  const ok = await confirmSheet({ title: `Delete “${n.title || 'Untitled'}” forever?`, body: 'This can’t be undone.', confirmLabel: 'Delete forever', danger: true });
  if (!ok) return;
  undoToast?.close();
  state.notes = state.notes.filter((x) => x.id !== n.id);
  await db.remove('notes', n.id);
  channel?.postMessage('changed');
  closeEditor();
  render();
}

async function emptyTrash() {
  const trashed = state.notes.filter((n) => n.trashed);
  if (!trashed.length) return;
  const ok = await confirmSheet({ title: `Empty the trash?`, body: `${plural(trashed.length, 'note')} will be deleted forever. This can’t be undone.`, confirmLabel: 'Empty trash', danger: true });
  if (!ok) return;
  undoToast?.close();
  await db.remove('notes', trashed.map((n) => n.id));
  state.notes = state.notes.filter((n) => !n.trashed);
  channel?.postMessage('changed');
  if (!current()) closeEditor();
  render();
}

function setView(v) {
  flushSave();
  state.view = v;
  render();
  setPane('list');
}

/* ---------------- Notebooks & tags ---------------- */

async function addNotebook() {
  const name = await promptSheet({ title: 'New notebook', label: 'Name', confirmLabel: 'Create notebook' });
  if (!name) return;
  const nb = { id: uid(), name, createdAt: Date.now(), updatedAt: Date.now() };
  state.notebooks.push(nb);
  await db.save('notebooks', nb);
  channel?.postMessage('changed');
  setView({ type: 'notebook', id: nb.id });
}

async function renameNotebook(id) {
  const old = state.notebooks.find((b) => b.id === id);
  const name = await promptSheet({ title: 'Rename notebook', label: 'Name', value: old.name, confirmLabel: 'Rename' });
  const nb = state.notebooks.find((b) => b.id === id); // a sync may have swapped the object
  if (!nb || !name || name === nb.name) return;
  nb.name = name;
  nb.updatedAt = Date.now();
  await db.save('notebooks', nb);
  channel?.postMessage('changed');
  render();
}

async function deleteNotebook(id) {
  if (state.notebooks.length === 1) return toast('You need at least one notebook.');
  const nb = state.notebooks.find((b) => b.id === id);
  const notes = liveNotes().filter((n) => n.notebookId === id);
  const ok = await confirmSheet({
    title: `Delete notebook “${nb.name}”?`,
    body: notes.length ? `Its ${plural(notes.length, 'note')} will move to the trash, where you can still restore ${notes.length === 1 ? 'it' : 'them'}.` : 'It has no notes.',
    confirmLabel: 'Delete notebook',
    danger: true,
  });
  if (!ok) return;
  await patchNotes((n) => !n.trashed && n.notebookId === id, (n) => ({ ...stopReminder(n), trashed: true, pinned: false }));
  state.notebooks = state.notebooks.filter((b) => b.id !== id);
  await db.remove('notebooks', id);
  if (store.get('bn.defaultNb') === id) store.set('bn.defaultNb', state.notebooks[0].id);
  channel?.postMessage('changed');
  if (current()?.trashed) closeEditor();
  setView({ type: 'all' });
}

async function renameTag(tag) {
  const name = (await promptSheet({ title: 'Rename tag', label: 'Name', value: tag, confirmLabel: 'Rename' }))?.replace(/^#/, '');
  if (!name || name === tag) return;
  await patchNotes((n) => n.tags.includes(tag), (n) => ({ tags: [...new Set(n.tags.map((t) => (t === tag ? name : t)))] }));
  channel?.postMessage('changed');
  if (state.view.type === 'tag' && state.view.tag === tag) state.view.tag = name;
  render();
  if (current()) renderEditorChrome(current());
}

async function deleteTag(tag) {
  const count = state.notes.filter((n) => n.tags.includes(tag)).length;
  const ok = await confirmSheet({ title: `Delete tag “${tag}”?`, body: `It will be removed from ${plural(count, 'note')}. The notes themselves stay.`, confirmLabel: 'Delete tag', danger: true });
  if (!ok) return;
  await patchNotes((n) => n.tags.includes(tag), (n) => ({ tags: n.tags.filter((t) => t !== tag) }));
  channel?.postMessage('changed');
  if (state.view.type === 'tag' && state.view.tag === tag) state.view = { type: 'all' };
  render();
  if (current()) renderEditorChrome(current());
}

async function addTag(raw) {
  const n = current();
  const tag = raw.trim().replace(/^#/, '');
  if (!n || !tag) return;
  const existing = [...new Set(state.notes.flatMap((x) => x.tags))].find((t) => t.toLowerCase() === tag.toLowerCase());
  const final = existing || tag;
  if (n.tags.includes(final)) return;
  await patchNote(n, (l) => ({ tags: l.tags.includes(final) ? l.tags : [...l.tags, final] }));
}

async function removeTag(tag) {
  const n = current();
  if (!n) return;
  await patchNote(n, (l) => ({ tags: l.tags.filter((t) => t !== tag) }));
}

/* ---------------- Editor ---------------- */

function rememberSelection() {
  const s = getSelection();
  if (s.rangeCount && editor.contains(s.anchorNode)) savedRange = s.getRangeAt(0).cloneRange();
}

function restoreSelection() {
  const s = getSelection();
  const inside = s.rangeCount && editor.contains(s.anchorNode);
  if (inside && document.activeElement === editor) return; // live selection is already right
  editor.focus();
  if (savedRange && editor.contains(savedRange.startContainer)) {
    s.removeAllRanges();
    s.addRange(savedRange);
  } else if (!inside) {
    const r = document.createRange();
    r.selectNodeContents(editor);
    r.collapse(false);
    s.removeAllRanges();
    s.addRange(r);
  }
}

function closestFromSelection(selector) {
  const s = getSelection();
  if (!s.rangeCount) return null;
  let node = s.anchorNode;
  if (node && node.nodeType === Node.TEXT_NODE) node = node.parentNode;
  const el = node?.closest?.(selector);
  return el && editor.contains(el) ? el : null;
}

// Chrome can drop the caret to offset 0 when it restructures blocks; keep it where it was.
function caretOffset() {
  const s = getSelection();
  if (!s.rangeCount || !s.isCollapsed || !editor.contains(s.anchorNode)) return null;
  const r = document.createRange();
  r.selectNodeContents(editor);
  r.setEnd(s.anchorNode, s.anchorOffset);
  return r.toString().length;
}

function setCaretOffset(offset) {
  if (offset == null) return;
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let node;
  let left = offset;
  while ((node = walker.nextNode())) {
    if (left <= node.length) {
      const r = document.createRange();
      r.setStart(node, left);
      r.collapse(true);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      return;
    }
    left -= node.length;
  }
}

function keepCaret(fn) {
  const before = caretOffset();
  fn();
  if (before != null && caretOffset() !== before) setCaretOffset(before);
}

function exec(cmd, val = null) {
  restoreSelection();
  if (cmd === 'undo' || cmd === 'redo') { editHistory[cmd](); return; }
  editHistory.checkpoint();
  keepCaret(() => document.execCommand(cmd, false, val));
  scheduleSave();
  updateToolbarState();
}

function insertHTML(html) {
  restoreSelection();
  editHistory.checkpoint();
  document.execCommand('insertHTML', false, html);
  rememberSelection();
  scheduleSave();
}

function toggleBlock(tag) {
  restoreSelection();
  const cur = (document.queryCommandValue('formatBlock') || '').toLowerCase();
  editHistory.checkpoint();
  keepCaret(() => document.execCommand('formatBlock', false, cur === tag && tag !== 'p' ? '<p>' : `<${tag}>`));
  scheduleSave();
  updateToolbarState();
}

/** Bulleted ('ul'), numbered ('ol') or checklist ('check') on the selected lines only (js/lists.js). */
function applyList(kind) {
  restoreSelection();
  editHistory.checkpoint();
  if (toggleList(editor, kind)) {
    rememberSelection();
    scheduleSave();
  }
  updateToolbarState();
}

/** Indent or outdent the selected list items; other text goes to the browser's own command. */
function indentItems(out) {
  restoreSelection();
  if (!closestFromSelection('li')) return exec(out ? 'outdent' : 'indent');
  editHistory.checkpoint();
  if (indentList(editor, out)) {
    rememberSelection();
    scheduleSave();
  }
  updateToolbarState();
}

/** A 3 × 3 table, with the caret in its first cell. The empty line after it is for typing on. */
function insertTable() {
  const before = new Set(editor.querySelectorAll('table'));
  const row = `<tr>${'<td><br></td>'.repeat(3)}</tr>`;
  insertHTML(`<table><tbody>${row.repeat(3)}</tbody></table><p><br></p>`);
  const cell = [...editor.querySelectorAll('table')].find((t) => !before.has(t))?.querySelector('td');
  if (!cell) return;
  getSelection().collapse(cell, 0);
  rememberSelection();
}

async function insertFiles(files) {
  const id = state.currentId;
  // Reading a big file takes a moment: it must not land in a note opened meanwhile.
  const moved = () => {
    if (state.currentId === id && !current()?.trashed) return false;
    toast('The file wasn’t added: another note was opened before it was ready.', 5000);
    return true;
  };
  for (const f of files) {
    if (f.type.startsWith('image/')) {
      const url = await imageToDataURL(f);
      if (moved()) return;
      insertHTML(`<img src="${url}" alt="${esc(f.name)}">`);
    } else {
      if (f.size > MAX_ATTACHMENT) { toast(`“${f.name}” is larger than 25 MB and was skipped.`); continue; }
      const url = await readAsDataURL(f);
      if (moved()) return;
      insertHTML(
        `<a class="attachment" contenteditable="false" href="${url}" download="${esc(f.name)}">📎 ${esc(f.name)} <small>${fmtSize(f.size)}</small></a>&nbsp;`
      );
    }
  }
}

function updateToolbarState() {
  const map = { bold: 'bold', italic: 'italic', underline: 'underline', strikeThrough: 'strikeThrough' };
  for (const [cmd, q] of Object.entries(map)) {
    const b = document.querySelector(`#toolbar [data-cmd="${cmd}"]`);
    let on = false;
    try { on = document.queryCommandState(q); } catch { /* ignore */ }
    b?.classList.toggle('active', on);
  }
  const kind = kindAtSelection(editor);
  document.querySelector('#toolbar [data-cmd="insertUnorderedList"]')?.classList.toggle('active', kind === 'ul');
  document.querySelector('#toolbar [data-cmd="insertOrderedList"]')?.classList.toggle('active', kind === 'ol');
  const block = currentBlock();
  const style = BLOCKS.find((b) => b.tag === block) || BLOCKS[0];
  const styleBtn = $('#toolbar .tb-style');
  styleBtn.classList.toggle('active', style.tag !== 'p');
  if ($('#tbStyleLabel').textContent !== style.short) $('#tbStyleLabel').textContent = style.short;
  styleBtn.setAttribute('aria-label', `Text style: ${style.label}`);
  const check = document.querySelector('#toolbar [data-action="checklist"]');
  check.classList.toggle('active', kind === 'check');
  check.setAttribute('aria-pressed', String(kind === 'check'));
  document.querySelectorAll('#toolbar [data-cmd]').forEach((b) => b.setAttribute('aria-pressed', String(b.classList.contains('active'))));
}

function currentBlock() {
  let block = '';
  try { block = (document.queryCommandValue('formatBlock') || '').toLowerCase(); } catch { /* ignore */ }
  return block || 'p';
}

const BLOCKS = [
  { tag: 'p', label: 'Normal text', short: 'Text', icon: 'text' },
  { tag: 'h1', label: 'Heading 1', short: 'H1', icon: 'heading' },
  { tag: 'h2', label: 'Heading 2', short: 'H2', icon: 'heading' },
  { tag: 'h3', label: 'Heading 3', short: 'H3', icon: 'heading' },
  { tag: 'blockquote', label: 'Quote', short: 'Quote', icon: 'quote' },
  { tag: 'pre', label: 'Code block', short: 'Code', icon: 'code' },
];

/** The toolbar's menus. Each item runs the same command a toolbar button would. */
function toolbarMenu(kind) {
  if (kind === 'style') {
    const cur = currentBlock();
    return BLOCKS.map((b) => ({ label: b.label, icon: b.icon, checked: b.tag === cur, onSelect: () => toggleBlock(b.tag) }));
  }
  if (kind === 'insert') {
    return [
      { label: 'Image', icon: 'image', onSelect: () => runTool({ action: 'image' }) },
      { label: 'Attach a file', icon: 'attach', onSelect: () => runTool({ action: 'attach' }) },
      { label: 'Table', icon: 'table', onSelect: () => runTool({ action: 'table' }) },
      { label: 'Divider', icon: 'divider', onSelect: () => runTool({ cmd: 'insertHorizontalRule' }) },
      { label: 'Date and time', icon: 'clock', onSelect: () => runTool({ action: 'date' }) },
    ];
  }
  // On a phone the toolbar row drops the numbered list and link buttons to fit; they live here.
  const phone = isPhone();
  return [
    ...(phone ? [
      { label: 'Numbered list', icon: 'list-numbered', onSelect: () => runTool({ cmd: 'insertOrderedList' }) },
      { label: 'Link', icon: 'link', onSelect: () => runTool({ action: 'link' }) },
      'sep',
    ] : []),
    { label: 'Underline', icon: 'underline', onSelect: () => runTool({ cmd: 'underline' }) },
    { label: 'Strikethrough', icon: 'strike', onSelect: () => runTool({ cmd: 'strikeThrough' }) },
    { label: 'Highlight', icon: 'highlight', onSelect: () => runTool({ action: 'highlight' }) },
    'sep',
    { label: 'Indent', icon: 'indent', onSelect: () => runTool({ cmd: 'indent' }) },
    { label: 'Outdent', icon: 'outdent', onSelect: () => runTool({ cmd: 'outdent' }) },
    { label: 'Clear formatting', icon: 'clear-format', onSelect: () => runTool({ cmd: 'removeFormat' }) },
    'sep',
    { label: 'Undo', icon: 'undo', onSelect: () => runTool({ cmd: 'undo' }) },
    { label: 'Redo', icon: 'redo', onSelect: () => runTool({ cmd: 'redo' }) },
  ];
}

const LIST_CMDS = { insertUnorderedList: 'ul', insertOrderedList: 'ol' };
const LIST_KEYS = { Digit7: 'ol', Digit8: 'ul', Digit9: 'check' };

async function runTool({ cmd, block, action }) {
  if (LIST_CMDS[cmd]) return applyList(LIST_CMDS[cmd]);
  if (cmd === 'indent' || cmd === 'outdent') return indentItems(cmd === 'outdent');
  if (cmd) return exec(cmd);
  if (block) return toggleBlock(block);
  switch (action) {
    case 'checklist': return applyList('check');
    case 'highlight': {
      restoreSelection();
      editHistory.checkpoint();
      document.execCommand('styleWithCSS', false, true);
      document.execCommand('hiliteColor', false, '#fff1a8');
      document.execCommand('styleWithCSS', false, false);
      return scheduleSave();
    }
    case 'link': {
      rememberSelection();
      const range = savedRange?.cloneRange();
      const sel = range && !range.collapsed ? range.toString() : '';
      let url = await promptSheet({ title: sel ? 'Link the selected text' : 'Insert a link', label: 'Web address', placeholder: 'https://', inputmode: 'url', confirmLabel: 'Add link' });
      if (!url) return;
      // The sheet took focus; put the caret or selection back exactly where it was.
      editor.focus();
      if (range) { const s = getSelection(); s.removeAllRanges(); s.addRange(range); savedRange = range; }
      if (!/^(https?:|mailto:|tel:)/i.test(url)) url = `https://${url}`;
      if (sel) exec('createLink', url);
      else insertHTML(`<a href="${esc(url)}">${esc(url)}</a>&nbsp;`);
      return;
    }
    case 'image': return $('#imageInput').click();
    case 'attach': return $('#attachInput').click();
    case 'table': return insertTable();
    case 'date': return insertHTML(esc(new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })));
  }
}

function noteToMarkdown(n) {
  const out = [];
  const walk = (node, ctx = { list: [], }) => {
    let s = '';
    for (const c of node.childNodes) {
      if (c.nodeType === Node.TEXT_NODE) { s += c.textContent.replace(/\s+/g, ' '); continue; }
      if (c.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = c.tagName;
      const inner = () => walk(c, ctx);
      if (/^H[1-6]$/.test(tag)) s += `\n\n${'#'.repeat(+tag[1])} ${inner().trim()}\n\n`;
      else if (tag === 'P' || tag === 'DIV') s += `\n\n${inner().trim()}\n\n`;
      else if (tag === 'BR') s += '  \n';
      else if (tag === 'B' || tag === 'STRONG') s += `**${inner()}**`;
      else if (tag === 'I' || tag === 'EM') s += `*${inner()}*`;
      else if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') s += `~~${inner()}~~`;
      else if (tag === 'CODE') s += `\`${c.textContent}\``;
      else if (tag === 'PRE') s += `\n\n\`\`\`\n${c.textContent}\n\`\`\`\n\n`;
      else if (tag === 'BLOCKQUOTE') s += `\n\n${inner().trim().split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
      else if (tag === 'HR') s += '\n\n---\n\n';
      else if (tag === 'IMG') s += `![${c.getAttribute('alt') || ''}](${(c.getAttribute('src') || '').startsWith('data:') ? 'embedded-image' : c.getAttribute('src')})`;
      else if (tag === 'A') s += c.classList.contains('attachment') ? `[${c.textContent.trim()}]` : `[${inner()}](${c.getAttribute('href')})`;
      else if (tag === 'UL' || tag === 'OL') {
        const depth = ctx.list.length;
        ctx.list.push(tag);
        let i = 1;
        s += '\n';
        for (const li of c.children) {
          if (li.tagName === 'UL' || li.tagName === 'OL') { s += walk({ childNodes: [li] }, ctx).replace(/^\n/, ''); continue; } // a list directly inside a list
          if (li.tagName !== 'LI') continue;
          const bullet = c.classList.contains('checklist') ? `- [${li.hasAttribute('data-checked') ? 'x' : ' '}]` : tag === 'OL' ? `${i++}.` : '-';
          s += `${'  '.repeat(depth)}${bullet} ${walk(li, ctx).trim()}\n`;
        }
        ctx.list.pop();
        s += depth ? '' : '\n';
      } else if (tag === 'TABLE') {
        // GFM table: the first row is the header. Cells are one line each, so line breaks
        // inside a cell become <br> and a literal | is escaped.
        const rows = [...c.querySelectorAll('tr')]
          .filter((tr) => tr.closest('table') === c)
          .map((tr) => [...tr.children].filter((td) => td.tagName === 'TD' || td.tagName === 'TH')
            .map((td) => walk(td, { list: [] }).trim().replace(/\s*\n\s*/g, '\n').replace(/\n+/g, '<br>').replace(/\|/g, '\\|')));
        const cols = Math.max(0, ...rows.map((r) => r.length));
        if (cols) {
          const line = (r) => `| ${Array.from({ length: cols }, (_, i) => r[i] || ' ').join(' | ')} |`;
          s += `\n\n${[line(rows[0]), line(Array(cols).fill('---')), ...rows.slice(1).map(line)].join('\n')}\n\n`;
        }
      } else s += inner();
    }
    return s;
  };
  const doc = new DOMParser().parseFromString(n.content || '', 'text/html');
  out.push(`# ${n.title || 'Untitled'}`);
  if (n.tags.length) out.push(`Tags: ${n.tags.map((t) => `#${t}`).join(' ')}`);
  out.push(walk(doc.body).replace(/^[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim());
  return out.join('\n\n') + '\n';
}

function exportNoteHTML(n) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(n.title || 'Untitled')}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px;color:#1e2422}img{max-width:100%}
blockquote{border-left:3px solid #1d7a4f;margin:0;padding:2px 14px;color:#666}pre{background:#f3f3f3;padding:12px;border-radius:6px;white-space:pre-wrap}
table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:6px}ul.checklist{list-style:none;padding-left:4px}
ul.checklist>li::before{content:"☐ "}ul.checklist>li[data-checked]::before{content:"☑ "}ul.checklist>li[data-checked]{color:#888;text-decoration:line-through}
a.attachment{display:inline-block;border:1px solid #ddd;border-radius:8px;padding:6px 12px;text-decoration:none}</style></head>
<body><h1>${esc(n.title || 'Untitled')}</h1>${n.tags.length ? `<p style="color:#888">${n.tags.map((t) => `#${esc(t)}`).join(' ')}</p>` : ''}${sanitizeHTML(n.content || '')}</body></html>`;
  download(`${safeFileName(n.title)}.html`, html, 'text/html');
}

/* ---------------- Import / export ---------------- */

function exportBackup() {
  flushSave();
  const data = { app: 'BetterNotes', version: 2, exportedAt: new Date().toISOString(), notebooks: state.notebooks, notes: state.notes, ...workouts.exportData() };
  download(`betternotes-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data), 'application/json');
  store.set('bn.lastBackup', String(Date.now()));
  toast('Backup downloaded');
}

function normalizeNote(raw, fallbackNb) {
  const content = sanitizeHTML(String(raw.content || ''));
  return {
    id: String(raw.id || uid()),
    title: String(raw.title || ''),
    content,
    text: htmlToText(content),
    notebookId: state.notebooks.some((b) => b.id === raw.notebookId) ? raw.notebookId : fallbackNb,
    tags: Array.isArray(raw.tags) ? [...new Set(raw.tags.map((t) => String(t).trim()).filter(Boolean))] : [],
    pinned: !!raw.pinned,
    trashed: !!raw.trashed,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    ...(validReminder(raw.reminder) ? { reminder: validReminder(raw.reminder) } : {}),
    // Its dashboard project stays with the same note, not with one that gets a new id here.
    ...(raw.id && raw.dashboard?.projectId ? { dashboard: { projectId: raw.dashboard.projectId, url: String(raw.dashboard.url || ''), sentAt: Number(raw.dashboard.sentAt) || 0 } } : {}),
  };
}

async function findOrCreateNotebook(name) {
  let nb = state.notebooks.find((b) => b.name.toLowerCase() === name.toLowerCase());
  if (!nb) {
    nb = { id: uid(), name, createdAt: Date.now(), updatedAt: Date.now() };
    state.notebooks.push(nb);
    await db.save('notebooks', nb);
  }
  return nb;
}

async function importFiles(files) {
  await flushSave();
  let total = 0;
  for (const file of files) {
    try {
      const text = await file.text();
      if (/\.json$/i.test(file.name) || text.trimStart().startsWith('{')) {
        const data = JSON.parse(text);
        if (!Array.isArray(data.notes)) throw new Error('Not a BetterNotes backup.');
        const nbs = (data.notebooks || []).filter((b) => b && b.id && b.name).map((b) => ({ id: String(b.id), name: String(b.name), createdAt: Number(b.createdAt) || Date.now(), updatedAt: Number(b.updatedAt) || Date.now() }));
        const newNbs = nbs.filter((b) => !state.notebooks.some((x) => x.id === b.id));
        state.notebooks.push(...newNbs);
        await db.save('notebooks', newNbs, { restored: true });
        const fallback = defaultNotebookId();
        const incoming = data.notes.map((n) => normalizeNote(n, fallback)).filter((n) => {
          const ex = state.notes.find((x) => x.id === n.id);
          return !ex || ex.updatedAt < n.updatedAt;
        });
        state.notes = state.notes.filter((x) => !incoming.some((n) => n.id === x.id)).concat(incoming);
        await db.save('notes', incoming, { restored: true });
        total += incoming.length;
        // Workout data (backups from v2+)
        for (const store of ['workouts', 'routines', 'exercises']) {
          if (!Array.isArray(data[store])) continue;
          const have = new Map((await db.all(store)).map((r) => [r.id, r]));
          const fresh = data[store].filter((r) => r && r.id && (!have.has(r.id) || (have.get(r.id).updatedAt || 0) < (r.updatedAt || 0)));
          await db.save(store, fresh, { restored: true });
        }
        await workouts.reload();
      } else {
        const parsed = parseEnex(text);
        const nb = await findOrCreateNotebook(file.name.replace(/\.enex$/i, '') || 'Imported');
        const notes = parsed.map((p) => ({ id: uid(), notebookId: nb.id, pinned: false, trashed: false, ...p }));
        state.notes.push(...notes);
        await db.save('notes', notes);
        total += notes.length;
      }
    } catch (err) {
      console.warn('Import failed', err);
      toast(`Could not import ${file.name}: ${err.message}`, 5000);
      return render();
    }
  }
  channel?.postMessage('changed');
  render();
  toast(`Imported ${total} note${total === 1 ? '' : 's'}`);
}

/* ---------------- Theme ---------------- */

const THEMES = { auto: ['Auto', 'theme-auto', 'matches your device'], light: ['Light', 'sun', ''], dark: ['Dark', 'moon', ''] };
const THEME_ORDER = ['auto', 'light', 'dark'];

function applyTheme(t) {
  if (!THEMES[t]) t = 'auto';
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  const [name, ico, note] = THEMES[t];
  const next = THEMES[THEME_ORDER[(THEME_ORDER.indexOf(t) + 1) % 3]][0];
  $('#themeLabel').textContent = `Theme: ${name}`;
  $('#themeBtn .theme-ico').innerHTML = icon(ico, { size: 18 });
  $('#themeBtn').title = `Theme: ${name}${note ? ` (${note})` : ''}. Click for ${next}.`;
  $('#themeBtn').setAttribute('aria-label', `Theme: ${name}. Switch to ${next}`);
  // Keep the browser chrome (iOS status bar, Android toolbar) in step with the theme. index.html has
  // a light and a dark theme-color (by media query) for Auto; a forced theme sets both to its --bg.
  requestAnimationFrame(() => {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#ffffff';
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      if (!meta.dataset.auto) meta.dataset.auto = meta.content;
      meta.content = t === 'auto' ? meta.dataset.auto : bg;
    }
  });
}

/* ---------------- Events ---------------- */

function bindEvents() {
  $('#newNoteBtn').addEventListener('click', () => newNote());
  $('#newNoteBtn2').addEventListener('click', () => newNote());
  $('#addNotebookBtn').addEventListener('click', addNotebook);
  $('#menuBtn').addEventListener('click', () => setPane('sidebar'));
  // Tablet: a tap on the dimmed page beside the drawer closes it.
  app.addEventListener('click', (e) => { if (e.target === app && app.dataset.pane === 'sidebar') setPane('list'); });
  // Rotating or resizing out of a drawer layout (e.g. iPad portrait → landscape desktop) closes the
  // drawer, so coming back shows the content instead of a drawer and backdrop left open.
  addEventListener('resize', () => { if (app.dataset.pane === 'sidebar' && !sidebarIsDrawer()) setPane('list'); });
  $('#backBtn').addEventListener('click', () => { flushSave(); setPane('list'); });
  $('#emptyTrashBtn').addEventListener('click', emptyTrash);

  $('#sidebar').addEventListener('click', (e) => {
    const menuBtn = e.target.closest('[data-act="row-menu"]');
    const nbEl = e.target.closest('[data-notebook]');
    const tagEl = e.target.closest('[data-tag]');
    const viewEl = e.target.closest('[data-view]');
    if (nbEl) {
      const id = nbEl.dataset.notebook;
      if (menuBtn) {
        return popMenu(menuBtn, [
          { label: 'Rename notebook', icon: 'edit', onSelect: () => renameNotebook(id) },
          { label: 'Delete notebook', icon: 'trash', danger: true, onSelect: () => deleteNotebook(id) },
        ], { label: 'Notebook options' });
      }
      if (e.target.closest('.side-link')) setView({ type: 'notebook', id });
      return;
    }
    if (tagEl) {
      const tag = tagEl.dataset.tag;
      if (menuBtn) {
        return popMenu(menuBtn, [
          { label: 'Rename tag', icon: 'edit', onSelect: () => renameTag(tag) },
          { label: 'Delete tag', icon: 'trash', danger: true, onSelect: () => deleteTag(tag) },
        ], { label: 'Tag options' });
      }
      if (e.target.closest('.side-link')) setView({ type: 'tag', tag });
      return;
    }
    if (viewEl) setView({ type: viewEl.dataset.view });
  });

  $('#noteList').addEventListener('click', (e) => {
    const b = e.target.closest('.note-link');
    if (b) openNote(b.dataset.id);
  });
  // Up/Down walk the note list; Home/End jump to the ends.
  $('#noteList').addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const links = [...document.querySelectorAll('#noteList .note-link')];
    const i = links.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? links.length - 1 : Math.max(0, Math.min(links.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
    links[j].focus();
  });

  $('#search').addEventListener('input', (e) => { state.search = e.target.value; renderList(); });
  $('#search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.target.value = ''; state.search = ''; renderList(); e.target.blur(); }
    if (e.key === 'Enter') { const first = visibleNotes()[0]; if (first) openNote(first.id); }
    if (e.key === 'ArrowDown') { e.preventDefault(); document.querySelector('#noteList .note-link')?.focus(); }
  });
  $('#sortSelect').value = state.sort;
  $('#sortSelect').addEventListener('change', (e) => { state.sort = e.target.value; store.set('bn.sort', state.sort); renderList(); });

  titleInput.addEventListener('input', () => scheduleSave('title'));
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); editor.focus(); }
  });

  $('#notebookSelect').addEventListener('change', async (e) => {
    const n = current();
    if (!n) return;
    const notebookId = e.target.value;
    store.set('bn.defaultNb', notebookId);
    await patchNote(n, () => ({ notebookId }));
  });

  $('#pinBtn').addEventListener('click', async () => {
    const n = current();
    if (!n) return;
    const pinned = !n.pinned;
    await patchNote(n, () => ({ pinned }));
  });

  const noteAction = async (act) => {
    const n = current();
    if (!n) return;
    await flushSave();
    if (act === 'trash') trashNote(n);
    if (act === 'export-html') exportNoteHTML(n);
    if (act === 'export-md') download(`${safeFileName(n.title)}.md`, noteToMarkdown(n), 'text/markdown');
    if (act === 'print') window.print();
    if (act === 'duplicate') {
      const { id, createdAt, updatedAt, reminder, dashboard, ...rest } = n;
      newNote({ ...rest, tags: [...n.tags], title: `${n.title || 'Untitled'} (copy)`, pinned: false });
    }
  };
  const dashboardNotes = {
    latest: async (id) => { await flushSave(); return state.notes.find((x) => x.id === id); },
    save: (id, dashboard) => patchNote({ id }, () => ({ dashboard }), { revive: false }),
  };
  $('#moreBtn').addEventListener('click', (e) => popMenu(e.currentTarget, [
    { label: validReminder(current()?.reminder) ? 'Reminder…' : 'Remind me…', icon: 'bell', onSelect: () => editReminder() },
    'sep',
    ...dashboardItems(current(), dashboardNotes),
    { label: 'Duplicate', icon: 'notes', onSelect: () => noteAction('duplicate') },
    { label: 'Export as HTML', icon: 'download', onSelect: () => noteAction('export-html') },
    { label: 'Export as Markdown', icon: 'download', onSelect: () => noteAction('export-md') },
    { label: 'Print', icon: 'notes', onSelect: () => noteAction('print') },
    'sep',
    { label: 'Move to trash', icon: 'trash', danger: true, onSelect: () => noteAction('trash') },
  ], { label: 'Note actions' }));

  $('#remindBtn').addEventListener('click', () => editReminder());
  $('#reminderChip').addEventListener('click', () => editReminder());

  $('#restoreBtn').addEventListener('click', () => current() && restoreNote(current()));
  $('#deleteForeverBtn').addEventListener('click', () => current() && deleteForever(current()));

  // Tags
  const tagInput = $('#tagInput');
  tagInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag(tagInput.value);
      tagInput.value = '';
    } else if (e.key === 'Backspace' && !tagInput.value && current()?.tags.length) {
      removeTag(current().tags[current().tags.length - 1]);
    }
  });
  tagInput.addEventListener('blur', () => { if (tagInput.value.trim()) { addTag(tagInput.value); tagInput.value = ''; } });
  $('#tagChips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-remove-tag]');
    if (b) removeTag(b.dataset.removeTag);
  });

  // Toolbar
  const toolbar = $('#toolbar');
  toolbar.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  toolbar.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.menuOpen) {
      const labels = { style: 'Text style', insert: 'Insert', more: 'More formatting' };
      return popMenu(b, toolbarMenu(b.dataset.menuOpen), { label: labels[b.dataset.menuOpen], align: b.dataset.menuOpen === 'style' ? 'start' : 'end' });
    }
    runTool(b.dataset);
  });
  // Arrow keys move between toolbar buttons (one tab stop for the whole toolbar).
  toolbar.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const btns = [...toolbar.querySelectorAll('button')].filter((b) => b.getClientRects().length);
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? btns.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length;
    btns.forEach((b, j) => (b.tabIndex = j === next ? 0 : -1));
    btns[next].focus();
  });
  toolbar.querySelectorAll('button').forEach((b, j) => (b.tabIndex = j === 0 ? 0 : -1));
  // On a phone the toolbar is one scrolling row: fade whichever edge has more buttons behind it.
  const fade = () => {
    const wrap = toolbar.parentElement;
    wrap.classList.toggle('fade-l', toolbar.scrollLeft > 4);
    wrap.classList.toggle('fade-r', toolbar.scrollLeft + toolbar.clientWidth < toolbar.scrollWidth - 4);
  };
  toolbar.addEventListener('scroll', fade, { passive: true });
  new ResizeObserver(fade).observe(toolbar);
  $('#imageInput').addEventListener('change', async (e) => { await insertFiles([...e.target.files]); e.target.value = ''; });
  $('#attachInput').addEventListener('change', async (e) => { await insertFiles([...e.target.files]); e.target.value = ''; });

  // Editor
  // Enter on an empty list item leaves the list (every browser alike); Enter on a checklist item
  // starts a new unticked one; "[ ] " at the start of a line makes a checklist item.
  editor.addEventListener('beforeinput', (e) => {
    if (e.inputType !== 'insertParagraph' || e.isComposing) return;
    if (enterOnEmptyItem(editor)) {
      e.preventDefault();
      scheduleSave();
      updateToolbarState();
    } else wrapLooseLine(editor);
  });
  editor.addEventListener('input', (e) => {
    if (e.inputType === 'insertParagraph') untickEmptyAfterEnter(editor);
    else if (e.inputType === 'insertText' && /^[ \u00a0]$/.test(e.data || '') && checklistShortcut(editor, editHistory.checkpoint)) updateToolbarState();
    scheduleSave();
  });
  document.addEventListener('selectionchange', () => {
    if (editor.contains(getSelection().anchorNode)) { rememberSelection(); updateToolbarState(); }
  });
  editor.addEventListener('click', (e) => {
    const n = current();
    const a = e.target.closest('a');
    if (a && editor.contains(a)) {
      if (a.classList.contains('attachment')) {
        e.preventDefault();
        const tmp = document.createElement('a');
        tmp.href = a.getAttribute('href');
        tmp.download = a.getAttribute('download') || 'attachment';
        document.body.appendChild(tmp);
        tmp.click();
        tmp.remove();
      } else if (e.ctrlKey || e.metaKey || (n && n.trashed)) {
        e.preventDefault();
        window.open(a.href, '_blank', 'noopener');
      }
    }
  });
  // Ticking a checklist box: each box has a 44px hit area (reaching into the margin), see boxAt.
  // A tap ticks without moving the caret, raising the keyboard or scrolling: touchend is
  // cancelled, so no click, focus or caret placement follows. A mouse click keeps the caret too.
  const scroller = $('#editorScroll');
  const canTick = () => { const n = current(); return !!n && !n.trashed && editor.isContentEditable; };
  const tick = (li) => { editHistory.checkpoint(); setChecked(li, !li.hasAttribute('data-checked')); scheduleSave(); };
  let touchTick = null;
  scroller.addEventListener('touchstart', (e) => {
    touchTick = null;
    if (e.touches.length !== 1 || !canTick()) return;
    const t = e.touches[0];
    const li = boxAt(editor, t.clientX, t.clientY);
    if (li) touchTick = { li, x: t.clientX, y: t.clientY, at: Date.now() };
  }, { passive: true });
  scroller.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (touchTick && t && Math.hypot(t.clientX - touchTick.x, t.clientY - touchTick.y) > 10) touchTick = null;
  }, { passive: true });
  scroller.addEventListener('touchcancel', () => { touchTick = null; });
  scroller.addEventListener('touchend', (e) => {
    const tt = touchTick;
    touchTick = null;
    if (!tt || e.touches.length || Date.now() - tt.at > 700 || !tt.li.isConnected) return;
    e.preventDefault();
    tick(tt.li);
  });
  let mouseTick = null;
  scroller.addEventListener('mousedown', (e) => {
    mouseTick = null;
    if (e.button !== 0 || !canTick()) return;
    const li = boxAt(editor, e.clientX, e.clientY);
    if (!li) return;
    e.preventDefault();
    mouseTick = li;
  });
  scroller.addEventListener('click', (e) => {
    const li = mouseTick;
    mouseTick = null;
    if (!li || boxAt(editor, e.clientX, e.clientY) !== li) return;
    e.preventDefault();
    e.stopPropagation();
    tick(li);
  }, true);
  editor.addEventListener('mouseover', (e) => {
    const a = e.target.closest('a:not(.attachment)');
    if (a && !a.title) a.title = `${a.href}\nCtrl/⌘ + click to open`;
  });
  editor.addEventListener('paste', (e) => {
    if (current()?.trashed) return;
    const files = [...(e.clipboardData?.files || [])];
    const html = e.clipboardData?.getData('text/html');
    // Excel, Word and Numbers also put a picture of the text on the clipboard: the text wins.
    if (files.length && !(html && htmlToText(html))) { e.preventDefault(); rememberSelection(); insertFiles(files); return; }
    if (html) { e.preventDefault(); rememberSelection(); insertHTML(sanitizeHTML(html, { paste: true })); }
  });
  editor.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  editor.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length || current()?.trashed) return;
    e.preventDefault();
    const range = document.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (range) savedRange = range;
    insertFiles(files);
  });
  editor.addEventListener('keydown', (e) => {
    // Tab indents and Shift+Tab outdents only inside a list. Anywhere else they move focus like
    // everywhere on the page, so the editor is never a keyboard trap.
    const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
    if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey && closestFromSelection('li')) {
      e.preventDefault();
      indentItems(e.shiftKey);
    } else if (mod && !e.shiftKey && e.key === 'Enter') {
      // Ctrl/⌘+Enter ticks or unticks the checklist items at the caret or in the selection.
      if (toggleCheckedInSelection(editor, editHistory.checkpoint)) { e.preventDefault(); scheduleSave(); }
    } else if (mod && e.shiftKey && LIST_KEYS[e.code]) {
      // Ctrl/⌘+Shift+7, 8, 9: numbered, bulleted, checklist (as in Google Docs).
      e.preventDefault();
      applyList(LIST_KEYS[e.code]);
    } else if (e.key === 'Escape') {
      // Esc leaves the writing area: to the formatting toolbar, or the note list when it's hidden.
      e.preventDefault();
      rememberSelection();
      const tb = [...toolbar.querySelectorAll('button')].find((b) => b.tabIndex === 0 && b.getClientRects().length);
      const target = !toolbar.classList.contains('disabled') && tb ? tb
        : document.querySelector('#noteList .note-link.active') || $('#search');
      target?.focus();
    }
  });

  // Import / export / theme
  $('#importBtn').addEventListener('click', () => $('#importInput').click());
  $('#importInput').addEventListener('change', async (e) => { await importFiles([...e.target.files]); e.target.value = ''; });
  $('#exportBtn').addEventListener('click', exportBackup);
  $('#themeBtn').addEventListener('click', () => {
    const next = THEME_ORDER[(THEME_ORDER.indexOf(store.get('bn.theme', 'auto')) + 1) % 3];
    store.set('bn.theme', next);
    applyTheme(next);
  });

  // Drop .enex/.json anywhere outside the editor to import
  document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if (editor.contains(e.target)) return;
    const files = [...(e.dataTransfer?.files || [])].filter((f) => /\.(enex|json)$/i.test(f.name));
    if (files.length) { e.preventDefault(); importFiles(files); }
  });

  // Global shortcuts
  document.addEventListener('keydown', (e) => {
    const typing = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); flushSave(); }
    else if (e.key === 'Escape' && app.dataset.pane === 'sidebar' && !e.defaultPrevented && sidebarIsDrawer()) {
      // Esc closes the drawer (phone, and Notes on a tablet), in every mode, and hands focus back to its ☰ button.
      e.preventDefault();
      setPane('list');
      const menu = { workouts: '#wkMenuBtn', books: '#bkMenuBtn' }[app.dataset.mode] || '#menuBtn';
      $(menu)?.focus();
    }
    else if (app.dataset.mode !== 'notes') return;
    else if (e.altKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newNote(); }
    else if (e.key === '/' && !typing) { e.preventDefault(); setPane('list'); $('#search').focus(); }
  });

  window.addEventListener('pagehide', saveOnLeave);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveOnLeave(); });

  // Keep multiple tabs in sync
  channel?.addEventListener('message', reloadFromDB);

  // Notes / Workouts / Books: the switcher at the top (phones, tablets) and the sidebar's (desktop)
  document.querySelectorAll('button[data-mode]').forEach((b) => b.addEventListener('click', () => openMode(b.dataset.mode)));
  $('#wkMenuBtn').addEventListener('click', () => setPane('sidebar'));
  $('#bkMenuBtn').addEventListener('click', () => setPane('sidebar'));
  document.querySelectorAll('[data-bview]').forEach((b) => b.addEventListener('click', () => books.show(b.dataset.bview)));
  window.addEventListener('hashchange', routeFromHash);

  // Settings
  $('#settingsBtn').addEventListener('click', openSettings);
  // The sync chips open Settings at Sync, where the password and "Sync now" are.
  $('#syncStatus').addEventListener('click', () => openSettings('sync'));
  document.querySelectorAll('.sync-chip').forEach((b) => b.addEventListener('click', () => openSettings('sync')));
  $('#syncLine').addEventListener('click', (e) => { if (e.target.closest('button')) openSettings('sync'); });
  $('#settingsForm').addEventListener('change', saveSetting);
  $('#settingsForm').addEventListener('submit', (e) => { e.preventDefault(); saveSetting({ target: e.target.token }); $('#settingsDialog').close(); });
  $('#playLogBtn').addEventListener('click', openPlayLog);
  $('#settingsClose').addEventListener('click', () => $('#settingsDialog').close());
  // A click on the backdrop closes it too. Every change is already saved.
  $('#settingsDialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); });
  $('#settingsDialog').addEventListener('keydown', (e) => { if (e.key === 'Escape') e.stopPropagation(); });
  $('#syncNowBtn').addEventListener('click', async () => { await serverHealth(true); syncNow(); });
  $('#dlRemoveAll').addEventListener('click', async () => { if (await books.downloads.removeAll()) renderDownloadUsage(); });
}

/** Fill in missing fields so a malformed or older record can't break the UI. */
function fixNote(n) {
  return { title: '', content: '', text: '', notebookId: 'default', pinned: false, trashed: false, createdAt: 0, updatedAt: 0, ...n, tags: Array.isArray(n.tags) ? n.tags : [] };
}

/** Reload everything from IndexedDB (after another tab or the server changed data). */
async function reloadFromDB() {
  const [rawNotes, notebooks] = await Promise.all([db.all('notes'), db.all('notebooks')]);
  const notes = rawNotes.map(fixNote);
  const open = current();
  let fresh = open && notes.find((n) => n.id === open.id);
  // Deleted elsewhere while there are unsaved edits here: keep it, the next save brings it back.
  if (open && !fresh && (hasEdits() || pending.has(open.id))) notes.push((fresh = open));
  state.notes = notes;
  state.notebooks = notebooks;
  if (open && fresh && fresh !== open) {
    if (fresh.trashed !== open.trashed && !hasEdits()) openNote(fresh.id); // read-only state changed
    else refreshOpenNote(fresh);
  }
  render();
  if (open && !fresh) closeEditor();
  retryNoteRoute();
  await workouts.reload();
  await books.reload();
}

/**
 * A sync changed the open note: update the fields not being edited here, in place, keeping
 * the caret and scroll. Fields with unsaved edits keep them; the save merges field by field.
 */
function refreshOpenNote(fresh) {
  const base = bases.get(fresh.id);
  if (base) {
    if (!busy(fresh.id, 'title') && fresh.title !== base.title) {
      if (titleInput.value.trim() !== fresh.title) {
        const focused = document.activeElement === titleInput;
        const [a, b] = [titleInput.selectionStart, titleInput.selectionEnd];
        titleInput.value = fresh.title;
        if (focused) titleInput.setSelectionRange(Math.min(a, fresh.title.length), Math.min(b, fresh.title.length));
      }
      base.title = fresh.title;
    }
    if (!busy(fresh.id, 'body') && fresh.content !== base.content) {
      const scroller = $('#editorScroll');
      const top = scroller.scrollTop;
      const caret = document.activeElement === editor ? caretOffset() : null;
      editor.innerHTML = sanitizeHTML(fresh.content || '');
      editHistory.reset();
      savedRange = null;
      if (caret != null) setCaretOffset(caret);
      scroller.scrollTop = top;
      base.content = fresh.content;
    }
    base.updatedAt = fresh.updatedAt;
  }
  showLocalEdits(fresh);
  renderEditorChrome(fresh);
}

/* ---------------- Modes & routing ---------------- */

let backupTipDue = false;
function showBackupTip() {
  if (!backupTipDue || app.dataset.mode !== 'notes') return;
  backupTipDue = false;
  toast('Tip: use Backup in the sidebar now and then to save a copy of your notes.', 5000);
}

/*
 * Notes, Workouts and Books are three pages side by side in one track (js/pages.js). Changing
 * section slides the track; the switcher at the top, the sidebar, the timer, the now-playing strip,
 * toasts and sheets stay where they are. A finger can drag the pages on a touch screen.
 */
const MODE_ORDER = ['notes', 'workouts', 'books'];
let pages = null;
let chrome = null;
/**
 * Run fn once the section switching in is the one showing. The pages are always laid out, so that
 * is now: setMode has already moved app.dataset.mode by the time a section's show() gets here.
 */
const afterMode = (fn) => fn();

/**
 * Go to a section the way the switcher does. swipe: a finger dragged the page in, so it opens as
 * it was drawn under the finger (the view it was on), without a redraw.
 */
let swipeTiming = null;
function openMode(mode, { swipe = null } = {}) {
  swipeTiming = swipe;
  try {
    if (mode === 'notes') {
      const already = app.dataset.mode === 'notes';
      setMode('notes', { swipe });
      if (already && app.dataset.pane === 'sidebar') setPane('list'); // already in Notes: just close the drawer
      history.replaceState(null, '', '#notes');
    }
    else if (mode === 'books') books.show(swipe ? books.view() : books.isPlaying() ? 'listen' : 'books', { keep: !!swipe });
    else workouts.show(swipe ? workouts.view() : store.get('bn.wview', 'workout'), { keep: !!swipe });
  } finally { swipeTiming = null; }
}

/** swipe: the timing the finger left the track with, so the rest of the slide matches it. */
function setMode(mode, { swipe = null } = {}) {
  if (app.dataset.mode === mode) return;
  if (mode !== 'notes') flushSave();
  // A toast belongs to the mode it came from ("Workout saved", "Moved to trash").
  if (app.dataset.mode) closeToast();
  store.set('bn.mode', mode);
  const from = app.dataset.mode;
  const animate = !!from && document.visibilityState === 'visible';
  const before = animate ? chrome?.snapshot() : null;
  applyMode(mode);
  const timing = pages?.go(MODE_ORDER.indexOf(mode), { animate, swipe: !!swipe, ...(swipe || {}) });
  chrome?.settle(before, timing);
}

function applyMode(mode) {
  app.dataset.mode = mode;
  document.querySelectorAll('button[data-mode]').forEach((b) => {
    b.classList.toggle('on', b.dataset.mode === mode);
    if (b.dataset.mode === mode) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  moveIndicator(MODE_ORDER.indexOf(mode));
  if (mode === 'notes') setPane(isPhone() && state.currentId && app.dataset.npane === 'editor' ? 'editor' : 'list');
  else setPane('list');
  workouts?.updateBar();
  books?.refresh();
  chrome?.now();
  if (mode === 'notes') setTimeout(showBackupTip, 600);
}

/** The switcher's highlight: under a section, or part way between two while a finger drags. */
function moveIndicator(pos, dragging = false) {
  const ind = $('#modeBar .ms-ind');
  if (!ind) return;
  ind.classList.toggle('dragging', dragging);
  ind.style.transform = `translate3d(${pos * 100}%, 0, 0)`;
}

/** Where a sideways swipe may start: not in text, sliders, sideways scrollers, or under a sheet. */
const NO_SWIPE = 'input, textarea, select, [contenteditable="true"], .editor, .toolbar, .chips, .bk-row, .bk-seek, canvas, [data-no-swipe]';
const COVERING = '.modal:not([hidden]), dialog[open], .pop-menu';
// A touch that closes a menu (js/ui.js closes it on pointerdown, before touchstart reaches the
// pages) or lands while a sheet or the drawer is open only dismisses: it never also switches
// section. Window capture runs before ui.js's document listener, so the menu is still there.
let coveredAtDown = false;
window.addEventListener('pointerdown', (e) => {
  if (e.isPrimary) coveredAtDown = app.dataset.pane === 'sidebar' || !!document.querySelector(COVERING);
}, true);
function canSwipe(target) {
  if (!(target instanceof Element)) return false;
  if (coveredAtDown) return false;
  // Pinch-zoomed in: one finger pans the zoomed page, it doesn't change section.
  if (window.visualViewport && visualViewport.scale > 1.01) return false;
  if (app.dataset.pane === 'sidebar') return false;
  if (document.querySelector(COVERING)) return false;
  if (target.closest(NO_SWIPE)) return false;
  // A note open on a phone is a level below the list: its ← goes back; sideways leaves it alone.
  if (isPhone() && app.dataset.mode === 'notes' && app.dataset.npane === 'editor') return false;
  for (let el = target; el && el.id !== 'pages'; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const ox = getComputedStyle(el).overflowX;
      if (ox === 'auto' || ox === 'scroll') return false;
    }
  }
  return true;
}

function initPagesTrack() {
  pages = initPages({
    viewport: $('#pages'),
    track: $('#track'),
    start: 0,
    canStart: canSwipe,
    onPeek: (i) => {
      const m = MODE_ORDER[i];
      if (m === 'workouts') workouts.prepare();
      else if (m === 'books') books.prepare();
    },
    onFrame: (pos) => {
      const i = pages.index();
      moveIndicator(pos, true);
      const to = pos > i ? i + 1 : i - 1;
      const toMode = MODE_ORDER[to] || MODE_ORDER[i];
      chrome?.dragTo(MODE_ORDER[i], toMode, Math.abs(pos - i));
    },
    onSwipe: (i, timing) => {
      moveIndicator(i);
      openMode(MODE_ORDER[i], { swipe: timing });
    },
    onCancel: (timing) => {
      moveIndicator(pages.index());
      chrome?.settle(chrome.snapshot(), timing);
    },
    onSettle: () => chrome?.update(),
  });
}

function routeFromHash() {
  const h = location.hash.slice(1);
  if (h.startsWith('note/')) {
    let id;
    try { id = decodeURIComponent(h.slice(5)); } catch { id = null; }
    if (id) return openNoteRoute(id);
    // A mangled link (bad %-escapes): no note can match it.
    history.replaceState(null, '', '#notes');
    setMode('notes');
    toast('That link doesn’t point to a note.');
  }
  else if (workouts.views.includes(h)) { store.set('bn.wview', h); workouts.show(h); }
  else if (books.views.includes(h)) books.show(h);
  else if (h === 'notes') setMode('notes');
}

/**
 * #note/<id> (a reminder notification, or a link): show Notes and open that note, on a phone in
 * the editor pane. The hash then reads #notes again, so the same link works a second time and a
 * reload doesn't reopen it. A note that isn't here yet may still come in with the next sync: wait
 * for it (up to 15 s) and only say it's gone once a sync has finished without bringing it.
 */
let routeWait = null;
function openNoteRoute(id) {
  history.replaceState(null, '', '#notes');
  if (app.dataset.mode !== 'notes') setMode('notes');
  const n = state.notes.find((x) => x.id === id);
  clearTimeout(routeWait?.timer);
  routeWait = null;
  if (!n) {
    if (current()) closeEditor();
    else setPane('list');
    const wait = { id, told: false, armed: false };
    wait.timer = setTimeout(() => {
      if (routeWait === wait) routeWait = null;
      if (!wait.told) toast('That note was deleted.');
    }, 15000);
    routeWait = wait;
    toast('Opening note…', 15000);
    wait.armed = true;
    syncNow();
    return;
  }
  // Open it where it can be found in the list too.
  if (!visibleNotes().some((x) => x.id === id)) setView(n.trashed ? { type: 'trash' } : { type: 'all' });
  openNote(id);
  closeReminderNotification(id);
}

/** A sync attempt finished while a link waits for its note: say so if it didn't bring the note. */
async function routeSyncStatus(st) {
  const wait = routeWait;
  if (!wait?.armed || wait.told || st.status === 'syncing') return;
  const synced = st.status === 'synced';
  // The note may have just arrived and the list not reloaded yet: reloadFromDB opens it then.
  if (state.notes.some((x) => x.id === wait.id) || await db.get('notes', wait.id).catch(() => null)) return;
  if (routeWait !== wait || wait.told) return;
  wait.told = true;
  toast(synced ? 'That note was deleted.' : 'That note isn’t on this device yet.');
}

/** After a sync: a note a link asked for a moment ago has arrived, so open it after all. */
function retryNoteRoute() {
  if (!routeWait || !state.notes.some((x) => x.id === routeWait.id)) return;
  const { id } = routeWait;
  closeToast();
  openNoteRoute(id);
}

/* ---------------- Reminders ---------------- */

let reminderClock = null;

/** Open the Remind me sheet for the open note and write what was chosen. */
async function editReminder(n = current()) {
  if (!n || n.trashed) return;
  await flushSave();
  const fresh = state.notes.find((x) => x.id === n.id) || n;
  const res = await reminderSheet(fresh);
  if (!res) return;
  if (res.action === 'set') {
    await setReminder(fresh, { at: res.at, done: false });
    toast(`Reminder set for ${fmtWhen(res.at)}`);
  } else if (res.action === 'done') await finishReminder(fresh.id);
  else if (res.action === 'remove') {
    const old = validReminder(fresh.reminder);
    await setReminder(fresh, null);
    toast('Reminder removed', { action: 'Undo', onAction: () => { const x = state.notes.find((y) => y.id === fresh.id); if (x && old) setReminder(x, old); } });
  }
}

/** Write a note's reminder on top of its latest stored version (one field, last edit wins). */
function setReminder(n, reminder) {
  return patchNote(n, () => (reminder ? { reminder: { at: Number(reminder.at), done: !!reminder.done } } : { reminder: null }));
}

/** Mark a reminder done (its time is kept, so it shows as done until changed or removed). */
async function finishReminder(id) {
  const n = state.notes.find((x) => x.id === id);
  const r = validReminder(n?.reminder);
  closeReminderNotification(id);
  if (!n || !r || r.done) return;
  await setReminder(n, { at: r.at, done: true });
  toast('Reminder done', { action: 'Undo', onAction: () => { const x = state.notes.find((y) => y.id === id); if (x && validReminder(x.reminder)?.at === r.at) setReminder(x, r); } });
}

/** Reminders that came due while the app is open (this device's clock). */
function remindersDue(due) {
  const [n] = due;
  const title = n.title || 'Untitled note';
  const msg = due.length > 1 ? `${due.length} reminders are due, including “${title}”` : `Reminder: ${title}`;
  const actions = due.length > 1
    ? [{ label: 'Show', onAction: () => { if (app.dataset.mode !== 'notes') setMode('notes'); setView({ type: 'reminders' }); } }]
    : [{ label: 'Open', onAction: () => openNoteRoute(n.id) }, { label: 'Done', onAction: () => finishReminder(n.id) }];
  toast(msg, { actions, duration: 20000 });
  // Overdue now: the chip, the rows and the sidebar say so.
  render();
  if (current()) renderReminderChip(current());
}

/* ---------------- Settings ---------------- */

function settings() {
  return { units: store.get('bn.units', 'lb'), rest: Number(store.get('bn.rest', '90')) || 90 };
}

/** Opens Settings at the top, or scrolled to a section ('books' → Audiobooks). */
async function openSettings(section) {
  if (typeof section !== 'string') section = null;
  const f = $('#settingsForm');
  f.units.value = settings().units;
  f.rest.value = String(settings().rest);
  f.skipBack.value = store.get('bn.skipBack', '15');
  f.skipFwd.value = store.get('bn.skipFwd', '30');
  f.carReady.checked = books.carReady.get();
  $('#carReadyRow').hidden = !books.carReady.supported;
  f.token.value = getToken();
  $('#settingsSaved').textContent = 'Changes save as you make them.';
  const dlg = $('#settingsDialog');
  dlg.showModal();
  const head = { books: '#setBk', workouts: '#setWk', sync: '#setSync' }[section];
  const target = head && $(head)?.closest('section');
  const reveal = (smooth) => {
    if (!target || !dlg.open) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ block: 'start', behavior: smooth && !reduce ? 'smooth' : 'auto' });
  };
  if (target) requestAnimationFrame(() => { reveal(true); if (section === 'books') f.skipBack.focus({ preventScroll: true }); });
  else dlg.scrollTop = 0;
  const h = await serverHealth(true);
  const before = target?.offsetTop;
  $('#serverInfo').innerHTML = h
    ? `Connected to your home server <b>${esc(h.name || 'BetterNotes')}</b>.${h.auth ? ' It asks for a password.' : ''}`
    : 'No home server found, so everything stays in this browser on this device. To sync between devices:';
  $('#serverSteps').hidden = !!h;
  renderDownloadUsage();
  $('#tokenRow').hidden = !h;
  $('#syncNowBtn').hidden = !h;
  // Came here because the password is missing or wrong: put the cursor where the fix goes.
  if (section === 'sync' && h && syncSt.status === 'auth' && dlg.open) f.token.focus({ preventScroll: true });
  // The Sync section above may have grown or shrunk: keep the requested section in view.
  if (target && target.offsetTop !== before) reveal(false);
}

/** Settings → Audiobooks → Downloads: space used by books downloaded from the home server. */
function renderDownloadUsage() {
  const u = books.downloads.usage();
  const size = (n) => (n < 1048576 ? `${Math.round(n / 1024)} KB` : n < 1073741824 ? `${Math.round(n / 1048576)} MB` : `${(n / 1073741824).toFixed(1)} GB`);
  $('#dlUsage').textContent = u.count
    ? `${u.count} book${u.count === 1 ? '' : 's'} · ${size(u.bytes)} on this device${u.done < u.count ? ` (${u.count - u.done} still downloading)` : ''}`
    : 'None. Download a book in the player to listen without your home server.';
  $('#dlRemoveAll').hidden = !u.count;
}

/** Settings save as they change, so closing the dialog (Esc, backdrop, Done) never loses anything. */
function saveSetting(e) {
  const el = e.target;
  if (!el?.name) return;
  const v = el.value;
  if (el.name === 'units') store.set('bn.units', v);
  else if (el.name === 'rest') store.set('bn.rest', v);
  else if (el.name === 'skipBack') store.set('bn.skipBack', v);
  else if (el.name === 'skipFwd') store.set('bn.skipFwd', v);
  else if (el.name === 'carReady') books.carReady.set(el.checked);
  else if (el.name === 'token') {
    if (v.trim() === getToken()) return;
    setToken(v.trim());
    syncNow();
    books.refreshServer(); // the library also needs the password
  } else return;
  if (el.name === 'units' || el.name === 'rest') workouts.render();
  if (el.name === 'skipBack' || el.name === 'skipFwd') books.render();
  $('#settingsSaved').textContent = 'Saved.';
}

/* ---------------- Save and sync status ---------------- */
// One place decides what "saved" and "synced" look like: the sidebar line, the chips in the
// phone top bars, and the editor head.

let syncSt = { status: 'local', message: '' };
const SYNC = {
  local: { icon: 'device', short: 'On device', long: 'This device only', hint: 'No home server. Everything is saved in this browser.' },
  offline: { icon: 'cloud-off', short: 'Offline', long: 'Offline · saved on device', hint: 'Saved on this device. It will sync when you’re back online.' },
  syncing: { icon: 'sync', short: 'Syncing', long: 'Syncing…', hint: 'Syncing with your home server…' },
  synced: { icon: 'cloud-check', short: 'Synced', long: 'Synced', hint: 'All changes synced with your home server.' },
  unreachable: { icon: 'cloud-off', short: 'Offline', long: 'Not connected · saved on device', hint: 'Your home server isn’t reachable from here. Changes are saved on this device and sync when you’re back in reach.' },
  error: { icon: 'alert', short: 'Sync error', long: 'Sync error · saved on device', hint: 'Your home server answered with an error. Changes are saved on this device and will sync once it’s fixed.' },
  auth: { icon: 'key', short: 'Password', long: 'Needs server password', hint: 'Your home server needs a password. Open Settings to enter it.' },
  // Same server answer as "auth", but a password is saved here: it's the wrong one.
  badtoken: { icon: 'key', short: 'Wrong password', more: ' · not syncing', long: 'Wrong password · not syncing', hint: 'Your home server didn’t accept the password saved on this device, so nothing syncs. Changes stay on this device until you fix it in Settings.' },
};

function renderStatus() {
  const st = syncSt.status;
  const s = (st === 'auth' && getToken() ? SYNC.badtoken : SYNC[st]) || SYNC.local;
  const hint = syncSt.message && st !== 'synced' && st !== 'local' ? `${s.hint} (${syncSt.message})` : s.hint;
  const side = $('#syncStatus');
  side.dataset.status = st;
  side.title = `${hint} Click for sync settings.`;
  side.querySelector('.sync-ico').innerHTML = icon(s.icon, { size: 16 });
  if ($('#syncLabel').textContent !== s.long) $('#syncLabel').textContent = s.long;
  // Phone notes list: a wrong password is spelled out under the search, with the way to fix it.
  const line = $('#syncLine');
  const bad = s === SYNC.badtoken;
  if (line.hidden === bad) {
    line.hidden = !bad;
    line.innerHTML = bad ? `${icon('key', { size: 18 })}<span>Wrong password · not syncing. Changes stay on this device.</span><button type="button" class="ghost small">Fix</button>` : '';
  }
  document.querySelectorAll('.sync-chip').forEach((c) => {
    c.classList.toggle('has-line', bad);
    c.dataset.status = st;
    // "more" is dropped where the bar is crowded (the notes list head, next to sorting).
    c.innerHTML = `${icon(s.icon, { size: 16 })}<span>${s.short}${s.more ? `<span class="chip-more">${s.more}</span>` : ''}</span>`;
    c.setAttribute('aria-label', `${s.long}. Sync settings`);
    c.title = hint;
  });
  // Editor head: the note's own save state first, then where it is.
  const el = $('#saveStatus');
  let text = '';
  let short = '';
  let cls = '';
  if (saveState === 'editing') text = short = 'Editing…';
  else if (saveState === 'failed') { text = short = 'Not saved'; cls = 'bad'; }
  else if (saveState === 'saved') {
    text = st === 'synced' ? 'Saved · synced' : st === 'syncing' ? 'Saved · syncing' : st === 'local' ? 'Saved on device' : st === 'offline' ? 'Saved · offline' : st === 'unreachable' ? 'Saved on device' : 'Saved · not synced';
    short = st === 'synced' ? 'Synced' : st === 'error' || st === 'auth' ? 'Not synced' : 'Saved';
    cls = st === 'error' || st === 'auth' ? 'warn' : '';
  }
  el.dataset.state = cls;
  // The phone editor head is narrow: it shows the short form, the full text is in the title.
  el.innerHTML = text ? `${saveState === 'saved' ? icon(s.icon, { size: 15 }) : ''}<span class="ss-long">${text}</span><span class="ss-short">${short}</span>` : '';
  el.title = text ? hint : '';
  const info = $('#syncInfo');
  if (info) info.textContent = syncSt.message || '';
}

function renderSyncStatus(st) {
  // The password works now (entered here or changed on the server): load what it was hiding.
  if (syncSt.status === 'auth' && st.status === 'synced') books?.refreshServer();
  syncSt = { status: st.status, message: st.message || '' };
  renderStatus();
}

/* ---------------- Init ---------------- */

const WELCOME = `<p>BetterNotes is a free, private app for your notes, your workouts and your audiobooks. It runs in your browser and can sync through your own home server (a Raspberry Pi). Nothing goes to anyone else’s cloud.</p>
<p>Switch between <b>Notes</b>, <b>Workouts</b> and <b>Books</b> at the top of the screen (on a computer, at the top of the sidebar). On a phone or tablet you can also swipe sideways between them. Workouts logs your sets with a rest timer; Books plays audiobooks from your home server or from files you add, and remembers where you stopped.</p>
<h2>Things to try</h2>
<ul class="checklist">
<li data-checked="true">Open BetterNotes</li>
<li>Create a note with <b>New note</b> (or press <kbd>Alt</kbd>+<kbd>N</kbd>)</li>
<li>Click a checkbox to tick it off</li>
<li>Paste or drag an image or file straight into a note</li>
<li>Add a tag below the title, then filter by it in the sidebar</li>
<li>Search with <kbd>/</kbd>. Use <code>tag:work</code> or <code>"exact phrase"</code></li>
</ul>
<h2>Coming from Evernote?</h2>
<p>In Evernote, export a notebook as <b>.enex</b>, then click <b>Import</b> in the sidebar (or drop the file onto this window). Formatting, checklists, images, attachments, tags and dates are kept.</p>
<blockquote>Your notes live in this browser's storage. Use <b>Backup</b> now and then to save a copy, or to move your notes to another device.</blockquote>`;

async function init() {
  hydrateIcons();
  // "(press /)" only means something with a keyboard.
  if (matchMedia('(pointer: coarse)').matches) $('#search').placeholder = 'Search notes';
  applyTheme(store.get('bn.theme', 'auto'));
  try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch { /* ignore */ }

  await recoverUnsaved();
  [state.notes, state.notebooks] = await Promise.all([db.all('notes'), db.all('notebooks')]);
  state.notes = state.notes.map(fixNote);
  if (!state.notebooks.length) {
    // Fixed ids so that new devices merge their defaults instead of duplicating them.
    const nb = { id: 'default', name: 'My Notebook', createdAt: 0, updatedAt: 0 };
    state.notebooks.push(nb);
    await db.save('notebooks', nb);
    if (!state.notes.length) {
      const now = Date.UTC(2025, 0, 1); // old timestamp: never overwrites your edits from another device
      const n = { id: 'welcome', title: 'Welcome to BetterNotes 👋', content: WELCOME, text: htmlToText(WELCOME), notebookId: nb.id, tags: ['getting-started'], pinned: true, trashed: false, createdAt: now, updatedAt: now };
      state.notes.push(n);
      await db.save('notes', n);
    }
  }
  // Repair notes whose notebook disappeared
  const orphans = state.notes.filter((n) => !state.notebooks.some((b) => b.id === n.notebookId));
  if (orphans.length) {
    orphans.forEach((n) => (n.notebookId = state.notebooks[0].id));
    await db.save('notes', orphans);
  }

  workouts = initWorkouts({
    toast,
    uid,
    settings,
    isVisible: () => app.dataset.mode === 'workouts',
    // setMode returns early when Workouts is already showing, so close the phone drawer here.
    openWorkouts: (view, { swipe = false } = {}) => { setMode('workouts', { swipe: swipe ? swipeTiming : null }); setPane('list'); if (view) workouts.show(view); },
    afterMode,
  });
  await workouts.reload();

  books = initBooks({
    toast,
    uid,
    isVisible: () => app.dataset.mode === 'books',
    openBooks: ({ swipe = false } = {}) => { setMode('books', { swipe: swipe ? swipeTiming : null }); setPane('list'); },
    afterMode,
    openSettings,
  });
  await books.reload();
  books.refreshServer();

  bindEvents();
  initPagesTrack();
  chrome = initChrome();
  render();
  app.dataset.mode = '';
  const h = location.hash.slice(1);
  const routeNote = h.startsWith('note/');
  reminderClock = createReminderClock({ notes: () => state.notes, onDue: remindersDue });
  if (workouts.views.includes(h) || books.views.includes(h)) routeFromHash();
  else if (routeNote) setMode('notes');
  else if (h !== 'notes' && store.get('bn.mode', 'notes') === 'workouts') workouts.show(store.get('bn.wview', 'workout'));
  else if (h !== 'notes' && store.get('bn.mode', 'notes') === 'books') books.show('books');
  else setMode('notes');

  onSyncStatus(renderSyncStatus);
  onSyncStatus(routeSyncStatus);
  initSync({
    // Other tabs share the sync cursor, so this tab tells them what it pulled.
    onRemoteChange: () => { channel?.postMessage('changed'); return reloadFromDB(); },
    onConflict: (theirs) => { conflictToast(); return conflictingCopy(fixNote(theirs)); },
  });
  const last = store.get('bn.last');
  if (routeNote) routeFromHash();
  else if (!isPhone()) {
    const target = state.notes.find((n) => n.id === last && !n.trashed) || visibleNotes()[0];
    if (target) openNote(target.id);
  }

  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    // A tapped notification (js/sw.js notificationclick): go where it points (#note/<id>, #timer).
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type !== 'bn-open' || typeof e.data.url !== 'string') return;
      let hash = '';
      try { hash = new URL(e.data.url, location.href).hash; } catch { return; }
      if (!hash) return;
      history.replaceState(null, '', hash);
      routeFromHash();
    });
  }
  reminderClock.arm();

  const lastBackup = Number(store.get('bn.lastBackup', '0'));
  if (state.notes.length > 5 && Date.now() - lastBackup > 14 * 864e5) {
    // A notes tip: it waits for Notes instead of covering a workout or the player.
    setTimeout(() => { backupTipDue = true; showBackupTip(); }, 1500);
  }
}

window.addEventListener('bn-db-blocked', () => toast('Updating BetterNotes… Close any other BetterNotes tabs or windows (including the Home Screen app) to finish.', 15000));

init().catch((err) => {
  console.error(err);
  document.body.innerHTML = `<p style="padding:24px">BetterNotes could not start: ${esc(err.message)}. Private browsing modes can block storage.</p>`;
});
