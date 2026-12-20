// Undo and redo for the note editor.
//
// The browser's own undo history only knows about edits it made itself. The list changes in
// js/lists.js (and ticking a box) edit the DOM directly, and after such a change the native
// history replays its old steps against nodes that moved, which deletes unrelated text. So the
// editor keeps its own history instead: a snapshot (the editor's HTML plus the selection) is taken
// before every change, typed text is grouped into one step while the caret keeps moving along with
// the typing, and every way to undo (Ctrl/Cmd+Z, Ctrl+Y, Ctrl/Cmd+Shift+Z, the Edit menu, iOS
// shake or three-finger swipe, the toolbar menu) comes here.
//
// Native edits announce themselves with beforeinput. Changes made by script don't, so the code
// making them calls checkpoint() first.
//
// Memory: snapshots are strings, not cloned node trees (a copied tree costs ~100 bytes per node,
// which on a long note and a full history meant millions of detached nodes). Only the newest
// snapshot on each stack is kept whole; every older one is stored as the part that differs from
// the snapshot above it (an edit usually touches one spot, so that's a few hundred characters even
// on a huge note). On top of the step limit the history has a size budget, and the oldest steps go
// first when it's exceeded.

const LIMIT = 200;
// Characters stored across both stacks. V8 keeps plain-Latin text at 1 byte a character and
// anything else (curly quotes, emoji) at 2, so this is 4-8 MB at most: small next to the editor's
// own DOM on a phone, yet room for a full 200 steps of ordinary edits on a note of a few MB, since
// each step stores only what changed. The newest step is always kept, whatever its size.
const MAX_CHARS = 4_000_000;

/** Typing and deleting continue a step; anything else (Enter, paste, formatting…) is a step of its own. */
function groupKind(inputType) {
  if (/^insert(Text|CompositionText|ReplacementText)$/.test(inputType)) return 'type';
  if (inputType === 'deleteContentBackward') return 'back';
  if (inputType === 'deleteContentForward') return 'fwd';
  return null;
}

// A substring that doesn't keep the string it came from alive (V8 slices longer than a few
// characters point into their parent, and concatenations hold on to their parts).
const own = (s) => (s.length < 16 ? s : JSON.parse(JSON.stringify(s)));

/** What `older` has that `newer` doesn't: the differing middle between their common ends. */
function diff(older, newer) {
  const max = Math.min(older.length, newer.length);
  let p = 0;
  while (p < max && older.charCodeAt(p) === newer.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && older.charCodeAt(older.length - 1 - s) === newer.charCodeAt(newer.length - 1 - s)) s++;
  return { p, s, mid: own(older.slice(p, older.length - s)) };
}
const undiff = (d, newer) => own(newer.slice(0, d.p) + d.mid + newer.slice(newer.length - d.s));

/**
 * A stack of snapshots { html, sel }. The top one keeps its html; each one below keeps only a diff
 * against the one above it, and gets its html back when it becomes the top.
 */
function stack() {
  const items = [];
  return {
    get length() { return items.length; },
    top: () => items[items.length - 1],
    push(html, sel) {
      const top = items[items.length - 1];
      // Nothing changed since the last snapshot: just move its caret to where it is now.
      if (top && top.html === html) { top.sel = sel; return; }
      if (top) { top.d = diff(top.html, html); top.html = null; }
      items.push({ html, sel, d: null });
    },
    pop() {
      const it = items.pop();
      const top = items[items.length - 1];
      if (it && top) { top.html = undiff(top.d, it.html); top.d = null; }
      return it;
    },
    /** Drops the oldest snapshot (nothing depends on it: diffs point up the stack). */
    shift: () => items.shift(),
    chars: () => items.reduce((n, it) => n + (it.html != null ? it.html.length : it.d.mid.length), 0),
  };
}

/**
 * root: the contenteditable element. onChange runs after an undo or redo changed it (save it,
 * refresh the toolbar).
 */
