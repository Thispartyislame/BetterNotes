#!/usr/bin/env bash
# Restore a backup made by backup.sh:  ./scripts/restore.sh backups/betternotes-YYYYMMDD-HHMMSS.tar.gz
set -euo pipefail
cd "$(dirname "$0")/.."
file=${1:?usage: restore.sh <backup.tar.gz>}
tmp=$(mktemp -d)
tar -xzf "$file" -C "$tmp"
docker compose stop betternotes
docker compose cp "$tmp/data/." betternotes:/data
# `docker compose cp` writes the copied files as root; give them back to the app's user ("node"),
# otherwise the server can't save new notes into the restored folders.
docker compose run --rm --no-deps --user root --entrypoint chown betternotes -R node:node /data
docker compose start betternotes
rm -rf "$tmp"
echo "Restored $file"
