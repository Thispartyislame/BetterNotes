// Promise wrapper around IndexedDB. Data lives in the browser; every change to a synced
// store is also recorded in an "outbox" so it can be pushed to the home server.
const DB_NAME = 'betternotes';
const VERSION = 4;
export const SYNCED = ['notes', 'notebooks', 'workouts', 'routines', 'exercises', 'progress'];
// Device-only stores, never synced:
//   localbooks, localfiles  audiobooks added from this device (v3)
//   downloads, dlparts      home-server audiobooks downloaded for offline listening (v4):
//                           one record per book, and the audio in 4 MB pieces keyed
//                           "<bookId>:<track 00000>:<piece 000000>" (see js/downloads.js)
const LOCAL = ['localbooks', 'localfiles', 'downloads', 'dlparts'];

let dbPromise;
let stamp = 0;
const listeners = new Set();
const nextStamp = () => Date.now() * 1000 + (stamp++ % 1000);

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = (e) => {
        const db = req.result;
        for (const s of [...SYNCED, ...LOCAL]) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
        if (!db.objectStoreNames.contains('outbox')) {
          const outbox = db.createObjectStore('outbox', { keyPath: 'key' });
          // Upgrading from v1: queue existing notes/notebooks for the first upload.
          if (e.oldVersion >= 1) {
            for (const s of ['notes', 'notebooks']) {
              req.transaction.objectStore(s).getAll().onsuccess = (ev) => {
                ev.target.result.forEach((r) => outbox.put({ key: `${s}:${r.id}`, store: s, id: r.id, deleted: false, ts: nextStamp() }));
              };
            }
          }
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        // A newer version of the app was opened in another tab: let it upgrade, then reload into it.
        db.onversionchange = () => { db.close(); location.reload(); };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      // An older copy of the app (another tab or a backgrounded Home Screen app) is holding the
      // database open. It reloads itself via onversionchange; tell the user in case it can't.
      req.onblocked = () => window.dispatchEvent(new CustomEvent('bn-db-blocked'));
    });
  }
  return dbPromise;
}

function tx(stores, mode, fn) {
  return open().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(stores, mode);
        const req = fn(t);
        t.oncomplete = () => resolve(req && 'result' in req ? req.result : undefined);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new DOMException('The database write was cancelled.', 'AbortError'));
      })
  );
}

