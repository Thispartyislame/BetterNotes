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
set -euo pipefail
file=${1:?usage: ./scripts/restore.sh <backup.tar.gz>}
# Accept a path relative to where you are now, or (as before) relative to the BetterNotes folder.
if [[ -f $file ]]; then
  file=$(readlink -f "$file")
fi
cd "$(dirname "$0")/.."
[[ -f $file ]] || { echo "Can't find the backup file '$1'. List them with: ls ~/BetterNotes/backups" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if ! tar -tzf "$file" > "$tmp/list" 2>/dev/null || ! grep -q '^data/' "$tmp/list"; then
  echo "'$1' isn't a BetterNotes backup (no data/ folder inside, or the file is damaged)." >&2
  exit 1
fi
mkdir "$tmp/new"
tar -xzf "$file" -C "$tmp/new"
[[ -d $tmp/new/data ]] || { echo "'$1' has no data/ folder inside." >&2; exit 1; }

docker compose stop betternotes

# 1. Safety copy of what's on the Pi now. Not named betternotes-*, so nightly clean-up never deletes it.
stamp=$(date +%Y%m%d-%H%M%S)
safety="backups/before-restore-$stamp.tar.gz"
mkdir -p backups
docker compose cp betternotes:/data "$tmp/current"
mv "$tmp/current" "$tmp/data"
tar -czf "backups/.partial-before-restore-$stamp.tar.gz" -C "$tmp" data
mv -f "backups/.partial-before-restore-$stamp.tar.gz" "$safety"
rm -rf "$tmp/data"
echo "Saved the current data first: $safety"

# From here on, if anything fails, say where the old data is.
on_exit() {
  local rc=$?
  rm -rf "$tmp"
  if [[ $rc -ne 0 ]]; then
    echo "Restore did not finish. Your data from before is safe in $safety" >&2
    echo "Put it back with: ./scripts/restore.sh $safety" >&2
  fi
}
trap on_exit EXIT

# 2. Empty the data folder, so files saved after the backup don't linger next to the restored ones.
docker compose run --rm --no-deps --user root --entrypoint find betternotes /data -mindepth 1 -delete
# 3. Copy the backup in. `docker compose cp` writes files as root; give them back to the app's user
#    ("node"), otherwise the server can't save new notes into the restored folders.
docker compose cp "$tmp/new/data/." betternotes:/data
docker compose run --rm --no-deps --user root --entrypoint chown betternotes -R node:node /data
docker compose start betternotes
echo "Restored $file"
echo "Open BetterNotes on your devices to let them sync. A device with edits newer than this backup sends them back."
