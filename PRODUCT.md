# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
One person, the owner, using their own devices:
- **iPhone at the gym:** logging sets one-handed between exercises, glancing at the rest timer, phone often locked in a pocket with alerts mirrored to Apple Watch.
- **Laptop/desktop at a desk:** writing, organizing and searching notes.
- **Phone on the go:** listening to audiobooks in the car, on headphones or from the lock screen.

## Product Purpose
A private, self-hosted replacement for paid apps: Evernote-style notes, a workout log with a set/rest timer, and an audiobook player that remembers where you stopped. It exists so the owner pays nothing and keeps their data on their own hardware. Success means it is the app they reach for in each of those three moments, on any device, online or not.

## Positioning
Everything runs on the owner's own Raspberry Pi with no third-party cloud. Each device holds a full offline copy, and changes sync through the Pi.

## Operating Context
- Installed to the iPhone Home Screen (PWA) and opened in desktop browsers.
- Served by a Node server in Docker on a Raspberry Pi 3B (1 GB RAM), reached over Tailscale HTTPS. Pi-hole may run beside it.
- At the gym, attention is split, hands may be sweaty or busy, and sessions are short glances between sets.
- Audiobooks come from a folder on the Pi or files added on the device. Lock-screen, headphone and car controls use the Media Session API.

## Capabilities and Constraints
- **Notes:** notebooks, tags, rich text, checklists, images and attachments, search, pinning, trash, Evernote `.enex` import, and HTML/Markdown/JSON export.
- **Workouts:** 188-exercise library (typical Planet Fitness equipment), routines (built-in and custom), set logging with last-time hints, history and per-exercise stats, lb/kg.
- **Timer:** automatic rest after each set, countdown, intervals (Tabata/EMOM/custom) and stopwatch, with Web Push alerts that reach Apple Watch.
- **Audiobooks:** cover gallery, progress, resume across devices, chapters, speed, sleep timer.
- **Technical:** plain HTML/CSS/ES modules with no build step and no framework, and relative URLs. IndexedDB holds the data on each device, and sync is last edit wins. Light and dark themes. Phone layout at 800px and below.
- **Undecided:** the visual identity. The owner has no commitment to the current name styling, green accent or look.

## Brand Commitments
Name: BetterNotes. No binding visual identity; a visual refresh is acceptable.

## Evidence on Hand
No testimonials, metrics or marketing claims. This is a personal tool, and none should be invented. Real content is the owner's own notes, workout logs and audiobooks.

## Product Principles
1. **Glanceable under pressure.** Between-set and on-the-go moments get large, obvious controls and the current state at a glance.
2. **Offline first, never lose data.** Every action works without the Pi, and saving is automatic and visible.
3. **Three tools, one home.** Notes, workouts and audiobooks feel like one app, but each mode is tuned to its own moment.
4. **Owner's hardware, owner's data.** Nothing leaves the owner's devices and Pi.
