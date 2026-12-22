#!/usr/bin/env bash
# Set up "Audiobooks on a USB stick" (docs/PI-3B-SETUP.md, section 13) in one go.
#
#   cd ~/BetterNotes && git pull && ./scripts/usb-books.sh            (finds the stick by itself)
#   ./scripts/usb-books.sh /dev/sda1                                  (or name the partition)
#
# What it does: mounts the stick read-only at /mnt/usb/stick (automatically, also after you
# unplug it and plug it back in), points BetterNotes at it in .env and restarts BetterNotes.
# It never formats or writes to the stick. Safe to run again, e.g. after switching to a new stick.
#
# Run it as your normal user (not with sudo); it asks for your password when it needs it.
# For testing only: BN_FSTAB=/path/to/copy edits that file instead of /etc/fstab.
set -euo pipefail

MNT=/mnt/usb/stick
MNT_PARENT=/mnt/usb
OLD_MNT=/mnt/audiobooks            # mount point used by the older guide
UNIT=mnt-usb-stick
FSTAB=${BN_FSTAB:-/etc/fstab}
OPTS=ro,nofail,nosuid,nodev,noexec,uid=1000,gid=1000,umask=022,x-systemd.automount,x-systemd.idle-timeout=5min,x-systemd.device-timeout=5s

say()  { printf '%s\n' "$*"; }
die()  { printf '\nStopped: %s\n' "$*" >&2; exit 1; }
ask()  { # ask "question" default(y|n) -> returns 0 for yes
  local reply
  read -r -p "$1 " reply || reply=
  reply=${reply:-$2}
  [[ $reply == [yY]* ]]
}
on_error() {
  printf '\nSomething went wrong (line %s, exit code %s). Nothing on the stick itself was changed.\n' "$1" "$2" >&2
  printf 'You can run this script again, or follow docs/PI-3B-SETUP.md section 13 by hand.\n' >&2
}
trap 'on_error "$LINENO" "$?"' ERR

TMP=
STOPPED=      # 1 while this script has BetterNotes stopped
on_exit() {
  [[ -z $TMP ]] || rm -rf "$TMP"
  [[ -n $STOPPED ]] || return 0
  # Docker doesn't start a stopped container by itself, not even after a reboot.
  if docker compose start betternotes >/dev/null 2>&1; then
    say "BetterNotes was started again." >&2
  else
    say "BetterNotes is stopped. Start it with: cd $ROOT && docker compose up -d" >&2
  fi
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

usage() {
  say "Usage: ./scripts/usb-books.sh [/dev/sdXN]"
  say "Mounts your audiobook USB stick read-only at $MNT and points BetterNotes at it."
}

case ${1:-} in
  -h|--help) usage; exit 0 ;;
  ''|/dev/*) ;;
  *) usage; exit 1 ;;
esac

# ---- 0. Preflight -----------------------------------------------------------------------
if [[ $(id -u) -eq 0 ]]; then
  die "please run this as your normal user, without sudo:
  cd ~/BetterNotes && ./scripts/usb-books.sh
(It asks for your password itself when it needs it.)"
fi

ROOT=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)
cd "$ROOT"
[[ -f docker-compose.yml ]] || die "can't find docker-compose.yml next to this script (looked in $ROOT)."

for c in lsblk findmnt sudo systemctl awk; do
  command -v "$c" >/dev/null || die "the command '$c' is missing on this system."
done
docker compose version >/dev/null 2>&1 || die "'docker compose' doesn't work yet. Finish the Docker step of the guide first
(if you just installed Docker: log out and back in, then try again)."

# ---- 1. Find the stick --------------------------------------------------------------------
# One line per block device, as KEY="value" pairs (spaces in labels come out as \x20).
field() { # field KEY line
  local re="(^| )$1=\"([^\"]*)\""
  if [[ $2 =~ $re ]]; then printf '%b' "${BASH_REMATCH[2]}"; fi
}

LSBLK=$(lsblk -Ppno NAME,TYPE,FSTYPE,UUID,LABEL,SIZE,TRAN,RM,PKNAME,MOUNTPOINT 2>/dev/null) \
  || die "couldn't list the drives (lsblk failed)."

# Disks that hold the running system (never offer those).
declare -A SYSDISK=() DISK_TRAN=() DISK_RM=() HAS_PARTS=()
while IFS= read -r l; do
  [[ -n $l ]] || continue
  name=$(field NAME "$l"); type=$(field TYPE "$l"); pk=$(field PKNAME "$l"); mp=$(field MOUNTPOINT "$l")
  if [[ $type == disk ]]; then
    DISK_TRAN[$name]=$(field TRAN "$l"); DISK_RM[$name]=$(field RM "$l")
  fi
  [[ $type == part && -n $pk ]] && HAS_PARTS[$pk]=1
  case $mp in /|/boot|/boot/*|/usr|/var|/home|'[SWAP]') SYSDISK[${pk:-$name}]=1 ;; esac
done <<<"$LSBLK"

CANDS=()
while IFS= read -r l; do
  [[ -n $l ]] || continue
  name=$(field NAME "$l"); type=$(field TYPE "$l"); pk=$(field PKNAME "$l")
  disk=$name; [[ $type == part ]] && disk=$pk
  [[ $type == part || ( $type == disk && -z ${HAS_PARTS[$name]:-} ) ]] || continue
  [[ $name == *mmcblk* || $name == */zram* || $name == */loop* ]] && continue
  [[ -z ${SYSDISK[$disk]:-} ]] || continue
  tran=$(field TRAN "$l"); rm=$(field RM "$l")
  [[ -z $tran ]] && tran=${DISK_TRAN[$disk]:-}
  [[ $rm != 1 ]] && rm=${DISK_RM[$disk]:-0}
  [[ $tran == usb || $rm == 1 ]] || continue
  CANDS+=("$l")
