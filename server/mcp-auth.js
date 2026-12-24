// The login for the Claude connector: OAuth 2.0 with PKCE, run by the oidc-provider library.
// One owner, one password (MCP_PASSWORD), one client (Claude). Nobody can register another client,
// and sign-ins are only ever handed to Claude's own callback address.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { Provider, errors, interactionPolicy } from 'oidc-provider';

export const CLIENT_ID = 'betternotes-claude';
export const SCOPE = 'notes';
// https://claude.com/docs/connectors/building/authentication (claude.com: announced as a possible successor)
const CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const OWNER = 'owner';
const DAY = 24 * 3600;

const scrypt = promisify(crypto.scrypt);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('base64url');

/* ---------------- storage ---------------- */

// Kept on disk so a restart doesn't sign Claude out. The rest (half-finished logins) stays in
// memory: anyone can start a login, and that must not wear out or fill the SD card.
const PERSISTED = new Set(['AccessToken', 'RefreshToken', 'Grant']);
const MAX_IN_MEMORY = 1000;

function createStorage({ data, save }) {
  const memory = new Map();
  const now = () => Math.floor(Date.now() / 1000);
  // Only a hash of each token is stored: the file (and backups of it) can't be used to sign in.
  const keyOf = (model, id) => `${model}:${sha256(id)}`;

  function prune() {
    for (const m of [memory, data.tokens]) for (const [k, v] of m) if (v.exp <= now()) m.delete(k);
    while (memory.size > MAX_IN_MEMORY) memory.delete(memory.keys().next().value);
  }

  return (model) => {
    const map = PERSISTED.has(model) ? data.tokens : memory;
    const changed = () => (map === memory ? undefined : save());
    const get = (key, id) => {
      const v = map.get(key);
      return v && v.exp > now() ? { ...v.payload, ...(v.jti && { jti: id }) } : undefined;
    };
    return {
      async upsert(id, payload, expiresIn) {
        const { jti, ...rest } = payload;
        map.set(keyOf(model, id), { exp: now() + (expiresIn || DAY), jti: jti !== undefined, payload: rest });
        prune();
        await changed();
      },
      async find(id) { return get(keyOf(model, id), id); },
      // Only sessions are looked up this way, and the owner types the password for every sign-in anyway.
      async findByUid(uid) {
        for (const [k, v] of map) if (k.startsWith(`${model}:`) && v.payload.uid === uid && v.exp > now()) return { ...v.payload };
      },
      async findByUserCode() {},
      async consume(id) {
        const v = map.get(keyOf(model, id));
        // Used a moment ago by a parallel request: refuse, so a code or token works once.
        if (!v || v.payload.consumed) throw new errors.InvalidGrant('already used');
        v.payload = { ...v.payload, consumed: now() };
        await changed();
      },
      async destroy(id) { if (map.delete(keyOf(model, id))) await changed(); },
      async revokeByGrantId(grantId) {
        let hit = false;
        for (const [k, v] of map) if (k.startsWith(`${model}:`) && v.payload.grantId === grantId) { map.delete(k); hit = true; }
        if (hit) await changed();
      },
    };
  };
}

/* ---------------- provider ---------------- */

/**
 * issuer    public origin, https://name.tailnet.ts.net
 * resource  the MCP endpoint's public URL; tokens are only good for this
 * file      { read(), write(data) } for the tokens that survive a restart
 */
