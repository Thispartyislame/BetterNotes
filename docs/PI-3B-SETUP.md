# Raspberry Pi 3B: BetterNotes + Pi-hole, step by step

This guide sets up a Raspberry Pi 3B to run:

- **BetterNotes**: notes, workouts and the audiobook player, synced between your devices
- **Pi-hole**: blocks ads and trackers for every device on your home network

Both run in Docker, use little memory, and start by themselves after a power cut.
Plan on about an hour. Every command runs on the Pi over SSH unless the step says otherwise.

```
 Phone / laptop ──▶ router ──▶ Raspberry Pi 3B (wired)
                               ├─ BetterNotes  http://pi.local:8080   (https://pi.<tailnet>.ts.net with Tailscale)
                               ├─ Pi-hole      http://pi.local/admin  + DNS on port 53
                               └─ audiobooks   ~/audiobooks or a USB stick
```

---

## 1. What you need

- Raspberry Pi 3B (or 3B+) with its **5 V 2.5 A micro-USB power supply**. A weak phone charger causes random crashes.
- **microSD card, 32 GB or larger, rated A1 or A2** (e.g. SanDisk Extreme or Samsung EVO).
- **Ethernet cable** to your router. Pi-hole should be wired: the 3B's Wi-Fi is slow and drops more often.
- Optional: a **USB flash stick** for audiobooks, if they don't fit on the card or you'd rather load books from your laptop (section 13).
- A computer to flash the card and type commands from.

The 3B has 1 GB of memory. BetterNotes (~60 MB), Pi-hole (~100 MB) and Tailscale (~30 MB) fit easily
**as long as you use the Lite OS without a desktop**.

## 2. Install the operating system

On your computer:

1. Install **Raspberry Pi Imager** from raspberrypi.com/software.
2. Choose **Raspberry Pi 3**, then **Raspberry Pi OS (other) → Raspberry Pi OS Lite (64-bit)**, then your SD card.
3. When it asks about OS customisation, choose **Edit settings**:
   - Hostname: `pi`
   - A username and a password you'll remember
   - Your time zone
   - **Services** tab: **Enable SSH** (password authentication)
   - Skip Wi-Fi if you're using Ethernet
4. Write the card, put it in the Pi, plug in Ethernet, then power.

Give it two or three minutes to boot, then from your computer's terminal (PowerShell on Windows):

```bash
ssh <your-username>@pi.local
```

If `pi.local` isn't found, look for the Pi's IP address in your router's device list and use `ssh <user>@192.168.x.x`.

Update everything:

```bash
sudo apt update && sudo apt full-upgrade -y && sudo reboot
```

Wait a minute and SSH back in.

## 3. Give the Pi a fixed address

Pi-hole answers DNS for your whole network, so its address must never change.

**Best: a DHCP reservation in your router.** In your router's admin page (often `192.168.1.1` or `192.168.0.1`),
find **DHCP reservation**, **Address reservation** or **Static lease**, and reserve the Pi's current address.
Check the address with:

```bash
hostname -I        # the first number, e.g. 192.168.1.50
```

Write it down. This guide calls it **`PI_IP`**.

Then make the Pi itself look things up with a public DNS server rather than through Pi-hole. Otherwise
it can't download updates while Pi-hole is stopped:

```bash
nmcli -t -f NAME con show --active          # e.g. "Wired connection 1"
sudo nmcli con mod "Wired connection 1" ipv4.ignore-auto-dns yes ipv4.dns "1.1.1.1 1.0.0.1"
sudo nmcli con up "Wired connection 1"
```

## 4. More swap (one-time, for the 1 GB Pi 3B)

This stops the first build from running out of memory.

```bash
if [ -f /etc/dphys-swapfile ]; then
  sudo dphys-swapfile swapoff
  sudo sed -i 's/^#\?CONF_SWAPSIZE=.*/CONF_SWAPSIZE=1024/' /etc/dphys-swapfile
  sudo dphys-swapfile setup && sudo dphys-swapfile swapon
fi
free -h            # "Swap" should show about 1.0Gi (newer OS versions manage swap themselves; that's fine too)
```

