#!/usr/bin/env bash
# Restore a backup made by backup.sh:  ./scripts/restore.sh backups/betternotes-YYYYMMDD-HHMMSS.tar.gz
set -euo pipefail
cd "$(dirname "$0")/.."
file=${1:?usage: restore.sh <backup.tar.gz>}
tmp=$(mktemp -d)
tar -xzf "$file" -C "$tmp"
docker compose stop betternotes
docker compose cp "$tmp/data/." betternotes:/data
docker compose start betternotes
rm -rf "$tmp"
echo "Restored $file"