/** 53-bit fingerprint of a string (cyrb53): tells whether a note's text changed, without a copy of it. */
function fingerprint(s) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${s.length}:${4294967296 * (2097151 & b) + (a >>> 0)}`;
}

/**
 * What a note looked like, for telling later which fields changed: its fields, the text as a
 * fingerprint, and `at`, when that version was saved.
 */
export function noteBase({ id, text, updatedAt, content, ...fields }) {
  return { ...fields, content: fingerprint(content || ''), at: updatedAt || 0 };
}

/**
 * Store a record and queue it for sync. A queued note also carries `base`, the version it had
 * before its first unsent change, so js/sync.js can merge it with another device's change.
 */
function putQueued(t, store, item, extra) {
  const s = t.objectStore(store);
  const o = t.objectStore('outbox');
  const entry = { key: `${store}:${item.id}`, store, id: item.id, deleted: false, ts: nextStamp(), ...extra };
  if (store !== 'notes') { s.put(item); o.put(entry); return; }
  const prev = s.get(item.id);
  s.put(item);
  o.get(entry.key).onsuccess = (e) => {
    const was = e.target.result;
    const base = was ? was.base : prev.result && noteBase(prev.result);
    o.put({ ...(base ? { base } : {}), ...(was?.sent ? { sent: was.sent } : {}), ...entry });
  };
}

const arr = (x) => (Array.isArray(x) ? x : [x]);
const notify = () => listeners.forEach((fn) => fn());

/**
 * Edits still being written when the page goes away. The browser drops an IndexedDB write that is
 * under way when a page closes or reloads, but localStorage is written at once: a copy waits
 * there until the write is confirmed, and js/app.js picks up what is left at the next start.
 */
const UNSAVED = 'bn.unsaved.';
export const unsaved = {
  put(id, data) { try { localStorage.setItem(UNSAVED + id, JSON.stringify(data)); } catch { /* too big or no storage */ } },
  drop(id) { try { localStorage.removeItem(UNSAVED + id); } catch { /* ignore */ } },
  all() {
    try {
      return Object.keys(localStorage).filter((k) => k.startsWith(UNSAVED)).map((k) => ({ id: k.slice(UNSAVED.length), ...JSON.parse(localStorage.getItem(k)) }));
    } catch { return []; }
  },
};

export const db = {
  all: (store) => tx(store, 'readonly', (t) => t.objectStore(store).getAll()),
  get: (store, id) => tx(store, 'readonly', (t) => t.objectStore(store).get(id)),

  /**
   * Save one or many records and queue them for sync. `restored`: they come from a backup, so they
   * beat an earlier deletion the server knows about.
   */
  async save(store, items, { restored = false } = {}) {
    items = arr(items);
    if (!items.length) return;
    await tx([store, 'outbox'], 'readwrite', (t) => {
      for (const item of items) putQueued(t, store, item, restored ? { restored } : {});
    });
    notify();
  },

  /**
   * Read-modify-write one record in a single transaction, so nothing (a sync, another tab) can
   * write in between. `fn(current)` runs synchronously with the stored record (or undefined)
   * and returns the record(s) to save in the same store, or null to write nothing. Resolves
   * with what `fn` returned.
   */
  async update(store, id, fn) {
    let result = null;
    await tx([store, 'outbox'], 'readwrite', (t) => {
      t.objectStore(store).get(id).onsuccess = (e) => {
        result = fn(e.target.result);
        if (result) for (const item of arr(result)) putQueued(t, store, item);
      };
    });
    if (result) notify();
    return result;
  },

  /** Delete one or many records and queue the deletions for sync. */
  async remove(store, ids) {
    ids = arr(ids);
    if (!ids.length) return;
    await tx([store, 'outbox'], 'readwrite', (t) => {
      const s = t.objectStore(store);
      const o = t.objectStore('outbox');
      for (const id of ids) {
        // Later than the version deleted, even if that came from a device whose clock runs ahead.
        s.get(id).onsuccess = (e) => {
          s.delete(id);
          o.put({ key: `${store}:${id}`, store, id, deleted: true, at: Math.max(Date.now(), (e.target.result?.updatedAt || 0) + 1), ts: nextStamp() });
        };
      }
    });
    notify();
  },

  /**
   * Take in changes from the server, in one transaction with the outbox so an edit saved meanwhile
   * can't be overwritten. `decide(change, local, queued)` gets the stored record and its outbox
   * entry (or undefined) and returns null (keep ours), or an object with any of:
   *   apply: true       store the server's version (or its deletion)
   *   save: [records]   store these instead and queue them for sync
   *   base: record      the version our queued change now builds on (notes)
   * Resolves true if local data changed.
   */
  async applyRemote(changes, decide) {
    changes = changes.filter((c) => SYNCED.includes(c.store));
    if (!changes.length) return false;
    let changed = false;
    let queued = false;
    await tx([...new Set(changes.map((c) => c.store)), 'outbox'], 'readwrite', (t) => {
      const o = t.objectStore('outbox');
      for (const c of changes) {
        const s = t.objectStore(c.store);
        const key = `${c.store}:${c.id}`;
        const entry = o.get(key);
        s.get(c.id).onsuccess = (e) => {
          const act = decide(c, e.target.result, entry.result);
          if (!act) return;
          const base = act.base && noteBase(act.base);
          if (act.apply) { if (c.deleted) s.delete(c.id); else s.put(c.record); changed = true; }
          else if (act.save) {
            for (const r of act.save) {
              s.put(r);
              o.put({ key: `${c.store}:${r.id}`, store: c.store, id: r.id, deleted: false, ts: nextStamp(), ...(base && r.id === c.id ? { base } : {}) });
            }
            changed = queued = true;
          } else if (base && entry.result) o.put({ ...entry.result, base });
        };
      }
    });
    if (queued) notify();
    return changed;
  },

  /** Device-only stores (audiobook files): no sync. */
  local: {
    all: (store) => tx(store, 'readonly', (t) => t.objectStore(store).getAll()),
    get: (store, id) => tx(store, 'readonly', (t) => t.objectStore(store).get(id)),
    put: (store, items) => tx(store, 'readwrite', (t) => arr(items).forEach((i) => t.objectStore(store).put(i))),
    remove: (store, ids) => tx(store, 'readwrite', (t) => arr(ids).forEach((id) => t.objectStore(store).delete(id))),
    /** Records whose key starts with `prefix`, in key order. */
    byPrefix: (store, prefix) => tx(store, 'readonly', (t) => t.objectStore(store).getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`))),
    keys: (store) => tx(store, 'readonly', (t) => t.objectStore(store).getAllKeys()),
    /**
     * Delete in one transaction, so a crash can't leave half of it behind.
     * `ops`: [{ store, id }] or [{ store, prefix }] or [{ store, all: true }].
     */
    purge: (ops) => tx([...new Set(ops.map((o) => o.store))], 'readwrite', (t) => {
      for (const o of ops) {
        const s = t.objectStore(o.store);
        if (o.all) s.clear();
        else if (o.prefix != null) s.delete(IDBKeyRange.bound(o.prefix, `${o.prefix}\uffff`));
        else s.delete(o.id);
      }
    }),
  },

  outbox: () => tx('outbox', 'readonly', (t) => t.objectStore('outbox').getAll()),

  /** Note which version of each entry is about to be sent, so it is recognized when it comes back. */
  markSent(entries) {
    return tx('outbox', 'readwrite', (t) => {
      const o = t.objectStore('outbox');
      for (const { key, sent } of entries) {
        o.get(key).onsuccess = (e) => { if (e.target.result && sent) o.put({ ...e.target.result, sent }); };
      }
    });
  },

  /** Remove outbox entries that were sent, unless they changed again since. */
  clearOutbox(sent) {
    return tx('outbox', 'readwrite', (t) => {
      const o = t.objectStore('outbox');
      sent.forEach((entry) => {
        o.get(entry.key).onsuccess = (e) => {
          if (e.target.result && e.target.result.ts === entry.ts) o.delete(entry.key);
        };
      });
    });
  },

  /**
   * Queue every local record for upload (used when the server is new or was reset). Changes that
   * were already waiting keep the version they build on, so they can still be merged.
   */
  async queueAll() {
    await tx([...SYNCED, 'outbox'], 'readwrite', (t) => {
      const o = t.objectStore('outbox');
      o.getAll().onsuccess = (ev) => {
        const waiting = new Map(ev.target.result.filter((w) => !w.deleted).map((w) => [w.key, w]));
        for (const s of SYNCED) {
          t.objectStore(s).getAll().onsuccess = (e) => {
            e.target.result.forEach((r) => {
              const key = `${s}:${r.id}`;
              o.put({ ...waiting.get(key), key, store: s, id: r.id, deleted: false, ts: nextStamp() });
            });
          };
        }
      };
    });
    notify();
  },

  onLocalChange(fn) {
    listeners.add(fn);
  },
};
