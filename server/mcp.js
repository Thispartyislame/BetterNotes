// The Claude connector: a second, separate HTTP listener that Tailscale Funnel puts on the internet.
// It answers the MCP endpoint and the login for it, and nothing else. The app, sync, audiobooks and
// push stay on the main port, which the tunnel never touches. Off unless it is configured.
import http from 'node:http';
import {
  McpServer, OAuthError, OAuthErrorCode, bearerAuthChallengeResponse, createMcpHandler,
  getOAuthProtectedResourceMetadataUrl, verifyBearerToken,
} from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { PAGE_HEADERS, SCOPE, createAuth, loginPage, page } from './mcp-auth.js';
import { NoteError } from './notes.js';

const MAX_MCP_BODY = 1024 * 1024;
const MAX_FORM = 4096;
const MINUTE = 60_000;
const MIN_PASSWORD = 16;

/* ---------------- limits ---------------- */

/** At most `max` hits per key in each window. */
function limiter(max, windowMs) {
  const hits = new Map(); // key -> { n, until }
  const entry = (key) => {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.until <= now) {
      if (hits.size > 5000) for (const [k, v] of hits) if (v.until <= now) hits.delete(k);
      if (hits.size > 5000) hits.clear(); // flooded from everywhere; the overall limits still hold
      e = { n: 0, until: now + windowMs };
      hits.set(key, e);
    }
    return e;
  };
  return {
    /** Count one; returns the seconds to wait when over the limit, else 0. */
    hit(key) { const e = entry(key); e.n++; return e.n > max ? Math.ceil((e.until - Date.now()) / 1000) : 0; },
    /** Seconds to wait if already at the limit, without counting. */
    blocked(key) { const e = hits.get(key); return e && e.n >= max && e.until > Date.now() ? Math.ceil((e.until - Date.now()) / 1000) : 0; },
    reset(key) { hits.delete(key); },
  };
}

// Tailscale sets X-Forwarded-For itself, replacing what a client sent. One IPv6 customer has a whole /64.
function clientOf(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').at(-1).trim();
  return ip.includes(':') && !ip.includes('.') ? ip.split(':').slice(0, 4).join(':') : ip;
}

/* ---------------- http helpers ---------------- */

function send(res, status, body, headers = {}) {
  if (res.headersSent) return res.end();
  const isText = typeof body === 'string';
  res.writeHead(status, { 'content-type': isText ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(isText ? body : JSON.stringify(body));
}

async function sendResponse(res, response) {
  send(res, response.status, await response.text(), Object.fromEntries(response.headers));
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      if (body !== null) body += c;
      if (body?.length > MAX_FORM) { body = null; reject(Object.assign(new Error('Request too large'), { status: 413 })); }
    });
    req.on('end', () => { if (body !== null) resolve(new URLSearchParams(body)); });
    req.on('error', reject);
  });
}

/* ---------------- settings ---------------- */

/** Returns { url, password } or { off: reason }. The reason is null when nothing is set at all. */
export function readSettings({ MCP_PUBLIC_URL = '', MCP_PASSWORD = '' }) {
  if (!MCP_PUBLIC_URL.trim() && !MCP_PASSWORD) return { off: null };
  if (!MCP_PASSWORD) return { off: 'MCP_PASSWORD is not set' };
  if (MCP_PASSWORD.length < MIN_PASSWORD) return { off: `MCP_PASSWORD must have at least ${MIN_PASSWORD} characters` };
  let url;
  try { url = new URL(MCP_PUBLIC_URL.trim()); } catch { return { off: 'MCP_PUBLIC_URL is not set to an https:// address' }; }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname); // for tests
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return { off: 'MCP_PUBLIC_URL must start with https://' };
  if (!local && url.port) return { off: 'MCP_PUBLIC_URL must not have a port: Claude only connects to the standard one' };
  if (url.username || url.password || url.search || url.hash || !/^\/(mcp\/?)?$/.test(url.pathname)) return { off: 'MCP_PUBLIC_URL must be just the address, like https://betternotes-claude.example.ts.net' };
  return { url: url.origin, password: MCP_PASSWORD };
}

/* ---------------- server ---------------- */

