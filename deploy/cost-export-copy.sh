#!/usr/bin/env bash
# Copy the newest Azure cost export into core's state directory, where the invoice check reads it.
# Install with install-cost-export-copy.sh on the fleet host. Signs in with the host's managed identity.
set -euo pipefail
umask 077

fail() { echo "cost-export-copy: $1" >&2; exit "${2:-1}"; }

ACCOUNT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/remudero/cost-export-account"
REGISTRY="${RMD_SELECTED_INSTANCE_REGISTRY-${RMD_INSTANCE_REGISTRY:-/home/craigoleyagent/rmd-state2/daemon-install/.remudero/daemon-instances.yaml}}"
CONTAINER=cost-exports
PREFIX=remudero/

if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ]; then
  DIGEST="${RMD_INSTANCE_REGISTRY_DIGEST:-}"
  ACTUAL="$(sha256sum < "$REGISTRY" 2>/dev/null | awk '{print $1}')" || ACTUAL=""
  [[ "$DIGEST" =~ ^[a-f0-9]{64}$ && "$ACTUAL" = "$DIGEST" ]] || fail "selected registry does not match its digest" 2
fi

test -r "$ACCOUNT_FILE" || fail "no storage account name in $ACCOUNT_FILE" 2
ACCOUNT="$(tr -d '[:space:]' < "$ACCOUNT_FILE")"
[[ "$ACCOUNT" =~ ^[a-z0-9]{3,24}$ ]] || fail "the storage account name in $ACCOUNT_FILE is not valid" 2
test -r "$REGISTRY" || fail "instance registry unreadable" 2
CORE="$(awk '
  /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { name=$1; sub(/:$/, "", name); next }
  name == "core" && /^    state_dir:[[:space:]]*/ {
    sub(/^    state_dir:[[:space:]]*/, ""); gsub(/^"|"$/, ""); print; exit
  }
' "$REGISTRY")"
case "$CORE" in /*) :;; *) fail "missing absolute state directory" 2;; esac
test -d "$CORE/state" || fail "state directory absent: $CORE/state" 2
DEST="$CORE/state/cost-exports"
mkdir -p "$DEST"

exec 9>"$CORE/state/cost-export-copy.lock"
if ! flock -n 9; then echo "cost-export-copy: another copy is active"; exit 0; fi

# Keep the identity's session apart from the host owner's own Azure account (as acr-login.sh does).
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rmd-cost-export.XXXXXX")"
PART=""
trap 'rm -rf -- "$WORK"; [ -z "$PART" ] || rm -f -- "$PART"' EXIT
export AZURE_CONFIG_DIR="$WORK/azure"
mkdir "$AZURE_CONFIG_DIR"
timeout --kill-after=2s 60s az login --identity --output none >/dev/null 2>&1 || fail "managed identity sign-in failed"

# Every run of the export adds a file with a new name, in a folder named for its billing month. In the first days of a
# month Azure also rewrites the month before, so take the newest folder first and then the newest file in it.
ROWS="$(timeout --kill-after=2s 60s az storage blob list --auth-mode login --account-name "$ACCOUNT" \
  --container-name "$CONTAINER" --prefix "$PREFIX" --num-results '*' --output tsv --only-show-errors \
  --query "[?ends_with(name, '.csv')].[properties.lastModified, name]" 2>/dev/null)" \
  || fail "the export container could not be listed"
# "<month folder>\t<written>\t<blob>", oldest first.
FILES="$(printf '%s\n' "$ROWS" | awk -F '\t' 'NF == 2 { dir=$2; sub(/\/[^\/]*$/, "", dir); print dir "\t" $1 "\t" $2 }' | LC_ALL=C sort)"
BLOB="$(tail -n 1 <<< "$FILES" | cut -f 3)"
[ -n "$BLOB" ] || fail "the container holds no export file"

# fetch <blob> <prefix for the local name>: copy it unless it is here, then drop this job's older copy under that prefix.
fetch() {
  local blob="$1" name="${1##*/}" local_name
  [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\.csv$ ]] || fail "the newest export has an unexpected file name"
  local_name="$2$name"
  if [ -s "$DEST/$local_name" ]; then echo "cost-export-copy: $local_name is already here"; return 0; fi
  # The partial name does not end in .csv, so core never reads a file that is still arriving.
  PART="$(mktemp "$DEST/.copying.XXXXXX")"
  timeout --kill-after=5s 300s az storage blob download --auth-mode login --account-name "$ACCOUNT" \
    --container-name "$CONTAINER" --name "$blob" --file "$PART" --overwrite --no-progress --output none \
    --only-show-errors >/dev/null 2>&1 || fail "the download of $name failed"
  [ -s "$PART" ] || fail "the download of $name is empty"
  touch "$PART"
  mv -f -- "$PART" "$DEST/$local_name"
  PART=""
  # Each file holds the whole month so far, so an older copy of the same export is no longer needed.
  find "$DEST" -maxdepth 1 -type f -name "${2:+whole-month-*_}rmd-daily-actual-cost_*.csv" ! -name "$local_name" -delete
  echo "cost-export-copy: copied $local_name"
}

fetch "$BLOB" ""

# A month's last day has no later day in its own file, so core cannot see from the file that the day is whole. Azure
# rewrites the finished month in the first five days of the next one. Take the newest such file that was written after the
# 1st, a full day past the month's end, and say so in its name. Azure's own write time decides, never this copy's.
WHOLE="$(awk -F '\t' '{ end=$1; sub(/.*-/, "", end); at=$2; gsub(/-/, "", at); at=substr(at, 1, 8)
  if (end ~ /^[0-9]+$/ && length(end) == 8 && at ~ /^[0-9]+$/ && at > end && substr(at, 7, 2) != "01") print end "\t" $3 }' <<< "$FILES" | tail -n 1)"
if [ -n "$WHOLE" ]; then fetch "${WHOLE#*$'\t'}" "whole-month-${WHOLE%%$'\t'*}_"; fi