## 5. Install Docker

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER
exit
```

SSH back in so the group change applies, then check that it works:

```bash
docker run --rm hello-world
```

## 6. Put your audiobooks on the Pi

**Option A: on the SD card.** Create the folder:

```bash
mkdir -p ~/audiobooks
```

Then copy books from your computer (run this **on your computer**, not the Pi):

```bash
scp -r "Andy Weir/Project Hail Mary" <user>@pi.local:~/audiobooks/
```

On Windows, **WinSCP** or **FileZilla** (SFTP to `pi.local`) let you drag and drop instead.

**Option B: on a USB stick.** Handy if you'd rather copy books from your laptop: pull the stick,
copy books onto it, plug it back in. Set it up with [section 13](#13-audiobooks-on-a-usb-stick),
steps 13.1 to 13.3, now; then come back here. Step 7 tells you which `.env` lines to set.

Layout: one folder per book (or one `.m4b` file per book), optionally inside author folders. See
[HOME-SERVER.md → Audiobooks](HOME-SERVER.md#audiobooks).

## 7. Download BetterNotes and configure it

```bash
sudo apt install -y git
cd ~
git clone -b main https://github.com/thispartyislame/BetterNotes.git
cd BetterNotes
cp .env.example .env
openssl rand -hex 24          # copy this: it's your BetterNotes server password (BN_TOKEN)
nano .env
```


In `nano`, set these lines. Remove the `#` from the start of the Pi-hole lines.

```ini
BN_TOKEN=<the long random string from openssl>
VAPID_SUBJECT=mailto:<your email>
TZ=America/New_York                       # your time zone
BN_AUDIOBOOKS=/home/<your-username>/audiobooks      # USB stick: use the three lines from step 13.4 instead

COMPOSE_PROFILES=pihole
FTLCONF_webserver_api_password=<a password for the Pi-hole admin page>
PIHOLE_UPSTREAMS=1.1.1.1;1.0.0.1
PIHOLE_WEB_PORT=80
```

Save with **Ctrl+O**, **Enter**, then exit with **Ctrl+X**.

## 8. Start everything

