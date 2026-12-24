// BetterNotes home server: serves the web app, syncs notes/workouts between your devices
// and sends Web Push timer alerts (which iPhone mirrors to Apple Watch).
// Designed for a Raspberry Pi; no database needed. Data lives in DATA_DIR as JSON files.
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { pipeline, Readable } from 'node:stream';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import webpush from 'web-push';
import { createLibrary } from './books.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(__dirname, '..', 'public'));
const TOKEN = process.env.BN_TOKEN || '';
const NAME = process.env.BN_NAME || 'BetterNotes';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@betternotes.local';
const MAX_BODY = 200 * 1024 * 1024;
const MAX_BRIDGE_BODY = 2 * 1024 * 1024;
const STORES = new Set(['notes', 'notebooks', 'workouts', 'routines', 'exercises', 'progress']);
const BOOKS_DIR = path.resolve(process.env.AUDIOBOOKS_DIR || path.join(__dirname, 'audiobooks'));
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VERSION = '2.1.0';

const log = (...a) => console.log(new Date().toISOString(), ...a);

// Optional relay to the owner's dashboard app, see dashboard() below. Off unless both are set.
const DASHBOARD_TOKEN = (process.env.DASHBOARD_API_TOKEN || '').trim();
const DASHBOARD_BASE = dashboardBase((process.env.DASHBOARD_URL || '').trim());
const DASHBOARD_ON = !!(DASHBOARD_BASE && DASHBOARD_TOKEN);

/* ---------------- storage ---------------- */

const indexFile = path.join(DATA_DIR, 'index.json');
const pushFile = path.join(DATA_DIR, 'push.json');
const remindersFile = path.join(DATA_DIR, 'reminders.json');
let index = { serverId: '', seq: 0, items: {} };
let pushState = { vapid: null, subs: {} };
const library = createLibrary({ dir: BOOKS_DIR, cacheFile: path.join(DATA_DIR, 'books-cache.json'), log });

async function writeJSON(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // fsync before the rename: otherwise a power cut can leave an empty or missing file that a
    // device was already told is saved.
    const fh = await fs.open(tmp, 'w');
    try { await fh.writeFile(JSON.stringify(data)); await fh.sync(); } finally { await fh.close(); }
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {}); // disk full: don't leave half a file behind
    throw err;
  }
  // Make the rename itself durable. Records skip this: they only count once index.json, written after them, is.
  if (path.dirname(file) === DATA_DIR) {
    try { const d = await fs.open(DATA_DIR, 'r'); try { await d.sync(); } finally { await d.close(); } } catch { /* not supported here */ }
  }
}

async function readJSON(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

const recordPath = (store, id) => path.join(DATA_DIR, 'records', store, `${id}.json`);

async function init() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  for (const s of STORES) await fs.mkdir(path.join(DATA_DIR, 'records', s), { recursive: true });
  index = await readJSON(indexFile, index);
  savedSeq = index.seq;
  if (!index.serverId) {
    index.serverId = crypto.randomUUID();
    await writeJSON(indexFile, index);
  }
  pushState = await readJSON(pushFile, pushState);
  if (!pushState.vapid) {
    pushState.vapid = webpush.generateVAPIDKeys();
    await writeJSON(pushFile, pushState);
    log('Generated new VAPID keys for push notifications');
  }
  webpush.setVapidDetails(VAPID_SUBJECT, pushState.vapid.publicKey, pushState.vapid.privateKey);
  const ledger = await readJSON(remindersFile, {});
  sentReminders = ledger && typeof ledger === 'object' && !Array.isArray(ledger) ? ledger : {};
}

// Serialize all writes so sequence numbers stay consistent.
let queue = Promise.resolve();
const exclusive = (fn) => (queue = queue.then(fn, fn));

let savedSeq = 0; // index.seq as last written to index.json
// Revisions follow the clock, so numbers handed out before a restore or crash are never reused:
// a device whose cursor is from then would silently skip the changes that reuse them.
const nextSeq = () => (index.seq = Math.max(index.seq + 1, Date.now()));

