#!/usr/bin/env bash
# Restore a backup made by backup.sh. The Pi's BetterNotes data becomes exactly what's in the backup:
# anything saved on the Pi after that backup is removed from the Pi (audiobooks are never touched).
#
#   cd ~/BetterNotes && ./scripts/restore.sh backups/betternotes-YYYYMMDD-HHMMSS.tar.gz
#
# Safety copy: before anything is changed, the current data is saved as
#   backups/before-restore-YYYYMMDD-HHMMSS.tar.gz
# It is not deleted automatically. To undo the restore: ./scripts/restore.sh backups/before-restore-<...>.tar.gz
#
# The file can also be one copied back from your PC (docs/PI-QUICKSTART.md, "Back up to your PC").
# Phones and computers keep their own copy of your notes. When they next connect they sync with the
# restored data, and any edit they hold that is newer than the backup is sent back to the Pi (last edit wins).
#
# Safe to run when the container doesn't exist yet (new Pi, or after `docker compose down`): it is created.
# If anything fails before the old data starts being removed, BetterNotes is started again and nothing
# has changed. Free disk space is checked before BetterNotes is stopped.
set -euo pipefail
file=${1:?usage: ./scripts/restore.sh <backup.tar.gz>}
# Accept a path relative to where you are now, or (as before) relative to the BetterNotes folder.
if [[ -f $file ]]; then
  file=$(readlink -f "$file")
fi
cd "$(dirname "$0")/.."
[[ -f $file ]] || { echo "Can't find the backup file '$1'. List them with: ls ~/BetterNotes/backups" >&2; exit 1; }

# phase: check (nothing changed) -> stopped (app stopped, data untouched) -> emptying (data being replaced)
#        -> starting (data restored, starting the app)
phase=check
safety=
partial=
# Work in backups/, not /tmp: on newer Raspberry Pi OS /tmp is kept in memory, which the Pi 3B is short of.
mkdir -p backups
rm -rf backups/.restore-*          # left over if the Pi lost power during an earlier restore
tmp=$(mktemp -d "$PWD/backups/.restore-XXXXXX")

disk_full_help() {
  cat >&2 <<'EOF'
The SD card is (nearly) full. See how much space is free with:   df -h ~
Ways to free some:
  docker image prune -f && docker builder prune -f
                                  removes old app versions and build leftovers (never your notes)
  ls -lh ~/BetterNotes/backups    then delete old ones you don't need, for example
                                  rm ~/BetterNotes/backups/before-restore-20261201-120000.tar.gz
Then run this restore again.
EOF
}

on_exit() {
  local rc=$?
  set +e
  rm -rf "$tmp"
  [[ -n $partial ]] && rm -f "$partial"
  [[ $rc -eq 0 ]] && return
  case $phase in
    stopped)
      [[ -n $safety ]] && rm -f "$safety"
      echo >&2
      echo "Restore cancelled before anything was changed. Your BetterNotes data is untouched." >&2
      echo "Starting BetterNotes again..." >&2
      if docker compose start betternotes >/dev/null 2>&1 || docker compose up -d betternotes >/dev/null 2>&1; then
        echo "BetterNotes is running again, with the same data as before." >&2
      else
        echo "BetterNotes did not start. Start it with: cd ~/BetterNotes && docker compose up -d" >&2
      fi
      ;;
    emptying)
      echo >&2
      echo "Restore did not finish. BetterNotes is stopped, and its data may be incomplete." >&2
      echo "Your data from before is safe in $safety" >&2
      echo "Put it back with: cd ~/BetterNotes && ./scripts/restore.sh $safety" >&2
      echo "(If that also fails, free some disk space first: df -h ~)" >&2
      ;;
    starting)
      echo >&2
      echo "The data was restored, but BetterNotes did not start." >&2
      echo "Start it with: cd ~/BetterNotes && docker compose up -d   (see what's wrong: docker compose logs betternotes)" >&2
      ;;
  esac
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP     # HUP: the SSH connection dropped

# fail "what went wrong" "command output": explain, then exit (on_exit restarts the app if needed).
fail() {
  echo >&2
  echo "Restore failed: $1" >&2
  [[ -n ${2:-} ]] && printf '%s\n' "$2" | tail -n 5 | sed 's/^/  /' >&2
  local left; left=$(free_kb backups)
  if [[ ${2:-} == *"No space left"* || ${2:-} == *"no space left"* || ( $left =~ ^[0-9]+$ && $left -lt 51200 ) ]]; then
    disk_full_help
  fi
  exit 1
}

# Free space (KB) and device id for a folder.
free_kb() { df -Pk "$1" 2>/dev/null | awk 'NR==2 {print $4}'; }
dev_of() { stat -c %d "$1" 2>/dev/null || echo "?$1"; }

# 0. Check the backup file.
if ! tar -tzf "$file" > "$tmp/list" 2>/dev/null || ! grep -q '^data/' "$tmp/list"; then
  echo "'$1' isn't a BetterNotes backup (no data/ folder inside, or the file is damaged)." >&2
  exit 1
fi
# Unpacked size of the backup: file sizes plus 4 KB per entry for disk blocks and folders.
new_kb=$(tar -tvzf "$file" 2>/dev/null | awk '{s += $3; n++} END {printf "%d", s / 1024 + n * 4 + 1}')

