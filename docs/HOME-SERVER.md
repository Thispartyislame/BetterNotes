# Raspberry Pi home server plan

This guide turns a Raspberry Pi into your own private cloud. It starts with BetterNotes
(notes + workouts + timer), runs everything in Docker, and leaves room to add more services later.

```
 iPhone / Apple Watch ─┐                        ┌───────────── Raspberry Pi ─────────────┐
 Laptop / desktop  ────┼── Tailscale (HTTPS) ──▶│  tailscale serve :443 ──▶ :8080        │
 Any browser at home ──┘   or LAN http://pi:8080│  Docker: betternotes (Node)            │
                                                │    • serves the web app                │
                                                │    • /api/sync  (notes, workouts…)     │
                                                │    • /api/push  (timer → phone/watch)  │
                                                │    • /api/books (stream audiobooks)    │
                                                │  volume: betternotes-data (JSON files) │
                                                │  future: more containers…              │
                                                └────────────────────────────────────────┘
```

Every device keeps a full offline copy in its browser and syncs with the Pi whenever it can
reach it. If the Pi is off, everything still works, and changes sync later.

---

## Phase 1: Set up the Pi

**Hardware**
- Raspberry Pi 4 or 5 (2 GB RAM is plenty; a Pi 3B/3B+ works too: see [PI-3B-SETUP.md](PI-3B-SETUP.md),
  which also adds Pi-hole ad blocking)
- A good power supply, ideally wired Ethernet
- Storage: a 32 GB+ microSD card works. A USB SSD is faster and survives much longer.

**Operating system**
1. On your computer, install **Raspberry Pi Imager** and choose **Raspberry Pi OS Lite (64-bit)**.
2. In the Imager's settings (⚙): set a hostname (e.g. `pi`), username and password, Wi-Fi if you
   need it, and **enable SSH**.
3. Flash the card, boot the Pi, then from your computer: `ssh <user>@pi.local`
4. Update it:
   ```bash
   sudo apt update && sudo apt full-upgrade -y && sudo reboot
   ```

**Docker**
```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER     # then log out and back in
docker run --rm hello-world        # sanity check
```

## Phase 2: Run BetterNotes

```bash
sudo apt install -y git
git clone https://github.com/<you>/BetterNotes.git
cd BetterNotes
cp .env.example .env
nano .env                          # set VAPID_SUBJECT to mailto:<your email>; optionally BN_TOKEN
docker compose up -d --build       # first build takes a few minutes on a Pi
docker compose logs -f             # Ctrl+C to stop following
```

Open `http://pi.local:8080` (or `http://<pi-ip>:8080`) on any device at home. The sidebar shows
**Synced** (with a cloud icon) when it's connected to the Pi. On a phone, look for the small sync chip in the top bar.
Other states you may see: **Offline**, **Not connected** or **Sync error** (changes are saved on the device and sync later).

> Over plain `http://` on your LAN, notes, workouts and sync all work. Offline mode,
> installing to the iPhone Home Screen, and Apple Watch alerts need **HTTPS**. Phase 3 adds it.

**Server password (optional).** If `BN_TOKEN` is set in `.env`, enter the same value on each device in
**Settings → Sync → Server password**. Use it if anyone else is on your Wi-Fi or tailnet.

### Audiobooks

BetterNotes includes an audiobook player (**Books**). The Pi streams books from a folder you
choose, and your listening position syncs, so you can stop on your phone and carry on on your laptop.

1. Make a folder on the Pi and copy your audiobooks into it (with `scp`, a USB stick, or a Samba share):
   ```bash
   mkdir -p ~/audiobooks
   # from another computer:
   scp -r "Some Author" <user>@pi.local:~/audiobooks/
   ```
2. Set the path in `.env` (`BN_AUDIOBOOKS=/home/<user>/audiobooks`), then `docker compose up -d`.
   The folder is mounted read-only. BetterNotes never changes your files.
3. In the app, open **Books** and press **Refresh** after copying in new books (it also rescans by itself every minute or so).