async function applyChange(c) {
  if (!c || typeof c !== 'object' || !STORES.has(c.store) || !ID_RE.test(String(c.id))) return;
  const key = `${c.store}:${c.id}`;
  const cur = index.items[key];
  const updatedAt = Number(c.updatedAt) || 0;
  // Infinity would win every future conflict (and turns into null in index.json).
  if (!Number.isFinite(updatedAt)) return;
  const deleted = !!c.deleted;
  if (cur) {
    if (cur.updatedAt > updatedAt) return key; // stale; sync() sends the newer version back
    if (cur.updatedAt === updatedAt && cur.deleted && deleted) return; // same tombstone again
    if (cur.updatedAt === updatedAt && cur.deleted === deleted && !deleted) {
      // Same timestamp: only write if content actually differs.
      try {
        const existing = await fs.readFile(recordPath(c.store, c.id), 'utf8');
        if (existing === JSON.stringify(c.record)) return;
      } catch { /* missing file: rewrite */ }
    } else if (cur.updatedAt === updatedAt && cur.deleted && !deleted) return key; // tie: deletion wins, echo it
  }
  if (deleted) {
    await fs.rm(recordPath(c.store, c.id), { force: true });
    if (c.store === 'notes') trackReminder(c.id, null);
  } else {
    if (!c.record || typeof c.record !== 'object' || c.record.id !== c.id) return;
    await writeJSON(recordPath(c.store, c.id), c.record);
    if (c.store === 'notes') trackReminder(c.id, c.record);
  }
  index.items[key] = { store: c.store, id: c.id, rev: nextSeq(), updatedAt, deleted };
}

async function saveIndex() {
  if (index.seq === savedSeq) return;
  await writeJSON(indexFile, index);
  savedSeq = index.seq;
}

// Records for code on the server that reads or changes them itself (the Claude connector). Writes are
// changes like those a device syncs: same checks, same queue, and every device gets them.
const recordStore = {
  list: (store) => Object.values(index.items).filter((it) => it.store === store && !it.deleted).map(({ id, updatedAt }) => ({ id, updatedAt })),
  async read(store, id) {
    if (!Object.hasOwn(index.items, `${store}:${id}`) || index.items[`${store}:${id}`].deleted) return null;
    return readJSON(recordPath(store, id), null);
  },
  /** Read-modify-write: `fn` gets the record (or null) and returns the new one, with a later updatedAt. */
  write: (store, id, fn) => exclusive(async () => {
    const record = fn(await recordStore.read(store, id));
    await applyChange({ store, id, updatedAt: record.updatedAt, record });
    await saveIndex();
    return record;
  }),
};

async function sync(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('Invalid sync request'), { status: 400 });
  return exclusive(async () => {
    const changes = Array.isArray(body.changes) ? body.changes : [];
    let cursor = Number(body.cursor) || 0;
    // The device has seen more than we have: our data was rolled back (a backup was restored).
    // Send everything, and take a new serverId so devices upload the newer edits they still hold.
    const rolledBack = cursor > index.seq;
    if (rolledBack) {
      cursor = 0;
      index.serverId = crypto.randomUUID();
      nextSeq();
      log('A device is ahead of this server (restored backup?): asking devices to upload everything');
    }
    const stale = new Set(); // rejected as older: echo ours back even if the cursor is past it
    for (const c of changes) {
      const key = await applyChange(c);
      if (key) stale.add(key);
    }
    // Also when an earlier request failed halfway (disk full): never hand out a cursor that isn't on disk.
    await saveIndex();
    const items = Object.entries(index.items).filter(([key, it]) => it.rev > cursor || stale.has(key)).map(([, it]) => it);
    // 0 is lower than what the device sent, which makes it check our serverId again right away.
    return { since: cursor, cursor: rolledBack ? 0 : index.seq, items };
  });
}

