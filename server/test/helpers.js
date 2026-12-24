// Starts the real server on free ports with an empty data folder, and signs in the way Claude does.
import { after } from 'node:test';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
export const PASSWORD = 'correct horse battery';
export const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

// A failed test must not leave its server running.
const running = new Set();
after(() => { for (const c of running) c.kill('SIGKILL'); });

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

export async function startServer({ dir, env = {}, connector = true } = {}) {
  dir ||= await fs.mkdtemp(path.join(os.tmpdir(), 'bn-test-'));
  const port = await freePort();
  const mcpPort = await freePort();
  const url = `http://127.0.0.1:${mcpPort}`;
  const child = spawn(process.execPath, [SERVER], {
    env: {
      PATH: process.env.PATH, DATA_DIR: dir, PORT: port, MCP_PORT: mcpPort, AUDIOBOOKS_DIR: path.join(dir, 'none'), BN_TOKEN: 'app-token',
      ...(connector && { MCP_PUBLIC_URL: url, MCP_PASSWORD: PASSWORD, MCP_APP_URL: 'https://pi.example.ts.net/' }),
      ...env,
    },
  });
  running.add(child);
  child.on('exit', () => running.delete(child));
  let log = '';
  const ready = new Promise((resolve, reject) => {
    const on = (d) => { log += d; if (/Claude connector: /.test(log) || (!connector && !Object.keys(env).length && /Reminders: /.test(log))) resolve(); };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.on('exit', () => reject(new Error(`server stopped:\n${log}`)));
  });
  await ready;
  return {
    dir, port, mcpPort, url,
    log: () => log,
    stop: (signal = 'SIGTERM') => new Promise((resolve) => { child.on('exit', resolve); child.kill(signal); }),
    async sync(changes = [], cursor = 0) {
      const r = await fetch(`http://127.0.0.1:${port}/api/sync`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer app-token' }, body: JSON.stringify({ cursor, changes }) });
      return r.json();
    },
  };
}

/** A request as Tailscale Funnel would pass it on: public https address, `ip` as the visitor. */
export function request(server, method, target, { headers = {}, body, ip = '203.0.113.9', host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      port: server.mcpPort, host: '127.0.0.1', method, path: target,
      headers: { host: host || `127.0.0.1:${server.mcpPort}`, 'x-forwarded-for': ip, 'x-forwarded-proto': 'https', ...headers },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export const form = (fields) => ({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });

/** A browser with cookies, up to the password page. */
export async function openLogin(server, { ip, params = {} } = {}) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code', client_id: 'betternotes-claude', redirect_uri: CALLBACK, state: 'xyz', scope: 'notes',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    resource: `${server.url}/mcp`, ...params,
  });
  for (const [k, v] of [...query]) if (v === '') query.delete(k);
  const jar = new Map();
  const browse = async (method, target, opts = {}) => {
    const r = await request(server, method, target, { ip, ...opts, headers: { ...opts.headers, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
    for (const c of r.headers['set-cookie'] || []) { const [, k, v] = /^([^=]+)=([^;]*)/.exec(c); if (v) jar.set(k, v); else jar.delete(k); }
    return r;
  };
  const start = await browse('GET', `/authorize?${query}`);
  return { verifier, browse, start, loginPath: start.headers.location };
}

const pathOf = (location) => { const u = new URL(location, 'http://x'); return u.pathname + u.search; };

/** Send the password; returns the address Claude is sent back to. */
export async function submit(login, password) {
  const r = await login.browse('POST', login.loginPath, form({ password, do: 'allow' }));
  if (r.status !== 303) return { refused: r };
  const back = await login.browse('GET', pathOf(r.headers.location));
  return { location: new URL(back.headers.location), browse: login.browse };
}

export const token = (server, fields) => request(server, 'POST', '/token', form({ client_id: 'betternotes-claude', ...fields }));

export async function signIn(server) {
  const login = await openLogin(server);
  const { location } = await submit(login, PASSWORD);
  const r = await token(server, { grant_type: 'authorization_code', code: location.searchParams.get('code'), redirect_uri: CALLBACK, code_verifier: login.verifier });
  if (r.status !== 200) throw new Error(`no token: ${r.status} ${r.text}`);
  return r.json();
}

/** One MCP request, as a 2025-era client sends it. */
export async function rpc(server, accessToken, method, params = {}, opts = {}) {
  const r = await request(server, 'POST', '/mcp', {
    ...opts,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...(accessToken && { authorization: `Bearer ${accessToken}` }), ...opts.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = /^data: (.*)$/m.exec(r.text);
  return { status: r.status, headers: r.headers, message: r.text ? JSON.parse(data ? data[1] : r.text) : null };
}

/** Call a tool; returns { error } or { data, text } (its first answer parsed, its second as is). */
export async function callTool(server, accessToken, name, args) {
  const { message } = await rpc(server, accessToken, 'tools/call', { name, arguments: args });
  if (message.error) return { error: message.error.message };
  const [first, second] = message.result.content;
  if (message.result.isError) return { error: first.text };
  return { data: JSON.parse(first.text), text: second?.text };
}
