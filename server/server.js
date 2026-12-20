// BetterNotes home server: serves the web app, syncs notes/workouts between your devices
// and sends Web Push timer alerts (which iPhone mirrors to Apple Watch).
// Designed for a Raspberry Pi; no database needed. Data lives in DATA_DIR as JSON files.
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream';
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
const STORES = new Set(['notes', 'notebooks', 'workouts', 'routines', 'exercises', 'progress']);
const BOOKS_DIR = path.resolve(process.env.AUDIOBOOKS_DIR || path.join(__dirname, 'audiobooks'));
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VERSION = '2.1.0';

const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------------- storage ---------------- */

const indexFile = path.join(DATA_DIR, 'index.json');
const pushFile = path.join(DATA_DIR, 'push.json');
const remindersFile = path.join(DATA_DIR, 'reminders.json');
let index = { serverId: '', seq: 0, items: {} };
let pushState = { vapid: null, subs: {} };
const library = createLibrary({ dir: BOOKS_DIR, cacheFile: path.join(DATA_DIR, 'books-cache.json'), log });

async function writeJSON(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data));
  await fs.rename(tmp, file);
}

async function readJSON(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

const recordPath = (store, id) => path.join(DATA_DIR, 'records', store, `${id}.json`);

async function init() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  for (const s of STORES) await fs.mkdir(path.join(DATA_DIR, 'records', s), { recursive: true });
  index = await readJSON(indexFile, index);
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
  index.items[key] = { store: c.store, id: c.id, rev: ++index.seq, updatedAt, deleted };
}

async function sync(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw Object.assign(new Error('Invalid sync request'), { status: 400 });
  return exclusive(async () => {
    const changes = Array.isArray(body.changes) ? body.changes : [];
    const stale = new Set(); // rejected as older: echo ours back even if the cursor is past it
    for (const c of changes) {
      const key = await applyChange(c);
      if (key) stale.add(key);
    }
    if (changes.length) await writeJSON(indexFile, index);
    let cursor = Number(body.cursor) || 0;
    if (cursor > index.seq) cursor = 0; // server data was reset
    const out = [];
    for (const [key, it] of Object.entries(index.items)) {
      if (it.rev <= cursor && !stale.has(key)) continue;
      if (it.deleted) out.push({ store: it.store, id: it.id, deleted: true, updatedAt: it.updatedAt });
      else {
        try {
          const record = JSON.parse(await fs.readFile(recordPath(it.store, it.id), 'utf8'));
          out.push({ store: it.store, id: it.id, deleted: false, updatedAt: it.updatedAt, record });
        } catch { /* file missing; skip */ }
      }
    }
    return { cursor: index.seq, changes: out };
  });
}

/* ---------------- push ---------------- */

const jobs = new Map(); // subId -> [timeouts]
// Only real subscriptions count: a plain `subs[id]` lookup would also match "__proto__" etc.
const hasSub = (subId) => typeof subId === 'string' && Object.hasOwn(pushState.subs, subId);

function cancelJobs(subId) {
  (jobs.get(subId) || []).forEach(clearTimeout);
  jobs.delete(subId);
}

const TIMER_PUSH = { TTL: 120, urgency: 'high', topic: 'bn-timer' };

async function sendPush(subId, payload, options = TIMER_PUSH) {
  if (!hasSub(subId)) return;
  const sub = pushState.subs[subId];
  try {
    await webpush.sendNotification(sub.subscription, JSON.stringify(payload), options);
  } catch (err) {
    log('Push failed', err.statusCode || '', err.body || err.message);
    if (err.statusCode === 404 || err.statusCode === 410) {
      delete pushState.subs[subId];
      cancelJobs(subId);
      await exclusive(() => writeJSON(pushFile, pushState));
    }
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
const MAX_TIMEOUT = 2 ** 31 - 1;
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
  await exclusive(() => writeJSON(remindersFile, sentReminders));
  for (const [id, p] of due) {
    if (now - p.at > REMINDER_GRACE) { log(`Reminder ${id} skipped (over 24 h overdue)`); continue; }
    const subs = Object.keys(pushState.subs);
    if (!subs.length) { log(`Reminder ${id} handled, no push subscriptions`); continue; }
    const payload = { title: 'Reminder', body: p.title || 'Untitled note', tag: `bn-reminder-${id}`, url: `./#note/${id}` };
    const options = { TTL: 21600, urgency: 'high', topic: reminderTopic(id) };
    await Promise.all(subs.map((subId) => sendPush(subId, payload, options)));
    log(`Reminder ${id} sent to ${subs.length} subscription(s)`);
  }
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => Object.assign(new Error('Request too large'), { status: 413 });
    if (Number(req.headers['content-length']) > MAX_BODY) { req.resume(); return reject(tooLarge()); }
    let size = 0;
    let chunks = [];
    req.on('data', (c) => {
      if (!chunks) return;
      size += c.length;
      // Stop buffering but don't destroy the socket, or the 413 never reaches the client.
      if (size > MAX_BODY) { chunks = null; reject(tooLarge()); }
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
  if (route === '/health') return send(res, 200, { app: 'betternotes', name: NAME, version: VERSION, serverId: index.serverId, auth: !!TOKEN, books: true });
  if (!authorized(req, route.startsWith('/books/') ? searchParams : null)) return send(res, 401, { error: 'unauthorized' });
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (route === '/books') return send(res, 200, await library.list(searchParams.has('refresh')));
    const m = /^\/books\/([a-f0-9]{16})\/(cover|\d{1,5})$/.exec(route);
    if (m) return m[2] === 'cover' ? library.cover(req, res, m[1], send) : library.stream(req, res, m[1], Number(m[2]), send);
  }
  if (req.method === 'GET' && route === '/push/key') return send(res, 200, { publicKey: pushState.vapid.publicKey });
  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });

  const body = await readBody(req);
  if (!body || typeof body !== 'object') return send(res, 400, { error: 'expected a JSON object' });
  switch (route) {
    case '/sync':
      return send(res, 200, await sync(body));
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
    default:
      return send(res, 404, { error: 'not found' });
  }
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
  library.ensure(true).catch((err) => log('Audiobook scan failed', err.message));
  loadReminders().catch((err) => log('Reminder scan failed', err.message));
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { log('Shutting down'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
