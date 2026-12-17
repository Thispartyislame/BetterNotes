import { db } from './db.js';
import { initSync, onSyncStatus, syncNow, syncState } from './sync.js';
import { getToken, setToken, serverHealth } from './api.js';
import { initWorkouts } from './workouts.js';
import { initBooks } from './books.js';
import { sanitizeHTML, htmlToText, escapeHTML as esc } from './sanitize.js';
import { parseEnex } from './enex.js';

const $ = (s) => document.querySelector(s);
const app = $('#app');
const editor = $('#editor');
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
let dirty = false;
let savedRange = null;
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('betternotes') : null;

const current = () => state.notes.find((n) => n.id === state.currentId) || null;
const liveNotes = () => state.notes.filter((n) => !n.trashed);
const notebookName = (id) => state.notebooks.find((b) => b.id === id)?.name ?? '—';
const defaultNotebookId = () =>
  (state.notebooks.find((b) => b.id === store.get('bn.defaultNb')) || state.notebooks[0]).id;

/* ---------------- Utilities ---------------- */

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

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
  let html = esc(text);
  for (const t of terms) {
    if (!t) continue;
    const re = new RegExp(esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    html = html.replace(re, (m) => `<mark>${m}</mark>`);
  }
  return html;
}

/* ---------------- Persistence ---------------- */

async function persist(note) {
  try {
    await db.save('notes', note);
    channel?.postMessage('changed');
  } catch (err) {
    console.error(err);
    setStatus('Save failed');
    toast('Could not save — your browser storage may be full.', 5000);
  }
}

function setStatus(s) {
  $('#saveStatus').textContent = s;
}