# 1. Make sure the BetterNotes container exists (it doesn't on a new Pi or after `docker compose down`).
if ! out=$(docker compose ps -a -q betternotes 2>&1); then
  echo "Can't talk to Docker:" >&2
  printf '%s\n' "$out" | tail -n 3 | sed 's/^/  /' >&2
  echo "Is Docker running (sudo systemctl start docker), and are you in the BetterNotes folder?" >&2
  exit 1
fi
if [[ -z $out ]]; then
  echo "No BetterNotes container yet (normal on a new Pi or after 'docker compose down'). Creating it..."
  if ! docker compose up --no-start betternotes; then
    echo >&2
    echo "Couldn't create the BetterNotes container. Run this, then try the restore again:" >&2
    echo "  cd ~/BetterNotes && docker compose up -d" >&2
    exit 1
  fi
fi

# 2. Enough free space? Needed: the current data twice (a working copy and the safety file), the
#    unpacked backup, and room for the backup inside Docker's storage once the old data is removed.
cur_kb=
if cur_bytes=$(docker compose cp betternotes:/data - 2>/dev/null | wc -c) && [[ $cur_bytes =~ ^[0-9]+$ && $cur_bytes -gt 0 ]]; then
  cur_kb=$((cur_bytes / 1024 + 1))
fi
if [[ -n $cur_kb && $new_kb =~ ^[0-9]+$ ]]; then
  declare -A need=() where=()
  add_need() { # add_need <folder> <kb> [name to show]
    local d; d=$(dev_of "$1")
    need[$d]=$(( ${need[$d]:-0} + $2 )); where[$d]=${3:-$1}
  }
  mkdir -p backups
  add_need "$tmp" "$new_kb" "$(dirname "$tmp")"   # unpacked backup
  add_need "$tmp" "$cur_kb" "$(dirname "$tmp")"   # working copy of the current data
  add_need backups "$cur_kb"       # safety file (compressed, so usually much smaller)
  docker_root=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)
  if [[ -n $docker_root && -e $docker_root && $new_kb -gt $cur_kb ]]; then
    add_need "$docker_root" $((new_kb - cur_kb))
  fi
  for d in "${!need[@]}"; do
    want=$(( need[$d] + 20 * 1024 ))   # plus 20 MB to spare
    have=$(free_kb "${where[$d]}")
    if [[ $have =~ ^[0-9]+$ ]] && (( have < want )); then
      echo "Not enough free disk space to restore safely. Nothing was changed and BetterNotes was not stopped." >&2
      echo "  Needed about $(( want / 1024 + 1 )) MB, free: $(( have / 1024 )) MB (on the disk holding ${where[$d]})" >&2
      disk_full_help
      exit 1
    fi
  done
fi

# 3. Unpack the backup.
mkdir "$tmp/new"
if ! out=$(tar -xzf "$file" -C "$tmp/new" 2>&1); then
  fail "couldn't unpack '$1'. Nothing was changed; BetterNotes keeps running." "$out"
fi
[[ -d $tmp/new/data ]] || { echo "'$1' has no data/ folder inside." >&2; exit 1; }
# Give the restored server a new identity (it makes one when the field is empty). Devices then treat it as
# a reset server and upload what they have. Without this they'd skip edits they had already synced once,
# so anything newer than the backup would stay on that one device while it says "Synced".
if [[ -f $tmp/new/data/index.json ]]; then
  sed -i 's/^{"serverId":"[^"]*"/{"serverId":""/' "$tmp/new/data/index.json"
fi

# 4. Stop the app and save what's on the Pi now. Until step 5, any failure starts the app again.
#    The safety file is not named betternotes-*, so nightly clean-up never deletes it.
phase=stopped
stamp=$(date +%Y%m%d-%H%M%S)
mkdir -p backups
docker compose stop betternotes || fail "couldn't stop BetterNotes."
out=$(docker compose cp betternotes:/data "$tmp/current" 2>&1) || fail "couldn't copy the current data out of the container." "$out"
mv "$tmp/current" "$tmp/data"
partial="backups/.partial-before-restore-$stamp.tar.gz"
out=$(tar -czf "$partial" -C "$tmp" data 2>&1) || fail "couldn't write the safety copy of the current data." "$out"
safety="backups/before-restore-$stamp.tar.gz"
mv -f "$partial" "$safety" || fail "couldn't save the safety copy as $safety."
partial=
rm -rf "$tmp/data"
echo "Saved the current data first: $safety"

# 5. Empty the data folder, so files saved after the backup don't linger next to the restored ones.
#    From here on a failure leaves BetterNotes stopped, and on_exit says how to put the old data back.
phase=emptying
trap '' HUP     # from here, finish even if the SSH connection drops
docker compose run --rm --no-deps --user root --entrypoint find betternotes /data -mindepth 1 -delete
# 6. Copy the backup in. `docker compose cp` writes files as root; give them back to the app's user
#    ("node"), otherwise the server can't save new notes into the restored folders.
docker compose cp "$tmp/new/data/." betternotes:/data
docker compose run --rm --no-deps --user root --entrypoint chown betternotes -R node:node /data
phase=starting
docker compose start betternotes
phase=finished
echo "Restored $file"
echo "Open BetterNotes on your devices to let them sync. A device with edits newer than this backup sends them back."
