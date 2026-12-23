// Talks to the optional BetterNotes home server (see /server). Paths are relative so the
// app also works when hosted under a sub-path.
const TOKEN_KEY = 'bn.token';
const DASHBOARD_KEY = 'bn.dashboard'; // '1' when the last server that answered can send to a dashboard

// The health answer is cached, but not forever: a server that was reset (new serverId), or one
// that was unreachable at start-up (offline cold start, Pi rebooting), must be noticed without a
// reload. A good answer is reused for a few minutes; a failed one is retried with backoff.
const HEALTH_TTL = 5 * 60 * 1000;
const RETRY_MIN = 5 * 1000;
const RETRY_MAX = 2 * 60 * 1000;

let health; // last answer: server info, or null when none answered
let checkedAt = 0;
let failures = 0;
let inflight = null;
let lastError = ''; // '' | 'network' | 'http'

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
export function setToken(t) {
  try { localStorage.setItem(TOKEN_KEY, t); } catch { /* ignore */ }
}

/** Why the last health check found no server: 'network' (fetch failed), 'http' (no BetterNotes answer) or ''. */
export const healthError = () => lastError;

/** The last health answer without asking again: server info, null (none answered) or undefined (not asked yet). */
export const lastHealth = () => health;

/** Whether the server relays to a dashboard, by its last answer (kept for when it can't be reached). */
export function dashboardOn() {
  if (health) return health.dashboard === true;
  try { return localStorage.getItem(DASHBOARD_KEY) === '1'; } catch { return false; }
}

/**
 * Returns server info, or null when no home server answers. Cached: a good answer for
 * HEALTH_TTL, a failure with backoff (5 s, 10 s, 20 s … 2 min). `force` checks again now.
 */
export async function serverHealth(force = false) {
  if (inflight) return inflight; // callers at the same moment (sync, books) share one request
  if (health !== undefined && !force) {
    const ttl = health ? HEALTH_TTL : Math.min(RETRY_MAX, RETRY_MIN * 2 ** Math.max(0, failures - 1));
    if (Date.now() - checkedAt < ttl) return health;
  }
  inflight = (async () => {
    try {
      const r = await fetch('api/health', { cache: 'no-store' });
      const j = r.ok ? await r.json().catch(() => null) : null;
      health = j && j.app === 'betternotes' ? j : null;
      lastError = health ? '' : 'http';
      if (health) try { localStorage.setItem(DASHBOARD_KEY, health.dashboard === true ? '1' : '0'); } catch { /* ignore */ }
    } catch {
      health = null;
      lastError = 'network';
    }
    failures = health ? 0 : failures + 1;
    checkedAt = Date.now();
    return health;
  })();
  try { return await inflight; } finally { inflight = null; }
}

/** Call the server. A refused request throws with `status` and `data` (the JSON body, or null). */
export async function api(path, body, { signal } = {}) {
  const token = getToken();
  const r = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (!r.ok) {
    const data = await r.json().catch(() => null);
    if (r.status === 401) throw Object.assign(new Error('The server needs a valid access token.'), { code: 401, status: 401, data });
    throw Object.assign(new Error(`Server error ${r.status}`), { status: r.status, data });
  }
  return r.json();
}
