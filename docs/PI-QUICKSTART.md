# BetterNotes on a Raspberry Pi 3B: quick setup

This is the short version. The full guide with explanations and troubleshooting is
[PI-3B-SETUP.md](PI-3B-SETUP.md). Plan on about an hour. Commands run on the Pi over SSH unless a step says otherwise.

## What you need
- Raspberry Pi 3B with its **official 5 V 2.5 A power supply** (a phone charger causes random crashes)
- microSD card, 32 GB or larger, rated A1 or A2
- Ethernet cable to your router
- A USB stick for audiobooks (optional)

## 1. Flash the SD card (on your computer)
1. Install **Raspberry Pi Imager** and choose **Raspberry Pi 3**, then **Raspberry Pi OS Lite (64-bit)**.
   Use Lite, not the desktop version, or memory gets tight.
2. Under **Edit settings**:
   - hostname `pi`
   - a username and password
   - your time zone
   - **Enable SSH** on the Services tab
3. Write the card, put it in the Pi, plug in Ethernet, then power. Wait 2–3 minutes and connect:

```bash
ssh <your-username>@pi.local
sudo apt update && sudo apt full-upgrade -y && sudo reboot
```

## 2. Fixed address and DNS
In your router's admin page, reserve the Pi's address under **DHCP reservation** (also called static lease).
See the address with `hostname -I`. These steps call it `PI_IP`. Then:

```bash
nmcli -t -f NAME con show --active      # e.g. "Wired connection 1"
sudo nmcli con mod "Wired connection 1" ipv4.ignore-auto-dns yes ipv4.dns "1.1.1.1 1.0.0.1"
sudo nmcli con up "Wired connection 1"
```

## 3. More swap, then Docker
This gives the 1 GB Pi room for the first build.

```bash
if [ -f /etc/dphys-swapfile ]; then
  sudo dphys-swapfile swapoff
  sudo sed -i 's/^#\?CONF_SWAPSIZE=.*/CONF_SWAPSIZE=1024/' /etc/dphys-swapfile
  sudo dphys-swapfile setup && sudo dphys-swapfile swapon
fi
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER
exit
```

SSH back in, then check Docker works: `docker run --rm hello-world`

