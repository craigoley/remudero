#!/usr/bin/env bash
# Private, bounded fleet snapshot. Install with install-field-trials-refresh.sh on the fleet host.
set -euo pipefail

registry_shadow_observe() { :; }
registry_shadow_session=""
registry_shadow_pin=""
registry_shadow_forward=()
registry_shadow_argv=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --selected-registry-pin)
      registry_shadow_pin="${2:-}"
      if [ "$#" -ge 2 ]; then shift 2; else shift; fi ;;
    --selected-registry-shadow)
      registry_shadow_session="${2:-}"
      if [ "$#" -ge 2 ]; then shift 2; else shift; fi ;;
    *) registry_shadow_argv+=("$1"); shift ;;
  esac
done
set -- ${registry_shadow_argv[@]+"${registry_shadow_argv[@]}"}
if [ -n "$registry_shadow_session" ]; then
  registry_shadow_forward=(--selected-registry-shadow "$registry_shadow_session")
  registry_shadow_lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/registry-shadow.sh"
  # The maintained installer copies this command alone into ~/.local/bin. Its
  # adapter and entry remain in the trusted host installation, never beside it.
  if [ "${BASH_SOURCE[0]##*/}" = rmd-field-trials-refresh ]; then
    registry_shadow_lib="${RMD_STATE_DIR-/home/craigoleyagent/rmd-state2}/daemon-install/deploy/registry-shadow.sh"
    case "$registry_shadow_lib" in /*) :;; *) registry_shadow_lib="";; esac
  fi
  if [ -r "$registry_shadow_lib" ] && . "$registry_shadow_lib" 2>/dev/null; then
    registry_shadow_start ${registry_shadow_forward[@]+"${registry_shadow_forward[@]}"}
    registry_shadow_forward+=(--selected-registry-pin "$registry_shadow_pin")
  else
    registry_shadow_observe() { :; }
    printf '%s\n' 'instance_registry.shell_shadow_unrecorded' >&2 || :
  fi
fi
umask 077

REGISTRY="${RMD_SELECTED_INSTANCE_REGISTRY-${RMD_INSTANCE_REGISTRY:-/home/craigoleyagent/rmd-state2/daemon-install/.remudero/daemon-instances.yaml}}"
if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ]; then
  DIGEST="${RMD_INSTANCE_REGISTRY_DIGEST:-}"
  ACTUAL="$(sha256sum < "$REGISTRY" 2>/dev/null | awk '{print $1}')" || ACTUAL=""
  [[ "$DIGEST" =~ ^[a-f0-9]{64}$ && "$ACTUAL" = "$DIGEST" ]] || { echo "field-trials-refresh: selected registry does not match its digest" >&2; exit 2; }
fi
# W1-T14778: no page bound. The snapshot pass reads until its work is done, paced by the installation's
# rate limit, and checkpoints its GitHub store so a killed pass resumes where it stopped.
test -r "$REGISTRY" || { echo "field-trials-refresh: instance registry unreadable" >&2; exit 2; }
if [[ -n "${RMD_FIELD_TRIALS_CASE_FILES:-}" ]]; then
  test -r "$RMD_FIELD_TRIALS_CASE_FILES" || { echo "field-trials-refresh: case-file snapshot unreadable" >&2; exit 2; }
fi

state_for() {
  awk -v want="$1" '
    /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { name=$1; sub(/:$/, "", name); next }
    name == want && /^    state_dir:[[:space:]]*/ {
      sub(/^    state_dir:[[:space:]]*/, ""); gsub(/^"|"$/, ""); print; exit
    }
  ' "$REGISTRY"
}
CORE="$(state_for core)"; SITE="$(state_for site)"; CONSOLE="$(state_for console)"
{ ! declare -F registry_shadow_mount_root >/dev/null 2>&1 || registry_shadow_mount_root "$CORE" "$SITE" "$CONSOLE"; }
for dir in "$CORE" "$SITE" "$CONSOLE"; do
  case "$dir" in /*) :;; *) echo "field-trials-refresh: missing absolute state directory" >&2; exit 2;; esac
  test -d "$dir/state" || { echo "field-trials-refresh: ledger directory absent: $dir/state" >&2; exit 2; }
  if ! find "$dir/state" -maxdepth 1 -type f \( -name 'ledger.ndjson' -o -name 'ledger.*.ndjson' -o -name 'ledger.*.ndjson.gz' \) -print -quit | grep -q .; then
    echo "field-trials-refresh: no ledger form in $dir/state" >&2; exit 2
  fi
done

# The Docker process has its own umask. Tighten the exact private output tree before either
# container writes, including snapshots produced by an older image with 755/644 defaults.
PRIVATE_OUT="$CORE/state/field-trials"
mkdir -p "$PRIVATE_OUT"
# W1-T10832: the owner's consent grant is NOT committed; it lives in the core private directory. It is
# passed as --consent only when it is a regular, non-symlink file this user owns with no group or other
# bits. Anything else withholds the release (no-consent-receipt) and every other step still runs. The
# hardening sweep below never rewrites it, so the owner's own mode is what is judged. Under the core
# state the daemon's volume already holds it; an override elsewhere is bind-mounted read-only.
CONSENT_NAME="field-trials-consent-v1.json"
CONSENT_HOST="${RMD_FIELD_TRIALS_CONSENT:-$PRIVATE_OUT/$CONSENT_NAME}"
CONSENT_MOUNT=(); CONSENT_ARG=(); CONSENT_EXEC_ARG=()
if [[ -e "$CONSENT_HOST" || -L "$CONSENT_HOST" ]]; then
  CONSENT_MODE="$(stat -c '%a' "$CONSENT_HOST" 2>/dev/null || echo 777)"
  if [[ -f "$CONSENT_HOST" && ! -L "$CONSENT_HOST" && -O "$CONSENT_HOST" && -r "$CONSENT_HOST" ]] \
    && (( (8#$CONSENT_MODE & 8#077) == 0 )); then
    case "$CONSENT_HOST" in
      "$CORE/state/"*)
        CONSENT_ARG=(--consent "/home/node/Remudero/state/${CONSENT_HOST#"$CORE/state/"}")
        CONSENT_EXEC_ARG=("${CONSENT_ARG[@]}") ;;
      *)
        CONSENT_MOUNT=(--mount "type=bind,src=$CONSENT_HOST,dst=/field-trials/consent.json,readonly")
        CONSENT_ARG=(--consent /field-trials/consent.json) ;;
    esac
  else
    echo "field-trials-refresh: consent file is not an owner-only regular file; release withheld" >&2
  fi
fi
harden_private_output() {
  find "$PRIVATE_OUT" -type d -exec chmod 700 {} +
  find "$PRIVATE_OUT" -type f ! -path "$PRIVATE_OUT/$CONSENT_NAME" -exec chmod 600 {} +
}
harden_private_output
# Also cover a failed or old image that writes a broad-mode temporary file before exiting.
trap harden_private_output EXIT

LOCK="$CORE/state/field-trials-refresh.lock"
exec 9>"$LOCK"
if ! flock -n 9; then echo "field-trials-refresh: another pass is active"; exit 0; fi
IMAGE="$(docker inspect remudero-daemon --format '{{.Image}}')"
test -n "$IMAGE" || { echo "field-trials-refresh: core image unavailable" >&2; exit 2; }
# W1-T18273: a recycle deletes the daemon's /tmp directory (scratch_fresh_tmp), and --volumes-from would leave a pass that
# is still running with a deleted /tmp, where every mkdir fails with ENOENT. The two steps that run for hours get their own
# volume there. An explicit --mount wins over --volumes-from, and --rm removes it.
OWN_TMP=(--mount type=volume,dst=/tmp)
# W1-T19873: a pass runs for hours, and the daemon's installation moves to a new commit every few minutes. A step that was still
# loading then met files of two commits and died at import. Every step now runs from one copy of the installation, made
# here; the plan is still read from the installation. Without a copy the pass runs from the installation, as before.
INSTALL=/home/node/Remudero/daemon-install
CODE_COPY=/home/node/Remudero/state/field-trials-code
CODE=""; CODE_ENV=()
drop_code_copy() {
  if [[ -n "$CODE" ]]; then docker exec remudero-daemon rm -rf "$CODE_COPY" || echo "field-trials-refresh: the code copy stays until the next pass" >&2; fi
}
# W1-T19831: the same answer ends with the daemon's cash key, copied or not. The key is taken out before the answer is printed.
CODE_SHA="$(docker exec remudero-daemon /bin/sh -c 'umask 077; rm -rf "$2" && git clone --quiet --shared "$1" "$2" >&2 &&
  ln -s "$1/node_modules" "$2/node_modules" && git -C "$2" rev-parse HEAD
  printf "\ncash-key:%s\n" "${RMD_OPENWEIGHT_API_KEY-}"' code-copy "$INSTALL" "$CODE_COPY" 2>&1)" || true
CASH_KEY=""; KEY_MARK=$'\ncash-key:'
if [[ "$CODE_SHA" == *"$KEY_MARK"* ]]; then
  # Error text can arrive after the key, so only the key's own line is taken.
  KEY_TAIL=${CODE_SHA##*"$KEY_MARK"}
  CASH_KEY=${KEY_TAIL%%$'\n'*}
  CODE_SHA=${CODE_SHA%"$KEY_MARK"*}${KEY_TAIL#"$CASH_KEY"}
  CODE_SHA=${CODE_SHA%$'\n'}
fi
if [[ "$CODE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  CODE="$CODE_COPY/"
  # The copy must stay at its commit, so the command does not look for a newer one.
  CODE_ENV=(--env RMD_SELF_SYNC_DONE=1)
  trap 'harden_private_output; drop_code_copy' EXIT
  echo "field-trials-refresh: every step runs the code of $CODE_SHA"
else
  echo "field-trials-refresh: no copy of the code, so the steps run from the installation: ${CODE_SHA:-no answer}"
fi
# Review local evidence BEFORE GitHub collection: a remote outage cannot suppress the daily
# routing review. Use the mounted installation checkout, whose main branch can satisfy the normal
# freshness guard; serving generations are deliberately detached.
routing_review() {
registry_shadow_observe field-trials core craigoley/remudero host "$CORE"
docker run --rm --network none --volumes-from remudero-daemon \
  --mount "type=bind,src=$SITE/state,dst=/field-trials/site,readonly" \
  --mount "type=bind,src=$CONSOLE/state,dst=/field-trials/console,readonly" \
  --workdir /home/node/Remudero/daemon-install --entrypoint /bin/sh "$IMAGE" \
  -c 'umask 077; exec "$@"' routing-daily-review /usr/local/bin/node \
  --import tsx "${CODE}scripts/private-routing-daily-review.mjs" \
  --source core=/home/node/Remudero/state --source site=/field-trials/site --source console=/field-trials/console \
  --out-dir /home/node/Remudero/state/field-trials/routing-daily
}
ROUTING_EXIT=0
routing_review || ROUTING_EXIT=$?
APP_ID=""; INSTALLATION_ID=""; KEY_PATH=""
credentials() {
  registry_shadow_observe field-trials core craigoley/remudero host "$CORE"
  APP_ID="$(docker exec remudero-daemon printenv GH_APP_ID)" || return $?
  INSTALLATION_ID="$(docker exec remudero-daemon printenv GH_APP_INSTALLATION_ID)" || return $?
  KEY_PATH="$(docker exec remudero-daemon printenv GH_APP_PRIVATE_KEY_PATH)" || return $?
  test -n "$APP_ID" && test -n "$INSTALLATION_ID" && test -n "$KEY_PATH"
}
CREDENTIAL_EXIT=0
credentials || CREDENTIAL_EXIT=$?
if (( CREDENTIAL_EXIT != 0 )); then echo "field-trials-refresh: GitHub App credentials unavailable" >&2; fi

CASE_MOUNT=()
CASE_ARG=(--case-files /home/node/Remudero/state/field-trials/case-files-latest.json)
CASE_EXIT=0
if [[ -n "${RMD_FIELD_TRIALS_CASE_FILES:-}" ]]; then
  CASE_MOUNT=(--mount "type=bind,src=$RMD_FIELD_TRIALS_CASE_FILES,dst=/field-trials/cases.json,readonly")
  CASE_ARG=(--case-files /field-trials/cases.json)
  CASE_EXIT=skipped
else
  collect_cases() {
    registry_shadow_observe field-trials core craigoley/remudero host "$CORE"
    if (( CREDENTIAL_EXIT != 0 )); then return "$CREDENTIAL_EXIT"; fi
  docker run --rm --network host --volumes-from remudero-daemon "${OWN_TMP[@]}" \
    --env "GH_APP_ID=$APP_ID" --env "GH_APP_INSTALLATION_ID=$INSTALLATION_ID" \
    --env "GH_APP_PRIVATE_KEY_PATH=$KEY_PATH" \
    --env RMD_FIELD_TRIALS_REPO_ROOT=/home/node/Remudero/daemon-install \
    --workdir /home/node/Remudero/daemon-install --entrypoint /bin/sh "$IMAGE" \
    -c 'umask 077; exec "$@"' field-trials-refresh /usr/local/bin/node \
    --import tsx "${CODE}scripts/private-field-trials-case-files.mjs"
  }
  collect_cases || CASE_EXIT=$?
  if [[ "$CASE_EXIT" != 0 ]]; then
    if test -r "$PRIVATE_OUT/case-files-latest.json"; then
      echo "field-trials-refresh: case-file step failed; using previous case-files-latest.json" >&2
    else
      CASE_ARG=()
      echo "field-trials-refresh: case-file step failed; no previous case-file snapshot" >&2
    fi
  fi
fi

SCRIPT_BLOB="$( { printf 'blob %s\0' "$(wc -c < "$0" | tr -d '[:space:]')"; cat "$0"; } | sha1sum | cut -d ' ' -f 1)"
REFRESH_ARG=(--refresh-step "routing-review=$ROUTING_EXIT" --refresh-step "case-files=$CASE_EXIT" --refresh-script-blob "$SCRIPT_BLOB")
collect_snapshot() {
registry_shadow_observe field-trials core craigoley/remudero host "$CORE"
if (( CREDENTIAL_EXIT != 0 )); then
  if (( ${#CONSENT_MOUNT[@]} > 0 )); then
    echo "field-trials-refresh: a consent override outside the core state cannot reach the offline fallback; release withheld" >&2
  fi
  docker exec ${CODE_ENV[@]+"${CODE_ENV[@]}"} --workdir /home/node/Remudero/daemon-install remudero-daemon \
    /bin/sh -c 'umask 077; exec "$@"' field-trials-refresh "${CODE:-$INSTALL/}bin/rmd" field-trials \
    --offline --ledger core=/home/node/Remudero/state --out-dir /home/node/Remudero/state/field-trials \
    ${CASE_ARG[@]+"${CASE_ARG[@]}"} ${CONSENT_EXEC_ARG[@]+"${CONSENT_EXEC_ARG[@]}"} "${REFRESH_ARG[@]}"
  return $?
fi
# The weekly site pass's container paths (checkout root, site and console ledgers) go into the private
# output directory, which the container sees as its --out-dir; the container's own arguments are unchanged.
rm -f "$PRIVATE_OUT/weekly-site-input"
( set -C; printf '%s\n' /tmp/field-trials-site-aggregates /field-trials/site /field-trials/console \
  > "$PRIVATE_OUT/weekly-site-input" ) || echo "field-trials-refresh: could not pass weekly site inputs" >&2
(
  CASH_ENV=()
  if [[ -n "$CASH_KEY" ]]; then
    # Docker reads the value from its environment when given only the name.
    export RMD_OPENWEIGHT_API_KEY="$CASH_KEY"
    CASH_ENV=(--env RMD_OPENWEIGHT_API_KEY)
  else
    unset RMD_OPENWEIGHT_API_KEY
  fi
  exec docker run --rm --network host --volumes-from remudero-daemon ${CODE_ENV[@]+"${CODE_ENV[@]}"} "${OWN_TMP[@]}" \
    --mount "type=bind,src=$SITE/state,dst=/field-trials/site,readonly" \
    --mount "type=bind,src=$CONSOLE/state,dst=/field-trials/console,readonly" \
    ${CASE_MOUNT[@]+"${CASE_MOUNT[@]}"} ${CONSENT_MOUNT[@]+"${CONSENT_MOUNT[@]}"} \
    --env "GH_APP_ID=$APP_ID" --env "GH_APP_INSTALLATION_ID=$INSTALLATION_ID" \
    --env "GH_APP_PRIVATE_KEY_PATH=$KEY_PATH" ${CASH_ENV[@]+"${CASH_ENV[@]}"} \
    --workdir /home/node/Remudero/daemon-install --entrypoint /bin/sh "$IMAGE" \
    -c 'umask 077; exec "$@"' field-trials-refresh "${CODE:-$INSTALL/}bin/rmd" field-trials \
    --source core=craigoley/remudero --source site=craigoley/remudero-site --source console=craigoley/remudero-console \
    --ledger core=/home/node/Remudero/state --ledger site=/field-trials/site --ledger console=/field-trials/console \
    --out-dir /home/node/Remudero/state/field-trials \
    ${CASE_ARG[@]+"${CASE_ARG[@]}"} ${CONSENT_ARG[@]+"${CONSENT_ARG[@]}"} "${REFRESH_ARG[@]}"
)
}
SNAPSHOT_EXIT=0
collect_snapshot || SNAPSHOT_EXIT=$?
if (( SNAPSHOT_EXIT != 0 )); then
  registry_shadow_observe field-trials core craigoley/remudero host "$CORE"
  RECORD_EXIT=0
  if (( CREDENTIAL_EXIT != 0 )); then
    docker exec ${CODE_ENV[@]+"${CODE_ENV[@]}"} --workdir /home/node/Remudero/daemon-install remudero-daemon \
      /bin/sh -c 'umask 077; exec "$@"' field-trials-refresh "${CODE:-$INSTALL/}bin/rmd" field-trials \
      --ledger core=/home/node/Remudero/state --out-dir /home/node/Remudero/state/field-trials \
      "${REFRESH_ARG[@]}" --refresh-step "snapshot=$SNAPSHOT_EXIT" --refresh-record-only || RECORD_EXIT=$?
  else
  docker run --rm --network host --volumes-from remudero-daemon ${CODE_ENV[@]+"${CODE_ENV[@]}"} \
    --env "GH_APP_ID=$APP_ID" --env "GH_APP_INSTALLATION_ID=$INSTALLATION_ID" \
    --env "GH_APP_PRIVATE_KEY_PATH=$KEY_PATH" \
    --workdir /home/node/Remudero/daemon-install --entrypoint /bin/sh "$IMAGE" \
    -c 'umask 077; exec "$@"' field-trials-refresh "${CODE:-$INSTALL/}bin/rmd" field-trials \
    --ledger core=/home/node/Remudero/state --out-dir /home/node/Remudero/state/field-trials \
    "${REFRESH_ARG[@]}" --refresh-step "snapshot=$SNAPSHOT_EXIT" --refresh-record-only || RECORD_EXIT=$?
  fi
  if (( RECORD_EXIT != 0 )); then echo "field-trials-refresh: outcome recording failed ($RECORD_EXIT)" >&2; fi
fi
rm -f "$PRIVATE_OUT/weekly-site-input"
if [[ "$ROUTING_EXIT" != 0 || ( "$CASE_EXIT" != 0 && "$CASE_EXIT" != skipped ) || "$SNAPSHOT_EXIT" != 0 || "$CREDENTIAL_EXIT" != 0 ]]; then exit 1; fi
