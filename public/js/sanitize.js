// Allowlist-based HTML sanitizer used for pasted, imported and restored content.
const DROP = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'FORM', 'INPUT', 'BUTTON',
  'TEXTAREA', 'SELECT', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH', 'HEAD', 'TITLE', 'BASE',
  'FRAME', 'FRAMESET', 'APPLET', 'AUDIO', 'VIDEO', 'SOURCE', 'CANVAS',
]);
const ALLOWED_TAGS = new Set([
  'A', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'INS', 'P', 'DIV', 'SPAN', 'BR', 'HR',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'IMG',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'CAPTION', 'COLGROUP', 'COL',
  'SUB', 'SUP', 'FONT', 'MARK', 'SMALL', 'BIG', 'CENTER', 'Q', 'CITE', 'ABBR', 'KBD', 'DL', 'DT', 'DD',
]);
const ALLOWED_ATTR = new Set([
  'href', 'src', 'alt', 'title', 'class', 'style', 'colspan', 'rowspan', 'data-checked',
  'download', 'color', 'align', 'width', 'height', 'contenteditable',
]);
const ALLOWED_CLASSES = new Set(['checklist', 'attachment']);

export function sanitizeHTML(html, { paste = false } = {}) {
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  clean(doc.body, paste);
  return doc.body.innerHTML;
}

function clean(node, paste) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === Node.COMMENT_NODE) { child.remove(); continue; }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = child.tagName;
    if (DROP.has(tag)) { child.remove(); continue; }
    clean(child, paste);
    if (!ALLOWED_TAGS.has(tag)) { child.replaceWith(...child.childNodes); continue; }
    for (const attr of [...child.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      let keep = ALLOWED_ATTR.has(name);
      if (name === 'href') keep = /^(https?:|mailto:|tel:|#)/i.test(val) || (/^data:/i.test(val) && child.hasAttribute('download'));
      else if (name === 'src') keep = /^(https?:|data:image\/)/i.test(val);
      else if (name === 'style') keep = !paste && !/url\s*\(|expression|javascript:/i.test(val);
      else if (name === 'color') keep = !paste;
      else if (name === 'contenteditable') keep = val === 'false';
      else if (name === 'class') {
        const cls = val.split(/\s+/).filter((c) => ALLOWED_CLASSES.has(c)).join(' ');
        if (cls) { child.setAttribute('class', cls); continue; }
        keep = false;
      }
      if (!keep) child.removeAttribute(attr.name);
    }
  }
}

export function htmlToText(html) {
  const spaced = String(html).replace(/<\/(p|div|h\d|li|tr|blockquote|pre|td|th)>|<br\s*\/?>/gi, '$&\n');
  const doc = new DOMParser().parseFromString(spaced, 'text/html');
  return (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}

export function escapeHTML(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
