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
                               └─ audiobooks   ~/audiobooks or a USB drive
```

---

## 1. What you need

- Raspberry Pi 3B (or 3B+) with its **5 V 2.5 A micro-USB power supply**. A weak phone charger causes random crashes.
- **microSD card, 32 GB or larger, rated A1 or A2** (e.g. SanDisk Extreme or Samsung EVO).
- **Ethernet cable** to your router. Pi-hole should be wired: the 3B's Wi-Fi is slow and drops more often.
- Optional: a **USB drive** for audiobooks, if they don't fit on the card.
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

**Option B: on a USB drive.** Copy the books onto the drive from your computer, plug it into the Pi, then:

```bash
lsblk -f                                   # find it, e.g. sda1, and note its UUID
sudo mkdir -p /mnt/audiobooks
echo 'UUID=<the-uuid> /mnt/audiobooks auto defaults,nofail 0 0' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload && sudo mount -a
ls /mnt/audiobooks                         # your books should be listed
```

`nofail` lets the Pi still boot if the drive is unplugged.

Layout: one folder per book (or one `.m4b` file per book), optionally inside author folders. See
[HOME-SERVER.md → Audiobooks](HOME-SERVER.md#audiobooks).

## 7. Download BetterNotes and configure it

```bash
sudo apt install -y git
cd ~
git clone -b claude/loving-pascal-lmy76v https://github.com/thispartyislame/BetterNotes.git
cd BetterNotes
cp .env.example .env
openssl rand -hex 24          # copy this: it's your BetterNotes server password (BN_TOKEN)
nano .env
```

> Once this branch is merged into the repository's main branch, you can drop `-b claude/loving-pascal-lmy76v`.

In `nano`, set these lines. Remove the `#` from the start of the Pi-hole lines.

```ini
BN_TOKEN=<the long random string from openssl>
VAPID_SUBJECT=mailto:<your email>
TZ=America/New_York                       # your time zone
BN_AUDIOBOOKS=/home/<your-username>/audiobooks      # or /mnt/audiobooks for a USB drive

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
- Apple Watch timer alerts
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

**Optional: ad blocking away from home too.** Run `tailscale ip -4` on the Pi to get its 100.x.y.z address.
In the Tailscale admin console go to **DNS → Nameservers → Add nameserver → Custom**, enter that address,
and turn on **Override local DNS**. Your phone then uses Pi-hole whenever Tailscale is connected.
If the Pi goes offline, those devices lose DNS until you switch Tailscale off, so only do this once things are stable.

## 12. Keep it running

**Updates (monthly is fine):**
```bash
cd ~/BetterNotes
git pull
docker compose pull                 # newer Pi-hole image
docker compose up -d --build
docker image prune -f               # free up space from old images
sudo apt update && sudo apt full-upgrade -y
```

**Nightly BetterNotes backup:**
```bash
crontab -e
# add this line:
0 3 * * * cd /home/<your-username>/BetterNotes && ./scripts/backup.sh >> backups/backup.log 2>&1
```
Now and then, copy the files in `~/BetterNotes/backups/` off the Pi.

**Pi-hole backup:** in the admin page, **Settings → Teleporter → Export** saves your block lists and settings to a file.

**Restart everything:** `cd ~/BetterNotes && docker compose restart`. Both services also start by themselves after a reboot.

## Troubleshooting

| Problem | Fix |
|---|---|
| `address already in use` for port 53 | Something else is a DNS server. Run `sudo ss -tulpn \| grep ':53 '` to see what, and stop or disable it. |
| `address already in use` for port 80 | Set `PIHOLE_WEB_PORT=8081` in `.env`, run `docker compose up -d`, then use `http://PI_IP:8081/admin`. |
| The build stops with "Killed" | Not enough memory. Redo step 4, then `docker compose up -d --build` again. |
| Can't log in to Pi-hole | `docker exec -it pihole pihole setpassword` |
| Ads still appear | Check that the router's second DNS box is empty, turn off "Secure DNS" / DNS-over-HTTPS in the browser, and turn off iCloud Private Relay. Some ads (YouTube, for example) can't be blocked by DNS. |
| Internet stops working for everyone | Pi-hole is down. Quick fix: set the router's DNS back to automatic. Then `docker compose logs pihole` on the Pi. |
| No books in **Books** | Check `BN_AUDIOBOOKS` in `.env`, run `ls` on that folder, press **Refresh**, and look at `docker compose logs betternotes`. |
| BetterNotes says **Needs server password** | Paste `BN_TOKEN` from `.env` into **Settings → Sync → Server password**. |
| `pi.local` doesn't work | Use `PI_IP` instead. Some Windows and Android devices don't support `.local` names. |
| Everything is slow | `docker stats` shows what's using memory. Make sure you installed the **Lite** OS. |
