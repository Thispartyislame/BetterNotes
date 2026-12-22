#!/usr/bin/env bash
# Back up BetterNotes data (notes, workouts, listening positions, push keys) from the container
# into ./backups. Audiobooks are not included.
#
#   ./scripts/backup.sh                  run by hand
#   ./scripts/install-backup-cron.sh     makes it run every night at 03:00 (recommended)
#
# Each run writes backups/betternotes-YYYYMMDD-HHMMSS.tar.gz, plus:
#   backups/latest.tar.gz   the newest backup under a fixed name (a hard link, no extra space),
#                           so another computer can fetch it (scripts/windows/pull-backup.ps1)
#   backups/latest.sha256   its checksum and real file name, to check the copy arrived intact
# Keeps the newest 7 dated backups. Change with BN_BACKUP_KEEP (environment or .env), e.g. 14.
set -euo pipefail
cd "$(dirname "$0")/.."

keep=${BN_BACKUP_KEEP:-}
if [[ -z $keep && -f .env ]]; then
  # Last BN_BACKUP_KEEP=... line wins. Allow spaces, a trailing "# comment" and one pair of quotes.
  keep=$(sed -n 's/^[[:space:]]*BN_BACKUP_KEEP[[:space:]]*=[[:space:]]*//p' .env | tail -n 1 |
    sed -e 's/[[:space:]]#.*$//' -e 's/\r$//' -e 's/[[:space:]]*$//')
  if [[ $keep =~ ^\"(.*)\"$ || $keep =~ ^\'(.*)\'$ ]]; then keep=${BASH_REMATCH[1]}; fi
fi
keep=${keep:-7}
[[ $keep =~ ^[0-9]{1,6}$ ]] && keep=$((10#$keep))   # 10# so "08" isn't read as octal
[[ $keep =~ ^[0-9]+$ && $keep -ge 1 ]] || { echo "BN_BACKUP_KEEP must be a number of 1 or more (got '$keep')" >&2; exit 1; }

mkdir -p backups
# backup.log is appended to by cron every night; keep only its last 500 lines.
if [[ -f backups/backup.log ]] && (( $(wc -l < backups/backup.log) > 1000 )); then
  tail -n 500 backups/backup.log > backups/.backup.log.tmp
  cat backups/.backup.log.tmp > backups/backup.log
  rm -f backups/.backup.log.tmp
fi

stamp=$(date +%Y%m%d-%H%M%S)
name="betternotes-$stamp.tar.gz"
trap 'rm -f backups/.partial-*.tar.gz backups/.latest.*.tmp' EXIT
# Write under a temporary name first, so a half-written file never looks like a backup.
# "cp ... -" streams a tar of data/, so no uncompressed copy is needed in /tmp (which newer
# Raspberry Pi OS keeps in memory) or on the SD card.
docker compose cp betternotes:/data - | gzip > "backups/.partial-$stamp.tar.gz"
tar -tzf "backups/.partial-$stamp.tar.gz" >/dev/null     # complete and readable?
mv -f "backups/.partial-$stamp.tar.gz" "backups/$name"

# Stable names for the PC to fetch. Hard link = same file, no extra space on the SD card.
(cd backups && sha256sum "$name") > backups/.latest.sha256.tmp
ln -f "backups/$name" backups/.latest.tar.gz.tmp 2>/dev/null || cp -f "backups/$name" backups/.latest.tar.gz.tmp
mv -f backups/.latest.tar.gz.tmp backups/latest.tar.gz
mv -f backups/.latest.sha256.tmp backups/latest.sha256

# Retention: names sort by date, newest first; delete everything after the newest $keep.
find backups -maxdepth 1 -type f -name 'betternotes-*.tar.gz' | sort -r | tail -n +"$((keep + 1))" | xargs -r rm -f --

size=$(du -h "backups/$name" | cut -f1)
count=$(find backups -maxdepth 1 -type f -name 'betternotes-*.tar.gz' | wc -l)
echo "$(date '+%Y-%m-%d %H:%M:%S') Saved backups/$name ($size, $count kept, newest $keep are kept)"
free_mb=$(df -Pm backups | awk 'NR==2 {print $4}')
if [[ -n $free_mb && $free_mb -lt 300 ]]; then
  echo "$(date '+%Y-%m-%d %H:%M:%S') WARNING: only ${free_mb} MB free on the SD card. Free some with: docker image prune -f && docker builder prune -f" >&2
fi
