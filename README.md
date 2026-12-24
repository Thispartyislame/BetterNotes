# BetterNotes

A free, private **notes app** (Evernote-style), **workout tracker** with a set timer, and **audiobook player**. It runs
in your browser and syncs through **your own Raspberry Pi**. There's no subscription and no third-party cloud.

- 📝 **Notes**: notebooks, tags, rich text, checklists, images and attachments, search, trash, and Evernote `.enex` import
- 🏋️ **Workouts**: 188 exercises covering the equipment typically found at a Planet Fitness, plus routines, history and stats
- ⏱ **Set timer**: automatic rest timer, countdown, intervals (Tabata/EMOM) and stopwatch, with **Apple Watch** alerts
- 🎧 **Audiobooks**: a cover gallery of your own books, a full player, and it picks up where you left off, even on another device
- 🔄 **Sync** between all your devices via a small Docker container on a Raspberry Pi
- 📱 Works offline and installs to your phone's Home Screen

👉 **Setting up the Pi: see [docs/HOME-SERVER.md](docs/HOME-SERVER.md).**
👉 **Raspberry Pi 3B with Pi-hole ad blocking, step by step: [docs/PI-3B-SETUP.md](docs/PI-3B-SETUP.md).**

## Features

### Notes
- Notebooks: create, rename, delete, move notes between them
- Tags: filter by tag, and rename or merge tags everywhere at once
- Rich text: headings, bold/italic/underline/strike, highlight, bullet and numbered lists, **checklists**,
  quotes, code blocks, tables, links, dividers, date stamp
- Images and attachments by paste, drag-and-drop or file picker (large photos are downscaled)
- Search across titles, text and tags with `tag:work` and `"exact phrase"`, plus highlighted matches
- Pinned notes, sorting, word count, trash with restore
- **Import from Evernote** (`.enex`): formatting, checklists, images, attachments, tags and dates
- Export a single note as HTML or Markdown, print it, or download a full JSON backup