// The /sync response as text, one record in memory at a time: a new device pulling everything
// (hundreds of MB after an Evernote import) would otherwise exhaust the Pi's memory. Runs outside
// exclusive(), so a slow device doesn't hold up the others; a record changed meanwhile has a
// higher rev and is sent again next time.
async function* syncResponse({ since, cursor, items }) {
  let buf = '{"changes":[';
  let sep = '';
  for (const it of items) {
    const change = { store: it.store, id: it.id, deleted: it.deleted, updatedAt: it.updatedAt };
    if (!it.deleted) {
      try {
        change.record = JSON.parse(await fs.readFile(recordPath(it.store, it.id), 'utf8'));
      } catch (err) {
        if (err.code === 'ENOENT') continue; // deleted since
        log('Could not read', it.store, it.id, err.code || 'damaged file');
        // A read error may pass: keep the device's cursor before this record so it's asked for again.
        if (err.code && it.rev > since) cursor = Math.min(cursor, it.rev - 1);
        continue;
      }
    }
    buf += sep + JSON.stringify(change);
    sep = ',';
    if (buf.length > 65536) { yield buf; buf = ''; }
  }
  yield `${buf}],"cursor":${cursor}}`;
}

/* ---------------- push ---------------- */

const jobs = new Map(); // subId -> [timeouts]
// Only real subscriptions count: a plain `subs[id]` lookup would also match "__proto__" etc.
const hasSub = (subId) => typeof subId === 'string' && Object.hasOwn(pushState.subs, subId);

function cancelJobs(subId) {
  (jobs.get(subId) || []).forEach(clearTimeout);
  jobs.delete(subId);
}

const PUSH_TIMEOUT = 15_000; // a push service that never answers must not hold up later reminders
const TIMER_PUSH = { TTL: 120, urgency: 'high', topic: 'bn-timer' };

// Returns true when sending failed in a way that may pass (no network, push service trouble).
async function sendPush(subId, payload, options = TIMER_PUSH) {
  if (!hasSub(subId)) return;
  const sub = pushState.subs[subId];
  try {
    await webpush.sendNotification(sub.subscription, JSON.stringify(payload), { timeout: PUSH_TIMEOUT, ...options });
  } catch (err) {
    log('Push failed', err.statusCode || '', err.body || err.message);
    if (err.statusCode === 404 || err.statusCode === 410) {
      delete pushState.subs[subId];
      cancelJobs(subId);
      // Not saved (disk full)? It's dropped again next time; an uncaught error here would stop the server.
      await exclusive(() => writeJSON(pushFile, pushState)).catch((e) => log('Could not save push.json', e.message));
    }
    return !err.statusCode || err.statusCode === 429 || err.statusCode >= 500;
  }
}

function schedule(subId, list) {
  cancelJobs(subId);
  const timers = list
    .slice(0, 100)
    .filter((j) => j && typeof j === 'object' && Number.isFinite(+j.delay) && +j.delay >= 0 && +j.delay < 6 * 3600 * 1000)
    .map((j) => setTimeout(() => sendPush(subId, { title: String(j.title || 'Timer').slice(0, 120), body: String(j.body || '').slice(0, 240), tag: 'bn-timer', url: './#timer' }), +j.delay));
  jobs.set(subId, timers);
}

/* ---------------- note reminders ---------------- */
// Notes may carry `reminder: { at: <epoch ms>, done?: boolean }`. The server pushes each
// (noteId, at) once to every subscription. `pending` holds only due-able reminders (small),
// kept current by applyChange(); one timer is armed for the earliest one.

