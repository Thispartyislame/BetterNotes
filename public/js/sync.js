// Two-way sync with the home server. Local-first: everything works offline and changes are
// pushed/pulled whenever the server is reachable. Conflicts resolve by last edit wins.
import { db, noteBase } from './db.js';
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
let resetAt = 0; // when a reset server was last noticed in the middle of a sync
let debounce;
let onRemote = () => {};
let conflictCopy = null; // (their version of a note) => a separate note that keeps it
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

export function initSync({ onRemoteChange, onConflict }) {
  onRemote = onRemoteChange;
  conflictCopy = onConflict;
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
    let health = await serverHealth(force);
    if (!health) {
      // serverHealth() retries a failed check by itself, with backoff.
      if (!knownServer()) return setStatus('local', 'No home server. Notes are stored in this browser only.');
      // Away from home or the Pi is off: normal, not an error. A server that answers wrongly is one.
      return healthError() === 'network'
        ? setStatus('unreachable', 'Home server not reachable.')
        : setStatus('error', 'The home server didn’t answer properly.');
    }
    setStatus('syncing');

    // A new or reset server: upload everything we have. Not on a cached answer: another tab may
    // have noticed the reset already, and this answer be the one from before it.
    if (!force && ls.get(SERVER_ID) !== health.serverId) health = (await serverHealth(true)) || health;
    if (ls.get(SERVER_ID) !== health.serverId) await adoptServer(health.serverId);

    // Push the outbox in batches so the Pi never has to buffer and parse one huge request
    // (an Evernote import with inline images can be hundreds of MB). Each batch is a normal
    // sync round trip: its entries leave the outbox only once the server has accepted it, the
    // server's changes are applied and the cursor moves forward. The first failure stops the
    // loop; whatever was not sent stays queued for the next attempt.
    const ENVELOPE = 64; // {"cursor":…,"changes":[…]} around the changes
    let batch = [];
    let entries = [];
    let size = ENVELOPE;
    let changed = false;
    const flush = async () => {
      if (entries.length) await db.markSent(entries);
      const sent = Number(ls.get(CURSOR)) || 0;
      const res = await api('api/sync', { cursor: sent, changes: batch });
      // The server's history is shorter than what we've seen: its data was rolled back (a backup
      // was restored), and what it sends are old versions. Leave the outbox and our data alone,
      // and start over from zero with everything queued. Only if its id is new, though: the same
      // server answering a lower cursor again and again must not get everything again each time.
      // (A server may also report its id with each sync.)
      let id = res.serverId;
      if (!id && res.cursor < sent) {
        id = (await serverHealth(true))?.serverId;
        if (!id) throw healthError() === 'network' ? new TypeError('Home server not reachable') : new Error('The home server didn’t answer properly.');
      }
      if (id && id !== ls.get(SERVER_ID)) {
        await adoptServer(id);
        throw Object.assign(new Error('The home server was reset.'), { reset: true });
      }
      await db.clearOutbox(entries);
      if (await applyChanges(res.changes, entries)) changed = true;
      ls.set(CURSOR, String(res.cursor));
      batch = [];
      entries = [];
      size = ENVELOPE;
    };
    try {
      // Changes waiting here: get the server's first, so ours are merged with what other devices
      // changed since our last sync instead of replacing it.
      if ((await db.outbox()).length) await flush();
      const outbox = await db.outbox();
      for (const o of outbox) {
        const rec = o.deleted ? null : await db.get(o.store, o.id);
        const change = rec
          ? { store: o.store, id: o.id, deleted: false, updatedAt: rec.updatedAt || 0, record: rec }
          : { store: o.store, id: o.id, deleted: true, updatedAt: o.at || Date.now() };
        const bytes = jsonBytes(change) + 1; // + the comma between array items
        // A record bigger than the limit on its own still goes, alone in its own request.
        if (batch.length && (size + bytes > BATCH_BYTES || batch.length >= BATCH_COUNT)) await flush();
        batch.push(change);
        entries.push(rec ? { ...o, sent: change.updatedAt } : o);
        size += bytes;
      }
      // Nothing queued (or a final partial batch): this request also pulls the server's changes.
      if (batch.length || !outbox.length) await flush();
    } finally {
      if (changed) onRemote();
    }
    setStatus('synced', 'All changes synced with your home server.');
  } catch (err) {
    if (err.reset) {
      // Everything is queued again and the next run uploads it: right away, or at the next
      // regular sync if the server keeps coming back with another id.
      if (Date.now() - resetAt > 60000) again = true;
      else setStatus('error', err.message);
      resetAt = Date.now();
      return;
    }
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

/**
 * Take in a batch of server changes. `pushed`: the entries sent in the same request. The server
 * accepted those it sends back unchanged; a different version means it already had a newer one.
 * Returns true if local data changed.
 */
function applyChanges(changes, pushed) {
  const sentNow = new Map(pushed.map((e) => [e.key, e]));
  return db.applyRemote(changes, (c, local, queued) => {
    const ours = queued || sentNow.get(`${c.store}:${c.id}`);
    // Our own version coming back; anything typed since builds on it.
    if (ours && !c.deleted && ours.sent && ours.sent === c.updatedAt) return queued && c.store === 'notes' ? { base: c.record } : null;
    if (c.deleted && ours?.restored && local) return { save: [{ ...local, updatedAt: Math.max(Date.now(), c.updatedAt + 1) }] };
    if (c.store === 'notes' && !c.deleted && local && ours?.base && !ours.deleted) {
      // Older than the version ours builds on: not a change by another device but a server that was
      // rolled back to a backup. Ours stays; the next run checks whether it has a new id.
      if (c.updatedAt < ours.base.at) recheck = true;
      else return mergeNote(ours.base, local, c.record);
    }
    if (queued) return null; // changed locally again or not sent yet; ours goes next
    if (c.deleted) {
      if (!local) return null;
      return (local.updatedAt || 0) > c.updatedAt ? { save: [local] } : { apply: true };
    }
    if (!local || (local.updatedAt || 0) < (c.updatedAt || 0)) return { apply: true };
    // Two devices saved different versions in the same millisecond: the server's counts.
    return local.updatedAt === c.updatedAt && JSON.stringify(local) !== JSON.stringify(c.record) ? { apply: true } : null;
  });
}

/**
 * A note changed here (not sent yet) and on another device since `base`: field by field, whichever
 * side changed a field wins. Changed on both sides, the newer one wins, except the title and the
 * text: ours stays and theirs is kept as a separate note.
 */
function mergeNote(base, local, remote) {
  const { at: _l, ...l } = noteBase(local);
  const { at: _r, ...r } = noteBase(remote);
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const out = { ...local, updatedAt: Math.max(local.updatedAt || 0, (remote.updatedAt || 0) + 1) };
  const theirsNewer = (remote.updatedAt || 0) > (local.updatedAt || 0);
  let conflict = false;
  for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
    if (same(r[k], l[k]) || same(r[k], base[k])) continue;
    if (!same(l[k], base[k])) {
      if (k === 'title' || k === 'content') { conflict = true; continue; }
      if (!theirsNewer) continue;
    }
    out[k] = remote[k];
    if (k === 'content') out.text = remote.text;
  }
  const copy = conflict && conflictCopy?.(remote);
  return { save: copy ? [out, copy] : [out], base: remote };
}
