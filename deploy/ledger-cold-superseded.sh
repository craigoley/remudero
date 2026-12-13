#!/usr/bin/env bash
# W1-T16507 — moves ledger compaction's superseded copies to Azure Blob cold storage. Host only.
#
# <state>/ledger-superseded/ holds compaction sources after their rows were merged into the archives the union
# reads; no reader reads their contents, and ledger-compact.ts coldStore deletes them after 30 days. This script
# moves them off the host first, in the write order of remudero-ops docs/designs/ledger-cold-storage.md §3b:
#   1. upload with `az storage blob upload --auth-mode login --tier Cold` and the local sha256 as metadata;
#   2. verify the blob's length and sha256 (the first 50 also by download and re-hash): an exit code is not proof;
#   3. append the index row to <state>/ledger-cold/index.ndjson and fsync it;
#   4. only then remove the local file.
# Any failed step stops the pass and leaves the local file. A file the index already holds with the same sha256 is
# only removed. Compaction reuses a source's name, so each blob is named by name and sha256 and never overwritten:
# a later copy under the same name gets a blob and an index row of its own. The managed identity signs every call (no key, no SAS), as offhost_blob in host-update.sh does.
#
# DISABLED UNTIL INSTALLED: nothing runs this but a host cron line an operator adds, with Craig's own go-ahead.
#   ledger-cold-superseded.sh --state-dir DIR --account ACCOUNT --container CONTAINER --prefix PREFIX
set -euo pipefail
# The daemon reads the index; a cron line run as another user (root) must not leave it unreadable.
umask 022

STATE="" ACCOUNT="" CONTAINER="" PREFIX=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --state-dir) STATE="${2:-}"; shift 2 ;;
    --account) ACCOUNT="${2:-}"; shift 2 ;;
    --container) CONTAINER="${2:-}"; shift 2 ;;
    --prefix) PREFIX="${2:-}"; shift 2 ;;
    *) echo "ledger-cold-superseded: unknown argument '$1'" >&2; exit 2 ;;
  esac
done
for pair in "state-dir:$STATE" "account:$ACCOUNT" "container:$CONTAINER" "prefix:$PREFIX"; do
  [ -n "${pair#*:}" ] || { echo "ledger-cold-superseded: --${pair%%:*} is required" >&2; exit 2; }
done
case "$STATE" in /*) : ;; *) echo "ledger-cold-superseded: --state-dir must be absolute" >&2; exit 2 ;; esac
AZ="${RMD_LEDGER_COLD_AZ:-az}"
SUPERSEDED="$STATE/ledger-superseded"
COLD="$STATE/ledger-cold"
INDEX="$COLD/index.ndjson"
NAME_RE='^ledger\.([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2})-([0-9]{2})-([0-9]{2})-([0-9]{3})Z\.ndjson(\.gz)?(\.[0-9]+)?$'

[ -d "$SUPERSEDED" ] || { echo "ledger-cold-superseded: no $SUPERSEDED; nothing to move"; exit 0; }
command -v flock >/dev/null || { echo "ledger-cold-superseded: flock is not installed; refusing to run unlocked" >&2; exit 1; }
mkdir -p "$COLD"
exec 9>"$COLD/.superseded-upload.lock"
flock -n 9 || { echo "ledger-cold-superseded: another pass holds $COLD/.superseded-upload.lock"; exit 0; }
touch "$INDEX"
if [ "$(id -u)" = 0 ]; then chown --reference="$STATE" "$COLD" "$INDEX" "$COLD/.superseded-upload.lock"; fi

fail() { echo "ledger-cold-superseded: $*; the local file stays" >&2; exit 1; }
blob_query() { "$AZ" storage blob show --auth-mode login --account-name "$ACCOUNT" --container-name "$CONTAINER" \
  --name "$1" --query "$2" -o tsv --only-show-errors; }
indexed() { # does the index hold this superseded name with this sha256?
  grep -F "\"archive\":\"$1\"" "$INDEX" | grep -F '"kind":"superseded"' | grep -qF "\"sha256\":\"$2\""
}
verified="$(grep -cF '"kind":"superseded"' "$INDEX" || true)"
moved=0

while IFS= read -r name; do
  [ -n "$name" ] || continue
  path="$SUPERSEDED/$name"
  [ -f "$path" ] || continue
  if ! [[ "$name" =~ $NAME_RE ]]; then
    echo "ledger-cold-superseded: skipping '$name': not a rotation name" >&2
    continue
  fi
  last_ts="${BASH_REMATCH[1]}T${BASH_REMATCH[2]}:${BASH_REMATCH[3]}:${BASH_REMATCH[4]}.${BASH_REMATCH[5]}Z"
  sha="$(sha256sum "$path" | cut -d' ' -f1)"
  size="$(wc -c <"$path" | tr -d ' ')"
  blob="$PREFIX/superseded/$name.$sha"
  if indexed "$name" "$sha"; then
    rm -f -- "$path"; moved=$((moved + 1)); continue
  fi
  # A blob already under this name is a crashed earlier pass's upload of these same bytes: verify it, never replace it.
  if ! existing="$(blob_query "$blob" metadata.sha256 2>/dev/null)"; then
    out="$("$AZ" storage blob upload --auth-mode login --account-name "$ACCOUNT" --container-name "$CONTAINER" \
      --name "$blob" --file "$path" --tier Cold --metadata "sha256=$sha" --overwrite false --only-show-errors -o none 2>&1)" \
      || fail "upload of $name to $ACCOUNT/$CONTAINER/$blob failed: $out"
  elif [ "$existing" != "$sha" ]; then
    fail "$blob already exists with sha256 '$existing', not $sha"
  fi
  remote_len="$(blob_query "$blob" properties.contentLength 2>&1)" || fail "cannot read the length of $blob: $remote_len"
  [ "$remote_len" = "$size" ] || fail "$blob holds '$remote_len' bytes, not the $size uploaded"
  remote_sha="$(blob_query "$blob" metadata.sha256 2>&1)" || fail "cannot read the sha256 of $blob: $remote_sha"
  [ "$remote_sha" = "$sha" ] || fail "$blob carries sha256 '$remote_sha', not $sha"
  if [ "$verified" -lt 50 ]; then
    copy="$(mktemp "$COLD/.verify.XXXXXX")"
    out="$("$AZ" storage blob download --auth-mode login --account-name "$ACCOUNT" --container-name "$CONTAINER" \
      --name "$blob" --file "$copy" --only-show-errors -o none 2>&1)" || { rm -f -- "$copy"; fail "download of $blob failed: $out"; }
    got="$(sha256sum "$copy" | cut -d' ' -f1)"; rm -f -- "$copy"
    [ "$got" = "$sha" ] || fail "$blob downloads with sha256 $got, not $sha"
  fi
  printf '{"archive":"%s","kind":"superseded","last_ts":"%s","bytes":%s,"sha256":"%s","blob":"%s","tier":"Cold","moved_at":"%s"}\n' \
    "$name" "$last_ts" "$size" "$sha" "$blob" "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" >>"$INDEX"
  sync "$INDEX" || fail "cannot fsync $INDEX after indexing $name"
  indexed "$name" "$sha" || fail "the index does not read back $name"
  rm -f -- "$path"
  verified=$((verified + 1)); moved=$((moved + 1))
done < <(ls -1 "$SUPERSEDED" | LC_ALL=C sort)

echo "ledger-cold-superseded: moved $moved file(s) from $SUPERSEDED to $ACCOUNT/$CONTAINER/$PREFIX/superseded"
