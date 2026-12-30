#!/usr/bin/env bash
# Install the daily Azure cost export copy for the fleet host's service account.
# The storage account name is kept in a private file on the host, never in this repository.
set -euo pipefail
usage() { echo "usage: install-cost-export-copy.sh [--check | --install [--account <storage-account>]]" >&2; exit 2; }
MODE="${1:---check}"
ACCOUNT=""
case "$MODE" in --check|--install) :;; *) usage;; esac
if [ "$#" -gt 1 ]; then
  [ "$MODE" = --install ] && [ "$#" -eq 3 ] && [ "$2" = --account ] || usage
  ACCOUNT="$3"
  [[ "$ACCOUNT" =~ ^[a-z0-9]{3,24}$ ]] || { echo "not a storage account name" >&2; exit 2; }
fi
HERE="$(cd "$(dirname "$0")" && pwd)"
SOURCE="$HERE/cost-export-copy.sh"
DEST="$HOME/.local/bin/rmd-cost-export-copy"
LOG="$HOME/.local/state/remudero/cost-export-copy.log"
ACCOUNT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/remudero/cost-export-account"
TAG='# remudero-cost-export-copy'
# Azure writes the export once a day. A copy that is already here costs one listing, so four tries a day are
# enough whatever the host's time zone, and one failed try is made good within six hours.
LINE="41 5,11,17,23 * * * $DEST >> $LOG 2>&1 $TAG"

if [[ "$MODE" == --check ]]; then
  if [[ ! -x "$DEST" ]] || ! cmp -s "$SOURCE" "$DEST"; then echo "cost export copy script not installed at $DEST"; exit 1; fi
  [ -s "$ACCOUNT_FILE" ] || { echo "no storage account name in $ACCOUNT_FILE"; exit 1; }
  crontab -l 2>/dev/null | grep -Fx -- "$LINE" >/dev/null || { echo "cost export copy cron absent or drifted"; exit 1; }
  echo "cost export copy cron and script current"
  exit 0
fi

mkdir -p "$(dirname "$DEST")" "$(dirname "$LOG")" "$(dirname "$ACCOUNT_FILE")"
chmod 700 "$(dirname "$LOG")"
if [ -n "$ACCOUNT" ]; then (umask 077; printf '%s\n' "$ACCOUNT" > "$ACCOUNT_FILE"); fi
[ -s "$ACCOUNT_FILE" ] || { echo "give the storage account once with --account" >&2; exit 2; }
install -m 700 "$SOURCE" "$DEST"
CURRENT="$(crontab -l 2>/dev/null | grep -vF -- "$TAG" || true)"
printf '%s\n%s\n' "$CURRENT" "$LINE" | sed '/^$/d' | crontab -
echo "installed the cost export copy, four times a day; log: $LOG"