export function createHistory(root, { onChange = () => {} } = {}) {
  const doc = root.ownerDocument;
  let undoStack = stack();
  let redoStack = stack();
  let group = null; // { kind, at, node, offset }: the typing step in progress

  // Selections are stored as paths of child indexes into the HTML as it parses back: adjacent text
  // nodes become one and empty ones disappear, so indexes and offsets are counted that way.
  const isText = (n) => n.nodeType === 3;
  /** Index, after parsing, of child i of parent (when it isn't inside a text run that began earlier). */
  function parsedIndex(parent, i) {
    let n = 0;
    let inText = false; // a non-empty text run has been counted
    const kids = parent.childNodes;
    for (let k = 0; k < i && k < kids.length; k++) {
      const c = kids[k];
      if (isText(c)) { if (c.length && !inText) { n++; inText = true; } } else { n++; inText = false; }
    }
    return n;
  }
  /** Path (in parsed indexes) from root to an element. */
  function pathOf(el) {
    const p = [];
    while (el && el !== root) {
      const parent = el.parentNode;
      if (!parent) return null;
      p.unshift(parsedIndex(parent, Array.prototype.indexOf.call(parent.childNodes, el)));
      el = parent;
    }
    return el === root ? p : null;
  }
  function savePoint(node, offset) {
    if (isText(node)) {
      const parent = node.parentNode;
      const kids = parent.childNodes;
      const i = Array.prototype.indexOf.call(kids, node);
      let a = i; while (a > 0 && isText(kids[a - 1])) a--;
      let b = i; while (b < kids.length - 1 && isText(kids[b + 1])) b++;
      let before = 0; let total = 0;
      for (let k = a; k <= b; k++) { if (k < i) before += kids[k].length; total += kids[k].length; }
      const path = pathOf(parent);
      if (!path) return null;
      // An empty run doesn't come back: point between the parent's children instead.
      if (!total) return { path, offset: parsedIndex(parent, a) };
      return { path: [...path, parsedIndex(parent, a)], offset: before + offset };
    }
    const kids = node.childNodes;
    // Between two text nodes that will merge: that's a point inside the merged one.
    if (offset > 0 && offset < kids.length && isText(kids[offset - 1]) && isText(kids[offset])) return savePoint(kids[offset], 0);
    const path = pathOf(node);
    return path && { path, offset: parsedIndex(node, offset) };
  }
  function nodeAt(path) {
    let n = root;
    for (const i of path) { n = n?.childNodes[i]; if (!n) return null; }
    return n;
  }

  function saveSelection() {
    const sel = doc.getSelection();
    if (!sel?.rangeCount) return null;
    const r = sel.getRangeAt(0);
    if (!root.contains(r.startContainer) || !root.contains(r.endContainer)) return null;
    const s = savePoint(r.startContainer, r.startOffset);
    const e = r.collapsed ? s : savePoint(r.endContainer, r.endOffset);
    return s && e ? { s: s.path, so: s.offset, e: e.path, eo: e.offset } : null;
  }

  // The HTML is the editor's own (already sanitised when it came in), as when a note is opened.
  function restore(snap) {
    root.innerHTML = snap.html;
    const sel = doc.getSelection();
    const s = snap.sel && nodeAt(snap.sel.s);
    const e = snap.sel && nodeAt(snap.sel.e);
    if (!s || !e) return;
    const len = (n) => (n.nodeType === 3 ? n.length : n.childNodes.length);
    const r = doc.createRange();
    try {
      r.setStart(s, Math.min(snap.sel.so, len(s)));
      r.setEnd(e, Math.min(snap.sel.eo, len(e)));
    } catch { return; }
    if (doc.activeElement !== root) root.focus({ preventScroll: true });
    sel.removeAllRanges();
    sel.addRange(r);
    const el = s.nodeType === 1 ? s : s.parentElement;
    el?.scrollIntoView?.({ block: 'nearest' });
  }

  /** Keep within the step limit and the size budget, oldest undo steps first, then oldest redo. */
  function trim() {
    while (undoStack.length > LIMIT) undoStack.shift();
    while (redoStack.length > LIMIT) redoStack.shift();
    let chars = undoStack.chars() + redoStack.chars();
    while (chars > MAX_CHARS && undoStack.length + redoStack.length > 1) {
      if (undoStack.length > 1) undoStack.shift();
      else redoStack.shift();
      chars = undoStack.chars() + redoStack.chars();
    }
  }

  function push() {
    undoStack.push(root.innerHTML, saveSelection());
    redoStack = stack();
    trim();
  }

  /** Call right before changing the editor by script: what's there now becomes an undo step. */
  function checkpoint() {
    push();
    group = null;
  }

  /** Steps that change nothing (a change that was cancelled after all) are skipped. */
  function step(from, to) {
    const now = root.innerHTML;
    while (from.length && from.top().html === now) from.pop();
    if (!from.length) return false;
    const snap = from.pop();
    to.push(now, saveSelection());
    restore(snap);
    trim();
    group = null;
    onChange();
    return true;
  }

  const undo = () => step(undoStack, redoStack);
  const redo = () => step(redoStack, undoStack);

  /** A new note in the editor (or its content replaced from elsewhere): start a fresh history. */
  function reset() {
    undoStack = stack();
    redoStack = stack();
    group = null;
  }

  // Before every native edit: start a new step unless this continues the typing in progress.
  root.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
      e.preventDefault();
      if (e.inputType === 'historyUndo') undo();
      else redo();
      return;
    }
    const kind = groupKind(e.inputType);
    const sel = doc.getSelection();
    const now = Date.now();
    const goesOn = kind && group && group.kind === kind && now - group.at < 5000 &&
      (e.isComposing || (sel?.isCollapsed && sel.anchorNode === group.node && sel.anchorOffset === group.offset));
    if (!goesOn) push();
    group = kind ? { kind, at: now, node: null, offset: -1 } : null;
  });
  // After it: remember where the caret ended up, so the next keystroke knows it continues.
  root.addEventListener('input', () => {
    if (!group) return;
    const sel = doc.getSelection();
    group.node = sel?.anchorNode || null;
    group.offset = sel?.anchorOffset ?? -1;
    group.at = Date.now();
  });
  root.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (k === 'y' && !e.shiftKey && !e.metaKey) { e.preventDefault(); redo(); }
  });

  return { checkpoint, undo, redo, reset };
}
