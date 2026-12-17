// Two-way sync with the home server. Local-first: everything works offline and changes are
// pushed/pulled whenever the server is reachable. Conflicts resolve by last edit wins.
import { db } from './db.js';
import { api, serverHealth } from './api.js';

const CURSOR = 'bn.syncCursor';
const SERVER_ID = 'bn.serverId';
const ls = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

// Push limits per request: about 4 MB of JSON or 500 changes, whichever comes first.
const BATCH_BYTES = 4 * 1024 * 1024;
const BATCH_COUNT = 500;

let running = false;
let again = false;
let debounce;
let onRemote = () => {};
const statusListeners = new Set();
export const syncState = { status: 'local', message: '', lastSync: 0 };

function setStatus(status, message = '') {
  Object.assign(syncState, { status, message });
  if (status === 'synced') syncState.lastSync = Date.now();
  statusListeners.forEach((fn) => fn(syncState));
}

export function onSyncStatus(fn) {
  statusListeners.add(fn);
  fn(syncState);
}

export function initSync({ onRemoteChange }) {
  onRemote = onRemoteChange;
  db.onLocalChange(() => {
    clearTimeout(debounce);
    debounce = setTimeout(syncNow, 1500);
  });
  window.addEventListener('online', () => syncNow());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
  setInterval(syncNow, 30000);
  syncNow();
}

export async function syncNow() {
  if (running) { again = true; return; }
  running = true;
  try {
    const health = await serverHealth();
    if (!health) return setStatus('local', 'No home server. Notes are stored in this browser only.');
    if (!navigator.onLine) return setStatus('offline', 'Offline. Changes will sync when you reconnect.');
    setStatus('syncing');

    // A new or reset server: upload everything we have.
    if (ls.get(SERVER_ID) !== health.serverId) {
      await db.queueAll();
      ls.set(CURSOR, '0');
      ls.set(SERVER_ID, health.serverId);
    }

    // Push the outbox in batches so the Pi never has to buffer and parse one huge request
    // (an Evernote import with inline images can be hundreds of MB). Each batch is a normal
    // sync round trip: its entries leave the outbox only once the server has accepted it, the
    // server's changes are applied and the cursor moves forward. The first failure stops the
    // loop; whatever was not sent stays queued for the next attempt.
    const outbox = await db.outbox();
    const ENVELOPE = 64; // {"cursor":…,"changes":[…]} around the changes
    let batch = [];
    let entries = [];
    let size = ENVELOPE;
    let changed = false;
    const flush = async () => {
      const res = await api('api/sync', { cursor: Number(ls.get(CURSOR)) || 0, changes: batch });
      await db.clearOutbox(entries);
      if (await applyChanges(res.changes)) changed = true;
      ls.set(CURSOR, String(res.cursor));
      batch = [];
      entries = [];
      size = ENVELOPE;
    };
    try {
      for (const o of outbox) {
        const rec = o.deleted ? null : await db.get(o.store, o.id);
        const change = rec
          ? { store: o.store, id: o.id, deleted: false, updatedAt: rec.updatedAt || 0, record: rec }
          : { store: o.store, id: o.id, deleted: true, updatedAt: o.at || Date.now() };
        const bytes = jsonBytes(change) + 1; // + the comma between array items
        // A record bigger than the limit on its own still goes, alone in its own request.
        if (batch.length && (size + bytes > BATCH_BYTES || batch.length >= BATCH_COUNT)) await flush();
        batch.push(change);
        entries.push(o);
        size += bytes;
      }
      // Nothing queued (or a final partial batch): this request also pulls the server's changes.
      if (batch.length || !outbox.length) await flush();
    } finally {
      if (changed) onRemote();
    }
    setStatus('synced', 'All changes synced with your home server.');
  } catch (err) {
    console.warn('Sync failed', err);
    setStatus(err.code === 401 ? 'auth' : 'error', err.message);
  } finally {
    running = false;
    if (again) { again = false; setTimeout(syncNow, 200); }
  }
}

/** UTF-8 size of a change once serialized, without allocating an encoded copy. */
function jsonBytes(value) {
  const s = JSON.stringify(value);
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) n += 1;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 2; i++; } // surrogate pair: 4 bytes for 2 units
    else n += 2;
  }
  return n;
}

/** Apply a batch of server changes, skipping anything still queued locally. Returns true if local data changed. */
async function applyChanges(changes) {
  const pending = new Set((await db.outbox()).map((o) => o.key));
  const puts = [];
  const dels = [];
  const resurrect = [];
  for (const c of changes) {
    if (pending.has(`${c.store}:${c.id}`)) continue; // changed locally again or not sent yet; ours goes next
    const local = await db.get(c.store, c.id);
    if (c.deleted) {
      if (!local) continue;
      if ((local.updatedAt || 0) > c.updatedAt) resurrect.push({ store: c.store, record: local });
      else dels.push(c);
    } else if (!local || (local.updatedAt || 0) < (c.updatedAt || 0)) {
      puts.push(c);
    }
  }
  await db.applyRemote(puts, dels);
  for (const r of resurrect) await db.save(r.store, r.record);
  return puts.length > 0 || dels.length > 0;
}
