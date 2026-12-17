// BetterNotes home server: serves the web app, syncs notes/workouts between your devices
// and sends Web Push timer alerts (which iPhone mirrors to Apple Watch).
// Designed for a Raspberry Pi; no database needed. Data lives in DATA_DIR as JSON files.
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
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
}

// Serialize all writes so sequence numbers stay consistent.
let queue = Promise.resolve();
const exclusive = (fn) => (queue = queue.then(fn, fn));

async function applyChange(c) {
  if (!STORES.has(c.store) || !ID_RE.test(String(c.id))) return;
  const key = `${c.store}:${c.id}`;
  const cur = index.items[key];
  const updatedAt = Number(c.updatedAt) || 0;
  const deleted = !!c.deleted;
  if (cur) {
    if (cur.updatedAt > updatedAt) return; // stale; the client will receive the newer version
    if (cur.updatedAt === updatedAt && cur.deleted === deleted && !deleted) {
      // Same timestamp: only write if content actually differs.
      try {
        const existing = await fs.readFile(recordPath(c.store, c.id), 'utf8');
        if (existing === JSON.stringify(c.record)) return;
      } catch { /* missing file: rewrite */ }
    } else if (cur.updatedAt === updatedAt && cur.deleted && !deleted) return; // tie: deletion wins
  }
  if (deleted) {
    await fs.rm(recordPath(c.store, c.id), { force: true });
  } else {
    if (!c.record || typeof c.record !== 'object' || c.record.id !== c.id) return;
    await writeJSON(recordPath(c.store, c.id), c.record);
  }
  index.items[key] = { store: c.store, id: c.id, rev: ++index.seq, updatedAt, deleted };
}

async function sync(body) {
  return exclusive(async () => {
    const changes = Array.isArray(body.changes) ? body.changes : [];
    for (const c of changes) await applyChange(c);
    if (changes.length) await writeJSON(indexFile, index);
    let cursor = Number(body.cursor) || 0;
    if (cursor > index.seq) cursor = 0; // server data was reset
    const out = [];
    for (const it of Object.values(index.items)) {
      if (it.rev <= cursor) continue;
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

function cancelJobs(subId) {
  (jobs.get(subId) || []).forEach(clearTimeout);
  jobs.delete(subId);
}

async function sendPush(subId, payload) {
  const sub = pushState.subs[subId];
  if (!sub) return;
  try {
    await webpush.sendNotification(sub.subscription, JSON.stringify(payload), { TTL: 120, urgency: 'high', topic: 'bn-timer' });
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
    .filter((j) => Number.isFinite(+j.delay) && +j.delay >= 0 && +j.delay < 6 * 3600 * 1000)
    .map((j) => setTimeout(() => sendPush(subId, { title: String(j.title || 'Timer').slice(0, 120), body: String(j.body || '').slice(0, 240), tag: 'bn-timer', url: './#timer' }), +j.delay));
  jobs.set(subId, timers);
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
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function authorized(req, query) {
  if (!TOKEN) return true;
  // Audio and image elements can't send headers, so book files also accept ?t=<token>.
  const got = Buffer.from((req.headers.authorization || '').replace(/^Bearer\s+/i, '') || query?.get('t') || '');
  const want = Buffer.from(TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  let stat;
  try { stat = await fs.stat(file); } catch { return send(res, 404, 'Not found'); }
  if (stat.isDirectory()) return serveStatic(req, res, `${rel}/`);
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
  createReadStream(file).pipe(res);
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
  switch (route) {
    case '/sync':
      return send(res, 200, await sync(body));
    case '/push/subscribe': {
      const sub = body.subscription;
      if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return send(res, 400, { error: 'bad subscription' });
      const id = crypto.createHash('sha256').update(sub.endpoint).digest('hex').slice(0, 32);
      pushState.subs[id] = { subscription: sub, label: String(body.label || '').slice(0, 120), createdAt: Date.now() };
      await exclusive(() => writeJSON(pushFile, pushState));
      return send(res, 200, { id });
    }
    case '/push/unsubscribe':
      cancelJobs(body.subId);
      delete pushState.subs[body.subId];
      await exclusive(() => writeJSON(pushFile, pushState));
      return send(res, 200, { ok: true });
    case '/push/schedule':
      if (!pushState.subs[body.subId]) return send(res, 404, { error: 'unknown subscription' });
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
    log('Error', req.method, req.url, err.message);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'server error' });
  });
});
server.listen(PORT, () => {
  log(`BetterNotes ${VERSION} listening on :${PORT}`);
  log(`Data: ${DATA_DIR}  Public: ${PUBLIC_DIR}  Auth: ${TOKEN ? 'token required' : 'open (LAN/Tailscale only!)'}`);
  if (!existsSync(path.join(PUBLIC_DIR, 'index.html'))) log('WARNING: index.html not found in PUBLIC_DIR');
  log(`Audiobooks folder: ${BOOKS_DIR}${existsSync(BOOKS_DIR) ? '' : ' (not found: mount your audiobooks there)'}`);
  library.ensure(true).catch((err) => log('Audiobook scan failed', err.message));
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { log('Shutting down'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