const REMINDER_GRACE = 24 * 3600 * 1000; // send at most this late (e.g. after downtime)
const LEDGER_KEEP = 30 * 24 * 3600 * 1000;
// Look at the clock at least this often: a Pi has no clock battery, so after a power cut the time
// can jump forward by hours once the network is up, and a long timer would fire that much late.
const MAX_TIMEOUT = 60_000;
const REMINDER_RETRY = [15, 30, 60, 120, 300, 900, 1800, 3600, 7200].map((s) => s * 1000);
const pending = new Map(); // noteId -> { at, title }
let sentReminders = {}; // "<noteId>:<at>" -> sent/handled epoch ms (persisted in reminders.json)
let reminderTimer = null;
let reminderTimerAt = Infinity;
let remindersReady = false;

const ledgerKey = (id, at) => `${id}:${at}`;
const handled = (id, at) => Object.hasOwn(sentReminders, ledgerKey(id, at));

// A note in the trash (`trashed: true`, as public/js/app.js sets it) is treated like a deleted
// one: not pending. Restoring it re-runs this with `trashed: false`, so a still-unhandled
// reminder becomes pending again (and the 24 h grace / ledger rules apply as usual).
function trackReminder(id, record) {
  const r = record?.reminder;
  const at = r && typeof r === 'object' ? r.at : undefined;
  if (record?.trashed === true || typeof at !== 'number' || !Number.isFinite(at) || r.done === true || handled(id, at)) {
    if (pending.delete(id) && remindersReady) armReminders();
    return;
  }
  const title = typeof record.title === 'string' ? record.title.trim().slice(0, 120) : '';
  pending.set(id, { at, title });
  if (remindersReady) armReminders();
}

function armReminders() {
  let next = Infinity;
  for (const p of pending.values()) if (p.at < next) next = p.at;
  if (next === reminderTimerAt) return;
  clearTimeout(reminderTimer);
  reminderTimer = null;
  reminderTimerAt = next;
  if (next === Infinity) return;
  const delay = Math.min(Math.max(next - Date.now(), 0), MAX_TIMEOUT);
  reminderTimer = setTimeout(() => {
    reminderTimer = null;
    reminderTimerAt = Infinity;
    fireReminders().catch((err) => log('Reminder run failed', err.message)).finally(armReminders);
  }, delay);
}

// A short, URL-safe topic per note so a newer reminder replaces an undelivered older one
// for the same note, without touching the timer's 'bn-timer' topic.
const reminderTopic = (id) => 'r' + crypto.createHash('sha256').update(id).digest('base64url').slice(0, 22);

async function fireReminders() {
  const now = Date.now();
  const due = [];
  for (const [id, p] of pending) {
    if (p.at > now) continue;
    pending.delete(id);
    if (handled(id, p.at)) continue;
    sentReminders[ledgerKey(id, p.at)] = now;
    due.push([id, p]);
  }
  if (!due.length) return;
  for (const [k, t] of Object.entries(sentReminders)) {
    if (!(now - t < LEDGER_KEEP)) delete sentReminders[k];
  }
  // Record before sending: a crash mid-send loses one alert rather than repeating it.
  // If it can't be recorded (disk full), send anyway: a possible repeat beats a lost reminder.
  await exclusive(() => writeJSON(remindersFile, sentReminders)).catch((err) => log('Could not save reminders.json', err.message));
  for (const [id, p] of due) {
    if (now - p.at > REMINDER_GRACE) { log(`Reminder ${id} skipped (over 24 h overdue)`); continue; }
    const subs = Object.keys(pushState.subs);
    if (!subs.length) { log(`Reminder ${id} handled, no push subscriptions`); continue; }
    await deliverReminder(id, p, subs);
  }
}

