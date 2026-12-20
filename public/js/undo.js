// Undo and redo for the note editor.
//
// The browser's own undo history only knows about edits it made itself. The list changes in
// js/lists.js (and ticking a box) edit the DOM directly, and after such a change the native
// history replays its old steps against nodes that moved, which deletes unrelated text. So the
// editor keeps its own history instead: a snapshot (a copy of the editor's nodes plus the
// selection) is taken before every change, typed text is grouped into one step while the caret
// keeps moving along with the typing, and every way to undo (Ctrl/Cmd+Z, Ctrl+Y, Ctrl/Cmd+Shift+Z,
// the Edit menu, iOS shake or three-finger swipe, the toolbar menu) comes here.
//
// Native edits announce themselves with beforeinput. Changes made by script don't, so the code
// making them calls checkpoint() first.

const LIMIT = 200;

/** Typing and deleting continue a step; anything else (Enter, paste, formatting…) is a step of its own. */
function groupKind(inputType) {
  if (/^insert(Text|CompositionText|ReplacementText)$/.test(inputType)) return 'type';
  if (inputType === 'deleteContentBackward') return 'back';
  if (inputType === 'deleteContentForward') return 'fwd';
  return null;
}

/**
 * root: the contenteditable element. onChange runs after an undo or redo changed it (save it,
 * refresh the toolbar).
 */
export function createHistory(root, { onChange = () => {} } = {}) {
  const doc = root.ownerDocument;
  let undoStack = [];
  let redoStack = [];
  let group = null; // { kind, at, node, offset }: the typing step in progress

  const indexOf = (n) => { let i = 0; while ((n = n.previousSibling)) i++; return i; };
  function pathOf(node) {
    const p = [];
    while (node && node !== root) { p.unshift(indexOf(node)); node = node.parentNode; }
    return node === root ? p : null;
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
    const s = pathOf(r.startContainer);
    const e = pathOf(r.endContainer);
    return s && e ? { s, so: r.startOffset, e, eo: r.endOffset } : null;
  }

  function snapshot() {
    const box = doc.createElement('div');
    for (const c of root.childNodes) box.appendChild(c.cloneNode(true));
    return { box, sel: saveSelection() };
  }

  function restore(snap) {
    root.replaceChildren(...snap.box.childNodes);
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

  function push(snap) {
    undoStack.push(snap);
    if (undoStack.length > LIMIT) undoStack.shift();
    redoStack = [];
  }

  /** Call right before changing the editor by script: what's there now becomes an undo step. */
  function checkpoint() {
    push(snapshot());
    group = null;
  }

  /** Steps that change nothing (a change that was cancelled after all) are skipped. */
  function step(from, to) {
    const now = root.innerHTML;
    while (from.length && from[from.length - 1].box.innerHTML === now) from.pop();
    if (!from.length) return false;
    const snap = from.pop();
    to.push(snapshot());
    restore(snap);
    group = null;
    onChange();
    return true;
  }

  const undo = () => step(undoStack, redoStack);
  const redo = () => step(redoStack, undoStack);

  /** A new note in the editor (or its content replaced from elsewhere): start a fresh history. */
  function reset() {
    undoStack = [];
    redoStack = [];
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
    if (!goesOn) push(snapshot());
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
