// "Send to dashboard": turns a note into a project in the owner's dashboard app, and updates that
// project on later sends. The home server relays (see api/bridge/dashboard in /server), so the
// dashboard's token never reaches the browser. A sent note carries
// `dashboard: { projectId, url, sentAt }`. js/app.js owns the notes and passes in how to read the
// latest version of one and how to write that field.
import { api, serverHealth, lastHealth, dashboardOn } from './api.js';
import { icon } from './icons.js';
import { escapeHTML as esc } from './sanitize.js';
import { openSheet, toast } from './ui.js';

const API = 'api/bridge/dashboard';
const TIMEOUT = 20_000; // the server gives the dashboard 10 s; after this the server itself is gone
const SUMMARY_MAX = 20_000;
let sending = false;

/* ---------------- Note -> project ---------------- */

const parse = (html) => new DOMParser().parseFromString(String(html || ''), 'text/html').body;
const squash = (s) => s.replace(/\s+/g, ' ').trim(); // \s includes nbsp
const hasText = (s) => /[^\s\u200b]/.test(s);
const HIDDEN = 'script,style,template,noscript,textarea,select';
const BLOCK = 'p,div,center,blockquote,pre,h1,h2,h3,h4,h5,h6,table,tr,td,th,dl,dt,dd';
const NOT_PROSE = `h1,h2,h3,h4,h5,h6,ul,ol,dl,table,pre,blockquote,hr`;

/** The first paragraph with text in it: a <p>, a <div>, or loose text up to a <br> or a block. */
export function firstParagraph(html) {
  let buf = '';
  let found = '';
  const end = () => {
    const text = buf.split('\n').map(squash).join('\n').trim();
    buf = '';
    if (hasText(text)) found = text;
    return !!found;
  };
  // Returns true once a paragraph is complete. Inside a <p> one <br> is a line break, two end it.
  const walk = (node, inP) => {
    for (const c of node.childNodes) {
      if (c.nodeType === Node.TEXT_NODE) buf += c.data.replace(/\s+/g, ' ');
      else if (c.nodeType !== Node.ELEMENT_NODE || c.matches(`a.attachment,${HIDDEN}`)) continue;
      else if (c.tagName === 'BR') {
        if (!inP || /\n\s*$/.test(buf)) { if (end()) return true; } else buf += '\n';
      } else if (c.matches(NOT_PROSE)) { if (end()) return true; }
      else {
        const block = c.matches(BLOCK);
        if ((block && end()) || walk(c, inP || c.tagName === 'P') || (block && end())) return true;
      }
    }
    return false;
  };
  if (!walk(parse(html), false)) end();
  return found.slice(0, SUMMARY_MAX).replace(/[\ud800-\udbff]$/, ''); // never half an emoji
}

/** Unticked checklist items, in order. A nested item is one of its own, also under a ticked one. */
export function openTasks(html) {
  const text = (node) => [...node.childNodes].map((c) => {
    if (c.nodeType === Node.TEXT_NODE) return c.data;
    if (c.nodeType !== Node.ELEMENT_NODE || c.matches(HIDDEN)) return '';
    if (c.matches('br,ul,ol')) return ' ';
    return c.matches(BLOCK) ? ` ${text(c)} ` : text(c);
  }).join('');
  return [...parse(html).querySelectorAll('ul.checklist > li:not([data-checked])')].map((li) => squash(text(li))).filter(hasText);
}

function payload(n, group) {
  const app = new URL('.', location.origin + location.pathname).href;
  return {
    name: n.title.trim(),
    ...(group ? { group } : {}),
    summary: firstParagraph(n.content),
    source_key: `betternotes:${n.id}`,
    link: `${app}#note/${encodeURIComponent(n.id)}`,
    tasks: openTasks(n.content),
  };
}

/** The index of the one group the tags point to (its name, or a whole word of it), or -1. */
export function matchGroup(groups, tags) {
  const norm = (s) => String(s).normalize('NFC').trim().toLowerCase();
  const wanted = new Set(tags.map(norm).filter(Boolean));
  const hits = groups.flatMap((g, i) => {
    const name = norm(g.name);
    // Split at spaces and at punctuation, so both "c++" and "pedals" (in "Amps/pedals") are words.
    return [name, ...name.split(/\s+/), ...name.split(/[^\p{L}\p{M}\p{N}]+/u)].some((w) => wanted.has(w)) ? [i] : [];
  });
  return hits.length === 1 ? hits[0] : -1;
}

/* ---------------- Talking to the server ---------------- */

/** The saved project address if it's a web address, else ''. */
export function projectUrl(n) {
  try {
    const u = new URL(n?.dashboard?.url);
    return /^https?:$/.test(u.protocol) ? u.href : '';
  } catch { return ''; }
}

const openProject = (url) => window.open(url, '_blank', 'noopener');

/** api() with a time limit. Its errors get `say`, a sentence to show. */
async function request(path, body) {
  try {
    const res = await api(path, body, { signal: AbortSignal.timeout?.(TIMEOUT) });
    if (!res || typeof res !== 'object') throw new SyntaxError('Not the expected answer');
    return res;
  } catch (err) {
    const said = err.data?.error;
    if (err.code === 401) err.say = err.message;
    else if (err.status) err.say = typeof said === 'string' && said.trim() ? said : `The home server couldn’t send this (error ${err.status}).`;
    else if (err instanceof SyntaxError) err.say = 'The home server didn’t answer properly.';
    else {
      err.say = 'Home server not reachable. Try again when this device can connect to it.';
      serverHealth(true);
    }
    throw err;
  }
}

