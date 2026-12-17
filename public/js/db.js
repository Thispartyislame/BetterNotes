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

const arr = (x) => (Array.isArray(x) ? x : [x]);
const notify = () => listeners.forEach((fn) => fn());

export const db = {
  all: (store) => tx(store, 'readonly', (t) => t.objectStore(store).getAll()),
  get: (store, id) => tx(store, 'readonly', (t) => t.objectStore(store).get(id)),

  /** Save one or many records and queue them for sync. */
  async save(store, items) {
    items = arr(items);
    if (!items.length) return;
    await tx([store, 'outbox'], 'readwrite', (t) => {
      const s = t.objectStore(store);
      const o = t.objectStore('outbox');
      for (const item of items) {
        s.put(item);
        o.put({ key: `${store}:${item.id}`, store, id: item.id, deleted: false, ts: nextStamp() });
      }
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
      const s = t.objectStore(store);
      const o = t.objectStore('outbox');
      s.get(id).onsuccess = (e) => {
        result = fn(e.target.result);
        if (!result) return;
        for (const item of arr(result)) {
          s.put(item);
          o.put({ key: `${store}:${item.id}`, store, id: item.id, deleted: false, ts: nextStamp() });
        }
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
        s.delete(id);
        o.put({ key: `${store}:${id}`, store, id, deleted: true, at: Date.now(), ts: nextStamp() });
      }
    });
    notify();
  },

  /** Write records that came from the server (not queued for sync). */
  applyRemote(puts, dels) {
    const stores = [...new Set([...puts.map((p) => p.store), ...dels.map((d) => d.store)])];
    if (!stores.length) return Promise.resolve();
    return tx(stores, 'readwrite', (t) => {
      puts.forEach((p) => t.objectStore(p.store).put(p.record));
      dels.forEach((d) => t.objectStore(d.store).delete(d.id));
    });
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

  /** Queue every local record for upload (used when the server is new or was reset). */
  async queueAll() {
    await tx([...SYNCED, 'outbox'], 'readwrite', (t) => {
      const o = t.objectStore('outbox');
      for (const s of SYNCED) {
        t.objectStore(s).getAll().onsuccess = (e) => {
          e.target.result.forEach((r) => o.put({ key: `${s}:${r.id}`, store: s, id: r.id, deleted: false, ts: nextStamp() }));
        };
      }
    });
    notify();
  },

  onLocalChange(fn) {
    listeners.add(fn);
  },
};
