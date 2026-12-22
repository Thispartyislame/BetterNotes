// Lists in the note editor: bulleted, numbered and checklist applied to just the selected lines,
// leaving a list with Enter on an empty item, the "[ ] " shortcut, and ticking checklist boxes.
//
// The browser's own list commands work on whole lists and differ between engines, so these
// functions edit the DOM directly. They move existing nodes (never re-create text), which keeps
// the caret and selection on the same text afterwards.
//
// Kinds: 'ul' bulleted, 'ol' numbered, 'check' checklist (<ul class="checklist">, a ticked item
// has data-checked="true"; the same markup ENEX import, sanitize.js and the exports use).

const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|CAPTION|CENTER|DD|DIV|DL|DT|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|TD|TFOOT|TH|THEAD|TR|UL)$/;
const LINE = /^(P|DIV|H[1-6]|BLOCKQUOTE|PRE|CENTER|ADDRESS|DT|DD)$/;
const isEl = (n) => n?.nodeType === 1;
const isBlock = (n) => isEl(n) && BLOCK.test(n.tagName);
const isList = (n) => isEl(n) && (n.tagName === 'UL' || n.tagName === 'OL');
const blank = (s) => !s.replace(/[\s\u00a0\u200b\ufeff]/g, '');

export function listKind(list) {
  if (!isList(list)) return null;
  return list.tagName === 'OL' ? 'ol' : list.classList.contains('checklist') ? 'check' : 'ul';
}

function makeList(doc, kind) {
  const l = doc.createElement(kind === 'ol' ? 'ol' : 'ul');
  if (kind === 'check') l.className = 'checklist';
  return l;
}

/** The innermost list item holding the caret (or node), inside root. */
export function itemOf(node, root) {
  const el = isEl(node) ? node : node?.parentNode;
  const li = el?.closest?.('li');
  return li && root.contains(li) && li !== root ? li : null;
}

/** An item's own content: everything except its nested lists. */
function ownNodes(li) { return [...li.childNodes].filter((c) => !isList(c)); }

function isEmptyItem(li) {
  if (li.querySelector('img, table, hr, a.attachment, ul, ol')) return false;
  return blank(li.textContent);
}

/* ---------- Finding the lines a selection touches ---------- */

/** A boundary point as a node: the text node, or the child at the offset. */
function pointNode(container, offset, isEnd) {
  if (!isEl(container)) return container;
  const kids = container.childNodes;
  if (!kids.length) return container;
  if (isEnd && offset > 0) return kids[Math.min(offset, kids.length) - 1];
  return kids[Math.min(offset, kids.length - 1)];
}

/**
 * The line a node sits on: its innermost list item, else its leaf block (p, div, h1…). Text that
 * sits loose in the editor, a cell or a mixed block is wrapped into a <p> first when wrap is true.
 */
function lineOf(node, root, wrap) {
  if (!node || !root.contains(node) || node === root) return null;
  // Formatting whitespace between list items belongs to no line.
  if (node.nodeType === 3 && isList(node.parentNode) && blank(node.data)) {
    const near = node.previousElementSibling || node.nextElementSibling;
    return near?.tagName === 'LI' ? near : null;
  }
  const li = itemOf(node, root);
  if (li) {
    // Paragraphs inside an item (Evernote's <li><div>) are part of the item's line.
    let n = isEl(node) ? node : node.parentNode;
    while (n !== li && !/^(TD|TH|TABLE|UL|OL)$/.test(n.tagName)) n = n.parentNode;
    if (n === li) return li;
  }
  let child = node;
  for (let n = isEl(node) ? node : node.parentNode; n && n !== root; child = n, n = n.parentNode) {
    if (n === li) return li;
    if (isList(n)) return null;
    if (n.tagName === 'TD' || n.tagName === 'TH') return wrap ? wrapRun(child, n) : null;
    if (LINE.test(n.tagName)) {
      if (![...n.children].some(isBlock)) return n;
      return wrap ? wrapRun(child, n) : null;
    }
    if (isBlock(n)) return null; // table parts, hr…
  }
  return child === root ? null : wrap ? wrapRun(child, root) : null;
}

