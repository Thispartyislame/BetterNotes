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

    const outbox = await db.outbox();
    const changes = [];
    for (const o of outbox) {
      const rec = o.deleted ? null : await db.get(o.store, o.id);
      changes.push(
        rec
          ? { store: o.store, id: o.id, deleted: false, updatedAt: rec.updatedAt || 0, record: rec }
          : { store: o.store, id: o.id, deleted: true, updatedAt: o.at || Date.now() }
      );
    }

    const res = await api('api/sync', { cursor: Number(ls.get(CURSOR)) || 0, changes });
    await db.clearOutbox(outbox);

    const pending = new Set((await db.outbox()).map((o) => o.key));
    const puts = [];
    const dels = [];
    const resurrect = [];
    for (const c of res.changes) {
      if (pending.has(`${c.store}:${c.id}`)) continue; // changed locally again; ours goes next round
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
    ls.set(CURSOR, String(res.cursor));
    setStatus('synced', 'All changes synced with your home server.');
    if (puts.length || dels.length) onRemote();
  } catch (err) {
    console.warn('Sync failed', err);
    setStatus(err.code === 401 ? 'auth' : 'error', err.message);
  } finally {
    running = false;
    if (again) { again = false; setTimeout(syncNow, 200); }
  }
}