First, make sure nothing else is using the DNS port (no output means it's free):

```bash
sudo ss -tulpn | grep ':53 '
```

Then start:

```bash
docker compose up -d --build       # the first build takes about 5–10 minutes on a 3B
docker compose ps                  # both "betternotes" and "pihole" should say Up / healthy
docker compose logs betternotes | tail
```

The BetterNotes log should include a line like `Audiobooks: 12 found in /audiobooks`.

## 9. Try it out

On any device at home:

- **BetterNotes:** `http://pi.local:8080` (or `http://PI_IP:8080`). Open **Settings → Sync** and paste your `BN_TOKEN`
  into **Server password**. The sidebar should say **Synced** with a cloud icon (on a phone, check the sync chip in the
  top bar), and **Books** should list your audiobooks.
- **Pi-hole admin page:** `http://PI_IP/admin`. Log in with the password from `.env`.
- **Check that Pi-hole blocks.** On your computer:
  ```bash
  nslookup doubleclick.net PI_IP      # should answer 0.0.0.0
  ```

## 10. Send your whole network through Pi-hole

In your router's admin page, find the **DHCP / LAN settings** and set **DNS server** to `PI_IP`.
Leave any second DNS box **empty** (or put `PI_IP` there too). If it's set to something like 8.8.8.8,
devices will sometimes skip Pi-hole and ads leak through.

Then reconnect your devices (turn Wi-Fi off and on), or wait for them to renew. The Pi-hole dashboard
should start showing queries from them.

**If your router won't let you change DNS** (some ISP routers), set DNS by hand on each device to `PI_IP`.
On iPhone: **Settings → Wi-Fi → (i) → Configure DNS → Manual**.

**To undo,** set the router's DNS back to automatic.

## 11. HTTPS and access from anywhere (Tailscale, recommended)

Plain `http://` works for notes, workouts and audiobooks at home. HTTPS adds:
- installing BetterNotes to your phone's Home Screen with offline mode
- Apple Watch timer alerts and note reminders (see "Note reminders" below)
- access from the gym or work without opening ports on your router

On the Pi:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --accept-dns=false      # open the link it prints and log in
```

`--accept-dns=false` stops Tailscale from changing the Pi's own DNS, which would interfere with Pi-hole.

In the Tailscale admin console (login.tailscale.com → **DNS**), turn on **MagicDNS** and **HTTPS Certificates**. Then:

```bash
sudo tailscale serve --bg 8080
tailscale serve status            # shows your address, e.g. https://pi.tail1234.ts.net
```

Install the Tailscale app on your phone and laptop, sign in with the same account, and open that
`https://` address. On iPhone, tap **Share → Add to Home Screen** so it works like an app.

**Apple Watch alerts:** open the app from the Home Screen, go to the **Timer** tab and tap **Turn on alerts**
(iOS 16.4 or later). Do this once on each device that should get alerts.

**Note reminders:** open a note, tap the **bell** (or **⋯ → Remind me…**) and pick a time.
- The reminder reaches only devices where alerts are on (Timer tab **Turn on alerts**, or the button in the
  reminder sheet). On iPhone that needs the Home Screen app and iOS 16.4 or later.
- The Pi sends reminders, so it must be running at the reminder time. If it was off, reminders up to 24 hours
  late are still sent when it comes back on.
- Moving a note to the trash stops its reminder. **☰ → Reminders** lists all of them.

**Optional: ad blocking away from home too.** Run `tailscale ip -4` on the Pi to get its 100.x.y.z address.
In the Tailscale admin console go to **DNS → Nameservers → Add nameserver → Custom**, enter that address,
and turn on **Override local DNS**. Your phone then uses Pi-hole whenever Tailscale is connected.
If the Pi goes offline, those devices lose DNS until you switch Tailscale off, so only do this once things are stable.

## 12. Keep it running

**Updates (monthly is fine):**
```bash
cd ~/BetterNotes
git pull
docker compose pull --ignore-buildable    # newer Pi-hole image (does nothing without Pi-hole)
docker compose up -d --build
docker image prune -f && docker builder prune -f    # remove old app versions and build leftovers
df -h /                             # "Use%" should stay below about 90%
sudo apt update && sudo apt full-upgrade -y
```
Don't skip the clean-up line: every update leaves the previous version on the SD card, and a small card (8 GB) fills up.
It never removes your notes, `.env`, backups or the running app. If the build itself fails, the version you had keeps running.

**Nightly BetterNotes backup:**
```bash
cd ~/BetterNotes && ./scripts/install-backup-cron.sh
```
You should see `Nightly backup is set up` and `All good`. Every night at 03:00 the Pi saves your notes, workouts and
listening positions to `~/BetterNotes/backups/` (the newest 7 are kept; set `BN_BACKUP_KEEP` in `.env` for more).
It's safe to run again, and it replaces a backup line you added earlier with `crontab -e`, so backups don't run twice.
Audiobooks are not in the backup; they're on the stick.

**Copy backups off the Pi:** backups on the SD card are lost if the card fails. Have your Windows PC fetch one every day:
follow **"10. Back up to your PC"** in [PI-QUICKSTART.md](PI-QUICKSTART.md#10-back-up-to-your-pc). It's three commands,
and it also shows how to restore from a PC copy.

**Restore a backup:** close BetterNotes on your other devices, then `cd ~/BetterNotes && ./scripts/restore.sh backups/<file>.tar.gz`.
It first saves the current data as `backups/before-restore-<date>.tar.gz` (restore that file to undo; delete it
yourself when you're happy), then makes the Pi's data exactly the backup. Devices keep their own copy: when they next
sync, any edit they hold that's newer than the backup is sent back to the Pi (last edit wins).
It checks free disk space before stopping anything, and if something fails before your data is touched it starts
BetterNotes again and says what went wrong (messages explained in PI-QUICKSTART.md, "If it doesn't work").

**Pi-hole backup:** in the admin page, **Settings → Teleporter → Export** saves your block lists and settings to a file.

**Restart everything:** `cd ~/BetterNotes && docker compose restart`. Both services also start by themselves after a reboot.

## 13. Audiobooks on a USB stick

Use a USB flash stick (any size; 32 GB holds a few hundred books) for your audiobooks and manage them
from your laptop: pull the stick out, copy books onto it, plug it back into the Pi. The Pi only **reads**
the stick. Your notes, workouts, listening positions and backups stay on the SD card.

> **Only audiobooks go on the stick.** Don't move BetterNotes' data (`betternotes-data`) or backups onto it:
> a stick that gets pulled out regularly, formatted for a laptop (exFAT/FAT32), can't keep Linux file
> permissions and is easily damaged if it's removed while being written to.

> **Easiest:** after copying books onto the stick (13.1) and plugging it into the Pi, run
>
> ```bash
> cd ~/BetterNotes && git pull && ./scripts/usb-books.sh
> ```
>
> It finds the stick, asks you to confirm it (answer `y`), asks for your password, then does 13.2 to 13.4 for you:
> it mounts the stick read-only at `/mnt/usb/stick`, sets the three `.env` lines and restarts BetterNotes. It never
> formats or writes to the stick, backs up `/etc/fstab` first, and is safe to run again (for example with a new stick,
> or to upgrade from the older `/mnt/audiobooks` setup). It ends with `BetterNotes says:` and a line like
> `Audiobooks: 12 found in /audiobooks/stick`. Several USB drives plugged in? It lists them and asks for a number.
> The manual steps below do the same thing, if you prefer them or the script stops with a message you can't fix.

Good to know first:
- A flash stick runs fine on the Pi's own power. If the Pi ever shows a lightning-bolt or "under-voltage"
  warning, run `vcgencmd get_throttled`: `throttled=0x0` is good; anything else means use the official 2.5 A supply.
- **FAT32 or exFAT both work.** Many sticks come as FAT32, which **can't hold a file bigger than 4 GB**
  (some long `.m4b` books are). If a book won't copy, reformat the stick as **exFAT** on your laptop.
  **Formatting erases everything on the stick.** Windows: File Explorer → right-click the stick → **Format** →
  File system **exFAT**. Mac: **Disk Utility** → select the stick → **Erase** → Format **ExFAT**, Scheme **Master Boot Record**.
- Don't format it for Linux (ext4): your laptop couldn't write to it any more.

### 13.1 Put books on the stick (on your laptop)

Use the same layout as the audiobooks folder, starting at the top of the stick:

```
USB stick/
  Andy Weir/
    Project Hail Mary/     01.mp3, 02.mp3 … (and cover.jpg if you have one)
  Frank Herbert - Dune.m4b
```

Then **eject** it before pulling it out (Windows: **Eject** in File Explorer; Mac: the ⏏ button in Finder).

### 13.2 Find the stick on the Pi

Plug it into the Pi and run:

```bash
lsblk -f
```

You should see something like this (the SD card is `mmcblk0`; the stick is usually `sda`):

```
NAME        FSTYPE FSVER LABEL UUID                                 FSAVAIL FSUSE% MOUNTPOINTS
sda
└─sda1      exfat  1.0   BOOKS 6A1B-2C3D
mmcblk0
├─mmcblk0p1 vfat   FAT32 bootfs ...
└─mmcblk0p2 ext4   1.0   rootfs ...
```

Write down the **UUID** of the stick's partition (`sda1`), e.g. `6A1B-2C3D`. `FSTYPE` will be `exfat` or `vfat` (FAT32).
If the stick doesn't appear, unplug it, plug it back in and run `dmesg | tail` to see what the Pi says.

### 13.3 Have the Pi mount it by itself (read-only)

Copy these one at a time. In the third command, **replace `6A1B-2C3D` with your UUID**:

```bash
sudo apt install -y exfatprogs              # exFAT tools (the exFAT driver itself is built into the OS)
sudo mkdir -p /mnt/usb/stick
echo 'UUID=6A1B-2C3D /mnt/usb/stick auto ro,nofail,nosuid,nodev,noexec,uid=1000,gid=1000,umask=022,x-systemd.automount,x-systemd.idle-timeout=5min,x-systemd.device-timeout=5s 0 0' | sudo tee -a /etc/fstab
sudo findmnt --verify                       # with the stick plugged in: "0 parse errors, 0 errors"
sudo systemctl daemon-reload
sudo systemctl start mnt-usb-stick.automount
ls /mnt/usb/stick                           # your books should be listed
findmnt /mnt/usb/stick                      # an "autofs" line, then an exfat (or vfat) line with "ro"
```

What the options do:
- `ro`: read-only. The Pi never writes to the stick, so pulling it out can't damage it.
- `nofail`, `x-systemd.device-timeout=5s`: the Pi still starts normally when the stick isn't plugged in.
- `x-systemd.automount`: the stick is mounted **when something looks at it**, so it comes back by itself
  after you plug it in again. `x-systemd.idle-timeout=5min` unmounts it again after 5 idle minutes.
- `uid=1000,gid=1000,umask=022`: every file is readable by BetterNotes, which runs as user 1000 in its container.

If you made a mistake in `/etc/fstab`, fix it with `sudo nano /etc/fstab` (the line is at the bottom), then
run `sudo systemctl daemon-reload` and `sudo systemctl restart mnt-usb-stick.automount`.

> **Upgrading from the older guide** (stick mounted at `/mnt/audiobooks`)? Run `sudo umount /mnt/audiobooks`,
> delete that line with `sudo nano /etc/fstab`, then do this step and the next. Until you do, the old setup keeps
> working as before, but BetterNotes only notices a swapped stick after `docker compose restart betternotes`.

### 13.4 Point BetterNotes at the stick

```bash
cd ~/BetterNotes
nano .env
```

Set (or add) these three lines and save (**Ctrl+O**, **Enter**, **Ctrl+X**):

```ini
BN_AUDIOBOOKS=/mnt/usb
BN_AUDIOBOOKS_SUBDIR=stick
BN_AUDIOBOOKS_PROPAGATION=rslave
```

Then:

```bash
docker compose up -d
docker compose logs betternotes | grep -i audiobooks
```

You should see `Audiobooks folder: /audiobooks/stick` and `Audiobooks: 12 found in /audiobooks/stick`.

Why three lines? BetterNotes is given the folder **above** the stick (`/mnt/usb`), and `rslave` tells Docker to
pass on anything that gets mounted inside it. That way the container sees the stick leave and come back.
If it were given the stick's own folder, it would keep showing the old (or an empty) stick until restarted.
If your books are in a folder on the stick, e.g. `Audiobooks`, use `BN_AUDIOBOOKS_SUBDIR=stick/Audiobooks`.

### 13.5 Swapping books

1. Pause any book that's playing.
2. Pull the stick out. While it's out, **Books** shows no books from the Pi (books saved on the device itself stay),
   and opening Books can take about 5 seconds while the Pi checks for the stick. Your listening positions are kept.
3. Add or remove books on your laptop, then eject the stick properly.
4. Plug it back into the Pi, open **Books** and press **Refresh**. Your books are back, with your place in each.

If you'd like to unmount it first: `sudo umount /mnt/usb/stick` (if it says "target is busy", pause playback and
try again). Because it's read-only, pulling it without this is safe too.

**Don't rename or move a book's folder (or a single `.m4b` file) once you've started listening.** BetterNotes
recognises a book by its folder path or file name on the stick. A renamed book shows up as a new, unstarted book
and you lose your place. Adding and removing other books is fine.

Laptop leftovers are ignored: Mac's `._…` and `.DS_Store` files (anything starting with a dot) and Windows'
`System Volume Information` and `$RECYCLE.BIN` folders.

## 14. Send notes to the dashboard (optional)

If you also run the dashboard app on this Pi (port 8081), BetterNotes can turn a note into a dashboard project.
Skip this section if you don't; nothing changes until you set it up.

**What gets sent:** the note's title, its first paragraph, its unticked checklist items (as tasks) and a link back to the
note. It's one-way: ticking tasks in the dashboard never edits the note.

1. **Update the dashboard first**, to the version that can receive notes from BetterNotes.
2. **Check the dashboard's settings:**
   ```bash
   sudo nano /etc/dashboard/dashboard.env
   ```
   - `DASHBOARD_API_TOKEN` must have a value. If it's empty, make one with `openssl rand -hex 24`. You need the same value in step 4.
   - Add `DASHBOARD_PUBLIC_URL`: the address you open the dashboard at on your phone, which is its Tailscale HTTPS
     address on port 8443 (`tailscale serve status` lists your addresses). Without it, **Open in dashboard** points at an
     address that only works on the Pi.
     ```ini
     DASHBOARD_PUBLIC_URL=https://pi.<tailnet>.ts.net:8443
     ```
3. **Restart the dashboard:**
   ```bash
   sudo systemctl restart dashboard
   ```
4. **Tell BetterNotes about it.** Run `cd ~/BetterNotes && nano .env` and add these two lines:
   ```ini
   DASHBOARD_URL=http://host.docker.internal:8081
   DASHBOARD_API_TOKEN=<the same token as in step 2>
   ```
   Keep `host.docker.internal` as it is: it means "the Pi itself" from inside the container. Then:
   ```bash
   docker compose up -d
   ```
   If your BetterNotes is older than this feature, use `git pull && docker compose up -d --build` instead.
5. **Try it.** Close and reopen BetterNotes, open a note, tap **⋯ → Send to dashboard** and pick a group.
   The project should appear in the dashboard.

> **Don't expose port 8081 to the internet:** no port forwarding on your router. Use Tailscale to reach the dashboard
> away from home. Treat the token like a password.
>
> Set a BetterNotes server password too (`BN_TOKEN`, step 7). Without one, anyone who can open BetterNotes on your network
> can also send projects to the dashboard.

**To turn it off,** empty both lines in `.env` and run `docker compose up -d`.

**If it doesn't work,** run this check on the Pi. It asks the dashboard for its groups from inside the BetterNotes
container, and doesn't print the token:

```bash
cd ~/BetterNotes
docker compose exec betternotes node -e 'fetch(process.env.DASHBOARD_URL.replace(/[/]+$/, "") + "/api/v1/groups", {redirect: "manual", signal: AbortSignal.timeout(10000), headers: {Authorization: "Bearer " + process.env.DASHBOARD_API_TOKEN}}).then(r => console.log("Dashboard answered:", r.status), e => console.log("No answer:", e.cause?.code || e.name))'
```

`Dashboard answered: 200` means the connection and token are fine. For anything else, see the table below.

## Troubleshooting

| Problem | Fix |
|---|---|
| `address already in use` for port 53 | Something else is a DNS server. Run `sudo ss -tulpn \| grep ':53 '` to see what, and stop or disable it. |
| `address already in use` for port 80 | Set `PIHOLE_WEB_PORT=8082` in `.env`, run `docker compose up -d`, then use `http://PI_IP:8082/admin`. (Not 8081: the dashboard in section 14 uses it.) |
| The build stops with "Killed" | Not enough memory. Redo step 4, then `docker compose up -d --build` again. |
| `no space left on device`, or the SD card is nearly full (`df -h /`) | `docker image prune -f && docker builder prune -f`, then `sudo apt clean`, then try again. Old `before-restore-*` files in `~/BetterNotes/backups` can go too. Don't use `docker system prune`: it also removes stopped containers. |
| Can't log in to Pi-hole | Set `FTLCONF_webserver_api_password` in `.env` (letters and digits only; `$` and `#` have a special meaning there), then `docker compose up -d`. |
| Ads still appear | Check that the router's second DNS box is empty, turn off "Secure DNS" / DNS-over-HTTPS in the browser, and turn off iCloud Private Relay. Some ads (YouTube, for example) can't be blocked by DNS. |
| Internet stops working for everyone | Pi-hole is down. Quick fix: set the router's DNS back to automatic. Then `docker compose logs pihole` on the Pi. |
| No books in **Books** | Check `BN_AUDIOBOOKS` in `.env`, run `ls` on that folder, press **Refresh**, and look at `docker compose logs betternotes`. |
| Books are empty after plugging the stick back in | Press **Refresh** in Books. Still empty? On the Pi run `ls /mnt/usb/stick` (it mounts the stick), then **Refresh** again. Check `findmnt /mnt/usb/stick` and `docker compose logs betternotes \| tail`. |
| `docker compose up` says `is not a shared or slave mount` | Remove the `BN_AUDIOBOOKS_PROPAGATION` line from `.env` and run `docker compose up -d`. Books still work, but after swapping the stick run `docker compose restart betternotes`. |
| A big `.m4b` won't copy onto the stick | The stick is FAT32 (4 GB file limit). Reformat it as exFAT on your laptop (section 13). |
| Lightning bolt / under-voltage warning | `vcgencmd get_throttled` should say `throttled=0x0`. Use the official 2.5 A supply; a hard drive (not a flash stick) may need a powered USB hub. |
| No **Send to dashboard** in the note's **⋯** menu | Close and reopen the app. Still missing? Check that both `DASHBOARD_` lines in `~/BetterNotes/.env` have a value and no `#` in front, then `docker compose up -d`. `curl -s http://localhost:8080/api/health` should include `"dashboard":true`; if it has no `dashboard` at all, update BetterNotes (section 12). |
| Sending a note says the dashboard can't be reached, or the section 14 check says `No answer` | Check it's running: `systemctl status dashboard`. Then `sudo ss -tlnp \| grep 8081`: if it shows only `127.0.0.1:8081`, the dashboard accepts connections only from the Pi itself, not from Docker. It has to listen on an address Docker can reach. If that looks right, a firewall on the Pi may be blocking Docker from port 8081. |
| Sending a note says the token is wrong, or the section 14 check says `401` | `DASHBOARD_API_TOKEN` must be identical in `/etc/dashboard/dashboard.env` and `~/BetterNotes/.env`. Then run `sudo systemctl restart dashboard` and, in `~/BetterNotes`, `docker compose up -d`. A `503` means the dashboard has no token set. |
| BetterNotes says **Needs server password** | Paste `BN_TOKEN` from `.env` into **Settings → Sync → Server password**. |
| `pi.local` doesn't work | Use `PI_IP` instead. Some Windows and Android devices don't support `.local` names. |
| Everything is slow | `docker stats` shows what's using memory. Make sure you installed the **Lite** OS. |