// Subscriptions that couldn't be reached (e.g. just booted, network not up yet) are tried again later.
async function deliverReminder(id, p, subs, attempt = 0) {
  const payload = { title: 'Reminder', body: p.title || 'Untitled note', tag: `bn-reminder-${id}`, url: `./#note/${id}` };
  const options = { TTL: 21600, urgency: 'high', topic: reminderTopic(id) };
  const failed = [];
  await Promise.all(subs.map(async (subId) => { if (await sendPush(subId, payload, options)) failed.push(subId); }));
  log(`Reminder ${id} sent to ${subs.length - failed.length} of ${subs.length} subscription(s)`);
  if (!failed.length || attempt >= REMINDER_RETRY.length) return;
  setTimeout(async () => {
    try {
      // Skip it if the note was deleted, trashed, ticked off or rescheduled in the meantime.
      const note = JSON.parse(await fs.readFile(recordPath('notes', id), 'utf8'));
      if (note.trashed === true || note.reminder?.at !== p.at || note.reminder.done === true) return;
      await deliverReminder(id, p, failed, attempt + 1);
    } catch (err) { if (err.code !== 'ENOENT') log('Reminder retry failed', err.message); }
  }, REMINDER_RETRY[attempt]);
}

// Startup: build `pending` from the notes on disk. Runs inside exclusive() so a sync can't
// write a newer version between our read and the index update. Files without the
// "reminder" key are skipped before parsing.
async function loadReminders() {
  await exclusive(async () => {
    for (const it of Object.values(index.items)) {
      if (it.store !== 'notes' || it.deleted) continue;
      let text;
      try { text = await fs.readFile(recordPath('notes', it.id), 'utf8'); } catch { continue; }
      if (!text.includes('"reminder"')) continue;
      try { trackReminder(it.id, JSON.parse(text)); } catch { /* corrupt file; ignore */ }
    }
  });
  remindersReady = true;
  log(`Reminders: ${pending.size} pending`);
  armReminders();
}

/* ---------------- dashboard ---------------- */
// Relays "send this note to the dashboard" so the dashboard's token never reaches a browser.

const DASHBOARD_TIMEOUT = 10_000;

function dashboardBase(value) {
  let url;
  try { url = new URL(value); } catch { return ''; }
  // fetch() refuses URLs with a user name or password in them.
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
  return url.origin + url.pathname.replace(/\/+$/, '');
}