function scheduleSave() {
  if (!current() || current().trashed) return;
  dirty = true;
  setStatus('Editing…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 600);
}

async function flushSave() {
  clearTimeout(saveTimer);
  if (!dirty) return;
  dirty = false;
  const n = current();
  if (!n) return;
  n.title = titleInput.value.trim();
  n.content = editor.innerHTML;
  n.text = editor.innerText.trim();
  n.updatedAt = Date.now();
  const p = persist(n);
  renderList();
  renderMeta(n);
  await p;
  if (!dirty) setStatus('Saved');
}

async function touch(n) {
  n.updatedAt = Date.now();
  await persist(n);
  render();
  if (n.id === state.currentId) renderEditorChrome(n);
}

function isBlank(n) {
  return !n.title && !n.tags.length && !(n.text || '').trim() && !/<(img|a|table|hr)\b/i.test(n.content || '');
}

async function discardIfBlank(n) {
  if (n && !n.trashed && isBlank(n)) {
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
  const live = liveNotes();
  const v = state.view;
  document.querySelectorAll('#sidebar [data-view]').forEach((btn) => {
    const t = btn.dataset.view;
    btn.classList.toggle('active', v.type === t);
    btn.querySelector('.count').textContent =
      t === 'all' ? live.length : t === 'pinned' ? live.filter((n) => n.pinned).length : state.notes.length - live.length || '';
  });

  const nbs = [...state.notebooks].sort((a, b) => a.name.localeCompare(b.name));
  $('#notebookList').innerHTML = nbs
    .map(
      (nb) => `<li class="${v.type === 'notebook' && v.id === nb.id ? 'active' : ''}" data-notebook="${esc(nb.id)}">
        <span class="label">📓 ${esc(nb.name)}</span>
        <span class="count">${live.filter((n) => n.notebookId === nb.id).length}</span>
        <span class="row-actions"><button data-act="rename" title="Rename">✎</button><button data-act="delete" title="Delete">✕</button></span>
      </li>`
    )
    .join('');

  const counts = new Map();
  live.forEach((n) => n.tags.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
  const tags = [...counts.keys()].sort((a, b) => a.localeCompare(b));
  $('#tagList').innerHTML = tags.length
    ? tags
        .map(
          (t) => `<li class="${v.type === 'tag' && v.tag === t ? 'active' : ''}" data-tag="${esc(t)}">
        <span class="label"># ${esc(t)}</span><span class="count">${counts.get(t)}</span>
        <span class="row-actions"><button data-act="rename" title="Rename">✎</button><button data-act="delete" title="Delete">✕</button></span>
      </li>`
        )
        .join('')
    : '<li class="empty">No tags yet</li>';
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
  const sort = sorters[state.sort] || sorters.updated;
  return list.sort((a, b) => (v.type !== 'trash' && Number(b.pinned) - Number(a.pinned)) || sort(a, b));
}

function viewTitle() {
  const v = state.view;
  if (v.type === 'pinned') return 'Pinned';
  if (v.type === 'trash') return 'Trash';
  if (v.type === 'notebook') return notebookName(v.id);
  if (v.type === 'tag') return `# ${v.tag}`;
  return 'All notes';
}

function renderList() {
  const list = visibleNotes();
  $('#listTitle').textContent = viewTitle();
  $('#listCount').textContent = `${list.length} note${list.length === 1 ? '' : 's'}`;
  $('#emptyTrashBtn').hidden = state.view.type !== 'trash' || !list.length;
  const { words } = parseSearch(state.search);
  const showNb = state.view.type !== 'notebook' && state.notebooks.length > 1;
  $('#noteList').innerHTML = list.length
    ? list
        .map((n) => {
          const snippet = (n.text || '').replace(/\s+/g, ' ').slice(0, 180);
          return `<li data-id="${esc(n.id)}" class="${n.id === state.currentId ? 'active' : ''}">
            <div class="note-title">${n.pinned && !n.trashed ? '📌 ' : ''}${highlight(n.title || 'Untitled', words)}</div>
            <div class="note-snippet">${highlight(snippet, words) || '&nbsp;'}</div>
            <div class="note-meta"><span>${fmtDate(n.updatedAt)}</span>${showNb ? `<span>📓 ${esc(notebookName(n.notebookId))}</span>` : ''}${n.tags
              .slice(0, 3)
              .map((t) => `<span class="tag-pill">${esc(t)}</span>`)
              .join('')}</div>
          </li>`;
        })
        .join('')
    : `<li class="empty">${state.search ? 'No notes match your search.' : state.view.type === 'trash' ? 'Trash is empty.' : 'No notes here yet.'}</li>`;
}

function renderEditorChrome(n) {
  $('#notebookSelect').value = n.notebookId;
  $('#pinBtn').classList.toggle('on', !!n.pinned);
  $('#pinBtn').title = n.pinned ? 'Unpin note' : 'Pin note';
  $('#tagChips').innerHTML = n.tags
    .map((t) => `<span class="chip">${esc(t)}${n.trashed ? '' : `<button data-remove-tag="${esc(t)}" title="Remove tag">×</button>`}</span>`)
    .join('');
  renderMeta(n);
}

function renderMeta(n) {
  const words = (n.text || '').split(/\s+/).filter(Boolean).length;
  $('#noteMeta').innerHTML = `<span>Created ${esc(fmtFull(n.createdAt))}</span><span>Edited ${esc(fmtFull(n.updatedAt))}</span><span>${words} word${words === 1 ? '' : 's'}</span>`;
}

function setPane(p) {
  app.dataset.pane = p;
}

/* ---------------- Notes ---------------- */

function openNote(id) {
  const prev = current();
  flushSave();
  if (prev && prev.id !== id) discardIfBlank(prev);
  const n = state.notes.find((x) => x.id === id);
  if (!n) return closeEditor();
  state.currentId = id;
  $('#emptyState').hidden = true;
  $('#editorWrap').hidden = false;
  titleInput.value = n.title;
  editor.innerHTML = n.content || '';
  const ro = !!n.trashed;
  editor.contentEditable = String(!ro);
  titleInput.readOnly = ro;
  $('#tagInput').hidden = ro;
  $('#toolbar').classList.toggle('disabled', ro);
  $('#trashBanner').hidden = !ro;
  $('#pinBtn').hidden = ro;
  $('#moreBtn').hidden = ro;
  $('#notebookSelect').disabled = ro;
  setStatus('');
  savedRange = null;
  renderEditorChrome(n);
  $('#editorScroll').scrollTop = 0;
  document.querySelectorAll('#noteList li[data-id]').forEach((li) => li.classList.toggle('active', li.dataset.id === id));
  store.set('bn.last', id);
  setPane('editor');
}

function closeEditor() {
  flushSave();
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
  if (v.type === 'trash' || v.type === 'pinned') state.view = { type: 'all' };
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

async function trashNote(n) {
  if (!n) return;
  await flushSave();
  n.trashed = true;
  n.pinned = false;
  await touch(n);
  closeEditor();
  toast('Moved to trash');
}

async function restoreNote(n) {
  n.trashed = false;
  if (!state.notebooks.some((b) => b.id === n.notebookId)) n.notebookId = defaultNotebookId();
  await touch(n);
  openNote(n.id);
  toast('Note restored');
}

async function deleteForever(n) {
  if (!confirm(`Permanently delete “${n.title || 'Untitled'}”? This cannot be undone.`)) return;
  state.notes = state.notes.filter((x) => x.id !== n.id);
  await db.remove('notes', n.id);
  channel?.postMessage('changed');
  closeEditor();
  render();
}

async function emptyTrash() {
  const trashed = state.notes.filter((n) => n.trashed);
  if (!trashed.length || !confirm(`Permanently delete ${trashed.length} note(s) in the trash?`)) return;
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
  const name = prompt('Notebook name')?.trim();
  if (!name) return;
  const nb = { id: uid(), name, createdAt: Date.now(), updatedAt: Date.now() };
  state.notebooks.push(nb);
  await db.save('notebooks', nb);
  channel?.postMessage('changed');
  setView({ type: 'notebook', id: nb.id });
}

async function renameNotebook(id) {
  const nb = state.notebooks.find((b) => b.id === id);
  const name = prompt('Rename notebook', nb.name)?.trim();
  if (!name || name === nb.name) return;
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
  if (!confirm(`Delete notebook “${nb.name}”?${notes.length ? ` Its ${notes.length} note(s) will be moved to the trash.` : ''}`)) return;
  await flushSave();
  notes.forEach((n) => { n.trashed = true; n.pinned = false; n.updatedAt = Date.now(); });
  await db.save('notes', notes);
  state.notebooks = state.notebooks.filter((b) => b.id !== id);
  await db.remove('notebooks', id);
  if (store.get('bn.defaultNb') === id) store.set('bn.defaultNb', state.notebooks[0].id);
  channel?.postMessage('changed');
  if (current()?.trashed) closeEditor();
  setView({ type: 'all' });
}

async function renameTag(tag) {
  const name = prompt('Rename tag', tag)?.trim();
  if (!name || name === tag) return;
  const changed = state.notes.filter((n) => n.tags.includes(tag));
  changed.forEach((n) => { n.tags = [...new Set(n.tags.map((t) => (t === tag ? name : t)))]; n.updatedAt = Date.now(); });
  await db.save('notes', changed);
  channel?.postMessage('changed');
  if (state.view.type === 'tag' && state.view.tag === tag) state.view.tag = name;
  render();
  if (current()) renderEditorChrome(current());
}

async function deleteTag(tag) {
  if (!confirm(`Remove tag “${tag}” from all notes?`)) return;
  const changed = state.notes.filter((n) => n.tags.includes(tag));
  changed.forEach((n) => { n.tags = n.tags.filter((t) => t !== tag); n.updatedAt = Date.now(); });
  await db.save('notes', changed);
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
  await flushSave();
  n.tags.push(final);
  await touch(n);
}

async function removeTag(tag) {
  const n = current();
  if (!n) return;
  await flushSave();
  n.tags = n.tags.filter((t) => t !== tag);
  await touch(n);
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
  keepCaret(() => document.execCommand(cmd, false, val));
  scheduleSave();
  updateToolbarState();
}

function insertHTML(html) {
  restoreSelection();
  document.execCommand('insertHTML', false, html);
  rememberSelection();
  scheduleSave();
}

function toggleBlock(tag) {
  restoreSelection();
  const cur = (document.queryCommandValue('formatBlock') || '').toLowerCase();
  keepCaret(() => document.execCommand('formatBlock', false, cur === tag && tag !== 'p' ? '<p>' : `<${tag}>`));
  scheduleSave();
  updateToolbarState();
}

function toggleChecklist() {
  restoreSelection();
  let ul = closestFromSelection('ul');
  if (ul && ul.classList.contains('checklist')) {
    keepCaret(() => document.execCommand('insertUnorderedList'));
  } else {
    if (!ul) {
      keepCaret(() => document.execCommand('insertUnorderedList'));
      ul = closestFromSelection('ul');
    }
    ul?.classList.add('checklist');
  }
  scheduleSave();
}

async function insertFiles(files) {
  for (const f of files) {
    if (f.type.startsWith('image/')) {
      const url = await imageToDataURL(f);
      insertHTML(`<img src="${url}" alt="${esc(f.name)}">`);
    } else {
      if (f.size > MAX_ATTACHMENT) { toast(`“${f.name}” is larger than 25 MB and was skipped.`); continue; }
      const url = await readAsDataURL(f);
      insertHTML(
        `<a class="attachment" contenteditable="false" href="${url}" download="${esc(f.name)}">📎 ${esc(f.name)} <small>${fmtSize(f.size)}</small></a>&nbsp;`
      );
    }
  }
}

function updateToolbarState() {
  const map = { bold: 'bold', italic: 'italic', underline: 'underline', strikeThrough: 'strikeThrough', insertUnorderedList: 'insertUnorderedList', insertOrderedList: 'insertOrderedList' };
  for (const [cmd, q] of Object.entries(map)) {
    const b = document.querySelector(`#toolbar [data-cmd="${cmd}"]`);
    let on = false;
    try { on = document.queryCommandState(q); } catch { /* ignore */ }
    if (cmd === 'insertUnorderedList' && closestFromSelection('ul.checklist')) on = false;
    b?.classList.toggle('active', on);
  }
  let block = '';
  try { block = (document.queryCommandValue('formatBlock') || '').toLowerCase(); } catch { /* ignore */ }
  document.querySelectorAll('#toolbar [data-block]').forEach((b) => b.classList.toggle('active', b.dataset.block === block && block !== 'p'));
  document.querySelector('#toolbar [data-action="checklist"]').classList.toggle('active', !!closestFromSelection('ul.checklist'));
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
          if (li.tagName !== 'LI') continue;
          const bullet = c.classList.contains('checklist') ? `- [${li.hasAttribute('data-checked') ? 'x' : ' '}]` : tag === 'OL' ? `${i++}.` : '-';
          s += `${'  '.repeat(depth)}${bullet} ${walk(li, ctx).trim()}\n`;
        }
        ctx.list.pop();
        s += depth ? '' : '\n';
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
ul.checklist li::before{content:"☐ "}ul.checklist li[data-checked]::before{content:"☑ "}ul.checklist li[data-checked]{color:#888;text-decoration:line-through}
a.attachment{display:inline-block;border:1px solid #ddd;border-radius:8px;padding:6px 12px;text-decoration:none}</style></head>
<body><h1>${esc(n.title || 'Untitled')}</h1>${n.tags.length ? `<p style="color:#888">${n.tags.map((t) => `#${esc(t)}`).join(' ')}</p>` : ''}${n.content}</body></html>`;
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
        await db.save('notebooks', newNbs);
        const fallback = defaultNotebookId();
        const incoming = data.notes.map((n) => normalizeNote(n, fallback)).filter((n) => {
          const ex = state.notes.find((x) => x.id === n.id);
          return !ex || ex.updatedAt < n.updatedAt;
        });
        state.notes = state.notes.filter((x) => !incoming.some((n) => n.id === x.id)).concat(incoming);
        await db.save('notes', incoming);
        total += incoming.length;
        // Workout data (backups from v2+)
        for (const store of ['workouts', 'routines', 'exercises']) {
          if (!Array.isArray(data[store])) continue;
          const have = new Map((await db.all(store)).map((r) => [r.id, r]));
          const fresh = data[store].filter((r) => r && r.id && (!have.has(r.id) || (have.get(r.id).updatedAt || 0) < (r.updatedAt || 0)));
          await db.save(store, fresh);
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
      console.error(err);
      toast(`Could not import ${file.name}: ${err.message}`, 5000);
      return render();
    }
  }
  channel?.postMessage('changed');
  render();
  toast(`Imported ${total} note${total === 1 ? '' : 's'}`);
}

/* ---------------- Theme ---------------- */

function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  $('#themeBtn').textContent = t === 'light' ? 'Light' : t === 'dark' ? 'Dark' : 'Auto';
  $('#themeBtn').title = `Theme: ${t || 'auto'} (click to change)`;
}

/* ---------------- Events ---------------- */

function bindEvents() {
  $('#newNoteBtn').addEventListener('click', () => newNote());
  $('#newNoteBtn2').addEventListener('click', () => newNote());
  $('#addNotebookBtn').addEventListener('click', addNotebook);
  $('#menuBtn').addEventListener('click', () => setPane('sidebar'));
  $('#backBtn').addEventListener('click', () => { flushSave(); setPane('list'); });
  $('#emptyTrashBtn').addEventListener('click', emptyTrash);

  $('#sidebar').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    const nbEl = e.target.closest('[data-notebook]');
    const tagEl = e.target.closest('[data-tag]');
    const viewEl = e.target.closest('[data-view]');
    if (nbEl) {
      const id = nbEl.dataset.notebook;
      if (act === 'rename') return renameNotebook(id);
      if (act === 'delete') return deleteNotebook(id);
      return setView({ type: 'notebook', id });
    }
    if (tagEl) {
      const tag = tagEl.dataset.tag;
      if (act === 'rename') return renameTag(tag);
      if (act === 'delete') return deleteTag(tag);
      return setView({ type: 'tag', tag });
    }
    if (viewEl) setView({ type: viewEl.dataset.view });
  });

  $('#noteList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    if (li) openNote(li.dataset.id);
  });

  $('#search').addEventListener('input', (e) => { state.search = e.target.value; renderList(); });
  $('#search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.target.value = ''; state.search = ''; renderList(); e.target.blur(); }
    if (e.key === 'Enter') { const first = visibleNotes()[0]; if (first) openNote(first.id); }
  });
  $('#sortSelect').value = state.sort;
  $('#sortSelect').addEventListener('change', (e) => { state.sort = e.target.value; store.set('bn.sort', state.sort); renderList(); });

  titleInput.addEventListener('input', scheduleSave);
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); editor.focus(); }
  });

  $('#notebookSelect').addEventListener('change', async (e) => {
    const n = current();
    if (!n) return;
    await flushSave();
    n.notebookId = e.target.value;
    store.set('bn.defaultNb', n.notebookId);
    await touch(n);
  });

  $('#pinBtn').addEventListener('click', async () => {
    const n = current();
    if (!n) return;
    await flushSave();
    n.pinned = !n.pinned;
    await touch(n);
  });

  $('#moreBtn').addEventListener('click', (e) => { e.stopPropagation(); $('#moreMenu').hidden = !$('#moreMenu').hidden; });
  document.addEventListener('click', (e) => { if (!e.target.closest('.menu-wrap')) $('#moreMenu').hidden = true; });
  $('#moreMenu').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-menu]')?.dataset.menu;
    $('#moreMenu').hidden = true;
    const n = current();
    if (!n || !act) return;
    await flushSave();
    if (act === 'trash') trashNote(n);
    if (act === 'export-html') exportNoteHTML(n);
    if (act === 'export-md') download(`${safeFileName(n.title)}.md`, noteToMarkdown(n), 'text/markdown');
    if (act === 'print') window.print();
    if (act === 'duplicate') {
      const { id, createdAt, updatedAt, ...rest } = n;
      newNote({ ...rest, tags: [...n.tags], title: `${n.title || 'Untitled'} (copy)`, pinned: false });
    }
  });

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
    if (b.dataset.cmd) return exec(b.dataset.cmd);
    if (b.dataset.block) return toggleBlock(b.dataset.block);
    switch (b.dataset.action) {
      case 'checklist': return toggleChecklist();
      case 'highlight': {
        restoreSelection();
        document.execCommand('styleWithCSS', false, true);
        document.execCommand('hiliteColor', false, '#fff1a8');
        document.execCommand('styleWithCSS', false, false);
        return scheduleSave();
      }
      case 'link': {
        const sel = getSelection().toString();
        let url = prompt('Link URL', 'https://')?.trim();
        if (!url || url === 'https://') return;
        if (!/^(https?:|mailto:|tel:)/i.test(url)) url = `https://${url}`;
        if (sel) exec('createLink', url);
        else insertHTML(`<a href="${esc(url)}">${esc(url)}</a>&nbsp;`);
        return;
      }
      case 'image': return $('#imageInput').click();
      case 'attach': return $('#attachInput').click();
      case 'table': {
        const row = `<tr>${'<td><br></td>'.repeat(3)}</tr>`;
        return insertHTML(`<table><tbody>${row.repeat(3)}</tbody></table><p><br></p>`);
      }
      case 'date': return insertHTML(esc(new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })));
    }
  });
  $('#imageInput').addEventListener('change', async (e) => { await insertFiles([...e.target.files]); e.target.value = ''; });
  $('#attachInput').addEventListener('change', async (e) => { await insertFiles([...e.target.files]); e.target.value = ''; });

  // Editor
  editor.addEventListener('input', (e) => {
    if (e.inputType === 'insertParagraph') {
      const li = closestFromSelection('ul.checklist li');
      if (li && li.hasAttribute('data-checked') && !li.textContent.trim()) li.removeAttribute('data-checked');
    }
    scheduleSave();
  });
  document.addEventListener('selectionchange', () => {
    if (editor.contains(getSelection().anchorNode)) { rememberSelection(); updateToolbarState(); }
  });
  editor.addEventListener('click', (e) => {
    const n = current();
    const li = e.target.closest('ul.checklist > li');
    if (li && e.target === li && n && !n.trashed) {
      const r = li.getBoundingClientRect();
      if (e.clientX - r.left < 26) {
        e.preventDefault();
        li.toggleAttribute('data-checked');
        scheduleSave();
        return;
      }
    }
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
  editor.addEventListener('mouseover', (e) => {
    const a = e.target.closest('a:not(.attachment)');
    if (a && !a.title) a.title = `${a.href}\nCtrl/⌘ + click to open`;
  });
  editor.addEventListener('paste', (e) => {
    if (current()?.trashed) return;
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); rememberSelection(); insertFiles(files); return; }
    const html = e.clipboardData?.getData('text/html');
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
    if (e.key === 'Tab') {
      e.preventDefault();
      if (closestFromSelection('li')) exec(e.shiftKey ? 'outdent' : 'indent');
      else if (!e.shiftKey) insertHTML('&nbsp;&nbsp;&nbsp;&nbsp;');
    }
  });

  // Import / export / theme
  $('#importBtn').addEventListener('click', () => $('#importInput').click());
  $('#importInput').addEventListener('change', async (e) => { await importFiles([...e.target.files]); e.target.value = ''; });
  $('#exportBtn').addEventListener('click', exportBackup);
  $('#themeBtn').addEventListener('click', () => {
    const order = ['auto', 'light', 'dark'];
    const next = order[(order.indexOf(store.get('bn.theme', 'auto')) + 1) % 3];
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
    else if (app.dataset.mode !== 'notes') return;
    else if (e.altKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newNote(); }
    else if (e.key === '/' && !typing) { e.preventDefault(); setPane('list'); $('#search').focus(); }
  });

  window.addEventListener('pagehide', flushSave);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });

  // Keep multiple tabs in sync
  channel?.addEventListener('message', reloadFromDB);

  // Notes / Workouts switcher
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.mode === 'notes') { setMode('notes'); history.replaceState(null, '', '#notes'); }
    else if (b.dataset.mode === 'books') books.show(books.isPlaying() ? 'listen' : 'books');
    else workouts.show(store.get('bn.wview', 'workout'));
  }));
  $('#wkMenuBtn').addEventListener('click', () => setPane('sidebar'));
  $('#bkMenuBtn').addEventListener('click', () => setPane('sidebar'));
  document.querySelectorAll('[data-bview]').forEach((b) => b.addEventListener('click', () => books.show(b.dataset.bview)));
  window.addEventListener('hashchange', routeFromHash);

  // Settings
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#syncStatus').addEventListener('click', openSettings);
  $('#settingsForm').addEventListener('submit', saveSettings);
  $('#settingsClose').addEventListener('click', () => $('#settingsDialog').close());
  $('#syncNowBtn').addEventListener('click', async () => { await serverHealth(true); syncNow(); });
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
  const fresh = open && notes.find((n) => n.id === open.id);
  if (open && dirty && fresh) Object.assign(fresh, { title: open.title, content: open.content, text: open.text });
  state.notes = notes;
  state.notebooks = notebooks;
  render();
  if (open && !dirty) {
    if (!fresh) closeEditor();
    else if (fresh.updatedAt !== open.updatedAt && document.activeElement !== editor && document.activeElement !== titleInput) openNote(fresh.id);
  }
  await workouts.reload();
  await books.reload();
}