/** tools: a list of { name, config, run }, see mcp-tools.js. Resolves with the listening http.Server. */
export async function startConnector({ url, password, port, tools, file, version, log }) {
  const { host } = new URL(url);
  const resource = `${url}/mcp`;
  const auth = await createAuth({ issuer: url, resource, password, file, log });
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(resource));

  const limits = {
    all: limiter(600, MINUTE), // everything from everyone together
    login: limiter(60, MINUTE), // login and token requests per address
    refused: limiter(30, MINUTE), // MCP requests without a good token, per address
    calls: limiter(120, MINUTE), // MCP requests by Claude
    writes: limiter(30, MINUTE), // notes created or added to
    wrong: limiter(5, 15 * MINUTE), // wrong passwords per address
    wrongAll: limiter(50, 60 * MINUTE), // wrong passwords in total
  };
  const tooMany = (res, seconds) => send(res, 429, { error: 'too_many_requests', error_description: `Too many requests. Try again in ${seconds} seconds.` }, { 'retry-after': String(seconds) });

  // The log says which tool ran and how it went, never what was in the call.
  async function call(tool, args) {
    const start = Date.now();
    const done = (result) => log(`Connector: ${tool.name} ${result} (${Date.now() - start} ms)`);
    const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });
    const wait = tool.config.annotations?.readOnlyHint ? 0 : limits.writes.hit('owner');
    if (wait) { done('refused: too many writes'); return fail(`Too many changes in a short time. Try again in ${wait} seconds.`); }
    try {
      const content = await tool.run(args);
      done('ok');
      return { content };
    } catch (err) {
      if (err instanceof NoteError) { done('refused'); return fail(err.message); }
      done(`failed: ${err.code || err.name}`);
      return fail(err.code === 'ENOSPC' ? 'The BetterNotes server has no free storage left, so nothing was saved.' : 'Something went wrong on the BetterNotes server. The server log has the time of this error.');
    }
  }

  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: 'BetterNotes', version });
    for (const tool of tools) server.registerTool(tool.name, tool.config, (args) => call(tool, args));
    return server;
  }, {
    maxRequestBodySize: MAX_MCP_BODY,
    maxSubscriptions: 4,
    onerror: (err) => log('Connector: request rejected:', err.name),
    logger: { debug() {}, info() {}, warn() {}, error() {}, log() {} },
  });
  const mcpNode = toNodeHandler(mcp);

  const verifier = {
    async verifyAccessToken(token) {
      const info = await auth.verify(token);
      if (!info) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The sign-in is not valid or has expired');
      return info;
    },
  };

  async function endpoint(req, res, client) {
    // Claude calls from its servers. A browser page has no business here.
    if (req.headers.origin && !['https://claude.ai', 'https://claude.com'].includes(req.headers.origin)) return send(res, 403, { error: 'forbidden' });
    const options = { verifier, requiredScopes: [SCOPE], resourceMetadataUrl, expectedResource: new URL(resource) };
    let info;
    try {
      info = await verifyBearerToken(req.headers.authorization, options);
    } catch (err) {
      // Counted only now: other people's Claude shares these addresses and must not lock out the owner's.
      const wait = limits.refused.hit(client);
      if (wait) return tooMany(res, wait);
      return sendResponse(res, bearerAuthChallengeResponse(err, options));
    }
    const wait = limits.calls.hit('owner');
    if (wait) return tooMany(res, wait);
    req.auth = info;
    return mcpNode(req, res);
  }

  const html = (res, status, body, headers) => send(res, status, body, { ...PAGE_HEADERS, ...headers });

  async function login(req, res, client) {
    if (!(await auth.pending(req, res))) return html(res, 400, page('This sign-in has expired', '<p>Go back to Claude and connect again.</p>'));
    if (req.method === 'GET') return html(res, 200, loginPage());
    if (req.headers.origin && req.headers.origin !== url) return send(res, 403, 'Forbidden');
    const form = await readForm(req);
    if (form.get('do') === 'cancel') return auth.cancel(req, res);
    const wait = Math.max(limits.wrong.blocked(client), limits.wrongAll.blocked('all'));
    if (wait) {
      return html(res, 429, loginPage(`Too many wrong passwords. Try again in ${Math.ceil(wait / 60)} min.`), { 'retry-after': String(wait) });
    }
    // Counted before the check, so parallel guesses can't slip past the limit.
    limits.wrong.hit(client);
    limits.wrongAll.hit('all');
    if (!(await auth.checkPassword(form.get('password') || ''))) {
      log('Connector: wrong password');
      return html(res, 403, loginPage('That password isn’t right.'));
    }
    limits.wrong.reset(client);
    log('Connector: signed in');
    return auth.approve(req, res);
  }

  const document = (req, res, body) => (req.method === 'GET' || req.method === 'HEAD'
    ? send(res, 200, req.method === 'HEAD' ? '' : body, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
    : send(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' }));
  const resourceMetadata = { resource, authorization_servers: [url], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: 'BetterNotes' };

  async function handle(req, res) {
    // Only under its own name: links and cookies are built from it.
    if (req.headers.host !== host) return send(res, 421, { error: 'wrong_host' });
    const client = clientOf(req);
    const busy = limits.all.hit('all');
    if (busy) return tooMany(res, busy);
    const { pathname } = new URL(req.url, url);

    if (pathname === '/mcp') return endpoint(req, res, client);
    if (pathname === '/.well-known/oauth-protected-resource' || pathname === '/.well-known/oauth-protected-resource/mcp') return document(req, res, resourceMetadata);
    if (pathname === '/.well-known/oauth-authorization-server') return document(req, res, auth.metadata);

    const get = req.method === 'GET';
    const post = req.method === 'POST';
    const isLogin = /^\/login\/[\w-]{1,64}$/.test(pathname) && (get || post);
    const isAuth = (get && /^\/authorize(\/[\w-]{1,64})?$/.test(pathname)) || (post && pathname === '/token');
    if (!isLogin && !isAuth) return send(res, 404, { error: 'not_found' });
    const wait = limits.login.hit(client);
    if (wait) return tooMany(res, wait);
    if (isLogin) return login(req, res, client);
    if (pathname === '/authorize') {
      // There is only one permission to ask for, so it doesn't matter whether or how it was named.
      const asked = new URL(req.url, url);
      asked.searchParams.set('scope', SCOPE);
      req.url = asked.pathname + asked.search;
    }
    return auth.callback(req, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      // Never the URL: it can hold a sign-in code.
      log('Connector: error', req.method, err.status || err.code || err.name);
      send(res, err.status || 500, { error: err.status ? err.message : 'server_error' });
    });
  });
  // Slow or idle connections must not pile up on the Pi.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.maxConnections = 100;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, () => { server.off('error', reject); resolve(); }); });
  server.on('error', (err) => log('Connector: server error', err.code));
  return server;
}
