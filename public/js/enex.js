// Importer for Evernote's .enex export format.
import { sanitizeHTML, htmlToText, escapeHTML } from './sanitize.js';

const child = (el, tag) => (el ? [...el.children].find((c) => c.tagName === tag) : undefined);
const childText = (el, tag) => child(el, tag)?.textContent?.trim() ?? '';

function parseEnexDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s || '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : Date.now();
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// MD5 (Evernote references embedded resources by the MD5 hash of their bytes).
export function md5(bytes) {
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0;
  const len = bytes.length;
  const nBlocks = ((len + 8) >>> 6) + 1;
  const w = new Uint32Array(nBlocks * 16);
  for (let i = 0; i < len; i++) w[i >> 2] |= bytes[i] << ((i % 4) * 8);
  w[len >> 2] |= 0x80 << ((len % 4) * 8);
  const bitLen = len * 8;
  w[nBlocks * 16 - 2] = bitLen >>> 0;
  w[nBlocks * 16 - 1] = Math.floor(bitLen / 2 ** 32);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let blk = 0; blk < nBlocks; blk++) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + w[blk * 16 + g]) >>> 0;
      const s = S[(i >> 4) * 4 + (i % 4)];
      A = D; D = C; C = B;
      B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  return [a0, b0, c0, d0]
    .map((x) => { let s = ''; for (let i = 0; i < 4; i++) s += ((x >>> (i * 8)) & 255).toString(16).padStart(2, '0'); return s; })
    .join('');
}

function fmtSize(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

function resourceHTML(r) {
  const url = `data:${r.mime};base64,${r.b64}`;
  if (r.mime.startsWith('image/')) return `<img src="${url}" alt="${escapeHTML(r.fileName)}">`;
  return `<a class="attachment" contenteditable="false" href="${url}" download="${escapeHTML(r.fileName)}">📎 ${escapeHTML(r.fileName)} <small>${fmtSize(r.size)}</small></a>`;
}

export function parseEnex(xmlText) {
  const xml = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (xml.getElementsByTagName('parsererror').length) throw new Error('This does not look like a valid .enex file.');
  return [...xml.getElementsByTagName('note')].map((noteEl) => {
    const resources = [...noteEl.children]
      .filter((c) => c.tagName === 'resource')
      .map((r) => {
        const b64 = (child(r, 'data')?.textContent || '').replace(/\s+/g, '');
        const bytes = b64 ? b64ToBytes(b64) : new Uint8Array();
        return {
          b64,
          mime: childText(r, 'mime') || 'application/octet-stream',
          fileName: childText(child(r, 'resource-attributes'), 'file-name') || 'attachment',
          size: bytes.length,
          hash: md5(bytes),
          used: false,
        };
      });

    let raw = child(noteEl, 'content')?.textContent || '';
    raw = raw
      .replace(/<\?xml[^>]*\?>/i, '')
      .replace(/<!DOCTYPE[^>]*>/i, '')
      .replace(/<(en-todo|en-media|en-crypt)\b([^>]*?)\/>/gi, '<$1$2></$1>');
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    const root = doc.querySelector('en-note') || doc.body;

    // Checkboxes → checklist items
    // Newer Evernote writes checklists as <ul style="--en-todo:true"><li style="--en-checked:true">.
    root.querySelectorAll('ul[style*="--en-todo:true" i], ul[style*="--en-todo: true" i]').forEach((ul) => {
      ul.classList.add('checklist');
      for (const li of ul.children) if (/--en-checked:\s*true/i.test(li.getAttribute('style') || '')) li.setAttribute('data-checked', 'true');
    });
    root.querySelectorAll('en-todo').forEach((todo) => {
      const checked = todo.getAttribute('checked') === 'true';
      const block = todo.parentElement;
      const item = block?.tagName === 'LI' ? block : block?.parentElement?.tagName === 'LI' && /^(DIV|P)$/.test(block.tagName) ? block.parentElement : null;
      if (item && item.parentElement?.tagName === 'UL') {
        // Already a list item (<li><div><en-todo/>…</div></li>): make its list a checklist.
        item.parentElement.classList.add('checklist');
        if (checked) item.setAttribute('data-checked', 'true');
        todo.remove();
      } else if (block && block !== root && /^(DIV|P)$/.test(block.tagName)) {
        const li = doc.createElement('li');
        if (checked) li.setAttribute('data-checked', 'true');
        todo.remove();
        while (block.firstChild) li.appendChild(block.firstChild);
        let ul = block.previousElementSibling;
        if (!(ul && ul.tagName === 'UL' && ul.classList.contains('checklist'))) {
          ul = doc.createElement('ul');
          ul.className = 'checklist';
          block.before(ul);
        }
        ul.appendChild(li);
        block.remove();
      } else {
        todo.replaceWith(doc.createTextNode(checked ? '☑ ' : '☐ '));
      }
    });

    root.querySelectorAll('en-crypt').forEach((c) => c.replaceWith(doc.createTextNode('[Encrypted text — not supported]')));

    const tpl = doc.createElement('template');
    root.querySelectorAll('en-media').forEach((m) => {
      const hash = (m.getAttribute('hash') || '').toLowerCase();
      const r = resources.find((x) => x.hash === hash) || resources.find((x) => !x.used && x.mime === m.getAttribute('type'));
      if (!r) { m.remove(); return; }
      r.used = true;
      tpl.innerHTML = resourceHTML(r);
      m.replaceWith(tpl.content);
    });
    resources.filter((r) => !r.used).forEach((r) => {
      tpl.innerHTML = `<div>${resourceHTML(r)}</div>`;
      root.appendChild(tpl.content);
    });

    const content = sanitizeHTML(root.innerHTML);
    return {
      title: childText(noteEl, 'title'),
      content,
      text: htmlToText(content),
      tags: [...noteEl.children].filter((c) => c.tagName === 'tag').map((t) => t.textContent.trim()).filter(Boolean),
      createdAt: parseEnexDate(childText(noteEl, 'created')),
      updatedAt: parseEnexDate(childText(noteEl, 'updated') || childText(noteEl, 'created')),
    };
  });
}
