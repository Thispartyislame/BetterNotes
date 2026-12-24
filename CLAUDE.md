# BetterNotes: project guide for Claude

BetterNotes is a private, self-hosted app: **notes** (Evernote-style), **workouts** with a set timer,
and an **audiobook player**. It runs in the browser (offline-first PWA) and syncs through a small Node
server in Docker on the owner's **Raspberry Pi 3B (1 GB RAM)**, optionally next to Pi-hole.

## How work is organized: orchestrator + 4 agents

Sessions in this repo start as the **orchestrator** (`.claude/settings.json` → `"agent": "orchestrator"`).
The orchestrator plans, splits the work and delegates. It does not write product code itself.

| Agent | Owns | Use for |
|---|---|---|
| `frontend-dev` | `public/**` | UI, notes, workouts, timer, audiobook player, CSS, service worker, IndexedDB and sync client |
| `backend-dev` | `server/**` | HTTP server, `/api/sync`, push alerts, audiobook library and streaming, data on disk |
| `pi-ops` | `Dockerfile`, `docker-compose.yml`, `.env.example`, `.dockerignore`, `scripts/**`, `docs/**`, setup sections of `README.md` | Docker, Pi-hole, Tailscale, backups, Pi setup guides |
| `qa-tester` | tests only (never edits product code) | Running the app and API, browser tests, verifying fixes, reporting bugs |

Definitions are in `.claude/agents/`. Running `claude --agent <name>` starts a session as one agent directly.

## Layout

```
public/            web app, plain ES modules, no build step
  js/app.js        notes UI + app shell (mode switching, settings, sync status)
  js/workouts.js   workouts, routines, history, exercise library, timer screen
  js/exercises.js  built-in exercises and routines (data)
  js/timer.js      timer engine;  js/push.js  Web Push (Apple Watch alerts)
  js/books.js      audiobook gallery and player;  js/audiometa.js  ID3/MP4 tag reader (also used by the server)
  js/dashboard.js  "Send to dashboard": turns a note into a project in the owner's separate dashboard app
  js/db.js         IndexedDB + sync outbox;  js/sync.js, api.js  sync client
  js/enex.js, sanitize.js   Evernote import, HTML sanitizer
  sw.js            offline cache + push handler
server/server.js   static files, /api/sync, /api/push/*, /api/books*, /api/bridge/dashboard*, /api/health
server/books.js    audiobook folder scanner + HTTP Range streaming
server/mcp.js      Claude connector: separate listener (port 8090) with /mcp and its login, off unless configured
  mcp-auth.js      OAuth login (oidc-provider);  mcp-tools.js  the tools;  notes.js  note reads/writes for them
  markdown.js      Markdown <-> the editor's HTML
  test/            node --test suite for the connector
tunnel/serve.json  what Tailscale Funnel makes public: only the connector
docs/              HOME-SERVER.md (overall plan), PI-3B-SETUP.md (step-by-step for the Pi 3B),
                   CLAUDE-CONNECTOR.md (Claude chat access to notes)
```

## Contracts that cross agent boundaries

These must change **together**. The orchestrator sequences them and tells both agents the exact shape.
- **Synced stores:** `SYNCED` in `public/js/db.js` must match `STORES` in `server/server.js`. Adding a store also needs a DB `VERSION` bump.
- **API shapes:** `/api/sync` (`{cursor, changes:[{store,id,deleted,updatedAt,record}]}`), `/api/push/*`, `/api/books*`, `/api/bridge/dashboard*` (relay to the dashboard app; its token stays on the server), `/api/health`.
- **`public/js/audiometa.js`** is imported by the server too: keep it free of DOM and browser-only APIs at module load.
- **Environment variables:** `server.js` reads them, `docker-compose.yml` and `.env.example` pass and document them. `DASHBOARD_URL` + `DASHBOARD_API_TOKEN` turn on Send to dashboard (off when either is empty).
- **Service worker:** a new or renamed file in `public/` goes into `ASSETS` in `public/sw.js`, and `CACHE` gets a version bump.

## Conventions
- No build step and no frameworks. Use relative URLs (`api/...`) so the app works under a sub-path.
- Records carry `id` and `updatedAt`. Every write goes through `db.save` / `db.remove` so it syncs (last edit wins).
- Sanitize any HTML from outside (paste, import, server) with `sanitize.js`.
- The Pi 3B has 1 GB RAM: avoid loading whole audio files into memory, keep dependencies minimal, use multi-arch images.
- Server dependencies: `web-push`; for the Claude connector `@modelcontextprotocol/server`, `@modelcontextprotocol/node`,
  `zod`, `oidc-provider`, `marked` and `parse5` (loaded only when it's on). Ask before adding more.
- The connector's port is public. Never add app routes to `mcp.js`, never publish 8090, and never log note contents.
  Server code changes notes only through `recordStore` in `server.js`, so sync and conflicts keep working.
- Never commit `.env`, `server/data/`, `backups/` or audiobooks.

## Running and testing
- Server: `cd server && npm install && DATA_DIR=<tmp> PORT=8124 AUDIOBOOKS_DIR=<dir> node server.js`
- Connector tests: `cd server && npm test` (starts real servers on free ports with temporary data).
- Browser tests: Playwright and Chromium are preinstalled (`require('playwright')`). Write test scripts in the scratchpad, not the repo.
- Docker: `docker compose build`. In the cloud sandbox, `npm ci` inside the build can't reach the registry. That's a sandbox limit, not a bug.