/** Wrap the run of inline nodes around child (a direct child of parent) into a <p>. */
function wrapRun(child, parent) {
  if (isBlock(child)) return LINE.test(child.tagName) ? child : null;
  let first = child;
  let last = child;
  while (first.previousSibling && !isBlock(first.previousSibling) && first.previousSibling.nodeName !== 'BR') first = first.previousSibling;
  while (last.nextSibling && !isBlock(last.nextSibling)) {
    last = last.nextSibling;
    if (last.nodeName === 'BR') break;
  }
  const p = parent.ownerDocument.createElement('p');
  parent.insertBefore(p, first);
  let n = first;
  for (;;) {
    const next = n.nextSibling;
    p.appendChild(n);
    if (n === last) break;
    n = next;
  }
  if (!p.textContent && !p.querySelector('br, img')) p.appendChild(parent.ownerDocument.createElement('br'));
  return p;
}

/** True when the point is at the very start of line (nothing before it on that line). */
function atLineStart(line, container, offset) {
  const r = line.ownerDocument.createRange();
  r.setStart(line, 0);
  try { r.setEnd(container, offset); } catch { return false; }
  return blank(r.toString()) && !r.cloneContents().querySelector?.('img, br');
}

/** Ordered, unique lines the range touches. */
function linesIn(range, root, wrap) {
  const start = pointNode(range.startContainer, range.startOffset, false);
  const end = pointNode(range.endContainer, range.endOffset, true);
  const anchors = [start];
  if (!range.collapsed) {
    const w = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n === start || n === end) continue;
      if (n.nodeType === 3 ? blank(n.data) : !/^(BR|IMG)$/.test(n.tagName) && !(n.tagName === 'LI' && !n.firstChild)) continue;
      if (range.intersectsNode(n)) anchors.push(n);
    }
    anchors.push(end);
  }
  // Anchors go in document order; wrapping a run never reorders them.
  anchors.sort((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  const lines = [];
  for (const a of anchors) {
    const l = lineOf(a, root, wrap);
    if (l && !lines.includes(l)) lines.push(l);
  }
  // A selection that ends at the very start of a line (triple-click, Shift+Down) leaves that line out.
  if (lines.length > 1 && atLineStart(lines[lines.length - 1], range.endContainer, range.endOffset)) lines.pop();
  return lines;
}

/* ---------- Keeping the selection ---------- */

function savePoint(container, offset) {
  if (!isEl(container)) return { node: container, offset };
  const kids = container.childNodes;
  if (offset < kids.length) return { before: kids[offset] };
  if (kids.length) return { after: kids[kids.length - 1] };
  return { node: container, offset: 0 };
}

function setPoint(r, p, which) {
  const set = which === 'start' ? 'setStart' : 'setEnd';
  if (p.before?.isConnected) r[which === 'start' ? 'setStartBefore' : 'setEndBefore'](p.before);
  else if (p.after?.isConnected) r[which === 'start' ? 'setStartAfter' : 'setEndAfter'](p.after);
  else if (p.node?.isConnected) r[set](p.node, Math.min(p.offset, p.node.nodeType === 3 ? p.node.length : p.node.childNodes.length));
  else return false;
  return true;
}

function keepSelection(root, fn) {
  const sel = root.ownerDocument.getSelection();
  const range = sel.rangeCount ? sel.getRangeAt(0) : null;
  const a = range && savePoint(range.startContainer, range.startOffset);
  const b = range && savePoint(range.endContainer, range.endOffset);
  const out = fn(range);
  if (range) {
    const r = root.ownerDocument.createRange();
    if (setPoint(r, a, 'start')) {
      if (!setPoint(r, b, 'end')) r.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }
  return out;
}

/* ---------- List surgery ---------- */

/** Cut list after li: the items following li move into a new list of the same kind. */
function splitAfter(li) {
  const list = li.parentNode;
  let next = li.nextSibling;
  if (!next || ![...list.children].some((c) => c.tagName === 'LI' && (li.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING))) {
    return null;
  }
  const rest = list.cloneNode(false);
  if (rest.tagName === 'OL') rest.removeAttribute('start');
  while (next) { const n = next.nextSibling; rest.appendChild(next); next = n; }
  list.after(rest);
  return rest;
}

/** Give li a list of its own, in place: the items before and after keep their list. */
function isolate(li) {
  const list = li.parentNode;
  splitAfter(li);
  const hasBefore = [...list.children].some((c) => c.tagName === 'LI' && c !== li);
  if (!hasBefore) return list;
  const own = list.cloneNode(false);
  if (own.tagName === 'OL') own.removeAttribute('start');
  list.after(own);
  own.appendChild(li);
  return own;
}

function dropIfEmpty(list) {
  if (list && list.parentNode && ![...list.children].some((c) => c.tagName === 'LI')) list.remove();
}

/** Turn li into the given kind of list, alone in its own list segment. Returns that list. */
function convertItem(li, kind) {
  const list = isolate(li);
  if (listKind(list) === kind) return list;
  let out = list;
  if ((kind === 'ol') !== (list.tagName === 'OL')) {
    out = makeList(list.ownerDocument, kind);
    list.before(out);
    while (list.firstChild) out.appendChild(list.firstChild);
    list.remove();
  } else {
    out.classList.toggle('checklist', kind === 'check');
    if (!out.getAttribute('class')) out.removeAttribute('class');
  }
  if (kind !== 'check') li.removeAttribute('data-checked');
  return out;
}

/** Turn a paragraph-like line into an item of a new list of the given kind. Returns that list. */
function blockToList(block, kind) {
  const doc = block.ownerDocument;
  const list = makeList(doc, kind);
  const li = doc.createElement('li');
  list.appendChild(li);
  while (block.firstChild) li.appendChild(block.firstChild);
  if (!li.firstChild) li.appendChild(doc.createElement('br'));
  block.replaceWith(list);
  return list;
}

/**
 * Take li out of its list as plain text, in place. Its text becomes a <p> (block content it holds
 * comes out as is), its nested lists follow it. Items before and after stay in their lists.
 */
function unlistItem(li) {
  const doc = li.ownerDocument;
  const list = li.parentNode;
  splitAfter(li);
  const out = [];
  let p = null;
  for (const c of [...li.childNodes]) {
    if (isBlock(c)) { p = null; out.push(c); continue; }
    if (!p) { p = doc.createElement('p'); out.push(p); }
    p.appendChild(c);
  }
  if (!out.some((n) => !isList(n))) out.unshift(doc.createElement('p'));
  for (const n of out) if (n.tagName === 'P' && !n.firstChild) n.appendChild(doc.createElement('br'));
  li.remove();
  list.after(...out);
  dropIfEmpty(list);
  return out[0];
}

/** Join list with the lists of the same kind right before and after it. */
function mergeAround(list) {
  if (!list?.parentNode) return;
  const sib = (n, dir) => {
    let s = n[dir];
    while (s && s.nodeType === 3 && blank(s.data)) s = s[dir];
    return s;
  };
  const prev = sib(list, 'previousSibling');
  if (isList(prev) && listKind(prev) === listKind(list)) {
    while (list.firstChild) prev.appendChild(list.firstChild);
    list.remove();
    list = prev;
  }
  const next = sib(list, 'nextSibling');
  if (isList(next) && listKind(next) === listKind(list)) {
    while (next.firstChild) list.appendChild(next.firstChild);
    next.remove();
  }
}

/**
 * The caret in an editor with no lines at all (a new, empty note: the caret sits in the editor
 * itself): give it an empty paragraph to hold the caret, so there is a line to turn into a list.
 */
function ensureLine(root) {
  const sel = root.ownerDocument.getSelection();
  if (!sel.rangeCount || !root.contains(sel.getRangeAt(0).startContainer)) return;
  const empty = [...root.childNodes].every((n) => (n.nodeType === 3 ? blank(n.data) : n.nodeType !== 1 || n.tagName === 'BR'))
    && root.querySelectorAll('br').length <= 1;
  if (!empty) return;
  const doc = root.ownerDocument;
  const p = doc.createElement('p');
  p.appendChild(doc.createElement('br'));
  root.replaceChildren(p);
  const r = doc.createRange();
  r.setStart(p, 0);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
}

/**
 * Bulleted, numbered or checklist on the selected lines only (the toolbar buttons and shortcuts).
 * When every selected line already is that kind, they go back to plain paragraphs, as in Google
 * Docs and Apple Notes; otherwise every selected line becomes that kind and joins its neighbours.
 * Returns true when something changed.
 */
export function toggleList(root, kind) {
  ensureLine(root);
  return keepSelection(root, (range) => {
    if (!range || !root.contains(range.startContainer)) return false;
    const lines = linesIn(range, root, true);
    if (!lines.length) return false;
    const allOn = lines.every((l) => l.tagName === 'LI' && listKind(l.parentNode) === kind);
    if (allOn) {
      for (const li of lines) if (li.isConnected) unlistItem(li);
      return true;
    }
    const touched = [];
    for (const line of lines) {
      if (!line.isConnected) continue;
      touched.push(line.tagName === 'LI' ? convertItem(line, kind) : blockToList(line, kind));
    }
    for (const l of touched) mergeAround(l);
    return true;
  });
}

/** The list kind at the caret (innermost item), for the toolbar's pressed state. */
export function kindAtSelection(root) {
  const sel = root.ownerDocument.getSelection();
  if (!sel.rangeCount) return null;
  const li = itemOf(sel.anchorNode, root);
  return li ? listKind(li.parentNode) : null;
}

/**
 * Enter on an empty list item leaves the list: a nested item moves out one level, a top-level
 * item becomes a paragraph after the list (the items below it stay a list). Call from beforeinput
 * (insertParagraph); returns true when it handled the key.
 */
export function enterOnEmptyItem(root) {
  const sel = root.ownerDocument.getSelection();
  if (!sel.rangeCount || !sel.isCollapsed) return false;
  const li = itemOf(sel.anchorNode, root);
  if (!li || !isEmptyItem(li)) return false;
  li.removeAttribute('data-checked');
  const caretIn = outdentItem(li, root) ? li : unlistItem(li);
  const r = root.ownerDocument.createRange();
  r.setStart(caretIn, 0);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
  return true;
}

/**
 * Move a nested item out one level: after its parent item, taking the items below it along as its
 * children. Returns false for a top-level item.
 */
function outdentItem(li, root) {
  const list = li.parentNode;
  const outer = list.parentNode;
  if (!root.contains(outer) || outer === root || !(outer.tagName === 'LI' || isList(outer))) return false;
  const rest = splitAfter(li);
  if (outer.tagName === 'LI') {
    outer.after(li);
    if (rest) { li.appendChild(rest); mergeAround(rest); }
  } else {
    list.after(li); // a list directly inside a list (older notes, pasted text): rest stays after it
  }
  if (listKind(li.parentNode) !== 'check') li.removeAttribute('data-checked');
  dropIfEmpty(list);
  return true;
}

/** Nest an item under the one before it, in the same kind of list. False for a list's first item. */
function indentItem(li) {
  const list = li.parentNode;
  const prev = li.previousElementSibling;
  if (!prev) return false;
  let sub = isList(prev) ? prev : prev.lastElementChild;
  if (!isList(sub) || listKind(sub) !== listKind(list)) {
    sub = makeList(li.ownerDocument, listKind(list));
    prev.appendChild(sub);
  }
  sub.appendChild(li);
  return true;
}

/**
 * Tab / Shift+Tab (and Indent / Outdent) on the selected list items. Outdenting a top-level item
 * takes it out of the list. Returns true when something changed.
 */
export function indentList(root, out = false) {
  return keepSelection(root, (range) => {
    if (!range || !root.contains(range.startContainer)) return false;
    const all = linesIn(range, root, false).filter((l) => l.tagName === 'LI');
    // An item's nested items move with it.
    const items = all.filter((li) => !all.some((x) => x !== li && x.contains(li)));
    const stuck = new Set();
    let changed = false;
    for (const li of items) {
      if (out) { if (!outdentItem(li, root)) unlistItem(li); changed = true; }
      // The first item has nothing to go under; the selected ones right after it stay beside it.
      else if (stuck.has(li.previousElementSibling) || !indentItem(li)) stuck.add(li);
      else changed = true;
    }
    return changed;
  });
}

/**
 * Before Enter: the first line typed in a new note is loose text in the editor, and Enter would
 * split off a <p> after it (or inside it). Make that line a <p> first. Call from beforeinput.
 */
export function wrapLooseLine(root) {
  ensureLine(root);
  keepSelection(root, (range) => {
    if (!range || !root.contains(range.startContainer)) return;
    let n = pointNode(range.startContainer, range.startOffset, true);
    if (n === root) return;
    while (n.parentNode !== root) n = n.parentNode;
    if (!isBlock(n)) wrapRun(n, root);
  });
}

/** After the browser split a checklist item with Enter, the new empty item starts unticked. */
export function untickEmptyAfterEnter(root) {
  const sel = root.ownerDocument.getSelection();
  const li = sel.rangeCount ? itemOf(sel.anchorNode, root) : null;
  if (!li || listKind(li.parentNode) !== 'check') return;
  for (const x of [li, li.previousElementSibling]) {
    if (x?.tagName === 'LI' && x.hasAttribute('data-checked') && blank(ownNodes(x).map((n) => n.textContent).join(''))) x.removeAttribute('data-checked');
  }
}

/**
 * "[ ] " or "[] " typed at the start of a line makes it a checklist item ("[x] " a ticked one).
 * Call after an insertText input; returns true when it converted the line. beforeChange runs
 * just before the change (an undo step, so undo brings the typed "[ ] " back).
 */
export function checklistShortcut(root, beforeChange = () => {}) {
  const sel = root.ownerDocument.getSelection();
  if (!sel.rangeCount || !sel.isCollapsed) return false;
  const node = sel.anchorNode;
  const off = sel.anchorOffset;
  if (node?.nodeType !== 3) return false;
  const m = /^\[([ \u00a0xX]?)\][ \u00a0]$/.exec(node.data.slice(0, off));
  if (!m) return false;
  const line = lineOf(node, root, false) || (node.parentNode === root || isEl(node.parentNode) && !isBlock(node.parentNode) ? lineOf(node, root, true) : null);
  if (!line || !atLineStart(line, node, 0)) return false;
  if (line.tagName === 'LI' && listKind(line.parentNode) === 'check') return false;
  beforeChange();
  node.deleteData(0, off);
  let li;
  if (line.tagName === 'LI') { mergeAround(convertItem(line, 'check')); li = line; }
  else { const list = blockToList(line, 'check'); li = list.firstElementChild; mergeAround(list); }
  if (/x/i.test(m[1])) li.setAttribute('data-checked', 'true');
  if (!li.textContent && !li.querySelector('br, img')) li.prepend(root.ownerDocument.createElement('br'));
  const r = root.ownerDocument.createRange();
  if (node.isConnected && node.length === 0 && node.parentNode === li) { r.setStartBefore(node); node.remove(); }
  else if (node.isConnected && node.length) r.setStart(node, 0);
  else r.setStart(li, 0);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
  return true;
}

/* ---------- Ticking ---------- */

export function setChecked(li, on) {
  if (on) li.setAttribute('data-checked', 'true');
  else li.removeAttribute('data-checked');
}

/** Tick or untick the checklist items in the selection: all ticked if any is open. */
export function toggleCheckedInSelection(root, beforeChange = () => {}) {
  const sel = root.ownerDocument.getSelection();
  if (!sel.rangeCount) return false;
  const items = linesIn(sel.getRangeAt(0), root, false).filter((l) => l.tagName === 'LI' && listKind(l.parentNode) === 'check');
  if (!items.length) return false;
  const on = items.some((li) => !li.hasAttribute('data-checked'));
  beforeChange();
  items.forEach((li) => setChecked(li, on));
  return true;
}

/**
 * The checklist item whose box is under (x, y), with a 44px square hit area centred on the box
 * (it reaches into the margin and the lines above and below, but stops short of the text). The
 * nearest box wins when two hit areas overlap.
 */
export function boxAt(root, x, y) {
  let best = null;
  let bestD = Infinity;
  for (const li of root.querySelectorAll('ul.checklist > li')) {
    const r = li.getBoundingClientRect();
    if (y < r.top - 22 || y > r.bottom + 22) continue;
    const fs = parseFloat(getComputedStyle(li).fontSize) || 16;
    const cx = r.left + 11;
    const cy = r.top + fs * 0.825; // the box is centred on the first line (line-height 1.65)
    const dx = x - cx;
    const dy = y - cy;
    if (Math.abs(dx) > 22 || Math.abs(dy) > 22 || x > r.left + 28) continue;
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = li; }
  }
  return best;
}
