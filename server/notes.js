// Reads and writes notes on the server for the Claude connector (mcp.js). It has no storage of its
// own: `store` is server.js's, so a note saved here takes the same path as one synced from a device.
import crypto from 'node:crypto';
import { appendHTML, htmlToMarkdown, htmlToText, markdownToHTML } from './markdown.js';

export const LIMITS = {
  title: 300,
  body: 100_000, // characters in one create or append
  note: 500_000, // characters of text in a note that is being added to
  read: 100_000, // characters returned by get_note (Claude takes about 150,000 per answer)
  tags: 20,
  tag: 50,
  query: 200,
  results: 20,
  list: 50,
};

/** A problem the caller can fix. Its message is shown to Claude; other errors are not. */
export class NoteError extends Error {}

/** Same rules as the app's search box: every word must occur; tag:name and "exact phrase" work. */
function parseSearch(q) {
  const words = [];
  const tags = [];
  for (const m of q.matchAll(/(tag:)?(?:"([^"]+)"|(\S+))/gi)) {
    const val = (m[2] || m[3] || '').toLowerCase();
    if (val) (m[1] ? tags : words).push(val);
  }
  return { words, tags };
}

/** A character cut in half (an emoji at the limit) would be sent as a broken one. */
const cut = (s, n) => s.slice(0, n).replace(/[\ud800-\udbff]$/, '');

function snippet(text, words) {
  const flat = text.replace(/\s+/g, ' ').trim();
  const at = Math.min(...words.map((w) => flat.toLowerCase().indexOf(w)).filter((i) => i >= 0));
  const from = Number.isFinite(at) && at > 60 ? at - 60 : 0;
  const part = cut(flat.slice(from).replace(/^[\udc00-\udfff]/, ''), 200);
  return `${from ? '…' : ''}${part}${flat.length > from + 200 ? '…' : ''}`;
}

/**
 * store:
 *   list(name)            index entries { id, updatedAt } of a store, without deleted ones
 *   read(name, id)        the record, or null
 *   write(name, id, fn)   read-modify-write, one at a time with sync; fn(record|null) returns the new record
 * appUrl: where the owner opens BetterNotes; notes get a link when it is set.
 */
export function createNotes({ store, appUrl = '' }) {
  const linkTo = (id) => (appUrl ? `${appUrl}/#note/${encodeURIComponent(id)}` : undefined);
  const tagsOf = (n) => (Array.isArray(n.tags) ? n.tags.map(String) : []);

  const summary = (n) => ({
    id: n.id,
    title: n.title || 'Untitled',
    tags: tagsOf(n),
    updated: new Date(n.updatedAt || 0).toISOString(),
    link: linkTo(n.id),
  });

  const newestFirst = () => store.list('notes').sort((a, b) => b.updatedAt - a.updatedAt);

  // Notes one at a time, so a library full of images never sits in the Pi's memory at once.
  async function* live() {
    for (const { id } of newestFirst()) {
      const n = await store.read('notes', id);
      if (n && n.trashed !== true) yield n;
    }
  }

  async function notebookId() {
    const ids = store.list('notebooks').map((b) => b.id).sort();
    return ids.includes('default') || !ids.length ? 'default' : ids[0];
  }

  const gone = (id) => new NoteError(`There is no note with the ID "${id}". It may be deleted or in the trash. Use search_notes to find the right ID.`);

  // Reads every note, so one at a time: several at once would only make each other slower on a Pi.
  let searching = Promise.resolve();
  const oneByOne = (fn) => { const p = searching.then(fn); searching = p.catch(() => {}); return p; };

  return {
    async create({ title, body, tags = [] }) {
      const content = markdownToHTML(body);
      const now = Date.now();
      const seen = new Set();
      const clean = tags.map((t) => t.trim().replace(/^#+/, '').trim())
        .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
      const id = crypto.randomUUID();
      const book = await notebookId();
      // The same fields as newNote() in public/js/app.js.
      const note = await store.write('notes', id, () => ({
        id, title: title.trim(), content, text: htmlToText(content), notebookId: book, tags: clean,
        pinned: false, trashed: false, createdAt: now, updatedAt: now,
      }));
      return summary(note);
    },

    async append({ id, text }) {
      const added = markdownToHTML(text);
      const note = await store.write('notes', id, (n) => {
        if (!n || n.trashed === true) throw gone(id);
        const content = appendHTML(n.content || '', added);
        const plain = htmlToText(content);
        if (plain.length > LIMITS.note) throw new NoteError(`This note is full: notes can be added to up to ${LIMITS.note.toLocaleString('en-US')} characters. Create a new note instead.`);
        return { ...n, content, text: plain, updatedAt: Math.max(Date.now(), (n.updatedAt || 0) + 1) };
      });
      return summary(note);
    },

    async get({ id }) {
      const n = await store.read('notes', id);
      if (!n || n.trashed === true) throw gone(id);
      const body = htmlToMarkdown(n.content);
      return {
        ...summary(n),
        created: new Date(n.createdAt || 0).toISOString(),
        truncated: body.length > LIMITS.read || undefined,
        body: cut(body, LIMITS.read),
      };
    },

    search: ({ query }) => oneByOne(async () => {
      const { words, tags } = parseSearch(query);
      if (!words.length && !tags.length) throw new NoteError('The search is empty. Give at least one word, or tag:name.');
      const notes = [];
      let more = false;
      for await (const n of live()) {
        const own = tagsOf(n);
        const lower = own.map((t) => t.toLowerCase());
        if (!tags.every((t) => lower.includes(t))) continue;
        const hay = `${n.title} ${n.text} ${own.join(' ')}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
        if (notes.length === LIMITS.results) { more = true; break; }
        notes.push({ ...summary(n), snippet: snippet(n.text || '', words) });
      }
      return { notes, more: more ? `Only the ${LIMITS.results} most recently changed matches are listed. Add words to narrow the search.` : undefined };
    }),

    async recent({ limit }) {
      const notes = [];
      for await (const n of live()) {
        notes.push({ ...summary(n), snippet: snippet(n.text || '', []) });
        if (notes.length >= limit) break;
      }
      return { notes };
    },
  };
}
