// Talks to the optional BetterNotes home server (see /server). Paths are relative so the
// app also works when hosted under a sub-path.
const TOKEN_KEY = 'bn.token';
let health;

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
export function setToken(t) {
  try { localStorage.setItem(TOKEN_KEY, t); } catch { /* ignore */ }
}

/** Returns server info, or null when the app is served without the home server. */
export async function serverHealth(force = false) {
  if (health !== undefined && !force) return health;
  try {
    const r = await fetch('api/health', { cache: 'no-store' });
    const j = r.ok ? await r.json() : null;
    health = j && j.app === 'betternotes' ? j : null;
  } catch {
    health = null;
  }
  return health;
}

export async function api(path, body) {
  const token = getToken();
  const r = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 401) throw Object.assign(new Error('The server needs a valid access token.'), { code: 401 });
  if (!r.ok) throw new Error(`Server error ${r.status}`);
  return r.json();
}