**Books on a USB stick instead?** If you'd rather load books from your laptop (pull the stick, copy, plug it back in),
follow [PI-3B-SETUP.md → 13. Audiobooks on a USB stick](PI-3B-SETUP.md#13-audiobooks-on-a-usb-stick). It works on any Pi;
`./scripts/usb-books.sh` does the setup in one command.
The stick is mounted read-only and only holds audiobooks; BetterNotes' own data and backups stay on the SD card.
Don't rename a book's folder after you've started it, or you'll lose your place in that book.

Folder layouts it understands:
```
audiobooks/
  Author Name/
    Book Title/            ← a folder of tracks is one book (01.mp3, 02.mp3 …)
      cover.jpg            ← optional; otherwise the art embedded in the files is used
    Another Book.m4b       ← a single file is one book (M4B chapters are read)
  Author - Title/          ← "Author - Title" names work too
    CD1/ CD2/              ← disc folders are merged into one book
```
Formats: MP3, M4B/M4A/AAC, OGG/Opus, FLAC, WAV. MP3 and M4B/M4A play in all modern browsers;
OGG/Opus and FLAC support varies (older Safari versions can't play OGG).
DRM-protected files (Audible `.aax`/`.aaxc`) can't be played. Use DRM-free copies of books you own.

## Phase 3: HTTPS and access away from home (Tailscale)

Tailscale gives the Pi a private HTTPS address that works from anywhere (gym, work, cellular)
without opening ports on your router. It's free for personal use.

On the Pi:
```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up                       # log in with the link it prints
```
In the Tailscale admin console (login.tailscale.com) go to **DNS**, enable **MagicDNS** and **HTTPS Certificates**.
Then, on the Pi:
```bash
sudo tailscale serve --bg 8080
tailscale serve status                  # shows your URL, e.g. https://pi.tailXXXX.ts.net
```
Install the Tailscale app on your iPhone (and laptop) and sign in with the same account.
Your BetterNotes URL is now `https://pi.<your-tailnet>.ts.net`.

> **Don't** port-forward 8080 on your router to expose BetterNotes to the internet. Keep it behind Tailscale.

## Phase 4: iPhone and Apple Watch

Apple Watch can't run web apps, but it **mirrors iPhone notifications**. BetterNotes uses that:
when a rest or interval timer ends, the Pi sends a Web Push notification and your watch taps your wrist.

1. On the iPhone, open your `https://…ts.net` URL in **Safari**.
2. Tap **Share → Add to Home Screen**, then open BetterNotes **from the Home Screen icon**.
   (iOS only allows push notifications for Home Screen web apps, iOS 16.4 or later.)
3. Go to **Workouts → Timer**. In the **Apple Watch & lock-screen alerts** card, follow the setup steps listed in the card, then tap **Turn on alerts** and allow notifications.
4. Tap **Send test (5 s)** and lock your phone. The watch should buzz.
5. If the watch stays quiet, open the **Watch** app on your iPhone, go to **Notifications**, scroll to
   BetterNotes and make sure **Mirror iPhone Alerts** is on.

How it behaves:
- Checking off a set starts the rest timer, and the Pi schedules an alert for when it ends.
  Pausing, skipping, ±15 s and Reset reschedule or cancel the alert.
- Interval timers (Tabata, EMOM, custom) alert on every work/rest change.
- iOS mirrors to the watch only while the iPhone is **locked or asleep**. That's how iOS routes
  notifications. With the phone in your pocket at the gym, that's exactly the situation you're in.
- While the app is open on screen you also get beeps and the screen stays awake.

Android phones and desktop Chrome/Edge/Firefox support the same alerts (no Home Screen step needed).

**Note reminders** use the same push alerts as the timer. Open a note, tap the **bell** (or **⋯ → Remind me…**)
and pick a time. A reminder reaches only devices where alerts are on (**Timer → Turn on alerts**, or the button in
the reminder sheet); on iPhone that needs the Home Screen app and iOS 16.4+. The Pi sends them, so it has to be
running at reminder time; if it was off, reminders up to 24 h late are still sent when it comes back. Trashing a
note stops its reminder, and **☰ → Reminders** lists them all.

## Phase 5: Backups and updates

**Nightly backup of the server data:**
```bash
cd ~/BetterNotes && ./scripts/install-backup-cron.sh
```
This adds a 03:00 cron job for `scripts/backup.sh` (replacing a hand-made one, so it never runs twice) and runs one
backup right away. Backups land in `BetterNotes/backups/`, the newest 7 are kept (`BN_BACKUP_KEEP` in `.env` changes
that), and `backups/latest.tar.gz` + `latest.sha256` always point at the newest one. Output goes to `backups/backup.log`.
Restore with `./scripts/restore.sh backups/<file>.tar.gz`. It first saves the current data as
`backups/before-restore-<date>.tar.gz` (kept until you delete it; restore that file to undo), then makes the Pi's data
exactly the backup. Devices keep their own copy and push back any edit newer than the backup when they next sync
(last edit wins), so close the app on other devices before restoring. The script creates the container if it's
missing, refuses early if the disk is too full, and restarts the app if anything fails before the data is replaced.

**Off-Pi copies (recommended):** the SD card is a single point of failure, so a Windows PC pulls
`latest.tar.gz` every day over SSH (through Tailscale, or the home network as a fallback), checks its SHA-256
and keeps the newest 30. Scripts: `scripts/windows/setup-backup.ps1` (one-time: SSH key, daily Task Scheduler job,
no admin rights) and `scripts/windows/pull-backup.ps1` (the daily copy). Steps: [PI-QUICKSTART.md, step 10](PI-QUICKSTART.md#10-back-up-to-your-pc).
The PC pulls from the Pi, so nothing on the Pi is opened to the internet and the PC can be off at night.
What's backed up: notes (including reminders), workouts, listening positions and push keys. Not the audiobooks.

You can also download a full JSON backup from inside the app (**⬇ Backup**), which you can import on any device.

**Update BetterNotes:**
```bash
cd ~/BetterNotes && git pull && docker compose up -d --build
docker image prune -f && docker builder prune -f    # remove old app versions, or the SD card fills up
```

**Keep the Pi patched:** `sudo apt update && sudo apt full-upgrade -y` monthly, or install
`unattended-upgrades`.

## Phase 6: Add more services

The repo's `docker-compose.yml` is the start of your home-server stack. Each new service gets
its own container, port and volume:

```yaml
services:
  betternotes:
    # …as is…

  my-next-app:
    build: ./my-next-app         # or image: someone/app:1.2.3
    restart: unless-stopped
    ports:
      - "8081:8080"
    volumes:
      - my-next-app-data:/data

volumes:
  betternotes-data:
  my-next-app-data:
```

Expose it over HTTPS on another port of the same Tailscale name:
```bash
sudo tailscale serve --bg --https=8443 8081     # → https://pi.<tailnet>.ts.net:8443
```

Ideas that fit well on a Pi: a recipe/meal planner, a budget tracker, a family calendar, or
photo backup. BetterNotes' server (`server/server.js`) is a small, dependency-light template you can
copy for your own apps: static files + JSON-file storage + sync + push.

## Roadmap

| Phase | What | Status |
|---|---|---|
| 1–2 | Pi + Docker + BetterNotes with sync | ✅ ready |
| 3 | HTTPS / remote access via Tailscale | ✅ documented |
| 4 | iPhone Home Screen app + Apple Watch timer alerts (Web Push) | ✅ ready |
| 5 | Automated backups: nightly on the Pi + daily copy to a Windows PC | ✅ scripts included |
| Next | Native watchOS timer app (SwiftUI) that talks to the Pi | needs a Mac with Xcode; a free Apple ID works but re-signing is needed every 7 days ($99/yr developer account avoids this) |
| Next | Workout charts (progress per exercise), body-weight log | planned |
| Next | More services on the same Pi (see Phase 6) | your call |

## Troubleshooting

| Problem | Fix |
|---|---|
| Sidebar says **This device only** | The page isn't being served by the Pi (e.g. you opened a local file or GitHub Pages copy). Open the Pi's URL. |
| Sidebar says **Needs server password** | Enter `BN_TOKEN` from `.env` in **Settings → Sync → Server password**. |
| Alert card says "Opened over HTTPS ✗" | Use the `https://…ts.net` address, not `http://pi.local:8080`. |
| No watch buzz | Lock the iPhone; check Watch app → Notifications → BetterNotes → Mirror iPhone Alerts; re-tap **Turn on alerts**. |
| Books disappeared after swapping the USB stick | Press **Refresh**. See the USB stick steps in [PI-3B-SETUP.md](PI-3B-SETUP.md#13-audiobooks-on-a-usb-stick). |
| A book doesn't show up | Check it's inside `BN_AUDIOBOOKS`, press **Refresh**, and look for `Audiobooks: N found` in `docker compose logs`. |
| Book shows but won't play | The browser may not support the format (see Audiobooks above). Convert it to MP3 or M4B. |
| Container keeps restarting | `docker compose logs betternotes`. |
| Start over with empty server data | Back up first, this deletes the notes on the Pi: `docker compose rm -sf betternotes && docker volume rm betternotes_betternotes-data && docker compose up -d`. (Not `docker compose down -v`: that also deletes Pi-hole's settings.) Devices re-upload their local data on next sync. |

Server settings (environment variables): `PORT`, `DATA_DIR`, `PUBLIC_DIR`, `AUDIOBOOKS_DIR`, `BN_TOKEN`, `BN_NAME`, `VAPID_SUBJECT`, `TZ`,
`DASHBOARD_URL`, `DASHBOARD_API_TOKEN` (the last two are optional and turn on **Send to dashboard**, see
[PI-3B-SETUP.md section 14](PI-3B-SETUP.md#14-send-notes-to-the-dashboard-optional)).
In Docker, set `BN_AUDIOBOOKS` in `.env` (the folder on the Pi); it's mounted read-only at `/audiobooks` inside the container.
For a USB stick, `BN_AUDIOBOOKS_SUBDIR` and `BN_AUDIOBOOKS_PROPAGATION` are set too (see PI-3B-SETUP.md section 13); Compose then sets
`AUDIOBOOKS_DIR=/audiobooks/<BN_AUDIOBOOKS_SUBDIR>`.