export async function createAuth({ issuer, resource, password, file, log }) {
  const saved = (await file.read()) || {};
  const salt = saved.salt || crypto.randomBytes(16).toString('base64url');
  const hash = (await scrypt(password, salt, 32)).toString('base64url');
  // A new password signs Claude out: tokens from before no longer count.
  const same = saved.password === hash;
  if (saved.password && !same) log('Connector: the password changed, so Claude has to sign in again');
  const data = { tokens: new Map(same ? Object.entries(saved.tokens || {}) : []) };
  let writing = Promise.resolve();
  const save = () => {
    const p = writing.then(() => file.write({ salt, password: hash, tokens: Object.fromEntries(data.tokens) }));
    writing = p.catch(() => {});
    return p;
  };
  if (!same) await save();

  const policy = interactionPolicy.base();
  // Always ask for the password, also when this browser signed in a minute ago: a link someone
  // sends the owner must never hand out access by itself.
  policy.get('login').checks.add(new interactionPolicy.Check('every_time', 'Sign in to connect', (ctx) => !ctx.oidc.result?.login));

  // Required by the library for ID tokens, which this server never issues.
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });

  const provider = new Provider(issuer, {
    adapter: createStorage({ data, save }),
    clients: [{
      client_id: CLIENT_ID,
      client_name: 'Claude',
      redirect_uris: CALLBACKS,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none', // a public client: PKCE and the fixed callback protect it
      id_token_signed_response_alg: 'ES256',
    }],
    clientAuthMethods: ['none'],
    jwks: { keys: [{ ...privateKey.export({ format: 'jwk' }), alg: 'ES256', use: 'sig' }] },
    cookies: { keys: [crypto.randomBytes(32).toString('base64url')] },
    findAccount: async (_ctx, id) => (id === OWNER ? { accountId: id, claims: async () => ({ sub: id }) } : undefined),
    pkce: { required: () => true },
    routes: { authorization: '/authorize', token: '/token' },
    interactions: { policy, url: (_ctx, interaction) => `/login/${interaction.uid}` },
    features: {
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, indicator) {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return { scope: SCOPE, audience: resource, accessTokenFormat: 'opaque' };
        },
      },
    },
    // The browser session ends after minutes; what it allowed Claude must not end with it.
    expiresWithSession: () => false,
    issueRefreshToken: () => true,
    rotateRefreshToken: true,
    ttl: {
      AccessToken: 3600,
      AuthorizationCode: 60,
      Interaction: 600,
      Session: 600,
      RefreshToken: 30 * DAY, // from the last use
      Grant: 365 * DAY,
      IdToken: 3600,
    },
    renderError(ctx, out) {
      ctx.type = 'html';
      ctx.body = page('Could not sign in', `<p>${escapeHTML(out.error_description || out.error)}</p><p>Go back to Claude and connect again.</p>`);
    },
  });
  provider.proxy = true; // Tailscale sets X-Forwarded-*; mcp.js accepts only the public host name
  provider.on('server_error', (_ctx, err) => log('Connector login error', err.message));

  return {
    callback: provider.callback(),

    // What Claude reads to find the login. Only what this server really offers.
    metadata: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    },

    /** The login this browser started, or null when it expired or belongs to another browser. */
    pending: (req, res) => provider.interactionDetails(req, res).catch(() => null),

    async checkPassword(given) {
      const h = await scrypt(String(given), salt, 32);
      return crypto.timingSafeEqual(h, Buffer.from(hash, 'base64url'));
    },

    /** Password was right: give Claude access and send the browser back to it. */
    async approve(req, res) {
      const grant = new provider.Grant({ accountId: OWNER, clientId: CLIENT_ID });
      grant.addResourceScope(resource, SCOPE);
      const grantId = await grant.save();
      await provider.interactionFinished(req, res, { login: { accountId: OWNER, remember: false }, consent: { grantId } });
    },

    async cancel(req, res) {
      await provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'Cancelled by the owner' });
    },

    /** For the MCP SDK's requireBearerAuth(). Throws nothing: an unknown token gives null. */
    async verify(token) {
      const t = await provider.AccessToken.find(token);
      if (!t || t.accountId !== OWNER || t.clientId !== CLIENT_ID || t.aud !== resource) return null;
      if (!(await provider.Grant.find(t.grantId))) return null;
      return { token, clientId: t.clientId, scopes: [...t.scopes], expiresAt: t.exp, resource: new URL(resource) };
    },
  };
}

/* ---------------- pages ---------------- */

const escapeHTML = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const STYLE = `:root{color-scheme:light dark}body{font:17px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}
main{width:min(22rem,calc(100vw - 3rem));padding:2rem 0}h1{font-size:1.5rem;line-height:1.25;margin:0 0 .5rem}label{display:block;font-weight:600;margin:1.5rem 0 .35rem}
input,button{font:inherit;box-sizing:border-box;width:100%;min-height:3rem;border-radius:.6rem;padding:.6rem .8rem}input{border:1px solid GrayText;background:Field;color:FieldText}
button{border:0;margin-top:.75rem;cursor:pointer;background:#1a7f4b;color:#fff;font-weight:600}button.plain{background:none;color:inherit;font-weight:400}
.error{color:#c62828;font-weight:600}@media(prefers-color-scheme:dark){.error{color:#ff8a80}}:focus-visible{outline:3px solid #4aa3ff;outline-offset:2px}`;

export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'same-origin', // not no-referrer: browsers then send "Origin: null" with the form
  'x-content-type-options': 'nosniff',
  // form-action also covers the redirect back to Claude after the form is sent.
  'content-security-policy': `default-src 'none'; style-src 'sha256-${crypto.createHash('sha256').update(STYLE).digest('base64')}'; form-action 'self' https://claude.ai https://claude.com; frame-ancestors 'none'; base-uri 'none'`,
};

export function page(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHTML(title)} · BetterNotes</title><style>${STYLE}</style></head><body><main><h1>${escapeHTML(title)}</h1>${body}</main></body></html>`;
}

export const loginPage = (error) => page('Let Claude use your notes?', `<p>Claude will be able to search, read, create and add to notes in BetterNotes. It can’t delete or overwrite them.</p>
<form method="post"><label for="p">Connector password</label><input id="p" name="password" type="password" autocomplete="current-password" autofocus${error ? ' aria-invalid="true" aria-describedby="e"' : ''}>
${error ? `<p class="error" id="e" role="alert">${escapeHTML(error)}</p>` : ''}<button name="do" value="allow">Allow</button><button class="plain" name="do" value="cancel">Cancel</button></form>`);