/* ---------------- Modes & routing ---------------- */

function setMode(mode) {
  if (app.dataset.mode === mode) return;
  if (mode !== 'notes') flushSave();
  app.dataset.mode = mode;
  store.set('bn.mode', mode);
  document.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  if (mode === 'notes') setPane(state.currentId && matchMedia('(max-width: 800px)').matches ? 'editor' : 'list');
  else setPane('list');
  workouts?.updateBar();
  books?.render();
}

function routeFromHash() {
  const h = location.hash.slice(1);
  if (workouts.views.includes(h)) { store.set('bn.wview', h); workouts.show(h); }
  else if (books.views.includes(h)) books.show(h);
  else if (h === 'notes') setMode('notes');
}

/* ---------------- Settings ---------------- */

function settings() {
  return { units: store.get('bn.units', 'lb'), rest: Number(store.get('bn.rest', '90')) || 90 };
}

async function openSettings() {
  const f = $('#settingsForm');
  f.units.value = settings().units;
  f.rest.value = String(settings().rest);
  f.token.value = getToken();
  const h = await serverHealth(true);
  $('#serverInfo').innerHTML = h
    ? `Connected to your home server <b>${esc(h.name || 'BetterNotes')}</b>${h.auth ? ' (access token required)' : ''}.`
    : 'No home server detected. Data is stored in this browser only. See <code>docs/HOME-SERVER.md</code> to set up your Raspberry Pi.';
  $('#tokenRow').hidden = !h;
  $('#syncNowBtn').hidden = !h;
  $('#settingsDialog').showModal();
}

