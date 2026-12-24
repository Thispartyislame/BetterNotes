import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { CALLBACK, PASSWORD, callTool, form, openLogin, request, rpc, signIn, startServer, submit, token } from './helpers.js';

describe('tools', () => {
  let s; let access;
  const call = (name, args) => callTool(s, access, name, args);
  before(async () => { s = await startServer(); access = (await signIn(s)).access_token; });
  after(() => s.stop());

  test('lists exactly the five tools, none of which deletes or overwrites', async () => {
    const { message } = await rpc(s, access, 'tools/list');
    assert.deepEqual(message.result.tools.map((t) => t.name).sort(), ['append_to_note', 'create_note', 'get_note', 'list_recent_notes', 'search_notes']);
    for (const t of message.result.tools) assert.ok(t.annotations.readOnlyHint || t.annotations.destructiveHint === false);
  });

  test('create_note saves a note that devices receive through sync', async () => {
    const { data } = await call('create_note', { title: 'Groceries', body: '- [ ] milk\n- [x] bread', tags: ['#home', 'Home', 'shop'] });
    assert.equal(data.link, `https://pi.example.ts.net/#note/${data.id}`);
    const change = (await s.sync()).changes.find((c) => c.id === data.id);
    assert.equal(change.store, 'notes');
    const { createdAt, updatedAt, ...note } = change.record;
    assert.equal(change.updatedAt, updatedAt);
    assert.equal(createdAt, updatedAt);
    assert.deepEqual(note, {
      id: data.id, title: 'Groceries', content: '<ul class="checklist"><li>milk</li><li data-checked="true">bread</li></ul>', text: 'milk\nbread',
      notebookId: 'default', tags: ['home', 'shop'], pinned: false, trashed: false,
    });
  });

  test('get_note returns the Markdown', async () => {
    const { data } = await call('create_note', { title: 'Plan', body: '# Steps\n\n- [ ] one\n- [x] two' });
    const got = await call('get_note', { id: data.id });
    assert.equal(got.text, '# Steps\n\n- [ ] one\n- [x] two');
    assert.equal(got.data.title, 'Plan');
  });

  test('append_to_note adds to the end and keeps the rest, also of a note from a device', async () => {
    const now = Date.now();
    const record = { id: 'from-phone', title: 'Phone', content: '<p style="color:red">old&nbsp;text</p>', text: 'old text', notebookId: 'default', tags: ['a'], pinned: true, trashed: false, createdAt: 5, updatedAt: now + 60_000, extra: 1 };
    await s.sync([{ store: 'notes', id: record.id, deleted: false, updatedAt: record.updatedAt, record }]);
    assert.equal((await call('append_to_note', { id: record.id, text: '- [ ] new' })).data.appended, true);
    const after = (await s.sync()).changes.find((c) => c.id === record.id).record;
    assert.deepEqual(after, { ...record, content: `${record.content}<ul class="checklist"><li>new</li></ul>`, text: 'old\u00a0text\nnew', updatedAt: record.updatedAt + 1 });
  });

  test('appends at the same time all arrive', async () => {
    const { data } = await call('create_note', { title: 'Busy', body: 'start' });
    await Promise.all(['a1', 'a2', 'a3', 'a4', 'a5'].map((text) => call('append_to_note', { id: data.id, text })));
    const { text } = await call('get_note', { id: data.id });
    for (const t of ['start', 'a1', 'a2', 'a3', 'a4', 'a5']) assert.match(text, new RegExp(t));
  });

  test('search_notes needs every word, knows tags and phrases, and skips the trash', async () => {
    const now = Date.now();
    const note = (id, extra) => ({ store: 'notes', id, deleted: false, updatedAt: now, record: { id, title: id, content: '', text: '', tags: [], trashed: false, createdAt: now, updatedAt: now, ...extra } });
    await s.sync([
      note('zebra-one', { text: 'the quick zebra runs', tags: ['Zoo'] }),
      note('zebra-two', { text: 'zebra quick' }),
      note('zebra-trash', { text: 'the quick zebra', trashed: true }),
    ]);
    const ids = async (query) => (await call('search_notes', { query })).data.notes.map((n) => n.id).sort();
    assert.deepEqual(await ids('ZEBRA quick'), ['zebra-one', 'zebra-two']);
    assert.deepEqual(await ids('"quick zebra"'), ['zebra-one']);
    assert.deepEqual(await ids('zebra tag:zoo'), ['zebra-one']);
    assert.deepEqual(await ids('zebra nothing-like-this'), []);
  });

  test('list_recent_notes gives the newest first, up to the limit', async () => {
    const { data } = await call('create_note', { title: 'Newest', body: 'x' });
    await call('append_to_note', { id: data.id, text: 'y' });
    const { data: { notes } } = await call('list_recent_notes', { limit: 2 });
    assert.equal(notes.length, 2);
    assert.ok(notes[0].updated >= notes[1].updated);
    assert.ok(!notes.some((n) => n.id === 'zebra-trash'));
    assert.ok((await call('list_recent_notes', {})).data.notes.length > 2);
  });

  test('bad input gets a clear answer and saves nothing', async () => {
    const before = (await s.sync()).changes.length;
    for (const [name, args, message] of [
      ['create_note', { title: 'x', body: 'a'.repeat(100_001) }, /limit is 100,000 characters/],
      ['create_note', { title: ' ', body: 'x' }, /title is empty/],
      ['create_note', { title: 'x'.repeat(301), body: 'x' }, /limit is 300/],
      ['create_note', { body: 'x' }, /title/],
      ['create_note', { title: 'x', body: 'x', tags: Array(21).fill('t') }, /at most 20 tags/],
      ['append_to_note', { id: 'no-such-note', text: 'x' }, /no note with the ID/],
      ['append_to_note', { id: 'zebra-trash', text: 'x' }, /trash/],
      ['append_to_note', { id: '../../index', text: 'x' }, /not a note ID/],
      ['get_note', { id: 'constructor' }, /no note with the ID/],
      ['get_note', { id: 'zebra-trash' }, /trash/],
      ['search_notes', { query: '' }, /empty/],
      ['list_recent_notes', { limit: 51 }, /at most 50/],
      ['delete_note', { id: 'zebra-one' }, /./],
    ]) assert.match((await call(name, args)).error || 'NO ERROR', message, `${name} ${JSON.stringify(args).slice(0, 60)}`);
    assert.equal((await s.sync()).changes.length, before);
  });

  test('a note can not grow without end', async () => {
    const big = { id: 'big', title: 'Big', content: `<p>${'a'.repeat(499_990)}</p>`, text: '', tags: [], trashed: false, createdAt: 1, updatedAt: 1 };
    await s.sync([{ store: 'notes', id: 'big', deleted: false, updatedAt: 1, record: big }]);
    assert.match((await call('append_to_note', { id: 'big', text: 'more than ten characters' })).error, /note is full/);
    const got = await call('get_note', { id: 'big' });
    assert.equal(got.text.length, 100_000);
    assert.match(got.data.truncated, /only the start/);
  });

  test('calls are logged without what is in the notes', async () => {
    await call('create_note', { title: 'SECRETTITLE', body: 'SECRETBODY', tags: ['SECRETTAG'] });
    await call('search_notes', { query: 'SECRETBODY' });
    await call('get_note', { id: 'SECRETID' });
    await rpc(s, access, 'tools/call', { name: 'create_note', arguments: { title: 5, body: 'SECRETBODY' } });
    assert.match(s.log(), /Connector: create_note ok/);
    assert.match(s.log(), /Connector: get_note refused/);
    assert.doesNotMatch(s.log(), /SECRET/);
    assert.ok(!s.log().includes(access) && !s.log().includes(PASSWORD));
  });
});

