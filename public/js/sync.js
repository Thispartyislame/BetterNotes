// Two-way sync with the home server. Local-first: everything works offline and changes are
// pushed/pulled whenever the server is reachable. Conflicts resolve by last edit wins.
import { db } from './db.js';
import { api, serverHealth, healthError } from './api.js';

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
let recheck = false; // check the server's health again (not the cached answer) on the next run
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
  // Back online or back in the foreground: the server may have been reset or become reachable,
  // so ask it again instead of trusting the cached answer. In between, serverHealth() itself
  // re-checks every few minutes (sooner, with backoff, after a failure).
  window.addEventListener('online', () => syncNow({ recheck: true }));
  window.addEventListener('offline', () => syncNow());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow({ recheck: true }); });
  setInterval(syncNow, 30000);
  syncNow();
}

/** A server answered before on this device, so a failed check means "unreachable", not "no server". */
const knownServer = () => !!ls.get(SERVER_ID);

export async function syncNow(opts) {
  if (opts?.recheck) recheck = true;
  if (running) { again = true; return; }
  running = true;
  try {
    if (!navigator.onLine) return setStatus('offline', 'Offline. Changes will sync when you reconnect.');
    const force = recheck;
    recheck = false;
    const health = await serverHealth(force);
    if (!health) {
      // serverHealth() retries a failed check by itself, with backoff.
      if (!knownServer()) return setStatus('local', 'No home server. Notes are stored in this browser only.');
      // Away from home or the Pi is off: normal, not an error. A server that answers wrongly is one.
      return healthError() === 'network'
        ? setStatus('unreachable', 'Home server not reachable.')
        : setStatus('error', 'The home server didn’t answer properly.');
    }
    setStatus('syncing');

    // A new or reset server: upload everything we have.
    if (ls.get(SERVER_ID) !== health.serverId) await adoptServer(health.serverId);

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
      const sent = Number(ls.get(CURSOR)) || 0;
      const res = await api('api/sync', { cursor: sent, changes: batch });
      // The server's history is shorter than what we've seen: its data was reset. Ask its
      // health again right after this run; a new serverId re-uploads everything.
      if (res.cursor < sent) { recheck = true; again = true; }
      // Optional: a server that reports its id with each sync lets a reset be noticed at once.
      // Its answer is for a cursor it never gave us, so start over from zero.
      if (res.serverId && res.serverId !== ls.get(SERVER_ID)) {
        await adoptServer(res.serverId);
        throw Object.assign(new Error('The home server was reset.'), { reset: true });
      }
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
    if (err.reset) { again = true; return; } // everything is queued again; the next run uploads it
    console.warn('Sync failed', err);
    if (err.code !== 401) recheck = true; // maybe a different or reset server: ask it again next time
    // fetch() rejects with a TypeError when the connection drops: unreachable, not a server error.
    const lost = err instanceof TypeError;
    setStatus(err.code === 401 ? 'auth' : lost ? 'unreachable' : 'error', lost ? 'Home server not reachable.' : err.message);
  } finally {
    running = false;
    if (again) { again = false; setTimeout(syncNow, 200); }
  }
}

/** First contact with this server (or it was reset): upload everything we have. */
async function adoptServer(id) {
  await db.queueAll();
  ls.set(CURSOR, '0');
  ls.set(SERVER_ID, id);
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
