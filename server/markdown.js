// Converts between Markdown (what Claude reads and writes) and the HTML the note editor stores.
// The HTML here must stay within what public/js/sanitize.js allows and what the editor produces:
// a checklist is <ul class="checklist">, and a ticked item has data-checked="true".
import { Marked } from 'marked';
import { parseFragment } from 'parse5';

const escapeHTML = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const SAFE_LINK = /^(https?:|mailto:|tel:|#)/i;

/* ---------------- Markdown -> HTML ---------------- */

const EMPTY_TASK = /^\[([ xX])\]\s*$/;

function listItem(renderer, item, checklist) {
  const empty = checklist && EMPTY_TASK.exec(item.text);
  const ticked = empty ? empty[1] !== ' ' : item.checked;
  // The editor draws the box itself, so the one marked puts among the tokens is left out.
  const tokens = item.tokens.filter((t) => t.type !== 'checkbox');
  let body = empty ? '<br>' : renderer.parser.parse(tokens).trim();
  // "Loose" lists wrap each item in a paragraph; the editor's items hold their text directly.
  body = body.replace(/^<p>([\s\S]*?)<\/p>/, '$1') || '<br>';
  if (item.task && !checklist) body = `[${item.checked ? 'x' : ' '}] ${body}`; // "1. [ ] x": the app has no numbered checklist
  return `<li${checklist && ticked ? ' data-checked="true"' : ''}>${body}</li>`;
}

const marked = new Marked({
  gfm: true,
  breaks: true, // a line break in the Markdown stays one in the note
  renderer: {
    // HTML in the Markdown is shown as text, never run. <br> is what table cells use for line breaks.
    html({ text, block }) {
      if (/^<br\s*\/?>\s*$/i.test(text)) return '<br>';
      return block ? `<p>${escapeHTML(text.trim()).replace(/\n/g, '<br>')}</p>` : escapeHTML(text);
    },
    heading({ tokens, depth }) { return `<h${depth}>${this.parser.parseInline(tokens)}</h${depth}>`; },
    paragraph({ tokens }) { return `<p>${this.parser.parseInline(tokens)}</p>`; },
    blockquote({ tokens }) { return `<blockquote>${this.parser.parse(tokens)}</blockquote>`; },
    code({ text }) { return `<pre>${escapeHTML(text)}</pre>`; },
    codespan({ text }) { return `<code>${escapeHTML(text)}</code>`; },
    del({ tokens }) { return `<s>${this.parser.parseInline(tokens)}</s>`; },
    hr() { return '<hr>'; },
    checkbox() { return ''; },
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens);
      return SAFE_LINK.test(href.trim()) ? `<a href="${escapeHTML(href.trim())}">${label}</a>` : label;
    },
    // Kept as a link: an image from the web would tell its server each time the note is opened.
    image({ href, text }) {
      const label = escapeHTML(text || href);
      return SAFE_LINK.test(href.trim()) ? `<a href="${escapeHTML(href.trim())}">${label}</a>` : label;
    },
    list({ ordered, start, items }) {
      if (ordered) return `<ol>${items.map((it) => listItem(this, it, false)).join('')}</ol>`;
      // In the app a whole list is a checklist or not, so a mixed one becomes several.
      let html = '';
      let open = null;
      for (const it of items) {
        const kind = it.task || EMPTY_TASK.test(it.text) ? 'check' : 'ul';
        if (kind !== open) {
          html += `${open ? '</ul>' : ''}${kind === 'check' ? '<ul class="checklist">' : '<ul>'}`;
          open = kind;
        }
        html += listItem(this, it, kind === 'check');
      }
      return `${html}</ul>`;
    },
    table({ header, rows }) {
      const row = (cells, tag) => `<tr>${cells.map((c) => `<${tag}>${this.parser.parseInline(c.tokens)}</${tag}>`).join('')}</tr>`;
      return `<table><thead>${row(header, 'th')}</thead><tbody>${rows.map((r) => row(r, 'td')).join('')}</tbody></table>`;
    },
  },
});

export const markdownToHTML = (md) => marked.parse(String(md).replace(/\r\n?/g, '\n')).trim();

/* ---------------- HTML -> Markdown and text ---------------- */

const isText = (n) => n.nodeName === '#text';
const attr = (n, name) => n.attrs?.find((a) => a.name === name)?.value;
const hasClass = (n, c) => (attr(n, 'class') || '').split(/\s+/).includes(c);
const textOf = (n) => (isText(n) ? n.value : (n.childNodes || []).map(textOf).join(''));

/** The note's plain text, as the app stores it for search and previews (htmlToText in sanitize.js). */
export function htmlToText(html) {
  const spaced = String(html).replace(/<\/(p|div|h\d|li|tr|blockquote|pre|td|th)>|<br\s*\/?>/gi, '$&\n');
  return textOf(parseFragment(spaced)).replace(/\n{3,}/g, '\n\n').trim();
}

function rowsOf(table) {
  const rows = [];
  const visit = (n) => {
    for (const c of n.childNodes || []) {
      if (c.nodeName === 'tr') rows.push(c.childNodes.filter((x) => x.nodeName === 'td' || x.nodeName === 'th'));
      else if (c.nodeName !== 'table') visit(c);
    }
  };
  visit(table);
  return rows;
}