describe('access', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('requests without a valid sign-in are refused and pointed to the login', async () => {
    for (const headers of [{}, { authorization: 'Bearer nope' }, { authorization: 'Bearer app-token' }, { authorization: `Bearer ${PASSWORD}` }, { authorization: 'Basic eDp5' }]) {
      for (const method of ['initialize', 'tools/list', 'tools/call']) {
        const r = await rpc(s, null, method, { name: 'list_recent_notes', arguments: {} }, { headers, ip: '198.51.100.1' });
        assert.equal(r.status, 401);
        assert.ok(r.headers['www-authenticate'].includes(`resource_metadata="${s.url}/.well-known/oauth-protected-resource/mcp"`));
      }
    }
  });

  test('a token in the address is not accepted', async () => {
    const { access_token } = await signIn(s);
    assert.equal((await request(s, 'POST', `/mcp?access_token=${access_token}`)).status, 401);
  });

  test('discovery documents match what Claude needs', async () => {
    const resource = (await request(s, 'GET', '/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(resource.resource, `${s.url}/mcp`);
    const server = (await request(s, 'GET', '/.well-known/oauth-authorization-server')).json();
    assert.equal(server.issuer, resource.authorization_servers[0]);
    assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
    assert.equal(server.registration_endpoint, undefined);
  });

  test('nothing else of BetterNotes is reachable on this port', async () => {
    const { access_token } = await signIn(s);
    for (const [method, target] of [['GET', '/'], ['GET', '/index.html'], ['GET', '/api/health'], ['POST', '/api/sync'], ['GET', '/api/books'], ['GET', '/mcp/../api/health'], ['GET', '/%2e%2e/api/health'], ['GET', '/js/app.js'], ['GET', '/jwks'], ['POST', '/reg'], ['POST', '/request'], ['GET', '/.well-known/openid-configuration'], ['GET', '/login/x/../../api/health']]) {
      assert.equal((await request(s, method, target, { headers: { authorization: `Bearer ${access_token}` }, ip: '198.51.100.2' })).status, 404, target);
    }
    assert.equal((await request(s, 'GET', '/.well-known/oauth-authorization-server', { host: 'evil.example' })).status, 421);
  });

  test('the app port does not answer for the connector', async () => {
    const r = await fetch(`http://127.0.0.1:${s.port}/mcp`, { method: 'POST' });
    assert.equal(r.status, 405);
  });

  test('sign-in only for the known client, callback and PKCE', async () => {
    for (const params of [{ client_id: 'someone-else' }, { redirect_uri: 'https://evil.example/cb' }, { redirect_uri: `${CALLBACK}/../x` }]) {
      const { start } = await openLogin(s, { params, ip: '198.51.100.3' });
      assert.equal(start.status, 400);
      assert.equal(start.headers.location, undefined);
    }
    for (const params of [{ code_challenge: '', code_challenge_method: '' }, { code_challenge_method: 'plain' }, { resource: 'https://other.example/mcp' }, { response_type: 'token' }]) {
      const { start } = await openLogin(s, { params, ip: '198.51.100.3' });
      assert.match(start.headers.location, /^https:\/\/claude\.ai\/.*[?&#]error=/, JSON.stringify(params));
      assert.doesNotMatch(start.headers.location, /[?&#]code=/);
    }
  });

  test('sign-in works whichever permissions are named, and after a wrong password', async () => {
    for (const scope of ['', 'notes', 'notes offline_access', 'something else']) {
      const login = await openLogin(s, { params: { scope, resource: '' }, ip: '198.51.100.5' });
      if (!scope) assert.equal((await submit(login, 'wrong')).refused.status, 403);
      const { location } = await submit(login, PASSWORD);
      const r = await token(s, { grant_type: 'authorization_code', code: location.searchParams.get('code'), redirect_uri: CALLBACK, code_verifier: login.verifier });
      assert.equal((await rpc(s, r.json().access_token, 'tools/list')).status, 200, scope);
      assert.ok(r.json().refresh_token);
    }
  });

  test('cancel gives nothing away', async () => {
    const login = await openLogin(s);
    const r = await login.browse('POST', login.loginPath, form({ do: 'cancel', password: PASSWORD }));
    const back = await login.browse('GET', new URL(r.headers.location, 'http://x').pathname);
    const to = new URL(back.headers.location);
    assert.equal(to.searchParams.get('error'), 'access_denied');
    assert.equal(to.searchParams.get('code'), null);
  });

  test('the login belongs to the browser that started it, and the password is asked every time', async () => {
    const login = await openLogin(s);
    assert.equal((await request(s, 'POST', login.loginPath, form({ password: PASSWORD, do: 'allow' }))).status, 400);
    const { browse } = await submit(login, PASSWORD);
    const again = await openLogin(s);
    const query = new URLSearchParams({ response_type: 'code', client_id: 'betternotes-claude', redirect_uri: CALLBACK, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' });
    const second = await browse('GET', `/authorize?${query}`);
    assert.match(second.headers.location, /^\/login\//);
    assert.ok(again.loginPath);
  });

  test('the form is refused when another site sends it', async () => {
    const login = await openLogin(s);
    const page = await login.browse('GET', login.loginPath);
    assert.equal(page.headers['referrer-policy'], 'same-origin'); // no-referrer would make the browser's own form "null"
    const send = (origin) => login.browse('POST', login.loginPath, { ...form({ password: PASSWORD, do: 'allow' }), headers: { 'content-type': 'application/x-www-form-urlencoded', origin } });
    for (const origin of ['https://evil.example', 'null']) assert.equal((await send(origin)).status, 403);
    assert.equal((await send(s.url)).status, 303);
  });

  test('a code works once, and only with its verifier', async () => {
    const login = await openLogin(s);
    const { location } = await submit(login, PASSWORD);
    const fields = { grant_type: 'authorization_code', code: location.searchParams.get('code'), redirect_uri: CALLBACK };
    assert.equal((await token(s, { ...fields, code_verifier: 'b'.repeat(43) })).status, 400);
    const other = await openLogin(s);
    const { location: l2 } = await submit(other, PASSWORD);
    const good = { grant_type: 'authorization_code', code: l2.searchParams.get('code'), redirect_uri: CALLBACK, code_verifier: other.verifier };
    const first = await token(s, good);
    assert.equal(first.status, 200);
    assert.equal((await token(s, good)).status, 400);
    assert.equal((await rpc(s, first.json().access_token, 'tools/list')).status, 401); // replay cancels what it gave
  });

  test('refresh tokens rotate, and reusing an old one ends the sign-in', async () => {
    const t1 = await signIn(s);
    const refresh = (refresh_token) => token(s, { grant_type: 'refresh_token', refresh_token });
    const t2 = (await refresh(t1.refresh_token)).json();
    assert.notEqual(t2.refresh_token, t1.refresh_token);
    assert.equal((await rpc(s, t2.access_token, 'tools/list')).status, 200);
    const reused = await refresh(t1.refresh_token);
    assert.equal(reused.json().error, 'invalid_grant');
    assert.equal((await rpc(s, t2.access_token, 'tools/list')).status, 401);
  });

  test('the right token works while strangers on the same address are being refused', async () => {
    const { access_token } = await signIn(s);
    let last;
    for (let i = 0; i < 35; i++) last = await rpc(s, 'bad', 'tools/list', {}, { ip: '198.51.100.4' });
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers['retry-after']) > 0);
    assert.equal((await rpc(s, access_token, 'tools/list', {}, { ip: '198.51.100.4' })).status, 200);
  });

  test('requests that are too big are refused', async () => {
    const { access_token } = await signIn(s);
    const r = await rpc(s, access_token, 'tools/call', { name: 'create_note', arguments: { title: 'x', body: 'a'.repeat(1_100_000) } });
    assert.equal(r.status, 413);
  });
});

test('guessing the password is stopped, even with the right one after that', async () => {
  const s = await startServer();
  const login = await openLogin(s);
  for (let i = 0; i < 5; i++) assert.equal((await submit(login, `wrong ${i}`)).refused.status, 403);
  assert.equal((await submit(login, PASSWORD)).refused.status, 429);
  const elsewhere = await openLogin(s, { ip: '198.51.100.77' });
  assert.ok((await submit(elsewhere, PASSWORD)).location.searchParams.get('code'));
  await s.stop();
});

test('too many changes in a minute are refused', async () => {
  const s = await startServer();
  const { access_token } = await signIn(s);
  let last;
  for (let i = 0; i < 31; i++) last = await callTool(s, access_token, 'create_note', { title: `n${i}`, body: '' });
  assert.match(last.error, /Too many changes/);
  assert.equal((await s.sync()).changes.length, 30);
  await s.stop();
});

test('sign-ins survive a crash, no token is stored readable, and a new password ends them', async () => {
  let s = await startServer();
  const url = s.url;
  const t = await signIn(s);
  await callTool(s, t.access_token, 'create_note', { title: 'Kept', body: 'x' });
  await s.stop('SIGKILL');
  const file = await fs.readFile(path.join(s.dir, 'mcp-tokens.json'), 'utf8');
  for (const secret of [t.access_token, t.refresh_token, PASSWORD]) assert.ok(!file.includes(secret));
  const env = { MCP_PUBLIC_URL: url, MCP_PORT: new URL(url).port };
  const at = (server) => ({ ...server, mcpPort: Number(env.MCP_PORT), url });
  s = await startServer({ dir: s.dir, env });
  const { data } = await callTool(at(s), t.access_token, 'list_recent_notes', {});
  assert.equal(data.notes[0].title, 'Kept');
  await s.stop();
  s = await startServer({ dir: s.dir, env: { ...env, MCP_PASSWORD: 'a completely new password' } });
  assert.equal((await rpc(at(s), t.access_token, 'tools/list')).status, 401);
  assert.equal((await token(at(s), { grant_type: 'refresh_token', refresh_token: t.refresh_token })).status, 400);
  await s.stop();
});

test('off unless it is set up properly, and the app runs either way', async () => {
  for (const [env, reason] of [
    [{}, null],
    [{ MCP_PUBLIC_URL: 'https://x.example.ts.net' }, /MCP_PASSWORD is not set/],
    [{ MCP_PUBLIC_URL: 'https://x.example.ts.net', MCP_PASSWORD: 'short' }, /at least 16/],
    [{ MCP_PASSWORD: PASSWORD }, /MCP_PUBLIC_URL is not set/],
    [{ MCP_PASSWORD: PASSWORD, MCP_PUBLIC_URL: 'http://x.example.ts.net' }, /https/],
    [{ MCP_PASSWORD: PASSWORD, MCP_PUBLIC_URL: 'https://x.example.ts.net:8443' }, /port/],
  ]) {
    const s = await startServer({ connector: false, env });
    if (reason) assert.match(s.log(), reason);
    await assert.rejects(request(s, 'GET', '/mcp'), { code: 'ECONNREFUSED' });
    assert.equal((await fetch(`http://127.0.0.1:${s.port}/api/health`)).status, 200);
    await s.stop();
  }
});