function saveSettings(e) {
  e.preventDefault();
  const f = e.target;
  store.set('bn.units', f.units.value);
  store.set('bn.rest', f.rest.value);
  if (f.token.value !== getToken()) { setToken(f.token.value.trim()); syncNow(); }
  $('#settingsDialog').close();
  workouts.render();
  toast('Settings saved');
}

function renderSyncStatus(st) {
  const el = $('#syncStatus');
  const labels = { local: '● This device only', offline: '● Offline', syncing: '● Syncing…', synced: '● Synced', error: '● Sync error', auth: '● Needs access token' };
  el.textContent = labels[st.status] || st.status;
  el.dataset.status = st.status;
  el.title = st.message || '';
  const info = $('#syncInfo');
  if (info) info.textContent = st.message || '';
}

/* ---------------- Init ---------------- */

const WELCOME = `<p>BetterNotes is a free, private notes and workout app. It runs in your browser and can sync through your own home server (a Raspberry Pi). Nothing goes to anyone else’s cloud.</p>
<h2>Things to try</h2>
<ul class="checklist">
<li data-checked="true">Open BetterNotes</li>
<li>Create a note with <b>＋ New note</b> (or press <kbd>Alt</kbd>+<kbd>N</kbd>)</li>
<li>Click a checkbox to tick it off</li>
<li>Paste or drag an image or file straight into a note</li>
<li>Add a tag below the title, then filter by it in the sidebar</li>
<li>Search with <kbd>/</kbd>. Use <code>tag:work</code> or <code>"exact phrase"</code></li>
</ul>
<h2>Coming from Evernote?</h2>
<p>In Evernote, export a notebook as <b>.enex</b>, then click <b>⬆ Import</b> in the sidebar (or drop the file onto this window). Formatting, checklists, images, attachments, tags and dates are kept.</p>
<blockquote>Your notes live in this browser's storage. Use <b>⬇ Backup</b> now and then to save a copy, or to move your notes to another device.</blockquote>`;