const fence = (code) => '`'.repeat(Math.max(3, ...(code.match(/`+/g) || []).map((m) => m.length + 1)));
// Markers must touch the text: "**bold **" is not bold in Markdown.
const wrap = (mark, s) => s.replace(/^(\s*)([\s\S]*?)(\s*)$/, (_, a, body, b) => (body ? a + mark + body + mark + b : a + b));

function link(a, label) {
  const href = attr(a, 'href') || '';
  if (hasClass(a, 'attachment') || /^data:/i.test(href)) return `[attachment: ${textOf(a).trim()}]`;
  return label === href ? href : `[${label}](${href})`;
}

function walk(node) {
  let s = '';
  for (const c of node.childNodes || []) {
    const tag = c.nodeName;
    const inner = () => walk(c);
    if (isText(c)) s += c.value.replace(/\s+/g, ' ');
    else if (/^h[1-6]$/.test(tag)) s += `\n\n${'#'.repeat(+tag[1])} ${inner().trim()}\n\n`;
    else if (tag === 'p' || tag === 'div') s += `\n\n${inner().trim()}\n\n`;
    else if (tag === 'br') s += '\n';
    else if (tag === 'b' || tag === 'strong') s += wrap('**', inner());
    else if (tag === 'i' || tag === 'em') s += wrap('*', inner());
    else if (tag === 's' || tag === 'strike' || tag === 'del') s += wrap('~~', inner());
    else if (tag === 'code') s += `\`${textOf(c)}\``;
    else if (tag === 'pre') { const code = textOf(c).replace(/\n$/, ''); s += `\n\n${fence(code)}\n${code}\n${fence(code)}\n\n`; }
    else if (tag === 'blockquote') s += `\n\n${inner().trim().split('\n').map((l) => `> ${l}`.trimEnd()).join('\n')}\n\n`;
    else if (tag === 'hr') s += '\n\n---\n\n';
    else if (tag === 'img') s += /^https?:/i.test(attr(c, 'src') || '') ? `![${attr(c, 'alt') || ''}](${attr(c, 'src')})` : `[image${attr(c, 'alt') ? `: ${attr(c, 'alt')}` : ''}]`;
    else if (tag === 'a') s += link(c, inner());
    else if (tag === 'ul' || tag === 'ol') s += `\n\n${list(c)}\n\n`;
    else if (tag === 'table') s += table(c);
    else s += inner();
  }
  return s;
}

function list(node) {
  const lines = [];
  let i = 1;
  for (const li of node.childNodes) {
    if (li.nodeName === 'ul' || li.nodeName === 'ol') { lines.push(list(li).replace(/^/gm, '  ')); continue; } // a list directly inside a list
    if (li.nodeName !== 'li') continue;
    const bullet = node.nodeName === 'ol' ? `${i++}.` : '-';
    const box = hasClass(node, 'checklist') ? `[${attr(li, 'data-checked') === undefined ? ' ' : 'x'}] ` : '';
    // Lines after the first are indented to stay inside the item; no blank lines, so the list stays tight.
    const pad = ' '.repeat(bullet.length + 1);
    lines.push(`${bullet} ${box}${tidy(walk(li)).replace(/\n{2,}/g, '\n').replace(/\n/g, `\n${pad}`)}`.trimEnd());
  }
  return lines.join('\n');
}

function table(node) {
  const rows = rowsOf(node).map((cells) => cells.map((c) => walk(c).trim().replace(/\s*\n\s*/g, '<br>').replace(/\|/g, '\\|')));
  const cols = Math.max(0, ...rows.map((r) => r.length));
  if (!cols) return '';
  const line = (r) => `| ${Array.from({ length: cols }, (_, i) => r[i] || ' ').join(' | ')} |`;
  return `\n\n${[line(rows[0]), line(Array(cols).fill('---')), ...rows.slice(1).map(line)].join('\n')}\n\n`;
}

const tidy = (s) => s.replace(/^[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();

export const htmlToMarkdown = (html) => tidy(walk(parseFragment(String(html || ''))));

/**
 * `added` after `content`, leaving every character of `content` as it is. When both sides meet in the
 * same kind of list the new items join it, so "- [ ] milk" lands in the shopping list above it.
 */
export function appendHTML(content, added) {
  const blocks = (html) => parseFragment(html, { sourceCodeLocationInfo: true }).childNodes.filter((n) => !(isText(n) && !n.value.trim()));
  const kind = (n) => (n?.nodeName === 'ol' ? 'ol' : n?.nodeName === 'ul' ? (hasClass(n, 'checklist') ? 'check' : 'ul') : null);
  const last = blocks(content).at(-1);
  const first = blocks(added)[0];
  const end = last?.sourceCodeLocation?.endTag;
  const from = first?.sourceCodeLocation;
  if (!kind(last) || kind(last) !== kind(first) || !end || !from?.endTag) return content + added;
  const items = added.slice(from.startTag.endOffset, from.endTag.startOffset);
  return content.slice(0, end.startOffset) + items + content.slice(end.startOffset) + added.slice(from.endOffset);
}