done <<<"$LSBLK"

describe() { # describe line -> "/dev/sda1, label BOOKS, 58.6G, exfat"
  local label fs
  label=$(field LABEL "$1"); fs=$(field FSTYPE "$1")
  printf '%s, label %s, %s, %s' "$(field NAME "$1")" "${label:-(none)}" "$(field SIZE "$1")" "${fs:-no filesystem}"
}

PICK=
if [[ -n ${1:-} ]]; then
  [[ $1 == *mmcblk* ]] && die "$1 is the SD card the Pi runs from. Pick the USB stick (usually /dev/sda1)."
  while IFS= read -r l; do
    [[ $(field NAME "$l") == "$(readlink -f "$1")" ]] && PICK=$l
  done <<<"$LSBLK"
  [[ -n $PICK ]] || die "$1 doesn't exist. Run 'lsblk -f' to see the drives (the stick is usually /dev/sda1)."
  pk=$(field PKNAME "$PICK"); [[ -n ${SYSDISK[${pk:-$(field NAME "$PICK")}]:-} ]] \
    && die "$1 is on the drive the Pi runs from. Pick the USB stick instead."
elif [[ ${#CANDS[@]} -eq 0 ]]; then
  die "no USB stick found.
  1. Plug the stick into one of the Pi's USB ports (it may need a few seconds).
  2. Run this script again.
If it still isn't found, run 'lsblk -f' and 'dmesg | tail' to see what the Pi says."
elif [[ ${#CANDS[@]} -eq 1 ]]; then
  PICK=${CANDS[0]}
else
  say "Found several USB drives/partitions:"
  for i in "${!CANDS[@]}"; do say "  $((i + 1)))  $(describe "${CANDS[$i]}")"; done
  read -r -p "Which one holds your audiobooks? Type its number: " n || n=
  [[ $n =~ ^[0-9]+$ && $n -ge 1 && $n -le ${#CANDS[@]} ]] || die "no valid number given."
  PICK=${CANDS[$((n - 1))]}
fi

DEV=$(field NAME "$PICK"); FS=$(field FSTYPE "$PICK"); UUID=$(field UUID "$PICK")
say "Found:  $(describe "$PICK")"
ask "Use this stick? [y/N]" n || die "nothing changed. (To pick a different one: ./scripts/usb-books.sh /dev/sdXN)"

# ---- 2. Filesystem --------------------------------------------------------------------------
NTFS_NOTE=
case $FS in
  exfat) TYPE=exfat ;;
  vfat)  TYPE=vfat ;;
  ntfs|ntfs3) TYPE=ntfs3; NTFS_NOTE=1 ;;
  '') die "$DEV has no filesystem the Pi can read.
Format the stick as exFAT on your laptop (this ERASES the stick), copy your books on, and run this again.
  Windows: File Explorer > right-click the stick > Format > File system exFAT.
  Mac: Disk Utility > the stick > Erase > ExFAT, Scheme Master Boot Record." ;;
  *) die "$DEV is formatted as '$FS'. Use exFAT instead, so both your laptop and the Pi can use it.
Format it as exFAT on your laptop (this ERASES the stick), copy your books on, and run this again.
  Windows: File Explorer > right-click the stick > Format > File system exFAT.
  Mac: Disk Utility > the stick > Erase > ExFAT, Scheme Master Boot Record." ;;
esac
[[ -n $UUID ]] || die "$DEV has no UUID, so the Pi can't recognise it reliably. Reformat it as exFAT on your laptop."

say "Your password may be needed for the next steps (mounting the stick)."
sudo -v || die "sudo didn't work, so the stick can't be set up."

if [[ $TYPE == exfat ]] && [[ $(dpkg-query -W -f='${Status}' exfatprogs 2>/dev/null || true) != *'ok installed'* ]]; then
  say "Installing exFAT tools (exfatprogs)..."
  sudo apt-get install -y -qq exfatprogs >/dev/null \
    || say "Note: couldn't install exfatprogs (no internet?). Continuing; the Pi can usually read exFAT without it."
fi
[[ -n $NTFS_NOTE ]] && say "Note: this stick is NTFS. It will be used read-only; exFAT is the better choice for the Pi."

# ---- 3. Mount config (/etc/fstab) ------------------------------------------------------------
LINE="UUID=$UUID $MNT $TYPE $OPTS 0 0"
TMP=$(mktemp -d)

# New fstab = old one minus any line mounting $MNT or $OLD_MNT, plus our line.
awk -v a="$MNT" -v b="$OLD_MNT" '
  $1 !~ /^#/ && NF >= 2 { t = $2; sub(/\/+$/, "", t); if (t == a || t == b) next }
  { print }' "$FSTAB" >"$TMP/fstab.new"
OLD_LINE_FOUND=$(awk -v b="$OLD_MNT" '$1 !~ /^#/ { t = $2; sub(/\/+$/, "", t); if (t == b) { print 1; exit } }' "$FSTAB")
printf '%s\n' "$LINE" >>"$TMP/fstab.new"
awk -v u="UUID=$UUID" -v a="$MNT" -v b="$OLD_MNT" '$1 == u && $2 != a && $2 != b { print "Note: /etc/fstab also mounts this stick at " $2 " (line " NR "). You may want to remove that line." }' "$FSTAB"

CHANGED=
cmp -s "$TMP/fstab.new" "$FSTAB" || CHANGED=1

# Unmount the stick wherever it is mounted now (desktop auto-mount, the old guide's
# /mnt/audiobooks, or this mount point with old settings), so the new settings take effect.
UNMOUNT=()
while IFS= read -r t; do
  [[ -n $t ]] || continue
  t=$(printf '%b' "$t")            # findmnt -r writes spaces as \x20
  [[ $t == "$MNT" && -z $CHANGED ]] && continue
  UNMOUNT+=("$t")
done < <(findmnt -rn -o TARGET --source "$DEV" 2>/dev/null || true)
if [[ -n $CHANGED ]]; then
  mnt_types=$(findmnt -rn -o FSTYPE --mountpoint "$MNT" 2>/dev/null || true)
  [[ -n $mnt_types ]] && grep -qv '^autofs$' <<<"$mnt_types" && UNMOUNT+=("$MNT")
  [[ -n $OLD_LINE_FOUND ]] && findmnt -rn --mountpoint "$OLD_MNT" >/dev/null 2>&1 && UNMOUNT+=("$OLD_MNT")
fi
if [[ ${#UNMOUNT[@]} -gt 0 ]]; then
  # BetterNotes may be reading from it; stop it briefly (it is started again below).
  if [[ -n $(docker compose ps -q betternotes 2>/dev/null) ]]; then
    say "Stopping BetterNotes for a moment..."
    STOPPED=1
    docker compose stop betternotes >/dev/null 2>&1 || true
  fi
  mapfile -t UNMOUNT < <(printf '%s\n' "${UNMOUNT[@]}" | sort -u)
  for t in "${UNMOUNT[@]}"; do
    say "Unmounting the stick from $t"
    sudo umount "$t" 2>/dev/null || die "couldn't unmount $t (something is using it).
Close anything that has files open on the stick, or restart the Pi, then run this script again."
  done
fi

sudo mkdir -p "$MNT"

if [[ -n $CHANGED ]]; then
  BAK="$FSTAB.bak-$(date +%Y%m%d-%H%M%S)"
  sudo cp -p "$FSTAB" "$BAK"
  # shellcheck disable=SC2024  # only tee needs root; the temp file is ours
  sudo tee "$FSTAB" <"$TMP/fstab.new" >/dev/null
  say "Updated $FSTAB (backup: $BAK)"

  # Check the new file. Ignore "can't find the device" (that's fine for a removable stick)
  # and problems that were already in the file before.
  verify() { sudo findmnt --verify --tab-file "$1" 2>&1 | grep -E '\[E\]|parse error at line' \
               | grep -v 'unreachable.*source' | sed 's/ at line [0-9]*//' || true; }
  verify "$BAK" >"$TMP/v.old"
  verify "$FSTAB" >"$TMP/v.new"
  if grep -qvxF -f "$TMP/v.old" "$TMP/v.new"; then
    sudo cp -p "$BAK" "$FSTAB"
    sudo findmnt --verify --tab-file "$TMP/fstab.new" >&2 || true
    die "the new mount line didn't pass the check above, so $FSTAB was put back as it was."
  fi
  if [[ -n $OLD_LINE_FOUND ]]; then
    say "Removed the old $OLD_MNT mount line."
    sudo systemctl stop mnt-audiobooks.automount mnt-audiobooks.mount >/dev/null 2>&1 || true
  fi
else
  say "$FSTAB already has the right line for this stick."
fi

sudo systemctl daemon-reload
if [[ -n $CHANGED ]] || ! systemctl is-active --quiet "$UNIT.automount"; then
  sudo systemctl restart "$UNIT.automount" || die "couldn't start the automatic mount. See: systemctl status $UNIT.automount"
fi

# Looking at the folder mounts the stick.
if ! timeout 30 ls "$MNT" >/dev/null 2>"$TMP/ls.err"; then
  cat "$TMP/ls.err" >&2
  die "the stick couldn't be opened at $MNT. Unplug it, plug it back in and run this again.
For details: journalctl -u $UNIT.mount -n 20"
fi
mounted=$(findmnt -rn -o FSTYPE,OPTIONS --mountpoint "$MNT" 2>/dev/null | grep -v '^autofs' | head -n1 || true)
if [[ -n $mounted ]]; then
  if [[ ",${mounted#* }," == *,ro,* ]]; then say "Mounted $DEV at $MNT (${mounted%% *}, read-only)."
  else say "Warning: $MNT is mounted, but not read-only. Restart the Pi and run this again."; fi
fi

# Count what's on top level (ignore laptop leftovers like .DS_Store, System Volume Information).
ENTRIES=()
while IFS= read -r -d '' p; do
  n=${p##*/}
  case $n in .*|'System Volume Information'|\$RECYCLE.BIN) continue ;; esac
  ENTRIES+=("$n")
done < <(find "$MNT/" -mindepth 1 -maxdepth 1 -print0 2>/dev/null)

SUBDIR=stick
if [[ ${#ENTRIES[@]} -eq 0 ]]; then
  say "Warning: the stick looks empty. Copy your books onto it on your laptop; this setup still works."
else
  say "On the stick: ${#ENTRIES[@]} top-level book folder(s)/file(s)."
  lc=${ENTRIES[0],,}
  if [[ ${#ENTRIES[@]} -eq 1 && -d $MNT/${ENTRIES[0]} && $lc =~ ^(my[\ _-]?)?(audio[\ _-]?)?books$ ]]; then
    if ask "Your books seem to be inside the folder \"${ENTRIES[0]}\". Use that folder? [Y/n]" y; then
      SUBDIR="stick/${ENTRIES[0]}"
    fi
  fi
fi

# ---- 4. .env -------------------------------------------------------------------------------------
if [[ ! -f .env ]]; then
  cp .env.example .env
  say "Created .env from .env.example (open it later to set BN_TOKEN and VAPID_SUBJECT)."
fi
[[ -w .env ]] || die ".env can't be changed by your user. Fix it with: sudo chown $(id -un): $ROOT/.env"

set_env() { # set_env KEY VALUE : replace "KEY=..." (or "#KEY=..."), else append
  awk -v k="$1" -v v="$2" '
    { lines[NR] = $0 }
    index($0, k "=") == 1 && !set  { set = NR }
    index($0, k "=") == 1          { live[NR] = 1 }
    index($0, "#" k "=") == 1 && !cmt { cmt = NR }
    END {
      at = set ? set : cmt
      for (i = 1; i <= NR; i++) {
        if (i == at) print k "=" v
        else if (!live[i]) print lines[i]
      }
      if (!at) print k "=" v
    }' .env >"$TMP/env"
  cat "$TMP/env" >.env
}
del_env() { # del_env KEY : remove uncommented "KEY=..." lines
  awk -v k="$1" 'index($0, k "=") != 1' .env >"$TMP/env"
  cat "$TMP/env" >.env
}

set_env BN_AUDIOBOOKS "$MNT_PARENT"
set_env BN_AUDIOBOOKS_SUBDIR "$SUBDIR"
set_env BN_AUDIOBOOKS_PROPAGATION rslave
say "Set in .env: BN_AUDIOBOOKS=$MNT_PARENT, BN_AUDIOBOOKS_SUBDIR=$SUBDIR, BN_AUDIOBOOKS_PROPAGATION=rslave"

# ---- 5. Start BetterNotes ------------------------------------------------------------------------
say "Starting BetterNotes (the first time this builds it, which takes 5-10 minutes)..."
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
NOPROP=
if ! docker compose up -d 2>&1 | tee "$TMP/up.log"; then
  if grep -q 'not a shared or slave mount' "$TMP/up.log"; then
    say "Docker can't use 'rslave' here. Removing BN_AUDIOBOOKS_PROPAGATION from .env and trying again..."
    del_env BN_AUDIOBOOKS_PROPAGATION
    NOPROP=1
    docker compose up -d || die "'docker compose up -d' failed. See the messages above."
  else
    die "'docker compose up -d' failed. See the messages above."
  fi
fi

STOPPED=

# Wait for the book scan if the container was (re)started; otherwise show its latest lines.
if grep -Eq 'betternotes.*(Started|Created|Recreated)' "$TMP/up.log" || [[ -n $NOPROP ]]; then
  say "Waiting for BetterNotes to scan the stick..."
  for _ in $(seq 1 15); do
    sleep 2
    grep -q 'Audiobooks: ' <<<"$(docker compose logs --no-log-prefix --since "$since" betternotes 2>/dev/null || true)" && break
  done
fi
logs=$(docker compose logs --no-log-prefix --since "$since" betternotes 2>/dev/null | grep -i 'audiobooks' || true)
[[ -n $logs ]] || logs=$(docker compose logs --no-log-prefix betternotes 2>/dev/null | grep -i 'audiobooks' | tail -n 3 || true)
say "BetterNotes says:"
say "${logs:-  (nothing about audiobooks yet; check later with: docker compose logs betternotes | grep -i audiobooks)}"

# ---- 6. Next steps -------------------------------------------------------------------------------
cat <<EOF

Done. Next steps:
  1. In BetterNotes open Books and press Refresh. Your books should appear.
  2. To swap books: pause playback, pull the stick out, add or remove books on your laptop,
     eject it there, plug it back into the Pi, then press Refresh in Books.
  3. Don't rename or move a book's folder (or .m4b file) once you've started listening,
     or it shows up as a new book and you lose your place.
EOF
if [[ -n $NOPROP ]]; then
  cat <<EOF
  Note: on this Pi, BetterNotes doesn't notice a swapped stick by itself. After plugging the
  stick back in, run:  cd $ROOT && docker compose restart betternotes
EOF
fi