## 4. Set up the USB stick (optional)
1. **On your laptop:** keep the stick **exFAT** (FAT32 can't hold files over 4 GB). Put one folder per book on it
   (or one `.m4b` file per book), optionally inside author folders. Eject it, then plug it into the Pi.
   **Easiest, once BetterNotes is installed (steps 5 and 6):** after copying books onto the stick and plugging it in, run
   `cd ~/BetterNotes && git pull && ./scripts/usb-books.sh` and answer its questions. It does the rest of this
   step and the `.env` lines for you. Setting up from scratch? Either do the manual steps below now, or skip this step
   and run the script after step 6.
2. **On the Pi (manual way):** find its UUID:

```bash
lsblk -f        # the stick is usually sda1; note its UUID, e.g. 6A1B-2C3D
```

3. Run these, **replacing `6A1B-2C3D` with your UUID**:

```bash
sudo apt install -y exfatprogs
sudo mkdir -p /mnt/usb/stick
echo 'UUID=6A1B-2C3D /mnt/usb/stick auto ro,nofail,nosuid,nodev,noexec,uid=1000,gid=1000,umask=022,x-systemd.automount,x-systemd.idle-timeout=5min,x-systemd.device-timeout=5s 0 0' | sudo tee -a /etc/fstab
sudo findmnt --verify        # should say 0 parse errors
sudo systemctl daemon-reload
sudo systemctl start mnt-usb-stick.automount
ls /mnt/usb/stick            # your books should be listed
```

No stick? Make a folder on the SD card instead with `mkdir -p ~/audiobooks` and copy books into it
(WinSCP or FileZilla over SFTP to `pi.local` work from Windows).

## 5. Download and configure BetterNotes

```bash
sudo apt install -y git
cd ~
git clone -b main https://github.com/thispartyislame/BetterNotes.git
cd BetterNotes
cp .env.example .env
openssl rand -hex 24     # copy this: it's your server password
nano .env
```

If the repository is private, `git clone` asks for your GitHub username and a personal access token, not your password.

In `.env`, set:

```ini
BN_TOKEN=<the string from openssl>
VAPID_SUBJECT=mailto:<your email>
TZ=America/New_York

# With the USB stick:
BN_AUDIOBOOKS=/mnt/usb
BN_AUDIOBOOKS_SUBDIR=stick
BN_AUDIOBOOKS_PROPAGATION=rslave

# Without the stick, use this line instead of the three above:
# BN_AUDIOBOOKS=/home/<your-username>/audiobooks
```

If you also want Pi-hole for network-wide ad blocking, remove the `#` from these lines and fill them in:

```ini
COMPOSE_PROFILES=pihole
FTLCONF_webserver_api_password=<Pi-hole admin password>
PIHOLE_UPSTREAMS=1.1.1.1;1.0.0.1
PIHOLE_WEB_PORT=80
```

Save with **Ctrl+O**, **Enter**, then exit with **Ctrl+X**.

## 6. Start it

```bash
sudo ss -tulpn | grep ':53 '      # Pi-hole only: no output means the DNS port is free
docker compose up -d --build      # the first build takes about 5–10 minutes
docker compose ps                 # should say Up / healthy
docker compose logs betternotes | grep -i audiobooks
```

## 7. Try it
- Open `http://pi.local:8080` (or `http://PI_IP:8080`).
- Go to **Settings → Sync → Server password** and paste your `BN_TOKEN`.
  The status should say **Synced**, and **Books** should list your audiobooks.
- Pi-hole only: the admin page is `http://PI_IP/admin`. To send every device through it, set your router's
  DNS server to `PI_IP` and leave the second DNS box empty.

## 8. HTTPS and access from the gym (Tailscale)
You need this for installing the app on your iPhone's Home Screen, offline use, Apple Watch timer alerts
and access away from home.

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --accept-dns=false      # open the link it prints and log in
```

1. In the Tailscale admin console under **DNS**, turn on **MagicDNS** and **HTTPS Certificates**.
2. Run:

```bash
sudo tailscale serve --bg 8080
tailscale serve status            # shows https://pi.<something>.ts.net
```

3. Install Tailscale on your iPhone, open that `https://` address in Safari, and tap **Share → Add to Home Screen**.
4. Open the app from the Home Screen, go to the **Timer** tab and tap **Turn on alerts**.
   iOS 16.4 or later is needed for watch alerts.

**Note reminders** use these same alerts:
1. Open a note and tap the **bell** (or **⋯ → Remind me…**), then pick a time.
2. A reminder only reaches a device where alerts are turned on: **Timer → Turn on alerts** once per device,
   or the button in the reminder sheet. On iPhone that means the Home Screen app and iOS 16.4 or later.
3. The Pi sends reminders, so it needs to be running at the reminder time. If it was off, reminders up to
   24 hours late are still sent when it comes back on.

Moving a note to the trash stops its reminder. All upcoming reminders are listed under **☰ → Reminders**.

## 9. Nightly backups

```bash
cd ~/BetterNotes && ./scripts/install-backup-cron.sh
```

You should see `Nightly backup is set up`, then `Saved backups/betternotes-<date>.tar.gz` and `All good`.
From now on the Pi backs up your notes, workouts and listening positions every night at 03:00 into
`~/BetterNotes/backups/`. It keeps the newest 7 (they're small; the SD card is not). It's safe to run again;
it replaces an older backup line you may have added with `crontab -e`, so backups don't run twice.

These backups are still on the Pi's SD card. If the card dies they go with it, so also do step 10.

## 10. Back up to your PC

Your Windows PC copies the newest backup from the Pi once a day (at 12:00, or soon after you log in if the PC
was off then), checks it arrived intact, and keeps the newest 30 in a `BetterNotes-backups` folder in your user folder.
It works at home and, through Tailscale, away from home. Backed up: notes (including reminders),
workouts and listening positions. **Not** backed up: the audiobooks themselves, they're on the USB stick and your PC already has them.

One-time setup. The commands below are filled in for this Pi: username `thispartyislame`, name `host`,
home address `192.168.1.75`. **If your Pi is different** (for example you named it `pi` as in step 1),
swap in yours: your username, the hostname (it's also the Tailscale name) and `PI_IP` from step 2.

1. **On the Pi**, get the latest scripts and turn on nightly backups (step 9), if you haven't:
   ```bash
   cd ~/BetterNotes && git pull && ./scripts/install-backup-cron.sh
   ```
2. **On the PC**, open **PowerShell** (Start menu, type `PowerShell`, press Enter) and copy the two scripts from the Pi:
   ```powershell
   mkdir $HOME\BetterNotes-scripts -Force; cd $HOME\BetterNotes-scripts
   scp thispartyislame@host:BetterNotes/scripts/windows/*.ps1 .
   ```
   With your own names: `scp <user>@<name>:BetterNotes/scripts/windows/*.ps1 .` (for example `scp me@pi:...`).
   Type your Pi password when asked (nothing shows while you type). If it asks
   `Are you sure you want to continue connecting`, type `yes`. If the name isn't found, use the IP address
   instead (`192.168.1.75`, or your `PI_IP`).
3. Still in PowerShell, run the setup:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\setup-backup.ps1
   ```
   That uses this Pi's values (`host`, `192.168.1.75`, `thispartyislame`). With your own, add them like this:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\setup-backup.ps1 -PiHost <name> -FallbackHost <PI_IP> -User <user>
   ```
   for example `-PiHost pi -FallbackHost 192.168.1.50 -User me`. `-PiHost` is tried first (works at home and,
   with Tailscale on the PC, away from home); `-FallbackHost` is the home address, used if the name doesn't answer.
   The daily task remembers these values. To change them later, run the setup again with the new ones.
   `-ExecutionPolicy Bypass` lets this one script run without changing any Windows settings. No admin rights needed.
   Type your Pi password once more when asked. You should see `[1/4]` to `[4/4]`, then
   `OK: saved betternotes-<date>.tar.gz (... checksum verified)` and `All set.`

**Check it's working** (any time): open the folder with `explorer $HOME\BetterNotes-backups`. The newest
`betternotes-<date>.tar.gz` should be from last night. `pull-backup.log` in the same folder lists every copy;
`OK` lines are good. To copy one right now: in Task Scheduler (Start menu, type `Task Scheduler`) find
**BetterNotes backup**, right-click it and choose **Run**.

**Restore from a PC copy.** The Pi's data goes back to exactly what's in that backup; anything saved on the Pi
after it is removed from the Pi. Your phone and other devices keep their own copy, though: when they next sync,
any edit they hold that's newer than the backup is sent back to the Pi (last edit wins). So close BetterNotes on
your other devices first, and expect them to re-sync when you open them again.
1. On the PC, in PowerShell (use the file name you want to restore; with your own names, use `<user>@<name>` as in step 2):
   ```powershell
   scp $HOME\BetterNotes-backups\betternotes-20261220-030000.tar.gz thispartyislame@host:BetterNotes/backups/
   ```
2. On the Pi:
   ```bash
   cd ~/BetterNotes && ./scripts/restore.sh backups/betternotes-20261220-030000.tar.gz
   ```
   You should see `Saved the current data first: backups/before-restore-<date>.tar.gz`, then `Restored ...`.
   That `before-restore` file is the Pi's data from just before the restore. To undo, restore that file the
   same way. It isn't deleted automatically; remove it with `rm` once you're happy.
   It works even if the BetterNotes container doesn't exist yet (a new Pi, or after `docker compose down`):
   you'll see `No BetterNotes container yet ... Creating it...` first, which is normal.

**If it doesn't work**
- `pull-backup.log` says `could not reach the Pi`: the Pi is off, or the PC isn't on your home network and
  Tailscale isn't running on the PC. It tries again the next day; nothing to do if the Pi is back.
- It says `WARNING: the newest backup on the Pi is N days old`: the Pi's nightly backup stopped.
  On the Pi run `cd ~/BetterNotes && ./scripts/install-backup-cron.sh` and read what it says.
- `Permission denied (publickey)`: run the setup in step 3 again.
- `WARNING: only ... MB free on the SD card` in `~/BetterNotes/backups/backup.log`: free up space with
  `docker image prune -f && docker builder prune -f`.
- Restore says `Not enough free disk space to restore safely`: nothing was changed and BetterNotes kept running.
  Check with `df -h ~`, free space (`docker image prune -f && docker builder prune -f`, or `rm` old files listed by
  `ls -lh ~/BetterNotes/backups`), then run the restore again.
- Restore says `Restore cancelled before anything was changed`: something failed (it says what) before your data
  was touched, and BetterNotes was started again. Fix that (usually disk space, as above) and run it again.
- Restore says `Restore did not finish. BetterNotes is stopped`: run the `./scripts/restore.sh backups/before-restore-...`
  command it prints to put your data back as it was; that also starts BetterNotes again.
- To stop the daily copy: `powershell -ExecutionPolicy Bypass -File .\setup-backup.ps1 -Remove` (backups already on the PC stay).

**Updating later:**
```bash
cd ~/BetterNotes && git pull && docker compose up -d --build
docker image prune -f && docker builder prune -f    # remove old app versions, or the SD card fills up
```

## Swapping audiobooks on the stick
1. Pause playback and pull the stick out.
2. Add books on your laptop, eject it properly and plug it back in.
3. In **Books**, tap **Refresh**. If they don't show up, run `ls /mnt/usb/stick` on the Pi and tap Refresh again.

Don't rename a book's folder after you've started listening, or you'll lose your place in it.

## Listening without the Pi
In the player, tap **Download** (or ⋯ → Download to this device). A downloaded book plays from the phone at the gym,
with no Wi-Fi, or with the stick pulled out, and your place still syncs. On iPhone, keep the app open while a big book
downloads: iOS pauses it in the background and it picks up where it left off when you come back.
Settings → Audiobooks shows the space used and can remove all downloads.

## If something goes wrong
- **The build stops with "Killed":** redo the swap step, then run `docker compose up -d --build` again.
- **`is not a shared or slave mount`:** remove the `BN_AUDIOBOOKS_PROPAGATION` line from `.env` and run
  `docker compose up -d`. After swapping the stick you'll then need `docker compose restart betternotes`.
- **The internet stops for everyone (Pi-hole):** set the router's DNS back to automatic, then check `docker compose logs pihole`.
- **BetterNotes says "Needs server password":** paste `BN_TOKEN` from `.env` into **Settings → Sync → Server password**.
- **`pi.local` doesn't work:** use `PI_IP` instead.

More cases are in the troubleshooting table at the end of [PI-3B-SETUP.md](PI-3B-SETUP.md).