### Workouts
- **Exercise library (188)** grouped the way the gym floor is:
  cardio (treadmill, elliptical, Arc Trainer, stair climber, bikes, rower, circuit step),
  selectorized strength machines (chest press, pec fly/rear delt, lat pulldown, seated row, leg press,
  leg extension/curl, hip abduction/adduction, glute kickback, ab crunch, rotary torso, assisted pull-up/dip…),
  plate-loaded machines, Smith machine, cables & functional trainer, dumbbells & benches,
  the functional training area (kettlebells, suspension trainer, plyo boxes, medicine balls, battle ropes,
  captain's chair…), bodyweight/core moves and stretches. Each has muscles, equipment and a form tip.
  Search by name, machine or muscle. You can add your own custom exercises.
  (Equipment varies by location.)
- **Log workouts**: weight × reps, reps only, timed holds, or cardio (minutes, distance, level).
  Fields are pre-filled with what you did last time, and "Last time" is shown for every exercise.
- **Routines**: 10 built-in (Express 30-min Circuit, Beginner Full Body, Push/Pull/Legs, Upper, Glutes,
  Core, 12-3-30 Treadmill, Functional HIIT), plus your own. Copy and edit any of them, or save a finished workout as a routine.
- **History and stats**: duration, sets, volume, workouts per week, and per-exercise heaviest set,
  estimated 1-rep max and recent sessions
- lb/mi or kg/km units

### Set timer
- **Checking off a set starts the rest timer automatically.** The rest length is set per exercise.
- Rest presets, custom countdown, **intervals** (Tabata 20/10, 40/20, 30/30, EMOM, custom) and stopwatch
- −15 s / +15 s / skip / pause; a floating mini-timer follows you around the app
- 3-2-1 beeps, vibration (Android), and the screen stays awake while it runs
- Keeps running if you close and reopen the app
- **Apple Watch:** with the Pi over HTTPS, the server sends a push notification when each rest or interval
  ends. iPhone mirrors it to your watch, so you feel a tap on your wrist. See
  [HOME-SERVER.md → Phase 4](docs/HOME-SERVER.md#phase-4-iphone-and-apple-watch).

### Audiobooks
- **Gallery** of covers with progress bars, "Continue listening", search, sort and filters (in progress, not started, finished)
- **Picks up where you left off**: position, chapter and speed are saved every few seconds and on pause, and
  sync through the Pi, so you can switch between phone and laptop. After a long pause it backs up 5 s so you don't miss a word.
- **Player**: play/pause, skip back/forward (15/30 s by default, adjustable in Settings → Audiobooks), previous/next chapter, a chapter list,
  seek within the chapter, speed 0.75×–3×, and a sleep timer (minutes or end of chapter, with fade-out)
- Lock-screen, headphone, car and Apple Watch "Now Playing" controls (Media Session), plus `Space`, `←` and `→` on a keyboard
- **Two places for books:**
  - **On the Pi:** put books in a folder (`BN_AUDIOBOOKS` in `.env`) and they stream to every device, seeking included.
    A folder of tracks is one book, `.m4b` files are single books, and `CD1/CD2` folders are merged.
    See [HOME-SERVER.md → Audiobooks](docs/HOME-SERVER.md#audiobooks).
  - **On this device:** **＋ Add** files or a folder. They're stored in the browser (works with no server at all).
- Covers come from `cover.jpg`/`folder.jpg` or the art embedded in the file. Titles, authors and chapters come from
  ID3 (MP3) and MP4/M4B tags.
- Formats: MP3, M4B/M4A/AAC, OGG/Opus, FLAC, WAV (browser support varies; MP3 and M4B are safest). DRM-protected Audible files can't be played.

## Quick start

**On a Raspberry Pi (recommended):**
```bash
git clone https://github.com/<you>/BetterNotes.git && cd BetterNotes
cp .env.example .env && nano .env
docker compose up -d --build
./scripts/install-backup-cron.sh     # nightly backups at 03:00
# open http://<pi>:8080. Full guide, including HTTPS and Apple Watch: docs/HOME-SERVER.md
# Copy backups to a Windows PC every day: docs/PI-QUICKSTART.md, step 10
```

**Without Docker (any machine with Node 22+):**
```bash
cd server && npm install && AUDIOBOOKS_DIR=~/audiobooks npm start      # http://localhost:8080
```

**Static only (no sync or watch alerts):** serve the `public/` folder from any static host (e.g. GitHub Pages
with `/public` as the source, or `python3 -m http.server` inside `public/`). Data then stays in that browser.

## Keyboard shortcuts (notes)
| Keys | Action |
|---|---|
| `Alt` + `N` | New note |
| `/` | Search |
| `Ctrl/⌘` + `S` | Save now |
| `Tab` / `Shift`+`Tab` in a list | Indent / outdent |
| `Ctrl/⌘` + click a link | Open link |

## How data is stored
- Each device keeps everything in its browser's IndexedDB, so the app is fully usable offline.
- Changes are queued and synced with the Pi (last edit wins on conflicts). Deletions sync too.
- On the Pi, each record is a JSON file in the `betternotes-data` Docker volume. Run `scripts/install-backup-cron.sh` once for
  nightly backups, and let a Windows PC copy them off the Pi daily with `scripts/windows/setup-backup.ps1`
  (steps: [docs/PI-QUICKSTART.md, step 10](docs/PI-QUICKSTART.md#10-back-up-to-your-pc)).

## Project layout
```
public/                 The web app (no build step)
  index.html, styles.css, sw.js, manifest.webmanifest, icons
  js/app.js             Notes UI, app shell, settings
  js/workouts.js        Workout logging, routines, history, library, timer screen
  js/books.js           Audiobook gallery and player
  js/audiometa.js       Reads tags, covers and chapters from MP3/M4B (shared with the server)
  js/exercises.js       Exercise library and built-in routines
  js/timer.js           Timer engine (rest/countdown/intervals/stopwatch)
  js/push.js            Web Push (Apple Watch / lock-screen alerts)
  js/sync.js, api.js    Sync with the home server
  js/db.js              IndexedDB storage + sync outbox
  js/enex.js            Evernote importer
  js/sanitize.js        HTML sanitizer
server/server.js        Home server: static files, /api/sync, /api/push, /api/books
server/books.js         Audiobook folder scanner and streaming (HTTP Range)
Dockerfile, docker-compose.yml, .env.example
scripts/backup.sh, restore.sh, install-backup-cron.sh  Backups on the Pi
scripts/windows/        PowerShell scripts that copy backups to a Windows PC
docs/HOME-SERVER.md     Raspberry Pi plan & setup guide
docs/PI-QUICKSTART.md   Short Pi setup, incl. backups to your PC
docs/CLAUDE-CONNECTOR.md  Let Claude chat search, read, create and add to your notes (optional)
```