/** Fetch the groups and let the user pick one. Resolves its name, or null (cancelled, or none). */
async function pickGroup(n, gone) {
  const wait = toast('Loading dashboard groups…', TIMEOUT);
  const res = await request(`${API}/groups`);
  wait.close();
  const groups = (Array.isArray(res) ? res : []).filter((g) => typeof g?.name === 'string' && g.name.trim());
  if (!groups.length) {
    toast('The dashboard has no groups yet. Add one there, then send this note again.', 8000);
    return null;
  }
  const pre = matchGroup(groups, n.tags);
  return new Promise((resolve) => {
    const dlg = openSheet((id) => `<form method="dialog" class="sheet dash-sheet">
        <h2 id="${id}-title" class="sheet-title">Send to dashboard</h2>
        <p id="${id}-body" class="sheet-body">${gone ? 'The dashboard needs a group for this project again. ' : ''}Which group should “${esc(n.title.trim())}” go in?</p>
        <div class="row-group dash-groups" role="radiogroup" aria-labelledby="${id}-body">${groups.map((g, i) => `<label class="dash-group">
          <input type="radio" name="group" value="${i}"${i === pre ? ' checked' : ''}>
          <span class="dash-dot"${/^#([\da-f]{3}|[\da-f]{6})$/i.test(g.color) ? ` style="background:${g.color}"` : ''}></span>
          <span class="dash-name">${esc(g.name)}</span></label>`).join('')}</div>
        <div class="sheet-actions">
          <button type="button" data-cancel class="ghost sheet-cancel">Cancel</button>
          <button type="submit" value="ok" class="primary sheet-ok"${pre < 0 ? ' disabled' : ''}>${icon('send', { size: 18 })} Send</button>
        </div>
      </form>`, {
      focus: pre < 0 ? 'input' : 'input:checked',
      onClose: (d) => {
        const on = d.querySelector('input:checked');
        resolve(d.returnValue === 'ok' && on ? groups[Number(on.value)].name : null);
      },
    });
    dlg.addEventListener('change', () => { dlg.querySelector('.sheet-ok').disabled = false; });
    dlg.querySelector('input:checked')?.scrollIntoView({ block: 'nearest' });
  });
}

/* ---------------- Sending ---------------- */

/** The project is gone from the dashboard, so it wants a group as for a new one. */
const wantsGroup = (err) => err.status === 400 || (err.status === 422 && /group/i.test(err.data?.error));

/**
 * latest(id): the note as it is now, with everything typed saved (undefined when deleted).
 * save(id, dashboard): write that field on the stored note, unless the note was deleted.
 */
async function send(id, { latest, save }) {
  // Read again before each request: groups can take a while to load, and a sync may land meanwhile.
  const read = async () => {
    const n = await latest(id);
    if (!n || n.trashed) return void toast('That note was deleted.');
    if (!n.title.trim()) return void toast('Give the note a title first. It becomes the project’s name.', 5000);
    return n;
  };
  const post = async (group) => {
    const n = await read();
    if (!n) return null;
    const wait = toast('Sending to dashboard…', TIMEOUT);
    try { return await request(API, payload(n, group)); } finally { wait.close(); }
  };
  const pickAndPost = async (n, gone) => {
    const group = await pickGroup(n, gone);
    return group && post(group);
  };

  const n = await read();
  if (!n) return;
  let res;
  if (n.dashboard?.projectId) {
    try { res = await post(); } catch (err) {
      if (!wantsGroup(err)) throw err;
      res = await pickAndPost(n, true);
    }
  } else res = await pickAndPost(n, false);
  if (!res) return;
  if (!res.id) throw Object.assign(new Error('No project id'), { say: 'The home server didn’t answer properly.' });

  const dashboard = { projectId: res.id, url: typeof res.url === 'string' ? res.url : '', sentAt: Date.now() };
  await save(id, dashboard);
  const added = Number(res.tasks_added) || 0;
  const url = projectUrl({ dashboard });
  toast(`${res.created ? 'Sent to' : 'Updated in'} dashboard${added ? `, ${added} ${added === 1 ? 'task' : 'tasks'} added` : ''}`, {
    duration: 8000,
    ...(url ? { action: 'Open in dashboard', onAction: () => openProject(url) } : {}),
  });
}

/** The note menu's dashboard items (with their separator), or none. `notes`: see send(). */
export function dashboardItems(n, notes) {
  if (!n) return [];
  const url = projectUrl(n);
  const items = [];
  if (dashboardOn()) {
    items.push({
      label: sending ? 'Sending to dashboard…' : 'Send to dashboard',
      icon: 'send',
      disabled: sending || !navigator.onLine || !lastHealth(),
      onSelect: async () => {
        if (sending) return;
        sending = true;
        try { await send(n.id, notes); } catch (err) {
          console.warn('Send to dashboard failed', err);
          const say = err.say || 'Could not send this note to the dashboard.';
          toast(say, Math.min(20_000, Math.max(6000, say.length * 80)));
        } finally { sending = false; }
      },
    });
  }
  if (url) items.push({ label: 'Open in dashboard', icon: 'external', onSelect: () => openProject(url) });
  serverHealth(true); // the menu shows what is known now; this is for the next time it opens
  return items.length ? [...items, 'sep'] : [];
}