// Returns [status, JSON body] for the app. Never throws, and never logs error messages: they can contain the token.
async function dashboard(method, endpoint, body) {
  if (!DASHBOARD_ON) return [503, { error: 'The dashboard is not set up on this server.' }];
  const fail = (why, error) => { log('Dashboard', method, endpoint, 'failed:', why); return [502, { error }]; };
  let status, text;
  try {
    const r = await fetch(`${DASHBOARD_BASE}/api/v1${endpoint}`, {
      method,
      headers: { authorization: `Bearer ${DASHBOARD_TOKEN}`, accept: 'application/json', ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
      redirect: 'manual', // following one could hand the token to another host
      signal: AbortSignal.timeout(DASHBOARD_TIMEOUT), // covers reading the answer too
    });
    status = r.status;
    text = await r.text();
  } catch (err) {
    if (err.name === 'TimeoutError') return fail('timeout', 'The dashboard took too long to answer.');
    return fail(err.cause?.code || err.name, 'Could not reach the dashboard. Is it running?');
  }
  if (status >= 300 && status < 400) return fail(`redirect ${status}`, 'The dashboard sent a redirect. Check DASHBOARD_URL on the server.');
  // As a 401 the app would take it for its own sign-in failing.
  if (status === 401) return fail(status, 'The dashboard did not accept the token. Check DASHBOARD_API_TOKEN on the server.');
  let data;
  try { data = JSON.parse(text); } catch { /* handled below */ }
  if (!data || typeof data !== 'object') return fail(`${status}, not JSON`, 'The dashboard gave an unexpected answer. Check DASHBOARD_URL on the server.');
  if (status >= 400) {
    log('Dashboard', method, endpoint, 'answered', status);
    if (typeof data?.error !== 'string') data = { error: `The dashboard answered with an error (${status}).` };
  }
  return [status, data];
}

/* ---------------- http ---------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json' : 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(data);
}

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => Object.assign(new Error('Request too large'), { status: 413 });
    if (Number(req.headers['content-length']) > max) { req.resume(); return reject(tooLarge()); }
    let size = 0;
    let chunks = [];
    req.on('data', (c) => {
      if (!chunks) return;
      size += c.length;
      // Stop buffering but don't destroy the socket, or the 413 never reaches the client.
      if (size > max) { chunks = null; reject(tooLarge()); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks) return;
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function authorized(req, query) {
  if (!TOKEN) return true;
  // Audio and image elements can't send headers, so book files also accept ?t=<token>.
  const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || query?.get('t') || '';
  // Hash both sides so the comparison is constant-time and doesn't leak the token length.
  const h = (s) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(got), h(TOKEN));
}

async function serveStatic(req, res, pathname, decoded = false) {
  let rel = pathname;
  if (!decoded) {
    try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, 'Bad request'); }
  }
  if (rel.includes('\0')) return send(res, 400, 'Bad request');
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  let stat;
  try { stat = await fs.stat(file); } catch { return send(res, 404, 'Not found'); }
  if (stat.isDirectory()) return serveStatic(req, res, `${rel}/`, true);
  const etag = `"${stat.size.toString(36)}-${stat.mtimeMs.toString(36)}"`;
  const headers = {
    'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    'cache-control': 'no-cache',
    etag,
    'x-content-type-options': 'nosniff',
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  res.writeHead(200, { ...headers, 'content-length': stat.size });
  if (req.method === 'HEAD') return res.end();
  // pipeline() closes the file if the client goes away and turns read errors into a closed response.
  pipeline(createReadStream(file), res, (err) => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log('Static stream error', err.message);
  });
}

async function handle(req, res) {
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  const apiIdx = pathname.indexOf('/api/');
  if (apiIdx === -1) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, pathname);
  }
  const route = pathname.slice(apiIdx + 4); // e.g. "/sync"
  if (route === '/health') return send(res, 200, { app: 'betternotes', name: NAME, version: VERSION, serverId: index.serverId, auth: !!TOKEN, books: true, dashboard: DASHBOARD_ON });
  if (!authorized(req, route.startsWith('/books/') ? searchParams : null)) return send(res, 401, { error: 'unauthorized' });
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (route === '/books') return send(res, 200, await library.list(searchParams.has('refresh')));
    const m = /^\/books\/([a-f0-9]{16})\/(cover|\d{1,5})$/.exec(route);
    if (m) return m[2] === 'cover' ? library.cover(req, res, m[1], send) : library.stream(req, res, m[1], Number(m[2]), send);
  }
  if (req.method === 'GET' && route === '/push/key') return send(res, 200, { publicKey: pushState.vapid.publicKey });
  if (req.method === 'GET' && route === '/bridge/dashboard/groups') return send(res, ...await dashboard('GET', '/groups'));
  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });

  const body = await readBody(req, route === '/bridge/dashboard' ? MAX_BRIDGE_BODY : MAX_BODY);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'expected a JSON object' });
  switch (route) {
    case '/sync': {
      const result = await sync(body);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return pipeline(Readable.from(syncResponse(result), { highWaterMark: 1 }), res, (err) => {
        if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log('Sync response error', err.message);
      });
    }
    case '/push/subscribe': {
      const s = body.subscription;
      const str = (v) => typeof v === 'string' && v.length > 0 && v.length <= 2048;
      // Push services are always https; refusing anything else stops the server being used to POST to LAN hosts.
      if (!str(s?.endpoint) || !/^https:\/\//i.test(s.endpoint) || !str(s?.keys?.p256dh) || !str(s?.keys?.auth)) return send(res, 400, { error: 'bad subscription' });
      const sub = { endpoint: s.endpoint, expirationTime: Number.isFinite(s.expirationTime) ? s.expirationTime : null, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } };
      const id = crypto.createHash('sha256').update(sub.endpoint).digest('hex').slice(0, 32);
      pushState.subs[id] = { subscription: sub, label: String(body.label || '').slice(0, 120), createdAt: Date.now() };
      await exclusive(() => writeJSON(pushFile, pushState));
      return send(res, 200, { id });
    }
    case '/push/unsubscribe':
      cancelJobs(body.subId);
      if (hasSub(body.subId)) {
        delete pushState.subs[body.subId];
        await exclusive(() => writeJSON(pushFile, pushState));
      }
      return send(res, 200, { ok: true });
    case '/push/schedule':
      if (!hasSub(body.subId)) return send(res, 404, { error: 'unknown subscription' });
      schedule(body.subId, Array.isArray(body.jobs) ? body.jobs : []);
      return send(res, 200, { ok: true });
    case '/push/cancel':
      cancelJobs(body.subId);
      return send(res, 200, { ok: true });
    case '/bridge/dashboard':
      if (Array.isArray(body)) return send(res, 400, { error: 'expected a JSON object' });
      return send(res, ...await dashboard('POST', '/projects', body));
    default:
      return send(res, 404, { error: 'not found' });
  }
}

/* ---------------- Claude connector ---------------- */
// Optional, on its own port (see mcp.js). Loaded only when it's set up, and if it can't start the app runs without it.

async function startClaudeConnector() {
  const { readSettings, startConnector } = await import('./mcp.js');
  const settings = readSettings(process.env);
  if (settings.off !== undefined) return log(`Claude connector: off${settings.off ? `. ${settings.off}` : ''}`);
  const [{ createNotes }, { noteTools }] = await Promise.all([import('./notes.js'), import('./mcp-tools.js')]);
  const tokensFile = path.join(DATA_DIR, 'mcp-tokens.json');
  const notes = createNotes({ store: recordStore, appUrl: (process.env.MCP_APP_URL || '').trim().replace(/\/+$/, '') });
  const connector = await startConnector({
    ...settings,
    port: Number(process.env.MCP_PORT) || 8090,
    tools: [...noteTools(notes)],
    file: { read: () => readJSON(tokensFile, null), write: (data) => writeJSON(tokensFile, data) },
    version: VERSION,
    log,
  });
  log(`Claude connector: on, ${settings.url}/mcp on :${connector.address().port}`);
}

await init();
const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    // Log the path only: book URLs carry the token in ?t=.
    log('Error', req.method, (req.url || '').split('?')[0], err.message);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'server error' }, err.status === 413 ? { connection: 'close' } : {});
  });
});
server.listen(PORT, () => {
  log(`BetterNotes ${VERSION} listening on :${PORT}`);
  log(`Data: ${DATA_DIR}  Public: ${PUBLIC_DIR}  Auth: ${TOKEN ? 'token required' : 'open (LAN/Tailscale only!)'}`);
  if (!existsSync(path.join(PUBLIC_DIR, 'index.html'))) log('WARNING: index.html not found in PUBLIC_DIR');
  log(`Audiobooks folder: ${BOOKS_DIR}${existsSync(BOOKS_DIR) ? '' : ' (not found: mount your audiobooks there)'}`);
  log(`Dashboard relay: ${DASHBOARD_ON ? 'on' : 'off'}`);
  if (process.env.DASHBOARD_URL && !DASHBOARD_BASE) log('WARNING: DASHBOARD_URL is not a valid http(s) address, e.g. http://host.docker.internal:8081');
  else if (!DASHBOARD_BASE !== !DASHBOARD_TOKEN) log(`WARNING: ${DASHBOARD_BASE ? 'DASHBOARD_API_TOKEN' : 'DASHBOARD_URL'} is not set, so the dashboard relay is off`);
  library.ensure(true).catch((err) => log('Audiobook scan failed', err.message));
  loadReminders().catch((err) => log('Reminder scan failed', err.message));
  if (process.env.MCP_PUBLIC_URL || process.env.MCP_PASSWORD) startClaudeConnector().catch((err) => log('Claude connector: could not start', err.message));
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { log('Shutting down'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