async function init() {
  applyTheme(store.get('bn.theme', 'auto'));
  try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch { /* ignore */ }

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
    openWorkouts: (view) => { setMode('workouts'); if (view) workouts.show(view); },
  });
  await workouts.reload();

  books = initBooks({
    toast,
    uid,
    isVisible: () => app.dataset.mode === 'books',
    openBooks: () => { setMode('books'); setPane('list'); },
  });
  await books.reload();
  books.refreshServer();

  bindEvents();
  render();
  app.dataset.mode = '';
  const h = location.hash.slice(1);
  if (workouts.views.includes(h) || books.views.includes(h)) routeFromHash();
  else if (h !== 'notes' && store.get('bn.mode', 'notes') === 'workouts') workouts.show(store.get('bn.wview', 'workout'));
  else if (h !== 'notes' && store.get('bn.mode', 'notes') === 'books') books.show('books');
  else setMode('notes');

  onSyncStatus(renderSyncStatus);
  initSync({ onRemoteChange: reloadFromDB });
  const last = store.get('bn.last');
  if (window.matchMedia('(min-width: 801px)').matches) {
    const target = state.notes.find((n) => n.id === last && !n.trashed) || visibleNotes()[0];
    if (target) openNote(target.id);
  }

  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});

  const lastBackup = Number(store.get('bn.lastBackup', '0'));
  if (state.notes.length > 5 && Date.now() - lastBackup > 14 * 864e5) {
    setTimeout(() => toast('Tip: click ⬇ Backup to save a copy of your notes.', 5000), 1500);
  }
}

window.addEventListener('bn-db-blocked', () => toast('Updating BetterNotes… Close any other BetterNotes tabs or windows (including the Home Screen app) to finish.', 15000));

init().catch((err) => {
  console.error(err);
  document.body.innerHTML = `<p style="padding:24px">BetterNotes could not start: ${esc(err.message)}. Private browsing modes can block storage.</p>`;
});
