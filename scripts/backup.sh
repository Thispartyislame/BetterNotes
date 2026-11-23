#!/usr/bin/env bash
# Back up BetterNotes data from the running container into ./backups (keeps the last 14).
# Add to cron for nightly backups:  0 3 * * * cd /home/pi/BetterNotes && ./scripts/backup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups
stamp=$(date +%Y%m%d-%H%M%S)
tmp=$(mktemp -d)
docker compose cp betternotes:/data "$tmp/data"
tar -czf "backups/betternotes-$stamp.tar.gz" -C "$tmp" data
rm -rf "$tmp"
ls -1t backups/betternotes-*.tar.gz | tail -n +15 | xargs -r rm --
echo "Saved backups/betternotes-$stamp.tar.gz"
