#!/usr/bin/env bash
# Make BetterNotes back itself up every night at 03:00 (Pi time), then run one backup right away.
#
#   cd ~/BetterNotes && ./scripts/install-backup-cron.sh            install (safe to run again)
#   ./scripts/install-backup-cron.sh --remove                       stop the nightly backup
#
# It adds one line to your crontab (see it with: crontab -l). Any older line that runs
# scripts/backup.sh, e.g. one you added by hand from an earlier guide, is replaced so backups
# don't run twice. Output goes to backups/backup.log.
# Run it as your normal user (not with sudo).
set -euo pipefail

TAG='# betternotes-backup'
TIME=${BN_BACKUP_TIME:-'0 3'}   # "minute hour", for testing or a different time

die() { printf 'Stopped: %s\n' "$*" >&2; exit 1; }

mode=install
case ${1:-} in
  '') ;;
  --remove) mode=remove ;;
  -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
  *) die "unknown option '$1' (use --remove or nothing)" ;;
esac

[[ $(id -u) -ne 0 ]] || die "run this as your normal user, without sudo:  cd ~/BetterNotes && ./scripts/install-backup-cron.sh"
command -v crontab >/dev/null || die "cron isn't installed. Install it with:  sudo apt install -y cron   then run this again."

ROOT=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)
[[ -f $ROOT/docker-compose.yml ]] || die "can't find docker-compose.yml in $ROOT."
case $ROOT in
  *[[:space:]\'\"\\%]*) die "the folder path '$ROOT' contains spaces or special characters; move BetterNotes to ~/BetterNotes." ;;
esac

LINE="$TIME * * * cd $ROOT && ./scripts/backup.sh >> backups/backup.log 2>&1 $TAG"

current=$(crontab -l 2>/dev/null || true)
# Keep every line except ours and any other line that runs BetterNotes' backup.sh.
others=$(printf '%s\n' "$current" | grep -v -e "$TAG" -e 'scripts/backup\.sh' || true)
removed=$(printf '%s\n' "$current" | grep -c -e "$TAG" -e 'scripts/backup\.sh' || true)
older=$(printf '%s\n' "$current" | grep -v -e "$TAG" | grep -c 'scripts/backup\.sh' || true)

if [[ $mode == remove ]]; then
  if [[ -z $others ]]; then crontab -r 2>/dev/null || true; else printf '%s\n' "$others" | crontab -; fi
  echo "Nightly backup turned off ($removed line(s) removed). Existing backups in $ROOT/backups were kept."
  exit 0
fi

{ [[ -n $others ]] && printf '%s\n' "$others"; printf '%s\n' "$LINE"; } | crontab -
mkdir -p "$ROOT/backups"

if [[ $(crontab -l | grep -c -F "$TAG") -ne 1 ]]; then
  die "the crontab line didn't stick. Check with: crontab -l"
fi
echo "Nightly backup is set up. Your crontab now has this line:"
echo "  $LINE"
if [[ $older -gt 0 ]]; then echo "(Replaced $older older backup line(s), so backups don't run twice.)"; fi
if command -v systemctl >/dev/null && ! systemctl is-active --quiet cron 2>/dev/null; then
  echo "WARNING: the cron service isn't running. Start it with:  sudo systemctl enable --now cron"
fi

if [[ ${BN_SKIP_TEST:-} != 1 ]]; then
  echo
  echo "Making a first backup now to check it works..."
  if (cd "$ROOT" && ./scripts/backup.sh 2>&1 | tee -a backups/backup.log); then
    echo
    echo "All good. Backups are in $ROOT/backups (newest: backups/latest.tar.gz)."
  else
    echo
    echo "The test backup failed (see the messages above). Is BetterNotes running? Check with: docker compose ps" >&2
    exit 1
  fi
fi
