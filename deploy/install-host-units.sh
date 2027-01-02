#!/usr/bin/env bash
# install-host-units — put the systemd units and launcher that make a VM a FLEET HOST under source
# control, so a second instance is provisioned rather than reconstructed from memory.
#
# THE GAP THIS CLOSES (W1-T2877). Everything below was installed BY HAND on the Azure host during
# the 2026-09-05 incidents and existed in no tracked file. A second instance provisioned from this
# repo therefore came up without reboot survival, without crash recovery, without a heap ceiling and
# without a heartbeat — and, because a host with no beat branch is SILENT BY DESIGN in
# fleet-heartbeat-watch.yml, an unmonitored instance looked exactly like a monitored healthy one.
#
# WHY A TRACKED INSTALLER BEATS A GOOD HAND FIX, MEASURED RATHER THAN ASSERTED. W1-T2856 did this
# for the container-runtime mount ordering. Running THAT installer against the same host whose
# drop-ins had been written by hand found two required paths the hand fix had missed: Docker's real
# data root (resolved from `docker info --format '{{.DockerRootDir}}'`, which is /mnt/rmd/docker
# here and NOT the assumed /var/lib/docker) and the device backing the containerd root. The hand fix
# was careful and still wrong; the tested one was not.
#
# ── WHAT THIS INSTALLS, AND THE FAILURE EACH ONE ANSWERS ──────────────────────────────────────────
#   rmd-relaunch.sh            the canonical daemon launcher. Derived from
#                              `deploy/host-update.sh --print-daemon-run`, which stays the source of
#                              truth for the invocation itself.
#   rmd-fleet.service          reboot survival. The daemon runs `--restart=on-failure:5` ON PURPOSE
#                              so a clean STOP (exit 0) is not undone by docker; that also means
#                              docker will NOT bring it back after a reboot, so this unit does.
#   rmd-fleet-watchdog.*       crash recovery. `on-failure:5` is a COUNT, NOT A RATE. On 2026-09-05
#                              six heap aborts exhausted it, docker stopped trying, and the fleet sat
#                              dead for three hours while PRs piled up green and unreviewed.
#   rmd-fleet-exit-watch.*    immediate crash recovery; the watchdog timer covers stream gaps.
#   rmd-reap-stray.*           a leaked ad-hoc container spawned 158 nested daemons and held ~90% of
#                              a core; load hit 9.5 and sshd could not complete a handshake.
#   rmd-session-reaper.*       logind stopped finalising sessions on 2026-10-20 (3,000+ orphans
#                              toward SessionsMax) and closed sessions leaked processes for days.
#
# THE LAUNCHER'S FOUR GUARDS ARE LOAD-BEARING AND A PORT THAT DROPS ANY OF THEM IS WORSE THAN NONE:
#   * refuses when state/STOP exists            — no timer or boot unit may undo a deliberate stop
#   * refuses when the state root is unmounted  — the 2026-09-05 fleet-wipe failure mode
#   * idempotent (no-op on a live daemon)       — a 5-minute timer must never disturb live workers
#   * appends a revival record                  — recreating the container RESETS docker's
#                                                 RestartCount, so without this, auto-recovery hides
#                                                 the very crash loop it is recovering from
#
# HOST-SPECIFIC VALUES ARE INPUTS, NOT CONSTANTS, AND AN UNRESOLVABLE ONE IS REFUSED RATHER THAN
# GUESSED. Defaults describe the current Azure host; a second instance overrides them. Guessing a
# state root is how PAUSE and STOP end up written where nothing reads them.
#
# USAGE
#   deploy/install-host-units.sh              # CHECK (default): report drift, change nothing, exit 1 if any
#   deploy/install-host-units.sh --instance site
#   sudo deploy/install-host-units.sh --install
#   deploy/install-host-units.sh --verify     # commissioning inventory; never writes
#   sudo deploy/install-host-units.sh --install-missing  # additive commissioning only
#
# OVERRIDES (all optional; the *_DIR ones exist so the test suite can run this against a temp tree)
#   RMD_STATE_DIR RMD_IMAGE RMD_SERVICE_USER RMD_NODE_MAX_OLD_SPACE_MB
#   RMD_GH_APP_ID RMD_GH_APP_INSTALLATION_ID RMD_GH_APP_PRIVATE_KEY_PATH
#   RMD_GH_APP_PRIVATE_KEY_HOST_PATH                   optional explicit read-only file mount
#   RMD_UNIT_DIR RMD_BIN_DIR RMD_LAUNCHER_PATH RMD_REVIVAL_LOG
#   RMD_CLEANUP_PATH RMD_CLEANUP_LOG RMD_CRONTAB_CMD   (W1-T4770: root-disk janitor + cron)
#   RMD_CLEANUP_DERIVED_WORKTREES_ACT=1                 (W1-T13396: carried into that cron line; off by default)
#   RMD_TMP_SWEEP_PATH RMD_TMP_SWEEP_CRON_PATH          (W1-T5036: guarded hourly temp sweep)
#   RMD_FLEET_CRON RMD_FLEET_INSTALL_DIR RMD_FLEET_HEARTBEAT_BRANCH RMD_FLEET_TOKEN_FILE
#   RMD_FLEET_OFFHOST RMD_FLEET_OFFHOST_KEEP RMD_FLEET_RECLAIM_LOG  (W1-T10756: fleet cron lines)
#   RMD_FLEET_NODE RMD_FLEET_SLOT_DIR RMD_FLEET_SLOT_SWEEP_LOG  (W1-T16301: test-slot sweep fleet cron line)
#   RMD_LEGACY_USER_UNIT_DIR RMD_HOST_KERNEL            (W1-T5518: legacy user janitor is drift)
#   RMD_SYSTEMCTL_CMD                                  (W1-T10501: systemctl seam; runs on a temp tree)
#   RMD_ENGINE_BOOTSTRAP                               (W1-T14582: --instance state dir + daemon-install)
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

MODE="check"
VERIFY_ONLY=0
INSTANCE_NAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --install) MODE="install"; shift ;;
    --verify) MODE="verify"; VERIFY_ONLY=1; shift ;;
    --install-missing) MODE="install-missing"; shift ;;
    --check) MODE="check"; shift ;;
    --instance) INSTANCE_NAME="${2:?--instance needs a value}"; shift 2 ;;
    --help) sed -n '1,72p' "$0"; exit 0 ;;
    *) echo "install-host-units: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done
if [ "$VERIFY_ONLY" = 1 ]; then MODE="verify"; fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)"
DEFAULT_INSTANCE_REGISTRY="${SCRIPT_DIR%/deploy}/.remudero/daemon-instances.yaml"

validate_instance_name() {
  case "$1" in
    ""|*[!a-zA-Z0-9_-]*)
      echo "install-host-units: FATAL -- invalid instance name '$1'." >&2
      echo "  Use only letters, digits, '_' and '-'." >&2
      exit 2
      ;;
  esac
}

read_instance_registry() {
  local registry_file="$1" want="$2"
  awk -v want="$want" '
    {
      sub(/[[:space:]]+#.*/, "")
    }
    /^[[:space:]]*$/ { next }
    $0 ~ /^  [A-Za-z0-9_-]+:[[:space:]]*$/ {
      name=$1
      sub(/:$/, "", name)
      current=name
      next
    }
    current == want && $0 ~ /^    [A-Za-z_]+:[[:space:]]*/ {
      key=$1
      sub(/:$/, "", key)
      value=$0
      sub(/^    [A-Za-z_]+:[[:space:]]*/, "", value)
      if (key == "mode") sub(/[[:space:]]+$/, "", value)
      else gsub(/^"|"$/, "", value)
      print key "=" value
    }
  ' "$registry_file"
}

# W1-T4863 — THE CREDENTIAL HAS ONE OWNER. Every instance gets its OWN writable claude_dir (D-11:
# nothing mutable shared), so transcripts, settings and token refreshes of three daemons no longer
# land in one directory. The subscription credential is the one thing that must still be shared, and
# it is shared READ-ONLY: the `primary: true` instance's claude_dir holds the one writable copy (the
# one refresher); every other instance bind-mounts that file :ro over its own directory. The owner is
# read from the registry's existing `primary` marker, so no new field is added (both shell readers
# refuse fields they do not know). Prints nothing when no live row is primary.
registry_primary_claude_dir() {
  awk '
    function flush() { if (prim && !ret && dir != "" && out == "") out = dir }
    { sub(/[[:space:]]+#.*/, "") }
    /^[[:space:]]*$/ { next }
    $0 ~ /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { flush(); dir = ""; prim = 0; ret = 0; next }
    $0 ~ /^    claude_dir:/ { v = $0; sub(/^    claude_dir:[[:space:]]*/, "", v); gsub(/^"|"$/, "", v); dir = v }
    $0 ~ /^    primary:[[:space:]]*true/ { prim = 1 }
    $0 ~ /^    retired:[[:space:]]*true/ { ret = 1 }
    END { flush(); if (out != "") print out }
  ' "$1"
}

# The launcher's credential lines. Empty for the owner (its own claude_dir already holds the one
# writable credential); a non-owner refuses when the owner's file is absent, because docker would
# otherwise create a DIRECTORY at the mount source and the daemon would boot unauthenticated.
render_credential_mount() {
  [ -n "$CREDENTIAL_READONLY_SOURCE" ] || return 0
  cat <<EOF
if [ ! -f ${CREDENTIAL_READONLY_SOURCE} ]; then
  echo "rmd-relaunch: REFUSING — the credential owner's file ${CREDENTIAL_READONLY_SOURCE} is missing." >&2
  exit 1
fi
CREDENTIAL_ARGS=(-v ${CREDENTIAL_READONLY_SOURCE}:/home/node/.claude/.credentials.json:ro)
EOF
}

require_abs_path() {
  local name="$1" value="$2"
  case "$value" in
    /*) : ;;
    *) echo "install-host-units: FATAL -- ${name} must be absolute for instance ${INSTANCE_NAME}, got '${value}'." >&2; exit 2 ;;
  esac
}

# `${VAR-default}` NOT `${VAR:-default}` — WITHOUT THE COLON, ON PURPOSE. The colon form
# substitutes the default for an EMPTY value as well as an unset one, so `RMD_STATE_DIR=` would
# silently fall back to this host's path on a machine that is not this host — the exact "guess a
# state root" failure the refusal below exists to prevent. Omitting the colon preserves an
# explicitly-empty override so it reaches that refusal and exits 2.
STATE_DIR="${RMD_STATE_DIR-/home/craigoleyagent/rmd-state2}"
IMAGE="${RMD_IMAGE-synthwatcholey0620.azurecr.io/remudero:latest}"
SERVICE_USER="${RMD_SERVICE_USER-craigoleyagent}"
CONTAINER_NAME="${RMD_DAEMON_CONTAINER-remudero-daemon}"
DAEMON_REPO="${RMD_DAEMON_REPO-remudero}"
# W1-T2953 — NO SILENT DEFAULT. This rendered 4096 when the variable was unset, while the live
# Azure host runs 8192; a `--install` would have DOWNGRADED the daemon's heap without a word, and
# the retro rung is the first thing an undersized heap kills. The value is now REQUIRED and
# validated, so omission is a named refusal rather than a quiet halving. It is deliberately NOT
# read back from the installed launcher: deriving the desired value from the current one makes
# drift self-ratifying, which is the whole failure this task exists to end.
MAX_OLD_SPACE_MB="${RMD_NODE_MAX_OLD_SPACE_MB-}"
if [ -z "$MAX_OLD_SPACE_MB" ] && [ -z "$INSTANCE_NAME" ]; then
  echo "install-host-units: FATAL — RMD_NODE_MAX_OLD_SPACE_MB is required and has no default." >&2
  echo "  It sizes the daemon's V8 heap. This host (32 GiB / 8 vCPU) runs 8192; a smaller host needs less." >&2
  echo "  Set it explicitly, e.g. RMD_NODE_MAX_OLD_SPACE_MB=8192 — never inferred from the installed unit." >&2
  exit 2
fi
GH_APP_ID_V="${RMD_GH_APP_ID:-4648213}"
GH_APP_INST_V="${RMD_GH_APP_INSTALLATION_ID:-155256285}"
GH_APP_KEY_V="${RMD_GH_APP_PRIVATE_KEY_PATH:-/home/node/.claude/rmd-app.pem}"
GH_APP_KEY_HOST_V="${RMD_GH_APP_PRIVATE_KEY_HOST_PATH:-}"
CLAUDE_DIR="${RMD_CLAUDE_DIR:-/home/${SERVICE_USER}/.claude}"
CODEX_DIR="${RMD_CODEX_DIR:-/home/${SERVICE_USER}/.codex}"
CONTAINER_CONFIG_DIR="${RMD_CONTAINER_CONFIG_DIR:-/home/${SERVICE_USER}/.config/remudero-container}"
CASH_SECRET_DIR="${RMD_CASH_SECRET_DIR:-/home/${SERVICE_USER}/.local/share/remudero/secrets}"
UNIT_DIR="${RMD_UNIT_DIR:-/etc/systemd/system}"
BIN_DIR="${RMD_BIN_DIR:-/usr/local/bin}"
LAUNCHER="${RMD_LAUNCHER_PATH:-/home/${SERVICE_USER}/rmd-relaunch.sh}"
REVIVAL_LOG="${RMD_REVIVAL_LOG:-/home/${SERVICE_USER}/rmd-revivals.log}"
SERVICE_UNIT_NAME="rmd-fleet.service"
WATCHDOG_SERVICE_NAME="rmd-fleet-watchdog.service"
WATCHDOG_TIMER_NAME="rmd-fleet-watchdog.timer"
REGISTRY_FILE="${RMD_SELECTED_INSTANCE_REGISTRY-${RMD_INSTANCE_REGISTRY:-}}"
if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ]; then
  DIGEST="${RMD_INSTANCE_REGISTRY_DIGEST:-}"
  ACTUAL="$(sha256sum < "$REGISTRY_FILE" 2>/dev/null | awk '{print $1}')" || ACTUAL=""
  [[ -n "$REGISTRY_FILE" && "$DIGEST" =~ ^[a-f0-9]{64}$ && "$ACTUAL" = "$DIGEST" ]] || { echo "install-host-units: selected registry does not match its digest" >&2; exit 2; }
fi
# W1-T4863: empty = no registry names an owner, so nothing is overlaid read-only.
CREDENTIAL_OWNER_DIR=""
CREDENTIAL_READONLY_SOURCE=""

if [ -n "$INSTANCE_NAME" ]; then
  validate_instance_name "$INSTANCE_NAME"
  if [ -z "$REGISTRY_FILE" ]; then
    REGISTRY_FILE="$DEFAULT_INSTANCE_REGISTRY"
  fi
  if [ ! -r "$REGISTRY_FILE" ]; then
    echo "install-host-units: FATAL -- instance registry '${REGISTRY_FILE}' is not readable." >&2
    echo "  Pass RMD_INSTANCE_REGISTRY=/path/to/daemon-instances.yaml or omit --instance for the legacy core defaults." >&2
    exit 2
  fi
  record="$(read_instance_registry "$REGISTRY_FILE" "$INSTANCE_NAME")"
  if [ -z "$record" ]; then
    echo "install-host-units: FATAL -- instance '${INSTANCE_NAME}' is not declared in ${REGISTRY_FILE}." >&2
    exit 2
  fi
  repo=""; github_repo=""; state_dir=""; container_name=""; service_user=""; image=""; max_old_space_mb=""
  service_name=""; watchdog_service_name=""; watchdog_timer_name=""; launcher_path=""; revival_log=""
  gh_app_id=""; gh_app_installation_id=""; gh_app_private_key_path=""
  claude_dir=""; codex_dir=""; container_config_dir=""
  instance_mode_seen=0
  while IFS='=' read -r key value; do
    # The shell shadow names its target by owner/name, the identity the selected binding matches.
    [ "$key" = github_repo ] && github_repo="$value"
    case "$key" in
      mode)
        [ "$instance_mode_seen" = 0 ] || { echo "install-host-units: FATAL -- instance '${INSTANCE_NAME}' declares duplicate mode." >&2; exit 2; }
        instance_mode_seen=1
        [ "$value" = shadow ] || [ "$value" = live ] || [ "$value" = '"shadow"' ] || [ "$value" = '"live"' ] || { echo "install-host-units: FATAL -- instance '${INSTANCE_NAME}' mode must be shadow or live." >&2; exit 2; }
        ;;
      repo) repo="$value" ;;
      state_dir) state_dir="$value" ;;
      container_name) container_name="$value" ;;
      service_user) service_user="$value" ;;
      image) image="$value" ;;
      max_old_space_mb) max_old_space_mb="$value" ;;
      service_name) service_name="$value" ;;
      watchdog_service_name) watchdog_service_name="$value" ;;
      watchdog_timer_name) watchdog_timer_name="$value" ;;
      launcher_path) launcher_path="$value" ;;
      revival_log) revival_log="$value" ;;
      gh_app_id) gh_app_id="$value" ;;
      gh_app_installation_id) gh_app_installation_id="$value" ;;
      gh_app_private_key_path) gh_app_private_key_path="$value" ;;
      gh_app_private_key_host_path) GH_APP_KEY_HOST_V="$value" ;;
      claude_dir) claude_dir="$value" ;;
      codex_dir) codex_dir="$value" ;;
      container_config_dir) container_config_dir="$value" ;;
      # W1-T4227: the fleet registry's project layer, read by `rmd serve`'s GET /v1/registry.
      project|github_repo|retired|primary) : ;;
      # W1-T18239: where the instance's daemon files its escalations (src/lib/plan-destination.ts); no host step reads it.
      escalation_repository) : ;;
      # W1-T9404: optional, and only a recycle applies it (deploy/recycle-container.sh).
      malloc_arena_max) : ;;
      *) echo "install-host-units: FATAL -- unknown field '${key}' in instance '${INSTANCE_NAME}'." >&2; exit 2 ;;
    esac
  done <<EOF
$record
EOF
  for pair in \
    "repo:$repo" "state_dir:$state_dir" "container_name:$container_name" "service_user:$service_user" \
    "image:$image" "max_old_space_mb:$max_old_space_mb" "service_name:$service_name" \
    "watchdog_service_name:$watchdog_service_name" "watchdog_timer_name:$watchdog_timer_name" \
    "launcher_path:$launcher_path" "revival_log:$revival_log" "gh_app_id:$gh_app_id" \
    "gh_app_installation_id:$gh_app_installation_id" "gh_app_private_key_path:$gh_app_private_key_path" \
    "claude_dir:$claude_dir" "codex_dir:$codex_dir" "container_config_dir:$container_config_dir"; do
    name="${pair%%:*}"; val="${pair#*:}"
    if [ -z "$val" ]; then
      echo "install-host-units: FATAL -- instance '${INSTANCE_NAME}' missing required field '${name}'." >&2
      if [ "$REGISTRY_FILE" = "$DEFAULT_INSTANCE_REGISTRY" ]; then
        echo "  Set RMD_INSTANCE_REGISTRY=/etc/remudero/daemon-instances.yaml to use the operator overlay; checked-in .remudero/daemon-instances.yaml carries no host fields." >&2
      fi
      exit 2
    fi
  done
  STATE_DIR="$state_dir"
  IMAGE="$image"
  SERVICE_USER="$service_user"
  CONTAINER_NAME="$container_name"
  DAEMON_REPO="$repo"
  MAX_OLD_SPACE_MB="$max_old_space_mb"
  GH_APP_ID_V="$gh_app_id"
  GH_APP_INST_V="$gh_app_installation_id"
  GH_APP_KEY_V="$gh_app_private_key_path"
  CLAUDE_DIR="$claude_dir"
  CODEX_DIR="$codex_dir"
  CONTAINER_CONFIG_DIR="$container_config_dir"
  LAUNCHER="$launcher_path"
  REVIVAL_LOG="$revival_log"
  SERVICE_UNIT_NAME="$service_name"
  WATCHDOG_SERVICE_NAME="$watchdog_service_name"
  WATCHDOG_TIMER_NAME="$watchdog_timer_name"
  CREDENTIAL_OWNER_DIR="$(registry_primary_claude_dir "$REGISTRY_FILE")"
fi

# REFUSE RATHER THAN GUESS. Same posture `--print-daemon-run` takes when it cannot find a ledger:
# a wrong state root is silent, and lands PAUSE/STOP where nothing reads them.
for pair in "STATE_DIR:$STATE_DIR" "IMAGE:$IMAGE" "SERVICE_USER:$SERVICE_USER" "MAX_OLD_SPACE_MB:$MAX_OLD_SPACE_MB" "CONTAINER_NAME:$CONTAINER_NAME" "DAEMON_REPO:$DAEMON_REPO"; do
  name="${pair%%:*}"; val="${pair#*:}"
  [ -n "$val" ] || { echo "install-host-units: FATAL — ${name} resolved to empty; pass RMD_${name}." >&2; exit 2; }
done
case "$MAX_OLD_SPACE_MB" in ''|*[!0-9]*) echo "install-host-units: FATAL — RMD_NODE_MAX_OLD_SPACE_MB must be an integer, got '${MAX_OLD_SPACE_MB}'." >&2; exit 2 ;; esac
case "$STATE_DIR" in /*) : ;; *) echo "install-host-units: FATAL — RMD_STATE_DIR must be absolute, got '${STATE_DIR}'." >&2; exit 2 ;; esac

# OPERATOR RULING 2026-10-19: the daemon's NODE_OPTIONS carries the ruled memory flags beside its heap
# ceiling, merged by the same deploy/resource-policy.sh function a recycle applies to the NODE_OPTIONS
# it carries over, so a launcher-created container and a recycled one start alike. Rendered here, so a
# changed flag is launcher drift that the watchdog tick's units check converges.
# shellcheck source=deploy/resource-policy.sh
. "${SCRIPT_DIR}/resource-policy.sh"
DAEMON_NODE_OPTIONS="$(resource_policy_node_options "--max-old-space-size=${MAX_OLD_SPACE_MB}")"

# SSH sessions and Docker's systemd scopes compete at user.slice vs system.slice. Size that split
# against the kernel's sibling weight when the CPU controller is active.
if [ -z "$INSTANCE_NAME" ] || [ "$INSTANCE_NAME" = "core" ]; then
  system_cpu_weight="$(cat "${RMD_CGROUP_ROOT:-/sys/fs/cgroup}/system.slice/cpu.weight" 2>/dev/null)" || system_cpu_weight="$RESOURCE_POLICY_SYSTEMD_DEFAULT_CPU_WEIGHT"
  if [ "$system_cpu_weight" -le 1 ]; then
    echo "install-host-units: FATAL -- system.slice cpu.weight=${system_cpu_weight} leaves no lower numeric session weight" >&2
    exit 2
  fi
  SESSION_SCOPE_WANT="$(resource_policy_session_scope_dropin)" || exit 2
  SESSION_CPU_WANT="$(resource_policy_session_cpu_slice_dropin "$system_cpu_weight")" || exit 2
  SESSION_SCOPE_WEIGHT="$(printf '%s\n' "$SESSION_SCOPE_WANT" | sed -n 's/^CPUWeight=//p')"
  SESSION_CPU_WEIGHT="$(printf '%s\n' "$SESSION_CPU_WANT" | sed -n 's/^CPUWeight=//p')"
fi

# The install root installs only what main holds: a hand edit there went live unmerged on 2026-10-01
# and blocked deploy-run. No optional locks, so a sudo run never writes a root-owned index.
if [ "$MODE" = "install" ] && [ -d "${STATE_DIR}/daemon-install" ] && \
   [ "$(cd "${SCRIPT_DIR}/.." && pwd -P)" = "$(cd "${STATE_DIR}/daemon-install" && pwd -P)" ]; then
  if ! local_edits="$(GIT_OPTIONAL_LOCKS=0 git -c safe.directory='*' -C "${SCRIPT_DIR}/.." status --porcelain 2>&1)"; then
    local_edits="git status failed: ${local_edits}"
  fi
  if [ -n "$local_edits" ]; then
    echo "install-host-units: FATAL -- the install root ${STATE_DIR}/daemon-install has local edits; it installs only what origin/main holds:" >&2
    printf '%s\n' "$local_edits" | sed 's/^/  /' >&2
    echo "  Land the change as a PR; rmd deploy-run fast-forwards this checkout and installs it." >&2
    exit 2
  fi
fi
case "$CONTAINER_NAME" in *[!a-zA-Z0-9_.-]*|"") echo "install-host-units: FATAL -- container name must be Docker-safe, got '${CONTAINER_NAME}'." >&2; exit 2 ;; esac
case "$SERVICE_UNIT_NAME" in *.service) : ;; *) echo "install-host-units: FATAL -- service_name must end in .service, got '${SERVICE_UNIT_NAME}'." >&2; exit 2 ;; esac
case "$WATCHDOG_SERVICE_NAME" in *.service) : ;; *) echo "install-host-units: FATAL -- watchdog_service_name must end in .service, got '${WATCHDOG_SERVICE_NAME}'." >&2; exit 2 ;; esac
case "$WATCHDOG_TIMER_NAME" in *.timer) : ;; *) echo "install-host-units: FATAL -- watchdog_timer_name must end in .timer, got '${WATCHDOG_TIMER_NAME}'." >&2; exit 2 ;; esac
EXIT_WATCH_SERVICE_NAME="${SERVICE_UNIT_NAME%.service}-exit-watch.service"
require_abs_path "launcher_path" "$LAUNCHER"
require_abs_path "revival_log" "$REVIVAL_LOG"
require_abs_path "claude_dir" "$CLAUDE_DIR"
if [ -n "$CREDENTIAL_OWNER_DIR" ]; then
  require_abs_path "primary claude_dir" "$CREDENTIAL_OWNER_DIR"
  [ "$CREDENTIAL_OWNER_DIR" = "$CLAUDE_DIR" ] || CREDENTIAL_READONLY_SOURCE="${CREDENTIAL_OWNER_DIR}/.credentials.json"
fi
require_abs_path "codex_dir" "$CODEX_DIR"
require_abs_path "container_config_dir" "$CONTAINER_CONFIG_DIR"
require_abs_path "cash_secret_dir" "$CASH_SECRET_DIR"
CASH_SECRET_DIR_SHELL="$(printf '%q' "$CASH_SECRET_DIR")"
if [ -n "$GH_APP_KEY_HOST_V" ]; then
  . "$SCRIPT_DIR/app-private-key-mount.sh"
  app_private_key_mount_args "$GH_APP_KEY_HOST_V" "$GH_APP_KEY_V" || exit 2
fi
GH_APP_KEY_SHELL="$(printf '%q' "$GH_APP_KEY_V")"

render_app_private_key_mount() {
  [ -n "$GH_APP_KEY_HOST_V" ] || return 0
  cat "$SCRIPT_DIR/app-private-key-mount.sh"
  printf '\napp_private_key_mount_args %q %q || exit 1\n' "$GH_APP_KEY_HOST_V" "$GH_APP_KEY_V"
}

# W1-T9500 — THE CREATOR NAMES THE INSTANCE. Inside the container the state root is
# /home/node/Remudero, which matches no registry state_dir (those are host paths), so the daemon's
# SRE lane could not tell which instance it was. An --instance install hands its launcher the name;
# the legacy no-instance install names the one registry row matching its container and state dir.
render_instance_name_env() {
  local derived=""
  if [ -n "$INSTANCE_NAME" ]; then
    printf 'INSTANCE_ENV_ARGS=(-e %q)\n' "RMD_INSTANCE_NAME=${INSTANCE_NAME}"
    return 0
  fi
  if [ -f "$SCRIPT_DIR/launch-instance-name.sh" ]; then
    . "$SCRIPT_DIR/launch-instance-name.sh"
    derived="$(rmd_launch_instance_name --registry "${RMD_INSTANCE_REGISTRY-$DEFAULT_INSTANCE_REGISTRY}" --container "$CONTAINER_NAME" --state-dir "$STATE_DIR")"
  fi
  if [ -n "$derived" ]; then
    printf 'INSTANCE_ENV_ARGS=(-e %q)\n' "RMD_INSTANCE_NAME=${derived}"
  else
    printf 'INSTANCE_ENV_ARGS=()\n'
  fi
}

# Insert literal shell into the rendered launcher. The outer launcher heredoc is expanded by the
# installer, so writing dollar signs directly there would read the installer's environment instead
# of the daemon host's environment at boot.
render_cash_boot_secrets() {
  cat <<'CASH_BOOT_SECRETS'
# A host reboot must recover the same cash credentials as a recycle. Data files are mode 0600;
# their values stay in this process's environment and never enter docker's argv or a unit file.
read_cash_boot_secret() {
  local path="$1" mode value
  [ -f "$path" ] && [ ! -L "$path" ] || return 1
  if mode="$(stat -c '%a' "$path" 2>/dev/null)"; then :
  elif mode="$(stat -f '%Lp' "$path" 2>/dev/null)"; then :
  else mode=""; fi
  [ "$mode" = 600 ] || return 1
  value="$(awk 'NF { count++; last=$0 } END { if (count == 1) print last; else exit 1 }' "$path" 2>/dev/null)" || return 1
  value="${value%$'\r'}"
  [ -n "$value" ] || return 1
  printf '%s' "$value"
}

if [ -z "${RMD_OPENWEIGHT_API_KEY:-}" ]; then
  RMD_OPENWEIGHT_API_KEY="$(read_cash_boot_secret "${RMD_OPENWEIGHT_API_KEY_PATH:-$CASH_SECRET_DIR/openweight-api-key}")" ||
    echo "rmd-relaunch: cash API key unavailable; subscription work remains available" >&2
fi
if [ -z "${RMD_CASH_EASTUS_API_KEY:-}" ]; then
  RMD_CASH_EASTUS_API_KEY="$(read_cash_boot_secret "${RMD_CASH_EASTUS_API_KEY_PATH:-$CASH_SECRET_DIR/cash-eastus-api-key}")" ||
    echo "rmd-relaunch: RMD_CASH_EASTUS_API_KEY: eastus cash key unavailable; that deployment stays unavailable" >&2
fi
if [ -z "${RMD_FOUNDRY_CLAUDE_API_KEY:-}" ]; then
  RMD_FOUNDRY_CLAUDE_API_KEY="$(read_cash_boot_secret "${RMD_FOUNDRY_CLAUDE_API_KEY_PATH:-$CASH_SECRET_DIR/foundry-claude-api-key}")" ||
    echo "rmd-relaunch: Foundry key unavailable; cash Opus remains unavailable" >&2
fi
if [ -z "${RMD_FOUNDRY_CLAUDE_ENDPOINT:-}" ]; then
  RMD_FOUNDRY_CLAUDE_ENDPOINT="$(read_cash_boot_secret "${RMD_FOUNDRY_CLAUDE_ENDPOINT_PATH:-$CASH_SECRET_DIR/foundry-claude-endpoint}")" ||
    echo "rmd-relaunch: Foundry endpoint unavailable; cash Opus remains unavailable" >&2
fi
export RMD_OPENWEIGHT_API_KEY RMD_CASH_EASTUS_API_KEY RMD_FOUNDRY_CLAUDE_API_KEY RMD_FOUNDRY_CLAUDE_ENDPOINT
CASH_BOOT_SECRETS
}

# Literal shell keeps the installer's environment out of the watchdog's preflight.
render_deploy_code_refresh() {
  cat <<'DEPLOY_CODE_REFRESH'
deploy_code_idle() {
  local container="$1" processes dir locks match_status
  if ! processes="$(docker top "$container" -eo pid,args 2>/dev/null)" || [ -z "$processes" ]; then
    echo "rmd-relaunch: deploy code -- worker probe unreadable; deferring." >&2
    return 1
  fi
  if printf '%s\n' "$processes" | grep -E 'claude .*--output-format|codex .*exec' >/dev/null; then
    echo "rmd-relaunch: deploy code -- active workers; deferring." >&2
    DEPLOY_CODE_BUSY=1
    return 1
  else
    match_status=$?
    if [ "$match_status" -ne 1 ]; then
      echo "rmd-relaunch: deploy code -- worker probe unreadable (matcher failed); deferring." >&2
      return 1
    fi
  fi
  for dir in "$STATE_DIR/state/inflight" "$STATE_DIR/worktrees"; do
    # Missing lock directories mean no locks; an unreadable existing path is unknown.
    if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then continue; fi
    if [ ! -d "$dir" ] || ! locks="$(find "$dir" -maxdepth 1 -name '*.lock' -print 2>/dev/null)"; then
      echo "rmd-relaunch: deploy code -- lock probe unreadable at $dir; deferring." >&2
      return 1
    fi
    if [ -n "$locks" ]; then
      echo "rmd-relaunch: deploy code -- active locks at $dir; deferring." >&2
      DEPLOY_CODE_BUSY=1
      return 1
    fi
  done
}

deploy_code_clean() {
  local code edits
  daemon_code_resolve 2>/dev/null || :
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  if [ ! -e "$code/.git" ]; then
    echo "rmd-relaunch: deploy code -- checkout missing; deferring." >&2
    return 1
  fi
  if ! edits="$(GIT_OPTIONAL_LOCKS=0 git -C "$code" status --porcelain --untracked-files=all 2>/dev/null)"; then
    echo "rmd-relaunch: deploy code -- status unreadable; deferring." >&2
    return 1
  fi
  # An UNTRACKED plan/feedback/ file is a daemon capture (gardener handoffs, captureFeedback) in
  # the feedback-landing lane's inbox: the lane lands it and removes the copy once origin/main
  # holds its bytes. It is not an edit -- deferring on it froze core's code at one sha (2026-10-10).
  # It stays safe: nothing here discards it, and ff-only refuses to overwrite an untracked file.
  if ! edits="$(printf '%s\n' "$edits" | awk 'index($0, "?? plan/feedback/") != 1 && NF')"; then
    echo "rmd-relaunch: deploy code -- status unfilterable; deferring." >&2
    return 1
  fi
  if [ -n "$edits" ]; then
    # 2026-10-11 -- A TRACKED EDIT DEFERRED THIS FOR FIVE HOURS, SILENTLY. Tracked edits now climb the
    # live-edit ladder (src/lib/live-edit-ladder.ts), asked once per tick: preserved at once, escalated
    # by the daemon at its own restart pressure, restored to HEAD at twice it from a confirmed copy only.
    if [ "${LIVE_EDITS_ASKED:-0}" != 1 ] && printf '%s\n' "$edits" | awk 'NF && substr($0, 1, 2) != "??" { t = 1 } END { exit !t }'; then
      LIVE_EDITS_ASKED=1
      if live_edits_ladder daemon-checkout "$code" &&
         edits="$(GIT_OPTIONAL_LOCKS=0 git -C "$code" status --porcelain --untracked-files=all 2>/dev/null)" &&
         [ -z "$(printf '%s\n' "$edits" | awk 'index($0, "?? plan/feedback/") != 1 && NF')" ]; then
        echo "rmd-relaunch: deploy code -- live edits restored from a confirmed copy; proceeding."
        return 0
      fi
    fi
    echo "rmd-relaunch: deploy code -- local edits; deferring without discarding them." >&2
    return 1
  fi
}

# One rung of the ladder for one live tree, through the same CLI the progress verdict uses. Returns 0
# only when it restored that tree; prints its one-line verdict either way.
live_edits_ladder() {
  local tree="$1" dir="$2" code rmd out line tmo=()
  daemon_code_resolve 2>/dev/null || :
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  rmd="$code/bin/rmd"
  if [ ! -x "$rmd" ]; then
    echo "rmd-relaunch: live edits -- $rmd missing; the ${tree} defers unrecorded." >&2
    return 1
  fi
  command -v timeout >/dev/null 2>&1 && tmo=(timeout 120)
  if ! out="$(cd "$code" && RMD_SELF_SYNC_DONE=1 ${tmo[@]+"${tmo[@]}"} "$rmd" live-edits \
      --tree "$tree" --checkout "$dir" --state-root "$STATE_DIR/state" --json 2>/dev/null)"; then
    echo "rmd-relaunch: live edits -- the ladder for the ${tree} failed; deferring." >&2
    return 1
  fi
  line="$(printf '%s\n' "$out" | grep -E '^\{' | tail -n 1 || true)"
  echo "rmd-relaunch: live edits -- ${tree}: ${line:-no verdict}"
  case "$line" in *'"restored":true'*) return 0 ;; esac
  return 1
}

refresh_deploy_code() {
  local container="$1" code install_head
  daemon_code_resolve 2>/dev/null || :
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  DEPLOY_CODE_BUSY=0
  deploy_code_idle "$container" || return 1
  deploy_code_clean || return 1
  if ! git -C "$code" fetch --quiet origin main 2>/dev/null; then
    echo "rmd-relaunch: deploy code -- fetch failed; deferring." >&2
    host_alert_raise deploy-code-fetch-failed "daemon checkout $code: git fetch origin main failed"
    return 1
  fi
  host_alert_clear deploy-code-fetch-failed
  if ! git -C "$code" merge-base --is-ancestor HEAD origin/main 2>/dev/null; then
    echo "rmd-relaunch: deploy code -- checkout diverged or ancestry unreadable; deferring." >&2
    host_alert_raise deploy-code-diverged "daemon checkout $code: HEAD is not an ancestor of origin/main (diverged, or ancestry unreadable)"
    return 1
  fi
  host_alert_clear deploy-code-diverged
  if ! install_head="$(git -C "$CHECKOUT" rev-parse HEAD 2>/dev/null)" || [ -z "$install_head" ] ||
     ! git -C "$code" merge-base --is-ancestor "$install_head" origin/main 2>/dev/null; then
    echo "rmd-relaunch: deploy code -- install checkout ancestry unreadable or ahead of origin/main; deferring." >&2
    return 1
  fi
  # The daemon normally boots detached. An ff-only merge advances that HEAD without switching
  # branches, resetting, cleaning, or restarting its already-loaded process.
  deploy_code_idle "$container" || return 1
  deploy_code_clean || return 1
  if ! git -C "$code" merge --ff-only --quiet origin/main 2>/dev/null; then
    echo "rmd-relaunch: deploy code -- fast-forward failed; deferring." >&2
    return 1
  fi
  deploy_code_idle "$container" && deploy_code_clean
}

# W1-T6282 -- THE CODE THAT DECIDES AND PERFORMS A DEPLOY: deploy/, the rmd entrypoint, and
# src/lib/deployer.ts with every local module it imports (test/a-busy-primary-reaches-its-image-
# recycle.test.ts walks that import graph and fails when a module is missing here).
DEPLOY_LOGIC_PATHS=(deploy/ bin/ src/lib/deployer.ts src/lib/action-reconciliation.ts
  src/lib/actor-evidence.ts
  src/lib/baked-runtime-inputs.ts src/lib/clock.ts src/lib/config-schema.ts src/lib/config.ts
  src/lib/deploy-judge.ts src/lib/drain-lock.ts src/lib/errors.ts src/lib/fleet-control.ts
  src/lib/fs-race-safe.ts src/lib/host-identity.ts src/lib/ledger-carry.ts src/lib/ledger-cold-index.ts src/lib/ledger-key-manifest.ts src/lib/ledger-line-search.ts src/lib/ledger-path.ts src/lib/ledger-union.ts
  src/lib/instance-registry-selection.ts src/lib/instance-registry.ts src/lib/selected-registry-consumers.ts
  src/lib/ledger.ts src/lib/live-write-guard.ts src/lib/log-rotation.ts src/lib/loop-bounded-child.ts
  src/lib/mkdir-named.ts
  src/lib/plan-scope.ts src/lib/producer-identity.ts src/lib/repo-layout.ts src/lib/spawn-helper.ts
  src/lib/state-backup-engine-links.ts src/lib/worker-containment.ts)

# W1-T6249 -- A REFRESH DEFERRED ONLY ON ACTIVE WORK STILL ASKS deploy-run. Busy ticks ended at
# `|| exit 0` before deploy-run, so core's image recycle starved for hours on 2026-10-07; deploy-run
# now hands a busy recycle to recycle-container.sh's own pause-and-drain. Only workers or locks
# qualify -- an unreadable probe, a dirty tree, or a daemon tree older than the install head's
# DEPLOY LOGIC defers. W1-T6282: whole-HEAD ancestry was a moving target on a busy repo (the
# install head moved on every merge, so the tree stayed one merge behind for 80+ min); only the
# deploy-logic paths must match, which keeps W1-T4917's "deploy code never older than it deploys".
deploy_code_busy_handoff() {
  local container="${1:-}" code install_head daemon_head rc=0
  daemon_code_resolve 2>/dev/null || :
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  DEPLOY_CODE_LAGS=0
  [ "${DEPLOY_CODE_BUSY:-0}" = 1 ] || return 1
  deploy_code_clean || return 1
  if ! install_head="$(GIT_OPTIONAL_LOCKS=0 git -C "$CHECKOUT" rev-parse HEAD 2>/dev/null)" || [ -z "$install_head" ] ||
     ! daemon_head="$(GIT_OPTIONAL_LOCKS=0 git -C "$code" rev-parse HEAD 2>/dev/null)" || [ -z "$daemon_head" ]; then
    echo "rmd-relaunch: deploy code -- busy, and a head is unreadable; deferring." >&2
    return 1
  fi
  if GIT_OPTIONAL_LOCKS=0 git -C "$code" merge-base --is-ancestor "$install_head" "$daemon_head" 2>/dev/null; then
    deploy_logic_lag_cleared "$daemon_head"
    echo "rmd-relaunch: deploy code -- busy; daemon tree ${daemon_head} contains install head ${install_head}, asking deploy-run anyway."
    return 0
  fi
  # Objects only: the busy tree's HEAD and files are untouched, exactly like the daemon's own fetch.
  GIT_OPTIONAL_LOCKS=0 git -C "$code" fetch --quiet origin main 2>/dev/null || true
  GIT_OPTIONAL_LOCKS=0 git -C "$code" diff --quiet "$daemon_head" "$install_head" -- "${DEPLOY_LOGIC_PATHS[@]}" 2>/dev/null || rc=$?
  if [ "$rc" -eq 1 ]; then
    if why="$(deploy_logic_ships_only_by_recycle "$code" "$daemon_head" "$install_head")"; then
      deploy_logic_lag_mark_recycled "$daemon_head"
      echo "rmd-relaunch: deploy code -- busy, and daemon tree ${daemon_head} lacks install head ${install_head}'s deploy logic, but ${why}: a freshness restart keeps the old image, so asking deploy-run to recycle at the next drain."
      return 0
    fi
    echo "rmd-relaunch: deploy code -- busy, and daemon tree ${daemon_head} lacks install head ${install_head}'s deploy logic (${DEPLOY_LOGIC_PATHS[*]}); deferring." >&2
    DEPLOY_CODE_LAGS=1
    deploy_logic_lag_pressure "$container" "$daemon_head" "$install_head" "$code"
    return 1
  fi
  if [ "$rc" -ne 0 ]; then
    echo "rmd-relaunch: deploy code -- busy, and daemon tree ${daemon_head} vs install head ${install_head}: deploy logic unreadable (git diff exit ${rc}); deferring." >&2
    return 1
  fi
  deploy_logic_lag_cleared "$daemon_head"
  echo "rmd-relaunch: deploy code -- busy; daemon tree ${daemon_head} carries install head ${install_head}'s deploy logic, asking deploy-run anyway."
}

# W1-T9645 -- A CHANGE ONLY A RECYCLE CAN CARRY IS NEVER WAITED OUT. On 2026-10-15 W1-T9623's
# deploy/entrypoint.sh fix sat behind the deferral above for the whole lag: the daemon's freshness
# restart re-execs node in the SAME container, so the image's baked entrypoint stays the old one, and
# the wait could end only in the backstop or a hand recycle. The build-role image inputs
# (BUILD_ROLE_IMAGE_BAKED_PATHS in src/lib/deploy-judge.ts; a test holds the two lists equal), or a
# commit whose Remudero-Task shard has priority below 1, go to deploy-run now: it recycles onto the
# image that carries them, through recycle-container.sh's pause-and-drain (W1-T6249), at the next drain.
DEPLOY_BAKED_PATHS=(deploy/Dockerfile deploy/entrypoint.sh .dockerignore deploy/package.json deploy/package-lock.json
  deploy/codex-requirements.toml)

# Prints why the daemon tree's lag must ship by recycle and returns 0, else returns 1.
deploy_logic_ships_only_by_recycle() {
  local code="$1" from="$2" to="$3" baked id shard
  baked="$(GIT_OPTIONAL_LOCKS=0 git -C "$code" diff --name-only "$from" "$to" -- "${DEPLOY_BAKED_PATHS[@]}" 2>/dev/null | head -n 3 | tr '\n' ' ')"
  if [ -n "$baked" ]; then
    printf 'it changes baked path(s) %s' "${baked% }"
    return 0
  fi
  for id in $(GIT_OPTIONAL_LOCKS=0 git -C "$code" log --format=%B "${from}..${to}" 2>/dev/null |
    sed -n 's/^Remudero-Task: \(W1-T[0-9][0-9]*\)$/\1/p' | sort -u); do
    for shard in "$CHECKOUT/plan/tasks.d/${id}"-*.yaml; do
      [ -f "$shard" ] || continue
      if grep -Eq '^  priority: 0([.][0-9]+)?([[:space:]]|$)' "$shard"; then
        printf 'it carries %s, a priority-0 task' "$id"
        return 0
      fi
    done
  done
  return 1
}

# W1-T9645 -- THE BACKSTOP'S BOUND IS LEARNED, NOT 36. Each time the daemon tree's HEAD moves off a
# lagging head WITHOUT a watchdog recycle in between, the lag it took is a measured freshness-restart
# clear: "<cleared-at> <lag-s> <head>" in DEPLOY_LAG_HISTORY, newest DEPLOY_LAG_HISTORY_KEEP kept
# (bound kind: physical). The backstop waits for the longest of them; with none yet, the two daemon
# horizons the fixed 36 stood for (7200s). A lag the watchdog's own recycle ended is not recorded,
# so the bound cannot feed on itself.
DEPLOY_LAG_HISTORY="$STATE_DIR/state/deploy-logic-lag-history"
DEPLOY_LAG_HISTORY_KEEP=20
DEPLOY_LAG_DEFAULT_BOUND_S=7200

# W1-T19457: prints, in seconds, the daemon's own restart limit from its newest freshness decision; nothing when unreadable.
daemon_restart_limit_s() {
  tail -c 2097152 "$STATE_DIR/state/ledger.ndjson" 2>/dev/null | grep -F '"step":"daemon.freshness_decision"' | tail -n 1 |
    sed -n 's/.*"effective_min_lifetime_ms":\([0-9][0-9]*\)[0-9][0-9][0-9][.,}].*/\1/p'
}

# Prints "<seconds> <where from>": the larger of the learned lag and the daemon's own limit plus one recycle gap, which covers its quiet window and the work
# in hand. Below that limit the watchdog would only act first: core's limit read 151 min on 2026-12-27, the learned lag 86.
deploy_logic_lag_bound_s() {
  local bound limit
  bound="$(tail -n "$DEPLOY_LAG_HISTORY_KEEP" "$DEPLOY_LAG_HISTORY" 2>/dev/null |
    awk '$2 ~ /^[0-9]+$/ && $2 + 0 > m { m = $2 + 0 } END { if (m > 0) print m }')"
  bound="${bound:-$DEPLOY_LAG_DEFAULT_BOUND_S}"
  limit="$(daemon_restart_limit_s || true)"
  if [ -n "$limit" ] && [ "$((limit + WATCHDOG_RECYCLE_GAP_S))" -gt "$bound" ]; then
    printf '%s its own restart limit and a recycle gap\n' "$((limit + WATCHDOG_RECYCLE_GAP_S))"
  else
    printf '%s the longest lag one has cleared in\n' "$bound"
  fi
}

# The lag mark is "<since> <head> [recycled]". A recycle this script asked for flags it.
deploy_logic_lag_mark_recycled() {
  local mark="$STATE_DIR/state/deploy-logic-lag" since="" head="" flag=""
  { read -r since head flag < "$mark"; } 2>/dev/null || true
  [ -n "$since" ] && [ "$head" = "$1" ] || { since="$(date -u +%s)"; head="$1"; }
  mkdir -p "$STATE_DIR/state" 2>/dev/null || true
  printf '%s %s recycled\n' "$since" "$head" > "$mark" 2>/dev/null || true
}

# The daemon tree left the lagging head ($1 is the head it is at now): record the clear, end the mark.
deploy_logic_lag_cleared() {
  local mark="$STATE_DIR/state/deploy-logic-lag" now since="" head="" flag="" tmp
  now="$(date -u +%s)"
  { read -r since head flag < "$mark"; } 2>/dev/null || return 0
  rm -f "$mark" 2>/dev/null || true
  case "$since" in ''|*[!0-9]*) return 0 ;; esac
  [ -n "$head" ] && [ "$head" != "${1:-}" ] && [ -z "$flag" ] && [ "$since" -le "$now" ] || return 0
  mkdir -p "$STATE_DIR/state" 2>/dev/null || true
  printf '%s %s %s\n' "$now" "$((now - since))" "$head" >> "$DEPLOY_LAG_HISTORY" 2>/dev/null || return 0
  tmp="$DEPLOY_LAG_HISTORY.tmp.$$"
  tail -n "$DEPLOY_LAG_HISTORY_KEEP" "$DEPLOY_LAG_HISTORY" > "$tmp" 2>/dev/null && mv -f "$tmp" "$DEPLOY_LAG_HISTORY" 2>/dev/null ||
    rm -f "$tmp" 2>/dev/null || true
}

# 2026-10-10 -- THE DEFERRAL ABOVE HAD NO AGE. While workers ran and the daemon tree lacked the
# install head's deploy logic, every tick deferred, forever; core sat at bf5aea42e from 04:18Z
# until 06:03Z. It caught up only because the daemon's OWN freshness restart got there: its age
# pressure (DEPLOY_RESTART_SCORE_THRESHOLD 18 per DEPLOY_RESTART_RATE_CEILING_MS, an hour) decided
# "drain and restart" at 05:00Z, then waited out its in-flight lanes (45 min), a bounded sweep and a
# bounded drain. That path is the right one and normally wins -- but nothing here noticed if it
# never did. So the lag now accrues PRESSURE on the same scale, keyed to the daemon tree's HEAD:
#   below the bound       -- defer (W1-T9645: the longest lag a freshness restart has cleared in, and
#                              never less than the daemon's own restart limit, W1-T19457;
#                              two horizons, 36, until one has been measured).
#   at or above           -- W1-T19450: first ask the daemon to restart in place, once per lagging head.
#                            That boots onto origin/main with no PAUSE, and its run children carry on.
#   still there after WATCHDOG_RECYCLE_GAP_S, no request written, or a launch file changed
#                         -- hand the daemon to recycle-container.sh's pause-and-drain swap from the
#                            INSTALL checkout (the current deploy logic, never the lagging tree's), as
#                            W1-T6249/W1-T6282 do for a busy image recycle. It waits out the workers;
#                            the replacement boots onto origin/main. A refusal retries after
#                            WATCHDOG_RECYCLE_GAP_S, and pressure keeps growing until the tree moves.
# Any move of the daemon tree's HEAD -- its own restart, an idle fast-forward -- resets the clock.
# W1-T19450: prints the script that launches a container and each script it loads, read from the install checkout's own
# copy so the list cannot fall behind it. A container keeps the arguments it was started with, so a change to one of them
# ships only by recycle. Fails when nothing it loads can be read.
deploy_launch_paths() {
  local script="$CHECKOUT/deploy/recycle-container.sh" loaded
  # Walk actual `source`/`.` commands (after `&&`, `;`, `{`, `then`, `else`, `do` too): helpers can be loaded
  # through a path variable (runtime-env-vars.sh, claude-directory.sh). A load it cannot resolve fails the walk.
  loaded="$(awk '
    { line[NR] = $0 }
    END {
      for (n = 1; n <= NR; n++) {
        command = line[n]
        if (command ~ /^[[:space:]]*#/) continue
        if (command !~ /(^[[:space:]]*|[;&|][[:space:]]*|[{(][[:space:]]+|(^|[[:space:]])(then|else|do)[[:space:]]+)(source|\.)[[:space:]]/) continue
        if (match(command, /[A-Za-z0-9_-]+[.]sh/)) {
          print "deploy/" substr(command, RSTART, RLENGTH)
          continue
        }
        sub(/^.*(source|\.)[[:space:]]+/, "", command)
        split(command, words, /[[:space:]]+/)
        variable = words[1]
        gsub(/[{}\";)]/, "", variable)
        if (substr(variable, 1, 1) == "$") {
          variable = substr(variable, 2)
          found = 0
          for (i = 1; i <= NR; i++) {
            assignment = line[i]
            if (assignment !~ "^[[:space:]]*" variable "=") continue
            if (match(assignment, /[A-Za-z0-9_-]+[.]sh/)) {
              print "deploy/" substr(assignment, RSTART, RLENGTH)
              found = 1
            }
          }
          if (!found) exit 1
          continue
        }
        exit 1
      }
    }
  ' "$script" 2>/dev/null)" || return 1
  loaded="$(printf '%s\n' "$loaded" | sort -u)"
  [ -n "$loaded" ] || return 1
  printf '%s\n' "$loaded" | {
    printf 'deploy/recycle-container.sh\n'
    cat
  }
}

# Returns 0 when this tick leaves the lag to a restart in place: one was asked for now, or is still inside its wait.
# $1 the lagging head, $2 when the lag began, $3 the mark's flag, $4 the install head, $5 the daemon's checkout, $6 now.
deploy_logic_lag_restarts_in_place() {
  local daemon_head="$1" since="$2" flag="$3" install_head="$4" code="$5" now="$6" asked listed path paths=()
  case "$flag" in
    'asked '*)
      asked="${flag#asked }"
      case "$asked" in ''|*[!0-9]*) return 1 ;; esac
      [ "$asked" -le "$now" ] && [ "$((now - asked))" -lt "$WATCHDOG_RECYCLE_GAP_S" ] || return 1
      echo "rmd-relaunch: deploy code -- a restart in place was asked for $((now - asked))s ago; a recycle waits ${WATCHDOG_RECYCLE_GAP_S}s for it."
      return 0
      ;;
    '') : ;;
    *) return 1 ;;
  esac
  listed="$(deploy_launch_paths)" || return 1
  while IFS= read -r path; do paths+=("$path"); done <<< "$listed"
  GIT_OPTIONAL_LOCKS=0 git -C "$code" diff --quiet "$daemon_head" "$install_head" -- "${paths[@]}" 2>/dev/null || return 1
  request_restart_in_place "deploy-logic-lag head=${daemon_head}" || return 1
  printf '%s %s asked %s\n' "$since" "$daemon_head" "$now" > "$STATE_DIR/state/deploy-logic-lag" 2>/dev/null || return 1
  echo "rmd-relaunch: deploy code -- deploy-logic lag $((now - since))s at ${daemon_head}; restart in place requested, no recycle this tick."
}

deploy_logic_lag_pressure() {
  local container="$1" daemon_head="$2" install_head="$3" code="$4" mark="$STATE_DIR/state/deploy-logic-lag" now since="" head="" flag="" pressure bound_s bound_from bound
  now="$(date -u +%s)"
  { read -r since head flag < "$mark"; } 2>/dev/null || true
  case "$since" in ''|*[!0-9]*) since="" ;; esac
  if [ -n "$since" ] && [ -n "$head" ] && [ "$head" != "$daemon_head" ]; then
    deploy_logic_lag_cleared "$daemon_head"
    since=""
  fi
  if [ -z "$since" ] || [ "$head" != "$daemon_head" ] || [ "$since" -gt "$now" ]; then
    since="$now"; flag=""
    mkdir -p "$STATE_DIR/state" 2>/dev/null || true
    printf '%s %s\n' "$since" "$daemon_head" > "$mark" 2>/dev/null || true
  fi
  # Shown on the daemon's own restart-pressure scale (18 per hour); the bound is the learned lag.
  read -r bound_s bound_from <<< "$(deploy_logic_lag_bound_s)"
  pressure=$(( (now - since) * 18 / 3600 ))
  bound=$(( bound_s * 18 / 3600 ))
  if [ "$((now - since))" -lt "$bound_s" ]; then
    echo "rmd-relaunch: deploy code -- deploy-logic lag $((now - since))s at ${daemon_head}, pressure ${pressure} < ${bound}; the daemon's own freshness restart has it (bound: ${bound_from}, ${bound_s}s)." >&2
    return 0
  fi
  if [ -z "$container" ] || ! declare -F watchdog_recycle >/dev/null; then
    echo "rmd-relaunch: deploy code -- deploy-logic lag $((now - since))s, pressure ${pressure} >= ${bound}, but no recycle path is wired; deferring." >&2
    return 0
  fi
  if deploy_logic_lag_restarts_in_place "$daemon_head" "$since" "$flag" "$install_head" "$code" "$now"; then return 0; fi
  deploy_logic_lag_mark_recycled "$daemon_head"
  watchdog_recycle "$container" "deploy code" \
    "deploy-logic lag $((now - since))s at ${daemon_head}, pressure ${pressure} >= ${bound}: the daemon never restarted onto it" || true
}
DEPLOY_CODE_REFRESH
}

# W1-T5688 — the launcher's ACTION LADDER on W1-T5687's `rmd progress-watchdog` verdict. Literal
# shell (a quoted heredoc), so nothing in it is expanded at render time.
render_progress_watchdog_ladder() {
  cat <<'PROGRESS_WATCHDOG_LADDER'
# W1-T5688 — ACT ON THE PROGRESS VERDICT, NOT ONLY ON A STOPPED CONTAINER. On 2026-10-03 this tick
# revived 14 times into one crash (each prev_restarts=5) and named CRASH LOOP 3h44m in, in a marker
# nothing reads; a wedged-but-running daemon was never acted on at all, because the healthy arm's
# `refresh_deploy_code || exit 0` ended every tick that had workers in flight. Four rungs:
#   capture-diagnostics -- the verb wrote the bundle; this appends one revival-log line naming it.
#   recycle             -- deploy/recycle-container.sh, at most once per WATCHDOG_RECYCLE_GAP_S. A
#                          refusal is logged with its reason and retried on a later tick only.
#   hold-revive         -- the revive arm starts nothing until origin/main's sha or the image id
#                          differs from the one recorded when the loop was named. The hold OUTLIVES
#                          the verdict's 15-minute window: a held daemon writes no boots, so the
#                          verdict would otherwise lapse and revive the same input every ~20 min.
#   none / unreadable   -- everything below runs exactly as before this task.
WATCHDOG_RECYCLE_GAP_S=1800
# The watchdog unit's TimeoutStartSec (render_watchdog_service), in seconds; a test holds the two equal.
WATCHDOG_TICK_LIMIT_S=4500
WATCHDOG_RECYCLE_AT="$STATE_DIR/state/watchdog-recycle-at"
WATCHDOG_HOLD="$STATE_DIR/state/watchdog-hold-revive"
PROGRESS_VERDICT=""
PROGRESS_STATE=""
PROGRESS_ACTION=""

watchdog_stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# A string or non-negative integer field of the verdict's one-line JSON (JSON.stringify writes no spaces).
verdict_field() {
  printf '%s\n' "$PROGRESS_VERDICT" | sed -n \
    -e 's/.*"'"$1"'":"\([^"]*\)".*/\1/p' \
    -e 's/.*"'"$1"'":\([0-9][0-9]*\)[,}].*/\1/p' | head -n 1
}

# RMD_SELF_SYNC_DONE=1 skips checkCliFreshness, which would fetch and fast-forward the tree the
# workers run on -- the very mutation refresh_deploy_code's idle gate exists to withhold.
read_progress_verdict() {
  local code rmd out rc err errfile tmo=() cred=()
  daemon_code_resolve 2>/dev/null || :
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  rmd="$code/bin/rmd"
  PROGRESS_VERDICT=""; PROGRESS_STATE=""; PROGRESS_ACTION=""
  [ -x "$rmd" ] || return 0
  if declare -F build_host_entries >/dev/null; then build_host_entries; fi
  command -v timeout >/dev/null 2>&1 && tmo=(timeout 120)
  [ -z "${HOST_ALERT_GH_APP_ID+x}" ] || host_github_cred_args
  # W1-T14732: the verb's stderr is kept so an unreadable verdict can name why (exit code, last line).
  errfile="$(mktemp 2>/dev/null)" || errfile=/dev/null
  # W1-T9627: the revival log is the verdict's evidence of a container that died before node wrote
  # any ledger row, so the verb reads it by name (src/lib/progress-watchdog.ts preNodeDeathRun).
  rc=0
  out="$(cd "$code" && env RMD_SELF_SYNC_DONE=1 RMD_REVIVAL_LOG="$REVIVAL_LOG" ${cred[@]+"${cred[@]}"} ${tmo[@]+"${tmo[@]}"} "$rmd" progress-watchdog --json --state-root "$STATE_DIR/state" 2>"$errfile")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    err="$(grep -v '^[[:space:]]*$' "$errfile" 2>/dev/null | tail -n 1 || true)"
    [ "$errfile" = /dev/null ] || rm -f -- "$errfile"
    echo "rmd-relaunch: progress-watchdog -- verdict unreadable (exit ${rc}$([ "$rc" -eq 124 ] && echo ', timed out'): ${err:-no stderr}); acting as before." >&2
    return 0
  fi
  [ "$errfile" = /dev/null ] || rm -f -- "$errfile"
  PROGRESS_VERDICT="$(printf '%s\n' "$out" | grep -E '^\{' | tail -n 1 || true)"
  PROGRESS_STATE="$(verdict_field state)"
  PROGRESS_ACTION="$(verdict_field action)"
  echo "rmd-relaunch: progress-watchdog -- ${PROGRESS_STATE:-UNKNOWN} action=${PROGRESS_ACTION:-none}"
}

# W1-T11327: a stall whose loop is alive is asked to restart in place through the daemon's freshness exit
# (75, restarted in the container by deploy/entrypoint.sh) instead of a recycle. Returns 0 only when the
# verb wrote the request; a failed write falls back to this tick's recycle.
restart_in_place_on_verdict() {
  [ "$PROGRESS_ACTION" = "restart-in-place" ] || return 1
  if request_restart_in_place "state=$PROGRESS_STATE"; then
    echo "rmd-relaunch: progress-watchdog -- ${PROGRESS_STATE} with a live loop; restart in place requested, no recycle this tick."
    return 0
  fi
  echo "rmd-relaunch: progress-watchdog -- the restart-in-place request could not be written; recycling instead." >&2
  PROGRESS_ACTION=recycle
  return 1
}

# Asks the daemon to restart in place and notes why ($1) in the revival log. Returns 0 only when the request was written.
request_restart_in_place() {
  local code rmd out tmo=()
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  rmd="$code/bin/rmd"
  command -v timeout >/dev/null 2>&1 && tmo=(timeout 60)
  if [ -x "$rmd" ] && out="$(cd "$code" && RMD_SELF_SYNC_DONE=1 ${tmo[@]+"${tmo[@]}"} "$rmd" progress-watchdog --request-restart --state-root "$STATE_DIR/state" 2>/dev/null)"; then
    printf '%s watchdog-restart-in-place %s %s\n' "$(watchdog_stamp)" "$1" \
      "$(printf '%s\n' "$out" | tail -n 1)" >> "$REVIVAL_LOG" 2>/dev/null || true
    return 0
  fi
  return 1
}

note_progress_verdict() {
  # W1-T17791: every verdict the ladder acts on leaves its whole JSON, reason included, before the act. On 2026-12-22
  # a live daemon was recycled and this log kept only the state and the action.
  case "$PROGRESS_ACTION" in
    capture-diagnostics|restart-in-place|recycle|hold-revive)
      printf '%s watchdog-reason %s\n' "$(watchdog_stamp)" "$PROGRESS_VERDICT" >> "$REVIVAL_LOG" 2>/dev/null || true ;;
  esac
  [ "$PROGRESS_ACTION" = "capture-diagnostics" ] || return 0
  local dir; dir="$(verdict_field dir)"
  printf '%s watchdog-verdict state=%s action=%s bundle=%s\n' "$(watchdog_stamp)" "$PROGRESS_STATE" \
    "$PROGRESS_ACTION" "${dir:-skipped}" >> "$REVIVAL_LOG" 2>/dev/null || true
}

# Returns 0 only when it RAN recycle-container.sh, so the caller ends the tick on one action.
recycle_on_verdict() {
  local age
  [ "$PROGRESS_ACTION" = "recycle" ] || return 1
  # W1-T6597: the verdict rides along, so the recycle may prove a FROZEN daemon owns what blocks it.
  age="$(printf '%s\n' "$PROGRESS_VERDICT" | sed -n 's/.*"progressAgeMs":\([0-9]*\).*/\1/p' | head -n 1)"
  watchdog_recycle "$1" "progress-watchdog" "${PROGRESS_STATE}" "${PROGRESS_STATE} progressAgeMs=${age:-unknown}"
}

# W1-T18505 -- THE NEXT TICK GOES ON FROM A HANDED-OVER PAUSE. Returns 0 only when it RAN the recycle.
recycle_handover_open() {
  local lib="$CHECKOUT/deploy/release-orphan-recycle-pause.sh"
  [ -f "$STATE_DIR/state/PAUSE" ] && [ -f "$lib" ] || return 1
  (. "$lib" && orp_handover_open "$(cat "$STATE_DIR/state/PAUSE" 2>/dev/null)") 2>/dev/null
}
recycle_continue_handover() {
  recycle_handover_open || return 1
  daemon_code_resolve 2>/dev/null || :
  read_progress_verdict
  # The gap keeps a daemon that has just booted; under a handed-over pause none has.
  rm -f "$WATCHDOG_RECYCLE_AT" 2>/dev/null || true
  watchdog_recycle "$1" "drain handover" "the last recycle ran out of time with work still ending, and its pause is still on"
}

# One recycle-container.sh run, shared by every rung that hands the daemon to its pause-and-drain
# swap: $2 names the caller, $3 the reason it logs, $4 an RMD_RECYCLE_VERDICT (empty = none), $5 a cause for its log row.
# Returns 0 only when it RAN the script.
# W1-T18505: EVERY rung passes the lanes' derived wait (W1-T11320) and the second this tick ends at. On 2026-12-23 the
# deploy-code rung passed neither: the script took its 3000s fallback, and systemd ended the unit under it.
# SECONDS counts from this launcher's start, as the unit's limit does; the 60s are for the end of the tick.
watchdog_recycle() {
  local container="$1" who="$2" why="$3" verdict="${4:-}" cause="${5:-}" wait_s now last out rc script="$CHECKOUT/deploy/recycle-container.sh" result reason args=() envs=()
  now="$(date -u +%s)"
  last="$(cat "$WATCHDOG_RECYCLE_AT" 2>/dev/null || true)"
  case "$last" in ''|*[!0-9]*) last="" ;; esac
  if [ -n "$last" ] && [ "$((now - last))" -lt "$WATCHDOG_RECYCLE_GAP_S" ]; then
    echo "rmd-relaunch: ${who} -- a recycle ran $((now - last))s ago; at most one per ${WATCHDOG_RECYCLE_GAP_S}s."
    return 1
  fi
  # STAMPED BEFORE THE ATTEMPT: a refusal is retried on a later tick, never in this one. W1-T6598:
  # and STAMPED AGAIN WHEN IT ENDS, ok or refused, so the gap runs from the end -- a drain wait
  # longer than WATCHDOG_RECYCLE_GAP_S must not leave the just-booted generation unprotected.
  WATCHDOG_RECYCLE_RAN=1
  mkdir -p "$STATE_DIR/state" 2>/dev/null || true
  printf '%s\n' "$now" > "$WATCHDOG_RECYCLE_AT" 2>/dev/null || true
  [ -n "$INSTANCE_NAME" ] && args=(--instance "$INSTANCE_NAME")
  if [ -n "${registry_shadow_session:-}" ] && command -v registry_shadow_supports >/dev/null 2>&1 && registry_shadow_supports "$script"; then
    args+=(--selected-registry-shadow "$registry_shadow_session" --selected-registry-pin "$registry_shadow_pin")
  fi
  [ -n "$INSTANCE_REGISTRY" ] && envs=(RMD_INSTANCE_REGISTRY="$INSTANCE_REGISTRY")
  [ -z "$verdict" ] || envs+=(RMD_RECYCLE_VERDICT="$verdict")
  wait_s="${RMD_RECYCLE_WAIT_S:-$(verdict_field drainWaitS)}"
  [ -z "$wait_s" ] || envs+=(RMD_RECYCLE_WAIT_S="$wait_s")
  envs+=(RMD_RECYCLE_HANDOVER=1 RMD_RECYCLE_ENDS_AT="$((now - SECONDS + WATCHDOG_TICK_LIMIT_S - 60))")
  echo "rmd-relaunch: ${who} -- ${why}; recycling $container via $script."
  if [ ! -f "$script" ]; then
    out="recycle-container.sh missing at $script"; rc=127
  elif out="$(env ${envs[@]+"${envs[@]}"} RMD_RECYCLE_CALLER="watchdog:${who}" RMD_STATE_DIR="$STATE_DIR" RMD_DAEMON_CONTAINER="$container" \
      bash "$script" ${args[@]+"${args[@]}"} 2>&1)"; then
    rc=0
  else
    rc=$?
  fi
  printf '%s\n' "$out"
  if [ "$rc" -eq 0 ]; then result=ok; reason=replaced; else
    result=refused
    reason="$(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | tail -n 1 | tr -s '[:space:]' ' ' || true)"
  fi
  # W1-T6598: the END stamp -- WATCHDOG_RECYCLE_GAP_S now runs from when this attempt finished.
  date -u +%s > "$WATCHDOG_RECYCLE_AT" 2>/dev/null || true
  printf '%s watchdog-recycle result=%s rc=%s%s reason=%s\n' "$(watchdog_stamp)" "$result" "$rc" "${cause:+ cause=$cause}" "${reason:-none}" \
    >> "$REVIVAL_LOG" 2>/dev/null || true
  return 0
}

# W1-T18512 -- AN EDITED REGISTRY REPLACES THE CONTAINER THAT PINS IT. A container carries the registry's digest from its
# creation, so after an edit the daemon refuses every worker and fails every restart (digest_mismatch) until
# recycle-container.sh records the new one. On 2026-12-23 and 2026-12-24 a person had to notice that.
# Prints "<recorded digest> <mounted file's digest>" only when the daemon reads that mount and both are readable;
# anything else prints nothing. The template names the two variables, so no other environment value is read or printed.
WATCHDOG_REGISTRY_FILE="/home/node/.config/remudero/selected-registry.yaml"
registry_edit_digests() {
  local container="$1" format rows recorded source current tmo=()
  command -v timeout >/dev/null 2>&1 && tmo=(timeout 30)
  format='{{range .Config.Env}}{{$p := split . "="}}{{if eq (index $p 0) "RMD_INSTANCE_REGISTRY_DIGEST"}}{{printf "digest\t%s\n" (index $p 1)}}{{end}}'
  format+='{{if eq . "RMD_SELECTED_INSTANCE_REGISTRY='"$WATCHDOG_REGISTRY_FILE"'"}}{{printf "selected\tyes\n"}}{{end}}{{end}}'
  format+='{{range .Mounts}}{{if eq .Destination "'"$WATCHDOG_REGISTRY_FILE"'"}}{{printf "source\t%s\n" .Source}}{{end}}{{end}}'
  rows="$(${tmo[@]+"${tmo[@]}"} docker inspect "$container" --format "$format" 2>/dev/null)" || return 0
  [ "$(printf '%s\n' "$rows" | grep -cxF "$(printf 'selected\tyes')")" = 1 ] || return 0
  # Two rows of one kind leave a newline in the value, which the checks below refuse.
  recorded="$(printf '%s\n' "$rows" | sed -n "s/^digest$(printf '\t')//p")"
  source="$(printf '%s\n' "$rows" | sed -n "s/^source$(printf '\t')//p")"
  [[ "$recorded" =~ ^[a-f0-9]{64}$ ]] && [ -f "$source" ] && [ -r "$source" ] || return 0
  current="$(sha256sum < "$source" 2>/dev/null)" || return 0
  current="${current%% *}"
  [[ "$current" =~ ^[a-f0-9]{64}$ ]] || return 0
  printf '%s %s\n' "$recorded" "$current"
}
# Returns 0 only when it RAN the recycle. Several instances share the file; each tick replaces its own container only.
recycle_on_registry_edit() {
  local recorded current
  read -r recorded current <<< "$(registry_edit_digests "$1")"
  [ -n "$recorded" ] && [ -n "$current" ] && [ "$recorded" != "$current" ] || return 1
  daemon_code_resolve 2>/dev/null || :
  read_progress_verdict
  watchdog_recycle "$1" "registry edit" \
    "the container records registry ${recorded:0:12}, its mounted file is now ${current:0:12}" "" "registry-edit"
}

# "sha=<origin/main> digest=<image id>" -- the two inputs a revive starts from; unreadable = unknown.
revive_input() {
  local code sha digest
  daemon_code_resolve 2>/dev/null || :
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  git -C "$code" fetch --quiet origin main >/dev/null 2>&1 || true
  sha="$(git -C "$code" rev-parse --verify --quiet origin/main 2>/dev/null || true)"
  digest="$(docker image inspect --format '{{.Id}}' "$IMAGE" 2>/dev/null || true)"
  printf 'sha=%s digest=%s\n' "${sha:-unknown}" "${digest:-unknown}"
}

# An input moved only when BOTH readings are known and differ: an unreadable one is no evidence.
revive_input_changed() {
  local was="$1" now="$2" key a b
  for key in sha digest; do
    a="$(printf '%s\n' "$was" | sed -n 's/.*'"$key"'=\([^ ]*\).*/\1/p')"
    b="$(printf '%s\n' "$now" | sed -n 's/.*'"$key"'=\([^ ]*\).*/\1/p')"
    if [ -n "$a" ] && [ -n "$b" ] && [ "$a" != unknown ] && [ "$b" != unknown ] && [ "$a" != "$b" ]; then return 0; fi
  done
  return 1
}

# The last ledger step of each of the newest $1 daemon boots (run_ids that wrote daemon.paths).
last_steps_before_exit() {
  tail -n 5000 "$STATE_DIR/state/ledger.ndjson" 2>/dev/null | awk -v n="${1:-0}" '
    {
      rid = ""; st = ""
      if (match($0, /"run_id":"[^"]*"/)) rid = substr($0, RSTART + 10, RLENGTH - 11)
      if (match($0, /"step":"[^"]*"/)) st = substr($0, RSTART + 8, RLENGTH - 9)
      if (rid == "" || st == "") next
      if (st == "daemon.paths" && !(rid in seen)) { seen[rid] = 1; order[++k] = rid }
      if (rid in seen) last[rid] = st
    }
    END {
      out = ""; from = k - n + 1; if (from < 1) from = 1
      for (i = from; i <= k; i++) out = out (out == "" ? "" : ",") last[order[i]]
      print out
    }' || true
}

# Returns 0 when the revive must NOT happen this tick.
hold_revive_on_verdict() {
  local was now fb pnd steps line
  if [ ! -f "$WATCHDOG_HOLD" ]; then
    [ "$PROGRESS_ACTION" = "hold-revive" ] || return 1
    now="$(revive_input)"
    fb="$(printf '%s\n' "$PROGRESS_VERDICT" | sed -n 's/.*"failedBoots15m":\([0-9]*\).*/\1/p')"
    pnd="$(printf '%s\n' "$PROGRESS_VERDICT" | sed -n 's/.*"preNodeDeaths":\([0-9]*\).*/\1/p')"
    steps="$(last_steps_before_exit "${fb:-0}")"
    # W1-T9627: a loop that dies before node writes no failed boot, so it names its own count.
    case "$pnd" in ''|0) pnd="" ;; *) pnd="pre_node_deaths=$pnd " ;; esac
    line="$(watchdog_stamp) crash-loop-hold ${pnd}failed_boots=${fb:-unknown} last_steps=${steps:-unknown} $now"
    mkdir -p "$STATE_DIR/state" 2>/dev/null || true
    printf '%s\n' "$now" > "$WATCHDOG_HOLD" 2>/dev/null || true
    printf '%s\n' "$line" >> "$REVIVAL_LOG" 2>/dev/null || true
    printf '%s\n' "$line" > "$STATE_DIR/state/DAEMON_CRASH_LOOP" 2>/dev/null || true
    host_alert_raise crash-loop "$line"
    echo "rmd-relaunch: CRASH LOOP -- not reviving into the same input ($now). It revives when origin/main or the image changes; rm $WATCHDOG_HOLD to revive anyway." >&2
    return 0
  fi
  was="$(cat "$WATCHDOG_HOLD" 2>/dev/null || true)"
  now="$(revive_input)"
  if revive_input_changed "$was" "$now"; then
    rm -f "$WATCHDOG_HOLD" 2>/dev/null || true
    printf '%s crash-loop-release %s was %s\n' "$(watchdog_stamp)" "$now" "$was" >> "$REVIVAL_LOG" 2>/dev/null || true
    echo "rmd-relaunch: CRASH LOOP hold released -- input changed ($was -> $now); reviving."
    return 1
  fi
  echo "rmd-relaunch: CRASH LOOP hold -- input unchanged ($now); not reviving." >&2
  return 0
}
PROGRESS_WATCHDOG_LADDER
}

# tsx caches every transpile under os.tmpdir()/tsx-<uid> (tsx-cache-<uid> after 4.23.15). This
# launcher's ticks run bin/rmd (tsx) on the HOST: under systemd TMPDIR is unset, so the cache sat in
# /tmp on the 29 GB root disk -- 2.7 GB on 2026-10-06, ~2 GB/day of fresh entries. Move it to the
# local scratch disk only when that is a mounted filesystem (a bare /mnt/scratch directory IS the
# root disk); otherwise, or with TMPDIR already set, leave the default. A cache only: the janitor's
# /mnt/scratch/tmp root prunes stale tsx entries there too. Literal shell, not expanded.
render_host_tmpdir() {
  cat <<'HOST_TMPDIR'
host_tmpdir_on_scratch() {
  local root mounts mnt dir
  [ -z "${TMPDIR:-}" ] || return 0
  root="${RMD_SCRATCH_ROOT:-/mnt/scratch}"
  mounts="${RMD_SCRATCH_MOUNTS_FILE:-/proc/mounts}"
  [ -r "$mounts" ] || return 0
  while IFS=' ' read -r _ mnt _; do
    [ "$mnt" = "$root" ] || continue
    dir="$root/tmp"
    # Sticky and world-writable like /tmp. `|| true`: the launcher runs under set -e.
    if [ ! -d "$dir" ]; then { mkdir -p "$dir" && chmod 1777 "$dir"; } 2>/dev/null || true; fi
    if [ -d "$dir" ] && [ -w "$dir" ]; then export TMPDIR="$dir"; fi
    return 0
  done < "$mounts"
  return 0
}
host_tmpdir_on_scratch
HOST_TMPDIR
}

# W1-T9617 -- THE LIVE CHECKOUT, RESOLVED ONCE PER TICK. With the hot checkouts on scratch
# (deploy/scratch-mounts.sh, /etc/remudero/scratch-checkouts.on) "$STATE_DIR/remudero" is a stale
# copy, so every host read of the daemon's tree below -- live edits, the code refresh, the progress
# verdict, host alerts, deploy-run -- goes to the checkout the RUNNING container binds
# (scratch_live_checkout), resolved on first use so a STOP or boot tick asks docker nothing. With no
# library, or an unreadable answer, it stays the literal path.
render_daemon_code() {
  cat <<'DAEMON_CODE'
DAEMON_CODE=""
daemon_code_resolve() {
  local lib="$CHECKOUT/deploy/scratch-mounts.sh" live
  [ -z "$DAEMON_CODE" ] || return 0
  DAEMON_CODE="$STATE_DIR/remudero"
  [ -r "$lib" ] || lib="$DAEMON_CODE_LIB"
  [ -r "$lib" ] || return 0
  live="$(. "$lib" && scratch_live_checkout "$STATE_DIR" "$DAEMON_CODE_CONTAINER" 2>/dev/null)" || return 0
  [ -z "$live" ] || DAEMON_CODE="$live"
  return 0
}

# W1-T17861 -- BUILD THE CLI ONCE PER COMMIT, NOT ONCE PER TICK. MEASURED 2026-12-22: in 6 of 7 checkouts no
# bundle was current, so every watchdog verb compiled the whole CLI (about 10 s of CPU a call, 0.5 cores in all).
# A daemon bundles its checkout only when it boots from it, and this tick moves the code between boots. So the tick
# builds its own copy when the checkout's commit changed. bin/rmd still matches the source hash, so an old copy
# never runs, and any failure here leaves the verb compiling as before. One builder at a time: a second tick skips,
# and the kernel drops a killed builder's lock. A checkout from before the flag would build into the daemon's own
# bundle, so it is never asked.
# W1-T17925: one build serves every checkout of this host: it is left in the service user's own cache folder, which no container
# mounts, and the other ticks wait for the build in progress and copy it. MEASURED 2026-12-22: seven checkouts each
# built the same commit, about 22 s of CPU apiece.
build_host_entries() {
  local code head script shared rc=0 tmo=() one=()
  daemon_code_resolve 2>/dev/null || :
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  script="$code/scripts/build-child-entries.mjs"
  grep -q -e '--host-entries' "$script" 2>/dev/null || return 0
  command -v flock >/dev/null 2>&1 || return 0
  head="$(git -C "$code" rev-parse HEAD 2>/dev/null)" && [ -n "$head" ] || return 0
  if [ "$(cat "$code/dist/host-entries.head" 2>/dev/null)" = "$head" ] &&
     { [ -f "$code/dist/host-entries/manifest.json" ] || [ -f "$code/dist/child-entries/manifest.json" ]; }; then return 0; fi
  mkdir -p "$code/dist" 2>/dev/null || return 0
  command -v timeout >/dev/null 2>&1 && tmo=(timeout 120)
  shared="${HOST_ENTRIES_SHARED:-}"
  if [ -n "$shared" ] && mkdir -p -m 700 "$shared" 2>/dev/null; then one=(flock -w 60 -E 76 "$shared/lock"); else shared=""; fi
  flock -n -E 75 "$code/dist/host-entries.lock" ${one[@]+"${one[@]}"} ${tmo[@]+"${tmo[@]}"} \
    node "$script" --root "$code" --host-entries ${shared:+--shared "$shared"} || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '%s\n' "$head" > "$code/dist/host-entries.head" 2>/dev/null || true
  elif [ "$rc" -eq 76 ]; then
    echo "rmd-relaunch: host entries -- another checkout is still building; compiling this time."
  elif [ "$rc" -eq 75 ]; then
    echo "rmd-relaunch: host entries -- another tick is building them; compiling this time."
  else
    echo "rmd-relaunch: host entries -- build failed; compiling as before." >&2
  fi
  return 0
}
DAEMON_CODE
}

render_watchdog_tick_snapshot() {
  cat <<'WATCHDOG_TICK_SNAPSHOT'
# W1-T6361: cache only successful healthy ticks; unreadable probes always take the full path.
WATCHDOG_SNAPSHOT="$STATE_DIR/state/watchdog-tick-snapshot"
WATCHDOG_PROBE_OK=0
WATCHDOG_VERDICT_READ=0
WATCHDOG_UNCHANGED_TICKS=0
WATCHDOG_REMOTE=""
WATCHDOG_INSTALL=""
WATCHDOG_CONTAINER=""
WATCHDOG_LEDGER_MTIME=""

watchdog_healthy() {
  [ "$PROGRESS_ACTION" = none ] || return 1
  case "$PROGRESS_STATE" in PROGRESSING|IDLE) return 0 ;; *) return 1 ;; esac
}

# W1-T12260: a healthy line reads free disk on / and the state volume, with one `df` each, at the
# janitor's marks (HIGH_WATER, RMD_CLEANUP_WATCH_FS; one device takes the stricter mark). It prints
# only: no verdict, snapshot or action reads it, and an unreadable volume prints no number.
WATCHDOG_DISK_HEALTHY=""; WATCHDOG_DISK_PROBLEM=""; WATCHDOG_DISK_LOW=0; WATCHDOG_DISK_LINE=""
watchdog_disk_kb() {
  if [ "$1" -ge 1048576 ]; then printf '%sG' "$(( $1 / 1048576 ))"
  elif [ "$1" -ge 1024 ]; then printf '%sM' "$(( $1 / 1024 ))"; else printf '%sK' "$1"; fi
}
watchdog_disk_df() {
  local out line fs blocks used avail cap mount
  out="$(df -Pk "$1" 2>/dev/null)" || return 1
  case "$out" in *$'\n'*) line="${out#*$'\n'}"; line="${line%%$'\n'*}" ;; *) return 1 ;; esac
  read -r fs blocks used avail cap mount <<< "$line" || return 1
  cap="${cap%\%}"
  case "$cap" in ''|*[!0-9]*|????*) return 1 ;; esac
  case "$avail" in ''|*[!0-9]*|?????????????????*) return 1 ;; esac
  [ -n "$fs" ] && [ -n "$mount" ] || return 1
  printf '%s|%s|%s|%s\n' "$fs" "$((10#$cap))" "$((10#$avail))" "$mount"
}
watchdog_disk_mark() {
  local entry path pct mark=""
  for entry in ${RMD_CLEANUP_WATCH_FS-/mnt/rmd:85 /mnt/scratch:90/40G}; do
    path="${entry%:*}"; pct="${entry##*:}"; pct="${pct%%/*}"
    [ "$path" = "$1" ] && [ "$entry" != "$path" ] && mark="$pct"
  done
  if [ -z "$mark" ] && [ "$1" = / ]; then mark="${HIGH_WATER:-85}"; fi
  case "$mark" in ''|*[!0-9]*|????*) mark=85 ;; esac
  mark=$((10#$mark))
  if [ "$mark" -gt 100 ]; then mark=85; fi
  printf '%s' "$mark"
}
watchdog_disk_judge() {
  local label="$1" reading="$2" mark="$3" fs pct avail mount
  if [ -z "$reading" ]; then
    WATCHDOG_DISK_HEALTHY="${WATCHDOG_DISK_HEALTHY:+$WATCHDOG_DISK_HEALTHY, }$label unreadable"
    WATCHDOG_DISK_PROBLEM="${WATCHDOG_DISK_PROBLEM:+$WATCHDOG_DISK_PROBLEM; }$label unreadable"
    return 0
  fi
  IFS='|' read -r fs pct avail mount <<< "$reading"
  WATCHDOG_DISK_HEALTHY="${WATCHDOG_DISK_HEALTHY:+$WATCHDOG_DISK_HEALTHY, }$label $pct% $(watchdog_disk_kb "$avail") free"
  if [ "$pct" -ge "$mark" ]; then
    WATCHDOG_DISK_LOW=1
    WATCHDOG_DISK_PROBLEM="${WATCHDOG_DISK_PROBLEM:+$WATCHDOG_DISK_PROBLEM; }$label $pct% used, $(watchdog_disk_kb "$avail") free, mark $mark%"
  fi
  return 0
}
watchdog_disk_reading() {
  local root state root_mark state_mark
  WATCHDOG_DISK_HEALTHY=""; WATCHDOG_DISK_PROBLEM=""; WATCHDOG_DISK_LOW=0
  root="$(watchdog_disk_df /)" || root=""
  state="$(watchdog_disk_df "$STATE_DIR")" || state=""
  root_mark="$(watchdog_disk_mark /)"
  state_mark=85
  if [ -n "$state" ]; then state_mark="$(watchdog_disk_mark "${state##*|}")"; fi
  if [ -n "$root" ] && [ -n "$state" ] && [ "${root%%|*}" = "${state%%|*}" ]; then
    if [ "$state_mark" -lt "$root_mark" ]; then root_mark="$state_mark"; else state_mark="$root_mark"; fi
  fi
  watchdog_disk_judge / "$root" "$root_mark"
  watchdog_disk_judge state "$state" "$state_mark"
}
# Inside both marks: true, WATCHDOG_DISK_HEALTHY holds both readings. Otherwise false, and
# WATCHDOG_DISK_LINE is the line printed in place of the healthy one (it never says healthy).
watchdog_disk_inside_marks() {
  local state=progressing word=unreadable
  watchdog_disk_reading
  WATCHDOG_DISK_LINE=""
  [ -n "$WATCHDOG_DISK_PROBLEM" ] || return 0
  if [ "${PROGRESS_STATE:-}" = IDLE ]; then state=idle; fi
  if [ "$WATCHDOG_DISK_LOW" = 1 ]; then word=low; fi
  WATCHDOG_DISK_LINE="$state, disk $word: $WATCHDOG_DISK_PROBLEM"
  return 1
}

watchdog_save_snapshot() {
  local tmp
  [ "$WATCHDOG_PROBE_OK" = 1 ] && watchdog_healthy || return 0
  [ ! -e "$STATE_DIR/state/DEPLOY_REQUESTED" ] || return 0
  [ -n "$WATCHDOG_LEDGER_MTIME" ] || return 0
  mkdir -p "$STATE_DIR/state" 2>/dev/null || return 0
  tmp="$(mktemp "$WATCHDOG_SNAPSHOT.XXXXXX")" || return 0
  if (umask 077; printf 'v1|%s|%s|%s|%s|%s|%s\n' "$WATCHDOG_REMOTE" "$WATCHDOG_INSTALL" \
      "$WATCHDOG_CONTAINER" "$PROGRESS_STATE" "$WATCHDOG_LEDGER_MTIME" "$WATCHDOG_UNCHANGED_TICKS" > "$tmp") &&
     mv -f "$tmp" "$WATCHDOG_SNAPSHOT"; then :
  else rm -f "$tmp" 2>/dev/null || true; fi
}

watchdog_unchanged_tick() {
  local container="$1" remote ref extra record version sha head identity verdict mtime ticks
  WATCHDOG_PROBE_OK=0
  [ ! -e "$STATE_DIR/state/DEPLOY_REQUESTED" ] || return 1
  if ! remote="$(git -C "$CHECKOUT" ls-remote --exit-code origin refs/heads/main 2>/dev/null)"; then return 1; fi
  read -r WATCHDOG_REMOTE ref extra <<< "$remote"
  [ "$ref" = refs/heads/main ] && [ -z "$extra" ] || return 1
  case "$WATCHDOG_REMOTE" in ''|*[!0-9a-f]*) return 1 ;; esac
  if ! WATCHDOG_INSTALL="$(git -C "$CHECKOUT" rev-parse HEAD 2>/dev/null)"; then return 1; fi
  case "$WATCHDOG_INSTALL" in ''|*[!0-9a-f]*) return 1 ;; esac
  if ! WATCHDOG_CONTAINER="$(docker inspect "$container" --format '{{.Id}} {{.State.Status}} {{.RestartCount}} {{.State.StartedAt}}' 2>/dev/null)"; then return 1; fi
  case "$WATCHDOG_CONTAINER" in *' running '*) : ;; *) return 1 ;; esac
  WATCHDOG_LEDGER_MTIME="$(stat -c '%Y' "$STATE_DIR/state/ledger.ndjson" 2>/dev/null || true)"
  case "$WATCHDOG_LEDGER_MTIME" in ''|*[!0-9]*) WATCHDOG_LEDGER_MTIME="" ;; esac
  WATCHDOG_PROBE_OK=1
  record="$(cat "$WATCHDOG_SNAPSHOT" 2>/dev/null)" || return 1
  case "$record" in *$'\n'*) return 1 ;; esac
  IFS='|' read -r version sha head identity verdict mtime ticks extra <<< "$record"
  [ "$version" = v1 ] && [ -z "$extra" ] && [ "$sha" = "$WATCHDOG_REMOTE" ] &&
    [ "$head" = "$WATCHDOG_INSTALL" ] && [ "$identity" = "$WATCHDOG_CONTAINER" ] || return 1
  case "$verdict" in PROGRESSING|IDLE) : ;; *) return 1 ;; esac
  case "$mtime" in ''|*[!0-9]*) return 1 ;; esac
  case "$ticks" in 0|1|2) : ;; *) return 1 ;; esac
  PROGRESS_STATE="$verdict"; PROGRESS_ACTION=none
  WATCHDOG_UNCHANGED_TICKS=$((ticks + 1))
  # Ledger pulses can advance during a stalled sweep: read the real verdict at least every 15 min.
  if [ "$WATCHDOG_UNCHANGED_TICKS" -ge 3 ] || [ -z "$WATCHDOG_LEDGER_MTIME" ] ||
     [ "$WATCHDOG_LEDGER_MTIME" -le "$mtime" ]; then
    read_progress_verdict
    WATCHDOG_VERDICT_READ=1
    WATCHDOG_UNCHANGED_TICKS=0
    watchdog_healthy || return 1
  fi
  watchdog_save_snapshot
  if watchdog_disk_inside_marks; then
    echo "rmd-relaunch: $container unchanged and healthy -- skipping checkout and deploy work. disk $WATCHDOG_DISK_HEALTHY"
  else
    echo "rmd-relaunch: $container $WATCHDOG_DISK_LINE -- skipping checkout and deploy work."
  fi
  return 0
}
WATCHDOG_TICK_SNAPSHOT
}

# W1-T18350: a parked daemon has no process to check, only the pulse its supervisor writes every five minutes. While that
# pulse is fresh, the full check runs once an hour, also when main stands still. An old or unreadable input takes the full check
# at once. The supervisor renews the marker each time it starts the daemon, so a pulse from before the marker is an awake
# daemon's, and that one keeps the ordinary tick. The core instance keeps every full check: its tick also looks after serve.
render_parked_tick() {
  case "${INSTANCE_NAME:-core}" in core) printf '%s\n' 'watchdog_parked_tick() { return 1; }' 'watchdog_note_full_check() { :; }'; return 0 ;; esac
  cat <<'PARKED_TICK'
WATCHDOG_FULL_CHECK="$STATE_DIR/state/watchdog-full-check"
WATCHDOG_FULL_CHECK_EVERY_S=3600
WATCHDOG_PULSE_FRESH_S=600
watchdog_container_identity() {
  docker inspect "$1" --format '{{.Id}} {{.State.Status}} {{.RestartCount}} {{.State.StartedAt}}' 2>/dev/null
}
# Healthy full checks only, so a problem is asked about again on the next tick.
watchdog_note_full_check() {
  local identity
  watchdog_healthy || return 0
  identity="$(watchdog_container_identity "$1")" || return 0
  printf '%s|%s\n' "$(date +%s)" "$identity" > "$WATCHDOG_FULL_CHECK.new" 2>/dev/null &&
    mv -f "$WATCHDOG_FULL_CHECK.new" "$WATCHDOG_FULL_CHECK" 2>/dev/null || true
}
watchdog_epoch_of() {
  date -u -d "$1" +%s 2>/dev/null || date -u -j -f '%Y-%m-%dT%H:%M:%S' "${1%%.*}" +%s 2>/dev/null
}
watchdog_parked_tick() {
  local now checked identity extra line ts pulse marker started
  [ -f "$STATE_DIR/state/idle-starved.marker" ] || return 1
  line="$(tail -c 65536 "$STATE_DIR/state/ledger.ndjson" 2>/dev/null | grep -F '"step":"daemon.idle_starved.pulse"' | tail -n 1)" || return 1
  [ -n "$line" ] || return 1
  ts="$(printf '%s' "$line" | sed -n 's/^.*"ts":"\([0-9T:.-]*Z\)".*$/\1/p')"
  marker="$(cat "$STATE_DIR/state/idle-starved.marker" 2>/dev/null)" || marker=""
  pulse="$(watchdog_epoch_of "${ts:-unreadable}")" || pulse=""
  started="$(watchdog_epoch_of "${marker:-unreadable}")" || started=""
  if [ -n "$pulse" ] && [ -n "$started" ] && [ "$pulse" -le "$started" ]; then return 1; fi
  # Parked, or in doubt: from here on it is this short check or the full one, never the ordinary unchanged-main tick.
  WATCHDOG_FULL_DUE=1
  [ -n "$pulse" ] && [ -n "$started" ] || return 1
  [ ! -e "$STATE_DIR/state/DEPLOY_REQUESTED" ] && [ ! -e "$STATE_DIR/state/DAEMON_CRASH_LOOP" ] || return 1
  now="$(date +%s)"
  IFS='|' read -r checked identity extra 2>/dev/null < "$WATCHDOG_FULL_CHECK" || return 1
  case "$checked" in ''|*[!0-9]*|????????????*) return 1 ;; esac
  [ -z "$extra" ] && [ "$now" -ge "$checked" ] && [ $((now - checked)) -lt "$WATCHDOG_FULL_CHECK_EVERY_S" ] || return 1
  case "$identity" in *' running '*) : ;; *) return 1 ;; esac
  [ "$identity" = "$(watchdog_container_identity "$1")" ] || return 1
  [ "$now" -ge "$pulse" ] && [ $((now - pulse)) -le "$WATCHDOG_PULSE_FRESH_S" ] || return 1
  echo "rmd-relaunch: $1 parked, pulse $((now - pulse))s old, last full check $((now - checked))s ago -- nothing to check."
}
PARKED_TICK
}

# W1-T9800: the step must end even when deploy-run wrote its decision and then hung. These
# proposed bounds exceed the measured longest legitimate tick (3,158s): 3,600s step, 75min unit.
# The unit leaves 900s for surrounding work, the 30s kill grace and recording the named failure.
render_watchdog_deploy_deadline() {
  cat <<'WATCHDOG_DEPLOY_DEADLINE'
WATCHDOG_DEPLOY_DEADLINE_S=3600
watchdog_deploy_run() (
  local observer="" root="${BASHPID:-$$}"
  local tmo=()
  # W1-T12247: the deploy step reads the second at which timeout ends it. No timeout, no limit to give.
  unset RMD_DEPLOY_STEP_ENDS_AT
  if command -v timeout >/dev/null 2>&1; then
    tmo=(timeout -k 30 "$WATCHDOG_DEPLOY_DEADLINE_S")
    export RMD_DEPLOY_STEP_ENDS_AT="$(($(date +%s) + WATCHDOG_DEPLOY_DEADLINE_S))"
    # Snapshot BEFORE timeout signals the process group, so a normally TERM-responsive child is
    # still visible. Only this owned observer/sleeper is stopped when the command returns early.
    (
      local sleeper=""
      trap '[ -z "$sleeper" ] || { kill "$sleeper" 2>/dev/null || true; wait "$sleeper" 2>/dev/null || true; }; exit 0' TERM
      sleep "$((WATCHDOG_DEPLOY_DEADLINE_S - 1))" & sleeper=$!
      wait "$sleeper" || exit 0
      echo "rmd-relaunch: deploy-run process tree before deadline: PID PPID STAT COMM" >&2
      ps -eo pid=,ppid=,stat=,comm= | awk -v root="$root" '
        function tree(p, q) {
          if (seen[p]++) return
          if (p in line) print line[p]
          for (q in parent) if (parent[q] == p) tree(q)
        }
        { line[$1] = $0; parent[$1] = $2 }
        END { tree(root) }
      ' >&2 || true
    ) & observer=$!
  fi
  trap '[ -z "$observer" ] || { kill "$observer" 2>/dev/null || true; wait "$observer" 2>/dev/null || true; }' EXIT
  ${tmo[@]+"${tmo[@]}"} "$@"
)
WATCHDOG_DEPLOY_DEADLINE
}

# Core only: recreate an ABSENT remudero-serve/cloudflared and roll a tunnel off its pin
# (deploy/edge-heal.sh). On EXIT, so every clean tick path reaches it and serve-container.sh can
# read the App env off a just-revived daemon. W1-T10844: edge-heal's exit 3 (and only 3) is a failed
# or held tunnel roll and raises tunnel-roll-failed; its `tunnel on pin` line clears it.
render_edge_heal() {
  case "${INSTANCE_NAME:-core}" in core) : ;; *) return 0 ;; esac
  cat <<'EDGE_HEAL'
edge_heal_on_exit() {
  local rc=$? out hrc=0 why
  if [ "$rc" -eq 0 ] && [ -x "$CHECKOUT/deploy/edge-heal.sh" ]; then
    out="$(RMD_STATE_DIR="$STATE_DIR" RMD_RESOURCE_POLICY_REGISTRY="$INSTANCE_REGISTRY" "$CHECKOUT/deploy/edge-heal.sh")" || hrc=$?
    [ -z "$out" ] || printf '%s\n' "$out"
    if [ "$hrc" -eq 3 ]; then
      why="$(printf '%s\n' "$out" | sed -n 's/^edge-heal: tunnel roll failed -- //p' | tail -n 1)"
      host_alert_raise tunnel-roll-failed "edge-heal: ${why:-the cloudflared roll failed (exit 3)}"
    elif [ "$(printf '%s\n' "$out" | grep -c '^edge-heal: tunnel on pin ')" -gt 0 ]; then
      host_alert_clear tunnel-roll-failed
    fi
    [ "$hrc" -eq 0 ] || echo "rmd-relaunch: edge heal incomplete; the next tick re-asks." >&2
  fi
  return "$rc"
}
trap edge_heal_on_exit EXIT
EDGE_HEAL
}

# W1-T19292 -- A TICK THAT PUTS OFF deploy-run STILL LOOKS AFTER serve. The serve step is a part of deploy-run, which a busy
# tick skips while the daemon's tree lacks the newest deploy code. On 2026-12-27 a failed serve replace was due again at
# 01:07Z, and the nine ticks up to 01:52Z ended before they asked. serve waits for no worker, so its step runs alone, from
# the install checkout: that tree has the newest deploy code. After a recycle this tick has no time left for it.
render_serve_step() {
  case "${INSTANCE_NAME:-core}" in core) : ;; *) printf '%s\n' 'watchdog_serve_step() { :; }'; return 0 ;; esac
  cat <<'SERVE_STEP'
WATCHDOG_RECYCLE_RAN=0
watchdog_serve_step() {
  local out rc=0
  [ "${DEPLOY_CODE_LAGS:-0}" = 1 ] && [ "$WATCHDOG_RECYCLE_RAN" = 0 ] && [ -x "$CHECKOUT/bin/rmd" ] || return 0
  out="$(cd "$CHECKOUT" && RMD_SELF_SYNC_DONE=1 RMD_RESOURCE_POLICY_REGISTRY="$INSTANCE_REGISTRY" \
    watchdog_deploy_run "$CHECKOUT/bin/rmd" deploy-run --serve-only --state-root "$STATE_DIR")" || rc=$?
  [ -z "$out" ] || printf '%s\n' "$out"
  [ "$rc" -ne 0 ] || return 0
  echo "rmd-relaunch: the serve step failed (exit ${rc}); the next tick asks again." >&2
  host_alert_raise deploy-run-problem "rmd deploy-run --serve-only exited ${rc}: $(host_alert_last_line "$out")"
}
SERVE_STEP
}

# Serve has no daemon watchdog of its own. Give its existing guarded controller one
# owner: the core watchdog, including legacy core installs. Satellites must not race
# the same sample/learned ceiling. This runs inside the normal non-boot tuning guard.
render_serve_memory_tuning() {
  case "${INSTANCE_NAME:-core}" in core) : ;; *) return 0 ;; esac
  cat <<'SERVE_MEMORY_TUNING'
    ${MHT_TMO[@]+"${MHT_TMO[@]}"} env ${POLICY_ENV[@]+"${POLICY_ENV[@]}"} bash "$CHECKOUT/deploy/memory-high-tuner.sh" \
      --container 'remudero-serve' --state-dir "$STATE_DIR" || true
SERVE_MEMORY_TUNING
}

# 2026-10-11 -- THE WATCHDOG'S OWN ALARMS REACH THE ESCALATION SPOOL. The crash-loop marker had no
# reader, and each refusal below was one journal line per tick. Each now also asks `rmd host-alert`
# (src/lib/launcher-host-alerts.ts): it counts a refusal per consecutive tick, spools a needs-human
# escalation once it persists (the deployer's REFUSAL_ESCALATE_AT), and withdraws or closes it when
# the step next succeeds. A clear spawns rmd only while that condition has an open run, so a healthy
# tick spawns nothing. Never fatal: the journal line stays, and the heartbeat reads the marker itself.
# W1-T9669 -- host-alert runs on the HOST, so its GitHub App credential is the container's with the key
# path mapped back to the host: the explicit mount source, else the CLAUDE_DIR file behind
# /home/node/.claude. Neither maps: no key path, and hostGithubToken names the gap. The key is never read here.
host_alert_key_path() {
  if [ -n "$GH_APP_KEY_HOST_V" ]; then printf '%s' "$GH_APP_KEY_HOST_V"; return 0; fi
  case "$GH_APP_KEY_V" in /home/node/.claude/?*) printf '%s/%s' "${CLAUDE_DIR%/}" "${GH_APP_KEY_V#/home/node/.claude/}" ;; esac
}

render_host_alerts() {
  printf 'HOST_ALERT_GH_APP_ID=%q\nHOST_ALERT_GH_APP_INSTALLATION_ID=%q\nHOST_ALERT_GH_APP_PRIVATE_KEY_PATH=%q\n' \
    "$GH_APP_ID_V" "$GH_APP_INST_V" "$(host_alert_key_path)"
  cat <<'HOST_ALERTS'
host_github_cred_args() {
  # Append to the caller's local cred array using Bash's dynamic scope.
  if [ -n "${HOST_ALERT_GH_APP_ID:-}" ]; then cred+=("GH_APP_ID=$HOST_ALERT_GH_APP_ID"); fi
  if [ -n "${HOST_ALERT_GH_APP_INSTALLATION_ID:-}" ]; then cred+=("GH_APP_INSTALLATION_ID=$HOST_ALERT_GH_APP_INSTALLATION_ID"); fi
  if [ -n "${HOST_ALERT_GH_APP_PRIVATE_KEY_PATH:-}" ]; then cred+=("GH_APP_PRIVATE_KEY_PATH=$HOST_ALERT_GH_APP_PRIVATE_KEY_PATH"); fi
}

host_alert() {
  local condition="$1" code rmd out tmo=() cred=()
  daemon_code_resolve 2>/dev/null || :
  code="${DAEMON_CODE:-$STATE_DIR/remudero}"
  rmd="$code/bin/rmd"
  shift
  [ -x "$rmd" ] || return 0
  command -v timeout >/dev/null 2>&1 && tmo=(timeout 120)
  [ -z "${HOST_ALERT_GH_APP_ID+x}" ] || host_github_cred_args
  if out="$(cd "$code" && env RMD_SELF_SYNC_DONE=1 ${cred[@]+"${cred[@]}"} ${tmo[@]+"${tmo[@]}"} "$rmd" host-alert --state-root "$STATE_DIR/state" \
      --instance "${HOST_ALERT_INSTANCE:-}" --condition "$condition" "$@" --json 2>/dev/null)"; then
    echo "rmd-relaunch: host alert -- $(printf '%s\n' "$out" | grep -E '^\{' | tail -n 1)"
  else
    echo "rmd-relaunch: host alert -- rmd host-alert ${condition} failed; the journal line stands." >&2
  fi
  return 0
}

host_alert_raise() { host_alert "$1" --raise "$2"; }

host_alert_clear() {
  [ -e "$STATE_DIR/state/launcher-alerts/${HOST_ALERT_INSTANCE:-}.$1.json" ] || return 0
  host_alert "$1" --clear
}

host_alert_last_line() { printf '%s\n' "$1" | grep -v '^[[:space:]]*$' | tail -n 1 || true; }

crash_loop_live() {
  local sig
  sig="$(crash_loop_signature "$REVIVAL_LOG")"
  [ -n "$sig" ] && [ "${sig%% *}" -ge "$CRASH_LOOP_RUN" ] 2>/dev/null
}
HOST_ALERTS
}

render_registry_shadow() {
  [ -n "$registry_shadow_session" ] || return 0
  printf '\nregistry_shadow_observe() { :; }\n'
  printf 'if [ -r %q ] && . %q 2>/dev/null; then :; else registry_shadow_observe() { :; }; fi\n' "$registry_shadow_lib" "$registry_shadow_lib"
  printf 'registry_shadow_session=%q\n' "$registry_shadow_session"
  printf 'registry_shadow_pin=%q\n' "$registry_shadow_pin"
  printf 'registry_shadow_forward=(--selected-registry-shadow %q --selected-registry-pin %q)\n' "$registry_shadow_session" "$registry_shadow_pin"
  # The launcher's own docker run mounts these; its observation re-checks the session against them.
  printf '{ ! declare -F registry_shadow_mount_root >/dev/null 2>&1 || registry_shadow_mount_root %q %q %q %q %q %q; }\n' \
    "$STATE_DIR" "$CLAUDE_DIR" "$CODEX_DIR" "$CONTAINER_CONFIG_DIR" "$CREDENTIAL_OWNER_DIR" "$GH_APP_KEY_HOST_V"
}

render_registry_shadow_boundary() {
  [ -n "$registry_shadow_session" ] || return 0
  printf 'registry_shadow_codex_mount_root "$CHECKOUT/deploy/codex-sessions-mount.sh" "$STATE_DIR" 2>/dev/null || { registry_shadow_session=""; printf "%%s\\n" instance_registry.shell_shadow_unrecorded >&2 || :; }\n'
  printf '{ ! declare -F registry_shadow_mount_args >/dev/null 2>&1 || registry_shadow_mount_args "${SCRATCH_ARGS[@]+"${SCRATCH_ARGS[@]}"}" "${CODEX_SESSIONS_ARGS[@]+"${CODEX_SESSIONS_ARGS[@]}"}"; }\n'
  printf 'registry_shadow_observe launcher "$INSTANCE_NAME" %q host "$STATE_DIR|%s"; ' "${github_repo:-}" "$CONTAINER_NAME"
}

render_exit_watch() {
  printf 'FLEET_CONTAINER=%q\n' "$CONTAINER_NAME"
  cat <<'EXIT_WATCH'
# The stream holds no launcher lock; each event enters the same launcher as the timer.
if [ "${1:-}" = --watch-exits ]; then
  docker events --filter type=container --filter event=die --filter "container=$FLEET_CONTAINER" \
    --format '{{.Actor.ID}} {{.Actor.Attributes.name}}' |
    while read -r id name; do
      [ "$name" = "$FLEET_CONTAINER" ] || continue
      "$0" --exit-event "$id" || echo "rmd-relaunch: exit revival failed for $id; watchdog will retry." >&2
    done
  exit 0
fi
EXIT_WATCH
}

render_launcher() {
  cat <<EOF
#!/usr/bin/env bash
# Canonical daemon launcher. GENERATED by deploy/install-host-units.sh — edit that, not this.
# The invocation itself is derived from: deploy/host-update.sh --print-daemon-run
# (run it with RMD_STATE_DIR set; its default points at a volume that may hold no ledger).
set -euo pipefail$(render_registry_shadow)
STATE_DIR=${STATE_DIR}
IMAGE=${IMAGE}
REVIVAL_LOG=${REVIVAL_LOG}
CASH_SECRET_DIR=${CASH_SECRET_DIR_SHELL}
# W1-T3269 — the checkout this host converges FROM, and the heap the installer requires. Rendered
# in rather than re-derived, so the converge below uses the same inputs this file was rendered with.
# W1-T3604 — daemon freshness sync detaches ${STATE_DIR}/remudero; worker exhaust keeps it dirty.
# Using it for convergence caused 464 refusals in 7 days; the install tree stays clean and on main.
# ${STATE_DIR}/daemon-install matches src/lib/install-root.ts's resolveInstallRoot default:
# config.installRoot falls back to config.root plus "daemon-install"; STATE_DIR is config.root here.
# Re-read that resolver if the default moves; this shell renderer cannot import TypeScript.
# W1-T2953 — avoid backticks and dollar-paren here: this unquoted heredoc executes them.
CHECKOUT=${STATE_DIR}/daemon-install
HOST_ENTRIES_SHARED="\${HOME:+\$HOME/.cache/rmd-host-entries}"
UNITS_HEAP_MB=${MAX_OLD_SPACE_MB}
INSTANCE_NAME=${INSTANCE_NAME:-}
INSTANCE_REGISTRY=${REGISTRY_FILE:-}
# W1-T11130: the memory policy reads each peer's learned peak from that peer's own root, found through
# the registry this unit was installed from. It goes to every call that reaches the policy -- the tuner,
# the revival, deploy-run's drift read and the edge heal -- as RMD_RESOURCE_POLICY_REGISTRY, one call at
# a time and never exported: those callers read RMD_INSTANCE_REGISTRY as an active selection (W1-T10573).
POLICY_ENV=()
if [ -n "\$INSTANCE_REGISTRY" ]; then POLICY_ENV=(RMD_RESOURCE_POLICY_REGISTRY="\$INSTANCE_REGISTRY"); fi
HOST_ALERT_INSTANCE=${CONTAINER_NAME}
BOOT=0
[ "\${1:-}" = "--boot" ] && BOOT=1

$(render_exit_watch)

$(render_host_tmpdir)

DAEMON_CODE_LIB=${BIN_DIR}/rmd-scratch-mounts
DAEMON_CODE_CONTAINER='${CONTAINER_NAME}'
$(render_daemon_code)

# W1-T3233 — THE REVIVAL LOG'S READER. The record below has been written since W1-T2877 and read by
# nothing. On 2026-09-09 a core.bare flag in the state checkout made entrypoint.sh exit 1, and this
# five-minute timer revived the container into the identical death ~90 times across 7h32m of total
# fleet downtime. docker's own --restart=on-failure:5 could not bound it, because recreating the
# container RESETS RestartCount -- the very fact the record exists to make visible.
#
# COUNTS AND ANNOUNCES: it never refuses to revive. The ninety revivals were wasted, not wrong: the
# same watchdog is what recovers a host from a transient, and a bound that gives up is strictly
# worse than the problem. Exit 0 is excluded because --restart=on-failure:5 is deliberate so a
# clean STOP is never undone -- a run of zeros is an operator stopping a healthy fleet.
CRASH_LOOP_RUN=5

# W1-T3268 — A RUN MUST BE CONTIGUOUS IN TIME, NOT ONLY IN THE FILE. MEASURED on this host at
# 2026-09-09T19:18Z the unbounded reader answered "88 1" while the daemon had been running 25
# minutes with RestartCount=0: those 88 were that morning's RESOLVED incident, newest record
# 10:15:01Z. The log is append-only for the host's life, so a resolved run stayed armed forever and
# the next ordinary exit-1 revival would have raised CRASH LOOP on a single transient.
# THE CEILING IS SIZED FROM THE CADENCE: the tick is 5 minutes, so live revivals are ~300s apart
# and the gap to the read was ~9 hours. 1800s sits an order of magnitude clear of both.
CRASH_LOOP_GAP_S=1800

# Seconds since the epoch for an ISO-8601 UTC stamp, computed ARITHMETICALLY: \`mktime\` is a gawk
# extension absent on other awks, where a missing function is a silent empty result, not an error.
CRASH_LOOP_EPOCH_AWK='
function epoch(ts,   y, mo, d, h, mi, s, yy, era, yoe, doy, doe, days) {
  y = substr(ts, 1, 4) + 0; mo = substr(ts, 6, 2) + 0; d = substr(ts, 9, 2) + 0
  h = substr(ts, 12, 2) + 0; mi = substr(ts, 15, 2) + 0; s = substr(ts, 18, 2) + 0
  if (y == 0) return -1
  yy = (mo <= 2) ? y - 1 : y
  era = int((yy >= 0 ? yy : yy - 399) / 400)
  yoe = yy - era * 400
  doy = int((153 * (mo + ((mo > 2) ? -3 : 9)) + 2) / 5) + d - 1
  doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
  days = era * 146097 + doe - 719468
  return days * 86400 + h * 3600 + mi * 60 + s
}
'

# Prints "<count> <exit>" for the trailing run of identical NON-ZERO prev_exit values in \$1, or
# nothing when there is no such run. Reads the log this same script appends to, so the format has
# exactly one definition. \$2 overrides "now" (epoch seconds) so the suite can pin the clock.
crash_loop_signature() {
  awk -v gap="\$CRASH_LOOP_GAP_S" -v now="\${2:-\$(date -u +%s)}" "\$CRASH_LOOP_EPOCH_AWK"'
    match(\$0, /prev_exit=[^ ]+/) {
      e = substr(\$0, RSTART + 10, RLENGTH - 10)
      t = epoch(\$1)
      # A gap wider than the ceiling ENDS the run even when the exit code repeats, so two separate
      # incidents sharing an exit code are never summed into one.
      if (e == last && t >= 0 && lastT >= 0 && t - lastT <= gap) { n += 1 } else { n = 1 }
      last = e; lastT = t
    }
    END {
      # And the run must be recent relative to NOW. A run that was dense nine hours ago and then
      # stopped is a resolved incident, which is the case measured on the live host.
      if (last != "" && last != "0" && last != "none" && lastT >= 0 && now - lastT <= gap) print n, last
    }
  ' "\$1" 2>/dev/null
}
# W1-T2953: the backticks here were UNESCAPED inside an unquoted heredoc, so bash EXECUTED this
# comment while rendering — printing a syntax error and substituting its empty output into the
# shipped launcher. \`--check-crash-loop <log>\` prints the signature and exits, touching nothing
# else. It exists so the
# suite can exercise this logic against a fixture without docker, a state root or a real host.
if [ "\${1:-}" = "--check-crash-loop" ]; then
  crash_loop_signature "\${2:-\$REVIVAL_LOG}"
  exit 0
fi

$(render_edge_heal)
$(render_serve_step)

$(render_host_alerts)

# W1-T13720 — A HOST NODE OFF ITS PIN IS RAISED, NOT ONLY LOGGED. converge_host_node reports every
# failure and returns 0 (so units still install), which left the host on 24.22.2 under a 24.22.3 pin
# from 2026-11-18 14:20Z: a hand-set apt hold refused each install, each tick logged one line, and every
# full author preflight refused. This compares the host's node with the install checkout's .nvmrc after
# the converge, raises host-node-behind while they differ and clears it once they match.
host_node_alert() {
  local pin actual held=""
  pin=\$(cat "\$CHECKOUT/.nvmrc" 2>/dev/null) || return 0
  pin=\${pin#v}
  [ -n "\$pin" ] || return 0
  actual=\$(node --version 2>/dev/null || true)
  actual=\${actual#v}
  if [ "\$actual" = "\$pin" ]; then
    host_alert_clear host-node-behind
    return 0
  fi
  if apt-mark showhold 2>/dev/null | grep -qx nodejs; then held="; nodejs is apt-mark held"; fi
  echo "rmd-relaunch: host-node \${actual:-unavailable} is not the pinned \$pin\$held" >&2
  host_alert_raise host-node-behind "host node \${actual:-unavailable} is not the \$pin that \$CHECKOUT/.nvmrc pins\$held"
}

# THE INSTALL CHECKOUT'S DEPENDENCIES FOLLOW ITS LOCKFILE. converge_host_units fast-forwards \$CHECKOUT, and
# the fleet cron rows and the Field Trials refresh run code from it, but nothing installed there: on 2026-12-08
# its node_modules dated from 2026-11-19 under a lockfile that had moved since. The steady state spawns nothing:
# the marker is compared in shell with the same sha256 hashInstallInputs takes (package.json, NUL,
# package-lock.json). On a difference, scripts/install-checkout-refresh.mjs runs from the daemon's own tree
# (fresh tsx) as the service user, and stagedInstall swaps a verified tree in; the old one serves until then.
# A failed install raises install-checkout-deps-stale and the next changed tick retries; success clears it.
install_checkout_deps() {
  local want have code out rc=0 tmo=()
  [ -f "\$CHECKOUT/package.json" ] || return 0
  [ -L "\$CHECKOUT/node_modules" ] && return 0
  want=\$({ cat "\$CHECKOUT/package.json" 2>/dev/null || :; printf '\\0'; cat "\$CHECKOUT/package-lock.json" 2>/dev/null || :; } | sha256sum | cut -d' ' -f1)
  have=\$(cat "\$CHECKOUT/node_modules/.rmd-install-hash" 2>/dev/null || true)
  if [ -n "\$want" ] && [ "\$want" = "\$have" ]; then
    host_alert_clear install-checkout-deps-stale
    return 0
  fi
  daemon_code_resolve 2>/dev/null || :
  code="\${DAEMON_CODE:-\$STATE_DIR/remudero}"
  if [ ! -f "\$code/scripts/install-checkout-refresh.mjs" ] || [ ! -x "\$code/node_modules/.bin/tsx" ]; then
    echo "rmd-relaunch: install deps -- \$CHECKOUT is stale (\${have:-no marker} vs \$want), but \$code has no refresher yet; the next tick asks again."
    return 0
  fi
  command -v timeout >/dev/null 2>&1 && tmo=(timeout 900)
  out=\$(cd "\$code" && env RMD_SELF_SYNC_DONE=1 \${tmo[@]+"\${tmo[@]}"} node --import tsx scripts/install-checkout-refresh.mjs --repo "\$CHECKOUT" 2>&1) || rc=\$?
  if [ "\$rc" -eq 0 ]; then
    echo "rmd-relaunch: install deps -- \$(printf '%s\\n' "\$out" | grep -E '^\\{' | tail -n 1)"
    host_alert_clear install-checkout-deps-stale
    return 0
  fi
  echo "rmd-relaunch: install deps -- staged install in \$CHECKOUT failed (rc=\$rc); the old tree keeps serving: \$(printf '%s\\n' "\$out" | tail -n 1)" >&2
  host_alert_raise install-checkout-deps-stale "staged install in \$CHECKOUT failed (rc=\$rc): \$(printf '%s\\n' "\$out" | tail -n 1 | cut -c1-300)"
  return 0
}

# W1-T3269 — CONVERGE THIS HOST'S OWN UNITS, THE THIRD QUESTION THIS TICK ALREADY ASKS.
#
# The installer had NO automatic caller -- referenced only by its own test, the operator guide and a
# size baseline -- so it converged when a person remembered. MEASURED 2026-09-09: check mode read
# DRIFTED against a checkout clean and exactly at origin/main. The code had shipped that morning;
# the rendered artifact had not. The tick already asks "is the daemon down" and, since W1-T3245,
# "is the image behind"; this is the same question about a third artifact class on the same cadence.
# THREE DECISION FUNCTIONS IN ONE TICK, NEVER ONE WEIGHTED SCORE -- the signals differ in frequency,
# cost and blast radius, so a weighted sum is dominated by the cheapest and most frequent.
# THE REFUSALS ARE THE DELIVERABLE: a five-minute timer holding root write access to systemd units
# is only safe because it declines in every case it cannot justify.
converge_host_units() {
  # A DIRTY OR OFF-MAIN CHECKOUT IS NEVER INSTALLED -- the whole safety argument. Without it a
  # worktree experiment becomes root systemd configuration on the next tick.
  [ -d "\$CHECKOUT/.git" ] || { echo "rmd-relaunch: units -- \$CHECKOUT is not a checkout; not converging."; return 0; }
  tracked_changes=\$(git -C "\$CHECKOUT" status --porcelain --untracked-files=no 2>/dev/null || true)
  refusal_since="\$STATE_DIR/state/units-converge-refused-since"
  refusal_alerted="\$STATE_DIR/state/units-converge-refusal-alerted"
  if [ -n "\$tracked_changes" ]; then
    echo "rmd-relaunch: units -- checkout is DIRTY (tracked changes); not converging (an unreviewed tree must never become root config): \$tracked_changes"
    # W1-T4076 -- the stamp's directory is NOT guaranteed to exist. A redirection into a missing
    # directory fails in the SHELL, before the command runs, so the trailing \`2>/dev/null || true\`
    # never sees it and the error leaks to the launcher's own stderr on every tick.
    mkdir -p "\$STATE_DIR/state" 2>/dev/null || true
    if [ ! -f "\$refusal_since" ]; then
      date -u +%s > "\$refusal_since" 2>/dev/null || true
      rm -f "\$refusal_alerted" 2>/dev/null || true
    fi
    # 2026-10-11 -- THE STAMP RAISED NOTHING: it fed one stderr line at a fixed six hours, into a journal
    # nobody reads, and the five-hour incident ended before it. The install checkout now climbs the same
    # live-edit ladder as the daemon's tree (live_edits_ladder): preserved at once, escalated by the
    # daemon, and restored to HEAD only from a confirmed copy -- after which this converge proceeds.
    if ! live_edits_ladder install-checkout "\$CHECKOUT" ||
       [ -n "\$(git -C "\$CHECKOUT" status --porcelain --untracked-files=no 2>/dev/null || echo unreadable)" ]; then
      return 0
    fi
    echo "rmd-relaunch: units -- the live-edit ladder restored the tracked edits from a confirmed copy; converging."
  fi
  rm -f "\$refusal_since" "\$refusal_alerted" 2>/dev/null || true

  # W1-T3583 -- READABLE AND ON MAIN, BEFORE ANY UPDATE. A detached HEAD, a foreign branch or a
  # corrupted .git is named here and left alone; nothing below this point may switch, rebase or
  # reset it onto main -- only an ff-only merge of a checkout that is ALREADY on it.
  branch=\$(git -C "\$CHECKOUT" symbolic-ref --quiet --short HEAD 2>/dev/null || echo "")
  if [ "\$branch" != "main" ]; then
    echo "rmd-relaunch: units -- checkout is unreadable or not on branch main (branch='\${branch:-none}'); not converging." >&2
    host_alert_raise units-not-on-main "install checkout \$CHECKOUT is unreadable or not on branch main (branch='\${branch:-none}')"
    return 0
  fi
  host_alert_clear units-not-on-main

  # W1-T3583 -- ADVANCE THE ALREADY-TRUSTED CHECKOUT WITHOUT A DAEMON RESTART. runDeployCycle's own
  # fast-forward (deployer.ts's pullFf) runs only behind its restart-pressure decision, so a clean,
  # below-threshold installer-only change never reaches it -- this checkout would otherwise sit
  # fetched-but-unmerged, and the check below would refuse it on every tick forever. FETCH, THEN
  # FF-ONLY MERGE, as the service user -- never a reset, a rebase or a clean. BOTH ARE BEST-EFFORT:
  # a fetch that cannot reach origin (offline tick, no remote configured) must never newly refuse a
  # checkout the OLD comparison below would have accepted, so its failure falls straight through to
  # that same, already-tested comparison rather than returning here. A fetch that DOES succeed but
  # whose merge is refused is a real, named divergence and returns here rather than falling through
  # silently -- that is the one failure this step must still surface on its own.
  if git -C "\$CHECKOUT" fetch --quiet origin main 2>/dev/null; then
    if ! git -C "\$CHECKOUT" merge --ff-only --quiet origin/main 2>/dev/null; then
      echo "rmd-relaunch: units -- checkout DIVERGED from origin/main (fast-forward refused); not converging." >&2
      host_alert_raise units-diverged "install checkout \$CHECKOUT DIVERGED from origin/main (fast-forward refused)"
      return 0
    fi
    host_alert_clear units-diverged
  fi

  # CHECK BEFORE INSTALL, ALWAYS. The steady state is a silent no-op, which is what makes a converge
  # event rare enough to be worth a record. This is also the FALLBACK comparison for a tick whose
  # fetch above could not run at all: it names the same checkout-is-stale condition the fetch exists
  # to close, rather than a new one.
  head_sha=\$(git -C "\$CHECKOUT" rev-parse HEAD 2>/dev/null || echo unknown)
  main_sha=\$(git -C "\$CHECKOUT" rev-parse origin/main 2>/dev/null || echo unknown)
  if [ "\$head_sha" = unknown ] || [ "\$head_sha" != "\$main_sha" ]; then
    echo "rmd-relaunch: units -- checkout is not at origin/main (\$head_sha vs \$main_sha); not converging."
    return 0
  fi
  INSTALLER_ENV=(RMD_NODE_MAX_OLD_SPACE_MB="\$UNITS_HEAP_MB")
  INSTALLER_SHADOW_ARGS=()
  if [ -n "\${registry_shadow_session:-}" ] && command -v registry_shadow_supports >/dev/null 2>&1 && registry_shadow_supports "\$CHECKOUT/deploy/install-host-units.sh"; then
    INSTALLER_SHADOW_ARGS=(\${registry_shadow_forward[@]+"\${registry_shadow_forward[@]}"})
  fi
  if [ -n "\$INSTANCE_NAME" ]; then
    INSTALLER_ENV=(RMD_INSTANCE_REGISTRY="\$INSTANCE_REGISTRY")
    if units_check=\$(env "\${INSTALLER_ENV[@]}" "\$CHECKOUT/deploy/install-host-units.sh" --instance "\$INSTANCE_NAME" \${INSTALLER_SHADOW_ARGS[@]+"\${INSTALLER_SHADOW_ARGS[@]}"} 2>/dev/null); then
      return 0
    fi
  elif units_check=\$(env "\${INSTALLER_ENV[@]}" "\$CHECKOUT/deploy/install-host-units.sh" \${INSTALLER_SHADOW_ARGS[@]+"\${INSTALLER_SHADOW_ARGS[@]}"} 2>/dev/null); then
    return 0
  fi

  # W1-T5518 -- --install never retires a LEGACY user unit, so LEGACY-only drift is named, not
  # reinstalled on every tick. MISSING or DRIFTED lines beside it still converge.
  case "\$units_check" in
    *"install-host-units: MISSING "*|*"install-host-units: DRIFTED "*) : ;;
    *"install-host-units: LEGACY "*)
      echo "rmd-relaunch: units -- only LEGACY drift, which --install never retires; not converging:" >&2
      printf '%s\\n' "\$units_check" | grep -F -e 'LEGACY' -e 'retire it' >&2 || true
      return 0
      ;;
  esac

  # Elevation is REQUIRED and never prompted for: the tick runs as the service user while the unit
  # dir is root-owned. No sudo, no converge -- reported, never fatal.
  if ! sudo -n true 2>/dev/null; then
    echo "rmd-relaunch: units -- DRIFTED but cannot elevate (sudo -n refused); leaving them alone." >&2
    return 0
  fi

  echo "rmd-relaunch: units DRIFTED at \$head_sha -- converging."
  install_ok=0
  if [ -n "\$INSTANCE_NAME" ]; then
    if sudo -n env "\${INSTALLER_ENV[@]}" "\$CHECKOUT/deploy/install-host-units.sh" --install --instance "\$INSTANCE_NAME" \${INSTALLER_SHADOW_ARGS[@]+"\${INSTALLER_SHADOW_ARGS[@]}"}; then
      install_ok=1
    fi
  elif sudo -n env "\${INSTALLER_ENV[@]}" "\$CHECKOUT/deploy/install-host-units.sh" --install \${INSTALLER_SHADOW_ARGS[@]+"\${INSTALLER_SHADOW_ARGS[@]}"}; then
    install_ok=1
  fi
  if [ "\$install_ok" -eq 1 ]; then
    printf '%s units-converged sha=%s\\n' "\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\$head_sha" >> "\$REVIVAL_LOG" 2>/dev/null || true
  else
    echo "rmd-relaunch: units -- converge FAILED; the next tick re-asks." >&2
  fi
  return 0
}

$(render_deploy_code_refresh)

$(render_progress_watchdog_ladder)

$(render_watchdog_tick_snapshot)

$(render_parked_tick)

$(render_watchdog_deploy_deadline)

# Serialize the timer, boot and exit-trigger paths before observing or replacing the daemon.
lock_started_ns="\$(date +%s%N)"
exec 9>"${LAUNCHER}.lock"
flock 9
lock_acquired_ns="\$(date +%s%N)"
if [ "\${1:-}" = --exit-event ]; then
  lock_wait_s=\$(((lock_acquired_ns - lock_started_ns) / 1000000000))
  if [ "\$lock_wait_s" -ge 1 ]; then
    printf '%s exit-event lock-wait-s=%s id=%s\n' \\
      "\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\$lock_wait_s" "\${2:-}" >> "\$REVIVAL_LOG" 2>/dev/null || true
  fi
  # Docker increments RestartCount before emitting die, even for its pending last retry.
  # Only an exited container qualifies. Use the event ID so an old event cannot revive a replacement.
  [ -n "\${2:-}" ] || exit 0
  stopped="\$(docker ps --no-trunc -aq --filter "id=\$2" --filter status=exited \\
    --filter "name=^\$FLEET_CONTAINER\$" 2>/dev/null)" || exit 0
  [ "\$stopped" = "\$2" ] || exit 0
  snapshot="\$(docker inspect "\$2" --format '{{.State.ExitCode}} {{.RestartCount}}' 2>/dev/null)" || exit 0
  read -r exit_code restart_count extra <<< "\$snapshot"
  [[ "\$exit_code" =~ ^[0-9]+\$ && "\$restart_count" =~ ^[0-9]+\$ ]] && [ -z "\$extra" ] || exit 0
  [ "\$exit_code" -ne 0 ] && [ "\$restart_count" -ge 5 ] || exit 0
fi

# THE STOP LEVER OUTRANKS THIS SCRIPT, INCLUDING AT BOOT AND FROM THE WATCHDOG.
$(render_registry_shadow_boundary)if [ -e "\$STATE_DIR/state/STOP" ]; then
  echo "rmd-relaunch: state/STOP present -- refusing to start. rm it to resume."
  exit 0
fi

# IDEMPOTENT. A five-minute timer must never disturb a healthy daemon or its in-flight workers.
#
# W1-T3245 — AND THIS IS WHERE A RECYCLE IS CONSIDERED, IN THE SAME TICK. Reconciliation is
# LEVEL-TRIGGERED: this loop already reads observed state ("is the daemon running") and converges,
# so asking "is the image current" is the same loop asking a second question about the same desired
# state. A separate timer would be a second reconciler over one subject.
#
# TWO DECISIONS, NOT ONE SCORE, and only ONE of them belongs here:
#   RESTART (mount-side) is ALREADY HANDLED and is not this tick's business -- the daemon's own
#           freshness check exits 75 and the entrypoint re-fetches, tens of times a day, in seconds.
#           Acting on it here would put a second actor on the daemon's own job and race it.
#   RECYCLE (image-side) has no other actor: nothing INSIDE a container can replace the image it is
#           running on, and this script is the only thing outside it that runs on a cadence.
# The --image-drift-only flag is what makes the tick blind to the first and awake to the second.
#
# THE DECISION IS NOT MADE HERE. The deploy-run supervisor owns it: the idle gate (no worker, no
# in-flight task, bounded by DEPLOY_IDLE_DEFER_CEILING_MS), the drift reading, the health check and
# the rollback -- and it reaches deploy/recycle-container.sh, whose four refusals are the
# deliverable (no credential, workers still running, a failed pull, a digest mismatch). A tick with
# no drift does nothing at all, so this is DRIFT-driven and not clock-driven; the clock only sets
# how often the question is asked.
if [ -n "\$(docker ps -q -f name='^${CONTAINER_NAME}\$' 2>/dev/null)" ]; then
  # W1-T3268 -- THE FLAG'S ONLY PATH BACK. The arm that cleared DAEMON_CRASH_LOOP sat on the
  # revival path below, after this very return, so a host that recovered stopped reviving and never
  # reached it. This is the one place the script observes the daemon HEALTHY. 2026-10-11: running is
  # not recovered while the revival log still holds a live run (a slow loop is running between
  # deaths); the flag clears once crash_loop_signature lapses, and so does its spooled escalation.
  if [ -e "\$STATE_DIR/state/DAEMON_CRASH_LOOP" ] && ! crash_loop_live; then
    rm -f "\$STATE_DIR/state/DAEMON_CRASH_LOOP" 2>/dev/null || true
    host_alert_clear crash-loop
  fi
  # 2026-10-09 -- A SELF-TUNING memory.high. deploy/memory-high-tuner.sh grows this container's
  # memory.high while it is throttled and refaulting its page cache with host headroom, and gives it
  # back under host pressure, never below the policy. BEFORE the unchanged-tick exit: memory pressure
  # moves while the code does not. Bounded, and never fatal to the tick.
  if [ "\$BOOT" -eq 0 ] && [ -f "\$CHECKOUT/deploy/memory-high-tuner.sh" ]; then
    MHT_TMO=(); command -v timeout >/dev/null 2>&1 && MHT_TMO=(timeout 60)
    \${MHT_TMO[@]+"\${MHT_TMO[@]}"} env \${POLICY_ENV[@]+"\${POLICY_ENV[@]}"} bash "\$CHECKOUT/deploy/memory-high-tuner.sh" \\
      --container '${CONTAINER_NAME}' --state-dir "\$STATE_DIR" || true
$(render_serve_memory_tuning)
  fi
  # W1-T9409 -- A RECYCLE PAUSE WHOSE WRITER DIED BEFORE IT STOPPED THE CONTAINER IS RELEASED. On
  # 2026-10-14 the recycle this tick ran died in its wait (rc=2) and its PAUSE held core dispatch for
  # ~2h45m; SIGKILL runs no trap at all. Only proof releases it (writer dead by pid + start time, phase
  # waiting, this host, the recorded container still running); an operator PAUSE is never touched.
  # BEFORE the unchanged-tick exit, which a paused daemon reads as healthy. Bounded, never fatal.
  if [ "\$BOOT" -eq 0 ] && [ -f "\$CHECKOUT/deploy/release-orphan-recycle-pause.sh" ]; then
    ORP_TMO=(); command -v timeout >/dev/null 2>&1 && ORP_TMO=(timeout 60)
    \${ORP_TMO[@]+"\${ORP_TMO[@]}"} bash "\$CHECKOUT/deploy/release-orphan-recycle-pause.sh" \\
      --container '${CONTAINER_NAME}' --state-dir "\$STATE_DIR" || true
  fi
  if [ "\$BOOT" -eq 0 ] && recycle_continue_handover '${CONTAINER_NAME}'; then exit 0; fi
  # W1-T18512: before the parked and unchanged exits, which read a daemon that refuses every worker as healthy.
  if [ "\$BOOT" -eq 0 ] && recycle_on_registry_edit '${CONTAINER_NAME}'; then exit 0; fi
  WATCHDOG_FULL_DUE=0
  if [ "\$BOOT" -eq 0 ] && watchdog_parked_tick '${CONTAINER_NAME}'; then exit 0; fi
  if [ "\$BOOT" -eq 0 ] && [ "\$WATCHDOG_FULL_DUE" -eq 0 ] && watchdog_unchanged_tick '${CONTAINER_NAME}'; then exit 0; fi
  rm -f "\$WATCHDOG_SNAPSHOT" "\$STATE_DIR/state/watchdog-full-check" 2>/dev/null || true
  WATCHDOG_UNCHANGED_TICKS=0
  # CONVERGENCE IS LAST AND ONLY WHEN HEALTHY. A DOWN host needs reviving, not tidying, so nothing
  # here runs before the revive decision; boot is excluded because a host coming up is the worst
  # moment to rewrite its units -- the rule W1-T3245 applied to the recycle decision.
  [ "\$BOOT" -eq 0 ] && converge_host_units
  [ "\$BOOT" -eq 0 ] && host_node_alert
  [ "\$BOOT" -eq 0 ] && install_checkout_deps
  [ "\$BOOT" -eq 1 ] || daemon_code_resolve
  if [ "\$BOOT" -eq 0 ] && [ ! -x "\$DAEMON_CODE/bin/rmd" ]; then
    # W1-T9617: a cold scratch checkout is still being cloned and installed by the entrypoint.
    echo "rmd-relaunch: ${CONTAINER_NAME} already running -- nothing to do: its checkout \$DAEMON_CODE has no bin/rmd yet (a scratch re-clone in progress, or missing)."
  elif [ "\$BOOT" -eq 0 ]; then
    # W1-T5688: THE VERDICT IS READ BEFORE refresh_deploy_code, whose \`|| exit 0\` ends every tick
    # with workers in flight -- exactly the ticks a wedged daemon produces.
    [ "\$WATCHDOG_VERDICT_READ" = 1 ] || read_progress_verdict
    [ "\$PROGRESS_STATE" = CRASH_LOOP ] || rm -f "\$WATCHDOG_HOLD" 2>/dev/null || true
    note_progress_verdict
    if restart_in_place_on_verdict; then exit 0; fi
    if recycle_on_verdict '${CONTAINER_NAME}'; then exit 0; fi
    # W1-T4917: load current deploy code only after a verified idle fast-forward. Running from
    # daemon-install conflates the invoking checkout with the tree deploy-run acts on.
    # Refresh the source CLI before loading it; standalone executable entrypoints own their
    # runtime and retain the supervisor invocation without requiring a source checkout.
    if [ -f "\$DAEMON_CODE/src/run-task.ts" ]; then
      refresh_deploy_code '${CONTAINER_NAME}' || deploy_code_busy_handoff '${CONTAINER_NAME}' || { watchdog_serve_step; exit 0; }
    fi
    if watchdog_healthy; then
      if watchdog_disk_inside_marks; then
        echo "rmd-relaunch: ${CONTAINER_NAME} healthy -- asking the supervisor whether a RECYCLE is due. disk \$WATCHDOG_DISK_HEALTHY"
      else
        echo "rmd-relaunch: ${CONTAINER_NAME} \$WATCHDOG_DISK_LINE -- asking the supervisor whether a RECYCLE is due."
      fi
    else
      echo "rmd-relaunch: ${CONTAINER_NAME} \${PROGRESS_STATE:-UNKNOWN} action=\${PROGRESS_ACTION:-none} -- \$(verdict_field reason)"
    fi
    build_host_entries
    DEPLOY_SHADOW_ARGS=()
    if [ -n "\${registry_shadow_session:-}" ] && [ -r "\$DAEMON_CODE/src/run-task.ts" ] && \\
        grep -F -- 'selectedRegistryLifecycleExec(' "\$DAEMON_CODE/src/run-task.ts" >/dev/null; then
      DEPLOY_SHADOW_ARGS=(\${registry_shadow_forward[@]+"\${registry_shadow_forward[@]}"})
    fi
    # W1-T4267: deploy-run reads resourcePolicyDrift for THIS container (named at install time --
    # the rendered launcher has no CONTAINER_NAME of its own) against the build policy it recycles with.
    if watchdog_deploy_out="\$(cd "\$DAEMON_CODE" && \\
      RMD_RESOURCE_POLICY_CONTAINER='${CONTAINER_NAME}' RMD_RESOURCE_POLICY_ROLE=build RMD_RESOURCE_POLICY_REGISTRY="\$INSTANCE_REGISTRY" \\
      watchdog_deploy_run "\$DAEMON_CODE/bin/rmd" deploy-run --image-drift-only --state-root "\$STATE_DIR" \${DEPLOY_SHADOW_ARGS[@]+"\${DEPLOY_SHADOW_ARGS[@]}"})"; then
      printf '%s\\n' "\$watchdog_deploy_out"
      host_alert_clear deploy-run-problem
      watchdog_note_full_check '${CONTAINER_NAME}'
      # Exit zero also means deferred: cache only the supervisor's confirmed up-to-date result.
      case "\$watchdog_deploy_out" in *'### rmd deploy-run — no-op: up-to-date ('*)
        WATCHDOG_INSTALL="\$(git -C "\$CHECKOUT" rev-parse HEAD 2>/dev/null || true)"
        [ "\$WATCHDOG_INSTALL" != "\$WATCHDOG_REMOTE" ] || watchdog_save_snapshot
        ;;
      esac
    else
      watchdog_deploy_rc=\$?
      printf '%s\\n' "\$watchdog_deploy_out"
      if [ "\$watchdog_deploy_rc" -eq 124 ] || [ "\$watchdog_deploy_rc" -eq 137 ]; then
        watchdog_deploy_problem="deploy-run -- no exit after \${WATCHDOG_DEPLOY_DEADLINE_S}s; killed"
        echo "rmd-relaunch: \$watchdog_deploy_problem" >&2
        printf '%s watchdog-step-timeout step=deploy-run deadline_s=%s\\n' \
          "\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\$WATCHDOG_DEPLOY_DEADLINE_S" >> "\$REVIVAL_LOG" 2>/dev/null || true
        host_alert_raise deploy-run-problem "\$watchdog_deploy_problem"
      else
        echo "rmd-relaunch: deploy-run reported a problem; the daemon is untouched and the next tick re-asks." >&2
        host_alert_raise deploy-run-problem "rmd deploy-run --image-drift-only exited non-zero: \$(host_alert_last_line "\$watchdog_deploy_out")"
      fi
    fi
  else
    echo "rmd-relaunch: ${CONTAINER_NAME} already running -- nothing to do."
  fi
  exit 0
fi

rm -f "\$WATCHDOG_SNAPSHOT" 2>/dev/null || true

# REFUSE AGAINST AN UNMOUNTED STATE ROOT -- the 2026-09-05 fleet-wipe failure mode.
if ! findmnt -no TARGET /mnt/rmd >/dev/null 2>&1; then
  echo "rmd-relaunch: FATAL -- /mnt/rmd is not mounted. Refusing to start against the bare OS disk." >&2
  exit 1
fi
if [ ! -s "\$STATE_DIR/state/ledger.ndjson" ]; then
  echo "rmd-relaunch: FATAL -- \$STATE_DIR/state/ledger.ndjson missing or empty; wrong volume?" >&2
  exit 1
fi

# W1-T18512: a daemon that already died on the old digest is replaced, not revived without its registry.
if [ "\$BOOT" -eq 0 ] && recycle_on_registry_edit '${CONTAINER_NAME}'; then exit 0; fi

# W1-T5688 — HOLD, DON'T SPEND A BOOT ON AN UNCHANGED INPUT. Before the revival record, so a held
# tick writes no revive line and the count below only sees boots that actually happened.
read_progress_verdict
note_progress_verdict
if hold_revive_on_verdict; then exit 0; fi

# A watchdog revival creates the same build container as recycle-container.sh. Without its
# resource-policy arguments, exhausting Docker's restart budget silently loses every cgroup
# limit. Prefer current policy; keep an installed copy for a cold/missing checkout, like scratch.
RESOURCE_POLICY_LIB="\$CHECKOUT/deploy/resource-policy.sh"
[ -r "\$RESOURCE_POLICY_LIB" ] || RESOURCE_POLICY_LIB="${BIN_DIR}/rmd-resource-policy"
if [ ! -r "\$RESOURCE_POLICY_LIB" ]; then
  echo "rmd-relaunch: FATAL -- resource policy unreadable at \$RESOURCE_POLICY_LIB; refusing an ungoverned revival." >&2
  exit 1
fi
. "\$RESOURCE_POLICY_LIB"
# W1-T11130: the installed registry names each peer's root for this one policy call only; a prefix
# assignment on a function call lasts for that call, so nothing later inherits it.
RMD_RESOURCE_POLICY_REGISTRY="\$INSTANCE_REGISTRY" resource_policy_build_args '${CONTAINER_NAME}'
echo "rmd-relaunch: resource policy from \$RESOURCE_POLICY_LIB -- \$RESOURCE_POLICY_NOTE"

# W1-T9627 -- THE DEAD CONTAINER'S LAST WORDS ARE KEPT BEFORE \`docker rm -f\` DELETES THEM. On
# 2026-10-15 every revive removed a container that had died in deploy/entrypoint.sh about a second
# in, so the only copy of "cannot check out main" went with it, 25 times. Its bounded log tail
# goes to a per-revive file under state/diagnostics/, which the revive line below names (log=).
# Never fatal: a failed capture names log=none and the revive goes ahead. The newest
# REVIVE_LOG_KEEP files are kept (bound kind: physical -- each is at most 200 lines).
REVIVE_LOG_KEEP=200
REVIVE_LOG_FILE=none
if docker inspect ${CONTAINER_NAME} >/dev/null 2>&1; then
  REVIVE_LOG_FILE="\$STATE_DIR/state/diagnostics/revive-\$(date -u +%Y%m%dT%H%M%SZ)-${CONTAINER_NAME}.log"
  mkdir -p "\$STATE_DIR/state/diagnostics" 2>/dev/null || true
  REVIVE_LOG_TMO=(); command -v timeout >/dev/null 2>&1 && REVIVE_LOG_TMO=(timeout 30)
  { printf '# docker logs --tail 200 %s, kept before the revive removed it\n' '${CONTAINER_NAME}'
    \${REVIVE_LOG_TMO[@]+"\${REVIVE_LOG_TMO[@]}"} docker logs --tail 200 ${CONTAINER_NAME} 2>&1 || true
  } > "\$REVIVE_LOG_FILE" 2>/dev/null || true
  [ -s "\$REVIVE_LOG_FILE" ] || REVIVE_LOG_FILE=none
  ls -1t "\$STATE_DIR/state/diagnostics"/revive-*-${CONTAINER_NAME}.log 2>/dev/null | tail -n +\$((REVIVE_LOG_KEEP + 1)) |
    while IFS= read -r old_revive_log; do rm -f "\$old_revive_log"; done
fi

# A REVIVAL MUST LEAVE A TRACE. Recreating the container RESETS docker's RestartCount, so without
# this record a crash loop is invisible: every beat is fresh and every daemon is young.
printf '%s revive boot=%s prev_status=%s prev_exit=%s prev_restarts=%s log=%s\n' \\
  "\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\$BOOT" \\
  "\$(docker inspect ${CONTAINER_NAME} --format '{{.State.Status}}' 2>/dev/null || echo none)" \\
  "\$(docker inspect ${CONTAINER_NAME} --format '{{.State.ExitCode}}' 2>/dev/null || echo none)" \\
  "\$(docker inspect ${CONTAINER_NAME} --format '{{.RestartCount}}' 2>/dev/null || echo none)" \\
  "\$REVIVE_LOG_FILE" \\
  >> "\$REVIVAL_LOG" 2>/dev/null || true

# THE COUNT IS TAKEN AFTER the STOP refusal, the idempotence check and the mount checks, so none of
# their precedence changes. It writes a marker and a log line; the revive below happens regardless.
CRASH_LOOP_SIG="\$(crash_loop_signature "\$REVIVAL_LOG")"
CRASH_LOOP_N="\${CRASH_LOOP_SIG%% *}"
if [ -n "\$CRASH_LOOP_SIG" ] && [ "\$CRASH_LOOP_N" -ge "\$CRASH_LOOP_RUN" ] 2>/dev/null; then
  CRASH_LOOP_EXIT="\${CRASH_LOOP_SIG##* }"
  echo "rmd-relaunch: CRASH LOOP -- \$CRASH_LOOP_N consecutive revivals from exit \$CRASH_LOOP_EXIT. Reviving anyway; this needs a human." >&2
  printf '%s crash-loop count=%s exit=%s\n' "\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\$CRASH_LOOP_N" "\$CRASH_LOOP_EXIT" \\
    >> "\$REVIVAL_LOG" 2>/dev/null || true
  printf '%s %s consecutive revivals from exit %s\n' "\$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\$CRASH_LOOP_N" "\$CRASH_LOOP_EXIT" \\
    > "\$STATE_DIR/state/DAEMON_CRASH_LOOP" 2>/dev/null || true
  host_alert_raise crash-loop "\$(head -n 1 "\$STATE_DIR/state/DAEMON_CRASH_LOOP" 2>/dev/null || true)"
elif [ -e "\$STATE_DIR/state/DAEMON_CRASH_LOOP" ]; then
  rm -f "\$STATE_DIR/state/DAEMON_CRASH_LOOP" 2>/dev/null || true
  host_alert_clear crash-loop
fi

$(render_cash_boot_secrets)

APP_PRIVATE_KEY_ARGS=()
$(render_app_private_key_mount)

docker rm -f ${CONTAINER_NAME} >/dev/null 2>&1 || true

# W1-T6110 -- THE CHECKOUT'S PLAN FIRST. The installed copy changes only at --install, so a bind
# merged since then reached the deploy tick's drift reading (which reads the checkout) but not this
# relaunch; the copy stays as the fallback for a host whose checkout is missing.
SCRATCH_ARGS=()
SCRATCH_LIB="\$CHECKOUT/deploy/scratch-mounts.sh"
[ -r "\$SCRATCH_LIB" ] || SCRATCH_LIB=${BIN_DIR}/rmd-scratch-mounts
if [ -r "\$SCRATCH_LIB" ]; then
  . "\$SCRATCH_LIB"
  echo "rmd-relaunch: scratch plan from \$SCRATCH_LIB"
  if scratch_plan "\$STATE_DIR" ${CONTAINER_NAME} && scratch_prepare; then scratch_fresh_tmp; fi
  echo "rmd-relaunch: scratch mounts \$SCRATCH_NOTE"
fi

# W1-T9071: the Codex sessions bind, once this state dir's stopped-window copy made it ready.
CODEX_SESSIONS_ARGS=()
CODEX_SESSIONS_LIB="\$CHECKOUT/deploy/codex-sessions-mount.sh"
if [ -r "\$CODEX_SESSIONS_LIB" ]; then
  . "\$CODEX_SESSIONS_LIB"
  codex_sessions_plan "\$STATE_DIR" || true
  echo "rmd-relaunch: codex sessions \$CODEX_SESSIONS_NOTE"
fi

CREDENTIAL_ARGS=()
$(render_credential_mount)

# W1-T9500: the instance this launcher was installed for, named to its container (empty legacy).
$(render_instance_name_env)

# --restart=on-failure:5 IS DELIBERATE: exit 0 is a STOP and must not be undone. Reboot survival is
# rmd-fleet.service; the exit watcher revives past the budget, with the watchdog timer as backstop.
# NODE_OPTIONS: without it V8 caps at ~2GB and the retro rung aborts at ~2046 MB on a 7.9GB host.
# Its memory flags and GLIBC_TUNABLES (in the build args) are operator ruling 2026-10-19.
$(render_registry_shadow_boundary)docker run -d --name ${CONTAINER_NAME} \\
  --restart=on-failure:5 \\
  "\${RESOURCE_POLICY_BUILD_ARGS[@]}" \\
  --cap-drop ALL \\
  --security-opt seccomp=unconfined \\
  --security-opt apparmor=unconfined \\
  --security-opt systempaths=unconfined \\
  --user 1000:1000 \\
  -e GH_APP_ID=${GH_APP_ID_V} \\
  -e GH_APP_INSTALLATION_ID=${GH_APP_INST_V} \\
  -e GH_APP_PRIVATE_KEY_PATH=${GH_APP_KEY_SHELL} \\
  -e "NODE_OPTIONS=${DAEMON_NODE_OPTIONS}" \\
  -e RMD_RESTART_THROTTLE_S=120 \\
  -e RMD_FRESHNESS_RESTART_MAX=100 \\
  -e RMD_OPENWEIGHT_API_KEY \\
  -e RMD_CASH_EASTUS_API_KEY \\
  -e RMD_FOUNDRY_CLAUDE_API_KEY \\
  -e RMD_FOUNDRY_CLAUDE_ENDPOINT \\
  -v ${CODEX_DIR}:/home/node/.codex \\
  "\${CODEX_SESSIONS_ARGS[@]+"\${CODEX_SESSIONS_ARGS[@]}"}" \\
  -v ${CONTAINER_CONFIG_DIR}:/home/node/.config/remudero \\
  -v "\$STATE_DIR":/home/node/Remudero \\
  -v ${CLAUDE_DIR}:/home/node/.claude \\
  "\${APP_PRIVATE_KEY_ARGS[@]+"\${APP_PRIVATE_KEY_ARGS[@]}"}" \\
  "\${CREDENTIAL_ARGS[@]+"\${CREDENTIAL_ARGS[@]}"}" \\
  "\${SCRATCH_ARGS[@]+"\${SCRATCH_ARGS[@]}"}" \\
  "\${INSTANCE_ENV_ARGS[@]+"\${INSTANCE_ENV_ARGS[@]}"}" \\
  "\$IMAGE" \\
  ./bin/rmd daemon --repo ${DAEMON_REPO} --allow-self-target

echo "rmd-relaunch: started ${CONTAINER_NAME} (boot=\$BOOT)"
EOF
}

render_fleet_service() {
  cat <<EOF
[Unit]
Description=Remudero fleet daemon launcher (canonical invocation)
Documentation=https://github.com/craigoley/remudero
Requires=docker.service
After=docker.service network-online.target
# The daemon runs --restart=on-failure:5 so a DELIBERATE stop (exit 0) is not undone by docker.
# That also means docker will not bring it back after a clean reboot, so reboot survival is this
# unit's job. serve and cloudflared are unless-stopped and revive on their own.
RequiresMountsFor=/mnt/rmd /var/lib/containerd ${STATE_DIR}

[Service]
Type=oneshot
RemainAfterExit=yes
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=${LAUNCHER} --boot
Restart=on-failure
RestartSec=30s

[Install]
WantedBy=multi-user.target
EOF
}

render_watchdog_service() {
  cat <<EOF
[Unit]
Description=Remudero fleet watchdog (revive a daemon docker has given up on)
# --restart=on-failure:5 caps the COUNT, not the rate: once five failures are spent docker NEVER
# tries again. On 2026-09-05 six heap aborts exhausted it and the fleet sat dead for three hours.
# The script is idempotent and refuses on state/STOP, so this cannot resurrect a deliberate stop.
RequiresMountsFor=/mnt/rmd /var/lib/containerd ${STATE_DIR}
After=docker.service

[Service]
Type=oneshot
TimeoutStartSec=75min
KillMode=control-group
SendSIGKILL=yes
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=${LAUNCHER}
EOF
}

render_watchdog_timer() {
  cat <<EOF
[Unit]
Description=Revive the Remudero daemon if docker has given up on it

[Timer]
OnBootSec=5min
OnUnitActiveSec=5min
AccuracySec=30s
Unit=${WATCHDOG_SERVICE_NAME}

[Install]
WantedBy=timers.target
EOF
}

render_exit_watch_service() {
  cat <<EOF
[Unit]
Description=Revive the Remudero daemon when docker exhausts its restarts
Wants=docker.service
After=docker.service
RequiresMountsFor=/mnt/rmd /var/lib/containerd ${STATE_DIR}

[Service]
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=${LAUNCHER} --watch-exits
Restart=always
RestartSec=5s

[Install]
WantedBy=multi-user.target
EOF
}

render_acr_login_bin() { cat "${SCRIPT_DIR}/acr-login.sh"; }

render_acr_login_service() {
  local registry="${REGISTRY:-${IMAGE%%/*}}"
  registry="${registry%.azurecr.io}"
  cat <<EOF
[Unit]
Description=Refresh the host's Azure Container Registry login
After=docker.service network-online.target
RequiresMountsFor=${STATE_DIR}

[Service]
Type=oneshot
User=${SERVICE_USER}
Group=${SERVICE_USER}
Environment=RMD_ROOT=${STATE_DIR}
Environment=REGISTRY=${registry}
ExecStart=${BIN_DIR}/acr-login.sh --refresh
TimeoutStartSec=5min
EOF
}

render_acr_login_timer() {
  cat <<'EOF'
[Unit]
Description=Refresh the registry login before its token expires

[Timer]
OnBootSec=2min
OnUnitActiveSec=1h
AccuracySec=1min
Unit=rmd-acr-login.service

[Install]
WantedBy=timers.target
EOF
}

render_reaper_bin() {
  cat <<'EOF'
#!/bin/bash
# Reap ad-hoc rmd-* containers that outlived any legitimate run.
# GENERATED by deploy/install-host-units.sh — edit that, not this.
#
# WHY: 2026-09-04 a hand-run `docker run --name rmd-preflight-...` (no --rm) finished its suite and
# then spawned 158 nested self-hosting daemons over 7 hours, holding ~90% of a core on a 4-CPU box.
# Load hit 9.5, sshd could not complete a handshake, and the forced reboot that followed exposed a
# second defect that wiped the fleet.
#
# SCOPE IS DELIBERATELY NARROW. Only names beginning `rmd-` are candidates: the ad-hoc/preflight
# namespace. The long-lived fleet (remudero-daemon, remudero-serve, cloudflared) can never match,
# so this cannot take the fleet down.
#
# THE AGE GATE IS SIZED FROM A MEASUREMENT. A real `preflight --ci-parity` on the fleet host
# measured 24m48s (4386 tests, 0 failures). 4h is ~10x that, so a healthy run is never at risk;
# the leaked one had run 10h.
set -u
THRESHOLD_S=$((4*60*60))
now=$(date +%s)
for name in $(docker ps --format "{{.Names}}" | grep "^rmd-" || true); do
  started=$(docker inspect "$name" --format "{{.State.StartedAt}}" 2>/dev/null) || continue
  s=$(date -d "$started" +%s 2>/dev/null) || continue
  age=$(( now - s ))
  if [ "$age" -gt "$THRESHOLD_S" ]; then
    logger -t rmd-reap "removing stray container $name (age ${age}s > ${THRESHOLD_S}s)"
    docker rm -f "$name" >/dev/null 2>&1 && logger -t rmd-reap "removed $name"
  fi
done
EOF
}

render_reaper_service() {
  cat <<EOF
[Unit]
Description=Reap ad-hoc rmd-* containers that outlived any legitimate run
# W1-T2953: both lines are live on Azure and neither was rendered. Without `After=docker.service`
# the sweep can run before the socket exists and reap nothing while reporting success; without the
# mount requirement it can run against an unmounted /mnt/rmd — the 2026-09-05 fleet-wipe surface.
After=docker.service
RequiresMountsFor=/mnt/rmd

[Service]
Type=oneshot
ExecStart=${BIN_DIR}/rmd-reap-stray-containers
EOF
}

render_reaper_timer() {
  cat <<'EOF'
[Unit]
Description=Hourly sweep for stray rmd-* containers

[Timer]
OnBootSec=10min
OnUnitActiveSec=1h
# W1-T2953: live on Azure, absent from the renderer. Without it a sweep missed while the host was
# down is simply skipped — and a host that was down is exactly the one most likely to have leaked
# a container. A leaked ad-hoc container once spawned 158 nested daemons and held ~90% of a core.
# No `Unit=`: a .timer defaults to the same-basename .service, which is what the live unit relies
# on. Rendering it explicitly would be equivalent in effect and would read as DRIFT against the
# installed host, which is the one thing check mode must not do.
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

# W1-T2953 — CHECK COMPARES DIRECTIVES, INSTALL WRITES EVERYTHING. A byte-for-byte compare read six
# of seven artifacts DRIFTED against Azure on 2026-09-06, mostly comment wording, and `--install`
# looked like the remedy while it would have DELETED four real guards. A unit's semantics ARE its
# directives, so check compares effective directive lines EXACTLY (every guard deletion is still
# caught) and ignores prose; install still writes the full text, comments included.
effective_directives() {
  printf '%s\n' "$1" | sed -e 's/[[:space:]]*$//' -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d'
}

stronger_guards() { # $1 = installed text, $2 = render; report guards the render would remove
  local installed_heap rendered_heap
  awk '
    /^[[:space:]]*\[/ { section=$0; gsub(/^[[:space:]]+|[[:space:]]+$/, "", section) }
    /^[[:space:]]*(After|Requires|RequiresMountsFor|Persistent)[[:space:]]*=/ {
      line=$0; sub(/^[[:space:]]*/, "", line); key=line; sub(/[[:space:]]*=.*/, "", key)
      sub(/^[^=]*=[[:space:]]*/, "", line)
      id=section ":" key
      if (NR == FNR) {
        if (line == "" || key == "Persistent") desired[id]=line; else desired[id]=desired[id] " " line
        next
      }
      if (line == "" || key == "Persistent") { actual[id]=line; next }
      actual[id]=actual[id] " " line
    }
    END {
      for (id in actual) {
        n=split(actual[id], words, /[[:space:]]+/)
        for (j=1; j<=n; j++) {
          word=words[j]; if (word == "") continue
          if (id == "[Timer]:Persistent") {
            if (word !~ /^(true|yes|1|on)$/) continue
            if ((" " desired[id] " ") ~ / (true|yes|1|on)( |$)/) continue
          } else if (index(" " desired[id] " ", " " word " ")) continue
          print id "=" word
        }
      }
    }
  ' <(printf '%s\n' "$2") <(printf '%s\n' "$1")
  installed_heap="$(effective_directives "$1" | grep -oE -- '--max-old-space-size=[0-9]+' | cut -d= -f2 | sort -nr | head -1)" || installed_heap=""
  rendered_heap="$(effective_directives "$2" | grep -oE -- '--max-old-space-size=[0-9]+' | cut -d= -f2 | sort -nr | head -1)" || rendered_heap=""
  if [ -n "$installed_heap" ] && { [ -z "$rendered_heap" ] || [ "$installed_heap" -gt "$rendered_heap" ]; }; then
    echo "heap ceiling ${installed_heap} MiB (render ${rendered_heap:-absent})"
  fi
}

render_session_reaper_bin() { cat "${SCRIPT_DIR}/rmd-session-reaper.sh"; }

# The hourly session and process reaper (deploy/rmd-session-reaper.sh) runs as root. Its log sits
# beside the janitor's host-cleanup.log; StateDirectory holds its CPU observations.
render_session_reaper_service() {
  cat <<EOF
[Unit]
Description=Finalise orphan logind sessions and stop processes leaked from closed sessions

[Service]
Type=oneshot
ExecStart=${BIN_DIR}/rmd-session-reaper
StateDirectory=rmd-session-reaper
StandardOutput=append:/home/${SERVICE_USER}/session-reaper.log
StandardError=append:/home/${SERVICE_USER}/session-reaper.log
Nice=10
IOSchedulingClass=idle
EOF
}

render_session_reaper_timer() {
  cat <<'EOF'
[Unit]
Description=Hourly session and process reaper

[Timer]
OnBootSec=15min
OnUnitActiveSec=1h

[Install]
WantedBy=timers.target
EOF
}

render_scratch_lib() { cat "${SCRIPT_DIR}/scratch-mounts.sh"; }
render_resource_policy_lib() { cat "${SCRIPT_DIR}/resource-policy.sh"; }

# path : renderer : mode
UNITS="
${LAUNCHER}:render_launcher:0755
${BIN_DIR}/rmd-scratch-mounts:render_scratch_lib:0755
${BIN_DIR}/rmd-resource-policy:render_resource_policy_lib:0755
${UNIT_DIR}/${SERVICE_UNIT_NAME}:render_fleet_service:0644
${UNIT_DIR}/${WATCHDOG_SERVICE_NAME}:render_watchdog_service:0644
${UNIT_DIR}/${WATCHDOG_TIMER_NAME}:render_watchdog_timer:0644
${UNIT_DIR}/${EXIT_WATCH_SERVICE_NAME}:render_exit_watch_service:0644
"
if [ -z "$INSTANCE_NAME" ] || [ "$INSTANCE_NAME" = "core" ]; then
  UNITS="${UNITS}
${BIN_DIR}/acr-login.sh:render_acr_login_bin:0755
${UNIT_DIR}/rmd-acr-login.service:render_acr_login_service:0644
${UNIT_DIR}/rmd-acr-login.timer:render_acr_login_timer:0644
${BIN_DIR}/rmd-reap-stray-containers:render_reaper_bin:0755
${UNIT_DIR}/rmd-reap-stray.service:render_reaper_service:0644
${UNIT_DIR}/rmd-reap-stray.timer:render_reaper_timer:0644
${BIN_DIR}/rmd-session-reaper:render_session_reaper_bin:0755
${UNIT_DIR}/rmd-session-reaper.service:render_session_reaper_service:0644
${UNIT_DIR}/rmd-session-reaper.timer:render_session_reaper_timer:0644
"
fi

commission_host_units() {
  local row path rest fn mode want installed guards tmp findings=0
  for row in $UNITS; do
    [ -n "$row" ] || continue
    path="${row%%:*}"; rest="${row#*:}"; fn="${rest%%:*}"; mode="${rest##*:}"
    want="$("$fn")"
    if [ ! -e "$path" ] && [ ! -L "$path" ]; then
      if [ "$MODE" = verify ]; then
        echo "install-host-units: MISSING $path"
        findings=$(( findings + 1 ))
      else
        mkdir -p "$(dirname "$path")"
        tmp="$(mktemp "${path}.commission.XXXXXX")"
        # Exclusive publication also refuses a file created since the absence check.
        if printf '%s\n' "$want" > "$tmp" && chmod "$mode" "$tmp" && ln -T "$tmp" "$path"; then
          echo "install-host-units: INSTALLED $path (added)"
        else
          echo "install-host-units: REFUSED $path (write failed or path appeared during commissioning)" >&2
          findings=$(( findings + 1 ))
        fi
        rm -f "$tmp"
      fi
    elif [ ! -f "$path" ] || [ ! -r "$path" ] || ! installed="$(cat "$path")"; then
      echo "install-host-units: DIFFERS-FROM-RENDER $path (unreadable or not a regular file; refusing overwrite)"
      findings=$(( findings + 1 ))
    elif [ "$(effective_directives "$installed")" = "$(effective_directives "$want")" ]; then
      echo "install-host-units: INSTALLED $path"
    else
      echo "install-host-units: DIFFERS-FROM-RENDER $path (refusing overwrite)"
      guards="$(stronger_guards "$installed" "$want")"
      if [ -n "$guards" ]; then
        printf 'install-host-units: STRONGER %s: %s\n' "$path" "$guards"
      fi
      findings=$(( findings + 1 ))
    fi
  done
  echo 'install-host-units: MOUNTED-SOURCE restart = daemon freshness exit / checkout fast-forward; no image change.'
  echo 'install-host-units: BAKED-IMAGE recycle = deploy-run through recycle-container.sh, only for VERIFIED baked-path drift: origin/main fetched, baked sha known and differing, baked paths actually changed; publication, drain, health, rollback and restart-rate guards still apply.'
  echo 'install-host-units: BAKED-IMAGE unverified: no action — this unit inventory neither fetches origin/main nor measures a running image; use the watchdog deploy-run decision for live drift proof.'
  [ "$findings" -eq 0 ]
}

# Commissioning never enters package, cron, registry-shadow, bootstrap or systemd convergence.
if [ "$MODE" = verify ] || [ "$MODE" = install-missing ]; then
  commission_host_units
  exit $?
fi

if [ "$MODE" = install ]; then
  for row in $UNITS; do
    [ -n "$row" ] || continue
    path="${row%%:*}"; rest="${row#*:}"; fn="${rest%%:*}"
    [ -f "$path" ] && [ -r "$path" ] || continue
    guards="$(stronger_guards "$(cat "$path")" "$("$fn")")"
    if [ -n "$guards" ]; then
      printf 'install-host-units: STRONGER %s: %s; REFUSING overwrite.\n' "$path" "$guards" >&2
      exit 2
    fi
  done
fi

host_apt() {
  if [ -n "${RMD_HOST_APT_CMD:-}" ]; then "${RMD_HOST_APT_CMD}" "$@"
  else "$@"; fi
}

# W1-T13720: hold nodejs at the pin so unattended-upgrades never moves the host's Node ahead of
# .nvmrc (a NodeSource release lands before Dependabot bumps the pin); only this converge moves it.
host_node_hold() {
  if host_apt apt-mark showhold 2>/dev/null | grep -qx nodejs; then return 0; fi
  if host_apt apt-mark hold nodejs >/dev/null; then
    echo "host-node: nodejs held at the pin"
  else
    echo "host-node: apt-mark hold nodejs failed; unattended-upgrades may move it, retried next converge"
  fi
}

converge_host_node() {
  local pin actual node_path major source source_text desired versions package after
  source="${RMD_NODESOURCE_PATH:-/etc/apt/sources.list.d/nodesource.sources}"
  node_path="$(command -v node || true)"
  actual="$(node --version 2>/dev/null || true)"
  actual="${actual#v}"
  actual="${actual:-unavailable}"
  if ! pin="$(cat "${SCRIPT_DIR%/deploy}/.nvmrc" 2>/dev/null)"; then
    echo "host-node: cannot read checkout .nvmrc; staying on ${actual}, retried next converge"
    return 0
  fi
  pin="${pin#v}"
  if ! printf '%s\n' "$pin" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
    echo "host-node: invalid .nvmrc pin '${pin}'; staying on ${actual}, retried next converge"
    return 0
  fi
  major="${pin%%.*}"
  if [ "$MODE" = check ]; then
    if [ "$actual" != "$pin" ]; then
      echo "install-host-units: DRIFTED host-node ${actual} != ${pin}"
      drift=$(( drift + 1 ))
    else
      echo "install-host-units: ok      host-node ${actual}"
    fi
    return 0
  fi
  if [ ! -f "$source" ] || [ "$node_path" != "${RMD_HOST_NODE_PATH:-/usr/bin/node}" ]; then
    echo "host-node: unmanaged node=${node_path:-missing} version=${actual} source=${source}; unchanged"
    return 0
  fi
  if ! source_text="$(cat "$source")"; then
    echo "host-node: cannot read ${source}; staying on ${actual}, retried next converge"
    return 0
  fi
  if ! printf '%s\n' "$source_text" | grep -Eq '^URIs:.*https?://deb\.nodesource\.com/node_[0-9]+\.x([/[:space:]]|$)'; then
    echo "host-node: unmanaged source=${source} node=${node_path} version=${actual}; unchanged"
    return 0
  fi
  if ! desired="$(printf '%s\n' "$source_text" | sed "/^URIs:/s|\(https\{0,1\}://deb\.nodesource\.com/node_\)[0-9][0-9]*\.x|\1${major}.x|g")"; then
    echo "host-node: cannot render ${source}; staying on ${actual}, retried next converge"
    return 0
  fi
  if [ "$desired" != "$source_text" ]; then
    if ! printf '%s\n' "$desired" > "$source"; then
      echo "host-node: cannot write ${source}; staying on ${actual}, retried next converge"
      return 0
    fi
    echo "host-node: source now node_${major}.x"
  elif [ "$actual" = "$pin" ]; then
    echo "host-node: in step ${actual}"
    host_node_hold
    return 0
  fi
  if ! host_apt apt-get update; then
    echo "host-node: apt-get update failed; staying on ${actual}, retried next converge"
    return 0
  fi
  if [ "$actual" = "$pin" ]; then return 0; fi
  package="${pin}-1nodesource1"
  if ! versions="$(host_apt apt-cache madison nodejs)"; then
    echo "host-node: apt-cache madison failed; staying on ${actual}, retried next converge"
    return 0
  fi
  if ! printf '%s\n' "$versions" | awk -F '|' -v want="$package" '
    { version=$2; gsub(/^[[:space:]]+|[[:space:]]+$/, "", version); if (version == want) found=1 }
    END { exit !found }
  '; then
    echo "host-node: ${pin} not yet in node_${major}.x; staying on ${actual}, retried next converge"
    return 0
  fi
  # W1-T13720: the converge OWNS this package. --allow-change-held-packages moves a hold (a hand-set
  # one refused every install from 2026-11-18 14:20Z), and --allow-downgrades returns a host that
  # unattended-upgrades moved past the pin; host_node_hold then re-holds it at the pin.
  if ! host_apt apt-get install -y --allow-downgrades --allow-change-held-packages "nodejs=${package}"; then
    echo "host-node: apt-get install failed for ${package}; staying on ${actual}, retried next converge"
    return 0
  fi
  after="$(node --version 2>/dev/null || true)"
  after="${after#v}"
  if [ "$after" = "$pin" ]; then
    echo "host-node: installed ${pin} (${package})"
    host_node_hold
  else
    echo "host-node: install returned success but node is still ${after:-unavailable} != ${pin}; retried next converge"
  fi
}

# W1-T10501 — RELOAD ONLY WHEN SYSTEMD HAS SOMETHING NEW TO READ. Every --install used to rewrite
# every row and run daemon-reload plus one implicitly-reloading `enable` per unit: 33 PID 1 reloads
# in four days from three converges whose drift was only the launcher or a /usr/local/bin library,
# which systemd never reads. One reload under memory pressure took 208 s and cost logind its bus
# subscription. A file under UNIT_DIR counts as a unit change when it is created, unreadable, or its
# effective directives differ; a comment-only rewrite does not.
UNIT_CHANGED=0
unit_file_changes() { # $1 = installed path, $2 = rendered text
  local installed
  case "$1" in "${UNIT_DIR}"/*) ;; *) return 1 ;; esac
  installed="$(cat "$1" 2>/dev/null)" || return 0 # missing or unreadable: reload rather than guess
  [ "$(effective_directives "$2")" != "$(effective_directives "$installed")" ]
}

as_service_user() {
  if [ "$(id -un)" = "$SERVICE_USER" ]; then "$@"
  else sudo -n -u "$SERVICE_USER" -H -- "$@"; fi
}

# The launcher mounts these even without engine bootstrap. Leave shared sources untouched.
provision_instance_mount_sources() {
  local path
  for path in "$CLAUDE_DIR" "$CODEX_DIR" "$CONTAINER_CONFIG_DIR"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      echo "install-host-units: ok      $path"
    elif ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
      # No such account here, so nothing can own the source: --install leaves it absent, as before
      # this step, and --check counts no drift an install could never close.
      echo "install-host-units: absent  $path (service user $SERVICE_USER does not exist on this host)" >&2
    elif [ "$MODE" = check ]; then
      echo "install-host-units: MISSING $path"
      drift=$(( drift + 1 ))
    else
      if [ "$(id -u)" = 0 ]; then
        install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$path"
      else
        as_service_user mkdir -m 0700 "$path"
      fi
      echo "install-host-units: created $path"
    fi
  done
}

# W1-T14582: what a NEW instance needs before one launcher run can boot it. Only an ABSENT state
# directory or engine checkout is created; an existing one is never replaced, reset or re-primed.
provision_instance_engine() {
  local state="${STATE_DIR}/state" engine="${STATE_DIR}/daemon-install" url path
  if [ "$MODE" = check ]; then
    for path in "$state" "$engine"; do
      if [ -e "$path" ]; then echo "install-host-units: ok      $path"
      else echo "install-host-units: MISSING $path"; drift=$(( drift + 1 )); fi
    done
    return 0
  fi
  if [ ! -d "$STATE_DIR" ]; then
    if [ "$(id -u)" = 0 ]; then install -d -o "$SERVICE_USER" -g "$SERVICE_USER" "$STATE_DIR"
    else as_service_user mkdir -p "$STATE_DIR"; fi
  fi
  if [ ! -e "$state" ]; then
    as_service_user mkdir "$state"
    # One JSON row: the launcher refuses an empty ledger volume, and the nightly state backup refuses
    # a ledger line that is not JSON (ledger.ts assertStagedLedgerParses), so a blank line is no seed.
    as_service_user sh -c 'printf "%s\n" "$2" > "$1"' sh "${state}/ledger.ndjson" \
      "$(printf '{"ts":"%s","run_id":"INSTALL-HOST-UNITS","task_id":"HOST","step":"host.instance_provisioned","lane":"host","instance":"%s"}' \
        "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$INSTANCE_NAME")"
    echo "install-host-units: created $state (ledger seeded with one provisioning row)"
  fi
  if [ -e "$engine" ] || [ -L "$engine" ]; then
    echo "install-host-units: ok      $engine (existing; left as it is)"
    return 0
  fi
  if ! url="$(git -c safe.directory='*' -C "${SCRIPT_DIR}/.." remote get-url origin)"; then
    echo "install-host-units: FATAL -- ${SCRIPT_DIR%/deploy} has no origin remote to clone ${engine} from." >&2
    exit 2
  fi
  # A half-made checkout would read as existing on the next run, so this run removes its own.
  trap 'rm -rf "$engine"; exit 130' INT TERM
  if ! as_service_user git clone --quiet --branch main "$url" "$engine"; then
    echo "install-host-units: FATAL -- could not clone origin/main into ${engine}." >&2
    exit 2
  fi
  if ! as_service_user node "${engine}/scripts/dependency-seeds.mjs" prime "$engine" --proof; then
    rm -rf "$engine"
    echo "install-host-units: FATAL -- the proof install failed; removed the unprimed ${engine}, re-run --install." >&2
    exit 2
  fi
  trap - INT TERM
  echo "install-host-units: created $engine (origin/main, primed)"
}

drift=0
# Resolve registry/default mount sources before capture can write private bytes, not only before observation.
if [ -n "$registry_shadow_session" ]; then
  registry_shadow_forward=(--selected-registry-shadow "$registry_shadow_session")
  registry_shadow_lib="${SCRIPT_DIR}/registry-shadow.sh"
  if [ -r "$registry_shadow_lib" ] && . "$registry_shadow_lib" 2>/dev/null; then
    registry_shadow_mount_root "$STATE_DIR" "$CLAUDE_DIR" "$CODEX_DIR" "$CONTAINER_CONFIG_DIR" \
      "$CREDENTIAL_OWNER_DIR" "$GH_APP_KEY_HOST_V"
    if registry_shadow_codex_mount_root "${SCRIPT_DIR}/codex-sessions-mount.sh" "$STATE_DIR"; then
      registry_shadow_start ${registry_shadow_forward[@]+"${registry_shadow_forward[@]}"}
    fi
    registry_shadow_forward+=(--selected-registry-pin "$registry_shadow_pin")
  else
    registry_shadow_observe() { :; }
    printf '%s\n' 'instance_registry.shell_shadow_unrecorded' >&2 || :
  fi
fi
registry_shadow_observe install "$INSTANCE_NAME" "${github_repo:-}" host "$STATE_DIR|$CONTAINER_NAME"
if [ -n "$INSTANCE_NAME" ]; then provision_instance_mount_sources; fi
converge_host_node
# After the Node converge (the prime runs on it) and before any timer is enabled. Managed only where
# real: the default host layout, or an explicit RMD_ENGINE_BOOTSTRAP=1.
ENGINE_BOOTSTRAP="${RMD_ENGINE_BOOTSTRAP-}"
if [ -z "$ENGINE_BOOTSTRAP" ] && [ "$UNIT_DIR" = "/etc/systemd/system" ]; then ENGINE_BOOTSTRAP=1; fi
if [ -n "$INSTANCE_NAME" ] && [ "$ENGINE_BOOTSTRAP" = 1 ]; then provision_instance_engine; fi
for row in $UNITS; do
  [ -n "$row" ] || continue
  path="${row%%:*}"; rest="${row#*:}"; fn="${rest%%:*}"; mode="${rest##*:}"
  want="$("$fn")"
  if [ "$MODE" = "check" ]; then
    if [ ! -e "$path" ]; then
      echo "install-host-units: MISSING $path"
      drift=$(( drift + 1 ))
    elif [ "$(effective_directives "$want")" != "$(effective_directives "$(cat "$path" 2>/dev/null)")" ]; then
      echo "install-host-units: DRIFTED $path (installed DIRECTIVES differ from what this repo renders)"
      drift=$(( drift + 1 ))
    else
      echo "install-host-units: ok      $path"
    fi
  elif [ -r "$path" ] && printf '%s\n' "$want" | cmp -s - "$path"; then
    echo "install-host-units: ok      $path"
  else
    if unit_file_changes "$path" "$want"; then UNIT_CHANGED=1; fi
    registry_shadow_observe install "$INSTANCE_NAME" "${github_repo:-}" host "$STATE_DIR|$CONTAINER_NAME"
    mkdir -p "$(dirname "$path")"
    tmp="${path}.tmp.$$"
    printf '%s\n' "$want" > "$tmp"
    chmod "$mode" "$tmp"
    mv -f "$tmp" "$path"                       # atomic: never a half-written unit
    echo "install-host-units: wrote   $path"
  fi
done

# Shared by the janitor's cron entry below and the fleet cron rows after it (W1-T10756).
CRONTAB_CMD="${RMD_CRONTAB_CMD-crontab}"
crontab_read() {
  if [ -z "${RMD_CRONTAB_CMD+x}" ] && [ "$(id -u)" = 0 ]; then "$CRONTAB_CMD" -u "$SERVICE_USER" -l 2>/dev/null || true
  else "$CRONTAB_CMD" -l 2>/dev/null || true; fi
}
crontab_write() {
  if [ -z "${RMD_CRONTAB_CMD+x}" ] && [ "$(id -u)" = 0 ]; then "$CRONTAB_CMD" -u "$SERVICE_USER" -
  else "$CRONTAB_CMD" -; fi
}
checkout_git() {
  if [ "$(id -un)" = "$SERVICE_USER" ]; then git -C "$@"
  else sudo -n -u "$SERVICE_USER" git -C "$@"; fi
}

# W1-T4770 — the root-disk janitor and its crontab entry. Not a unit: a script COPIED from this repo
# plus one crontab line, so it sits outside the UNITS table and is compared byte for byte. The cron
# entry is REPLACED, never appended: every line running the script's path is dropped and one written.
# Managed only where real: default host layout (core instance) or an explicit RMD_CLEANUP_PATH, so
# test temp trees never touch a real home or crontab.
CLEANUP_CRON_SCHEDULE='7 */6 * * *'
CLEANUP_SRC="${SCRIPT_DIR}/rmd-host-cleanup.sh"
CLEANUP_PATH="${RMD_CLEANUP_PATH-}"
if [ -z "$CLEANUP_PATH" ] && [ "$UNIT_DIR" = "/etc/systemd/system" ] && { [ -z "$INSTANCE_NAME" ] || [ "$INSTANCE_NAME" = "core" ]; }; then
  CLEANUP_PATH="/home/${SERVICE_USER}/rmd-host-cleanup.sh"
fi
if [ -n "$CLEANUP_PATH" ]; then
  require_abs_path "RMD_CLEANUP_PATH" "$CLEANUP_PATH"
  DEPENDENCY_TOOL_HOME="${RMD_DEPENDENCY_TOOL_HOME-}"
  if [ -z "${RMD_DEPENDENCY_TOOL_HOME+x}" ] && [ "$UNIT_DIR" = "/etc/systemd/system" ] && { [ -z "$INSTANCE_NAME" ] || [ "$INSTANCE_NAME" = "core" ]; }; then
    DEPENDENCY_TOOL_HOME="$(getent passwd "$SERVICE_USER" | cut -d: -f6)"
  fi
  if [ -n "$DEPENDENCY_TOOL_HOME" ]; then
    require_abs_path "RMD_DEPENDENCY_TOOL_HOME" "$DEPENDENCY_TOOL_HOME"
    seed_node="${RMD_HOST_NODE_PATH:-/usr/bin/node}"
    if [ "$MODE" = check ]; then
      tool_versions=$(HOME="$DEPENDENCY_TOOL_HOME" RMD_SEED_NODE="$seed_node" bash "$SCRIPT_DIR/install-dependency-seeds.sh" --check)
      read -r tool_state repo_version installed_version <<< "$tool_versions"
      case "$tool_state" in
        MISSING) echo "install-host-units: MISSING $DEPENDENCY_TOOL_HOME/.local/bin/remudero-dependencies"; drift=$(( drift + 1 )) ;;
        DRIFTED) echo "install-host-units: DRIFTED dependency seed tool (installed $installed_version != repo $repo_version)"; drift=$(( drift + 1 )) ;;
        ok) echo "install-host-units: ok      dependency seed tool $repo_version" ;;
        *) echo "install-host-units: FATAL -- dependency seed tool check returned $tool_versions" >&2; exit 2 ;;
      esac
    else
      # A refused tool install must not stop the units below; the next check still prints DRIFTED or MISSING for it.
      as_service_user env HOME="$DEPENDENCY_TOOL_HOME" RMD_SEED_NODE="$seed_node" bash "$SCRIPT_DIR/install-dependency-seeds.sh" --install \
        || echo "install-host-units: WARN dependency seed tool not installed (see the error above)" >&2
    fi
  fi
  TMP_SWEEP_SRC="${SCRIPT_DIR}/rmd-tmp-sweep.sh"
  TMP_SWEEP_PATH="${RMD_TMP_SWEEP_PATH-$(dirname "$CLEANUP_PATH")/rmd-tmp-sweep.sh}"
  TMP_SWEEP_CRON_PATH="${RMD_TMP_SWEEP_CRON_PATH-}"
  if [ -z "$TMP_SWEEP_CRON_PATH" ] && [ "$UNIT_DIR" = "/etc/systemd/system" ] && { [ -z "$INSTANCE_NAME" ] || [ "$INSTANCE_NAME" = "core" ]; }; then
    TMP_SWEEP_CRON_PATH="/etc/cron.d/rmd-tmp-sweep"
  fi
  require_abs_path "RMD_TMP_SWEEP_PATH" "$TMP_SWEEP_PATH"
  if [ -n "$TMP_SWEEP_CRON_PATH" ]; then
    require_abs_path "RMD_TMP_SWEEP_CRON_PATH" "$TMP_SWEEP_CRON_PATH"
    TMP_SWEEP_CRON_LINE="0 * * * * root RMD_HOST_CLEANUP_SCRIPT=${CLEANUP_PATH} ${TMP_SWEEP_PATH} >> ${RMD_CLEANUP_LOG:-$(dirname "$CLEANUP_PATH")/host-cleanup.log} 2>&1"
    TMP_SWEEP_CRON_CONTENT="$(printf 'SHELL=/bin/bash\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n%s\n' "$TMP_SWEEP_CRON_LINE")"
  fi
  CLEANUP_LOG="${RMD_CLEANUP_LOG:-$(dirname "$CLEANUP_PATH")/host-cleanup.log}"
  # Include the service user's disposable worktree root in the same guarded six-hour janitor.
  # It is separate from /mnt/scratch/worktrees, and omitting it left stale linked trees in rmd-work
  # accumulating indefinitely. Keep the roots overrideable for hosts with a different layout.
  # W1-T12454: the hand lane makes its worktrees under /mnt/scratch/rmd/hand. Its shared reservation
  # checkout wt-reserve sits there too, so it is a live checkout and never swept.
  CLEANUP_WORKTREE_ROOTS="${RMD_CLEANUP_WORKTREE_ROOTS-/mnt/scratch/worktrees:/home/${SERVICE_USER}/rmd-work:/mnt/scratch/rmd/hand}"
  CLEANUP_LIVE_CHECKOUTS="${RMD_CLEANUP_LIVE_CHECKOUTS-/home/${SERVICE_USER}/rmd-mint:/home/${SERVICE_USER}/rmd-op:/mnt/scratch/rmd/hand/wt-reserve}"
  while IFS= read -r live_checkout; do
    [ -n "$live_checkout" ] || continue
    checkout_git "$live_checkout" rev-parse --git-dir >/dev/null 2>&1 || continue
    # A linked worktree takes its hooks and config from its main checkout; setting core.hooksPath
    # here would change that other checkout (W1-T12454: wt-reserve is a worktree of a shared one).
    live_git_dir=$(checkout_git "$live_checkout" rev-parse --absolute-git-dir 2>/dev/null) || continue
    live_common_dir=$(checkout_git "$live_checkout" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || continue
    [ "$live_git_dir" = "$live_common_dir" ] || continue
    if hooks_path=$(checkout_git "$live_checkout" config --path --get core.hooksPath 2>/dev/null); then
      :
    else
      hooks_status=$?
      if [ "$hooks_status" != 1 ]; then
        echo "install-host-units: DRIFTED $live_checkout post-checkout (cannot resolve hooksPath)"
        drift=$(( drift + 1 ))
        continue
      fi
      if [ "$MODE" = install ]; then
        checkout_git "$live_checkout" config core.hooksPath hooks
        hooks_path=hooks
        echo "install-host-units: set     $live_checkout core.hooksPath hooks"
      else
        hooks_path=$(checkout_git "$live_checkout" rev-parse --git-path hooks)
      fi
    fi
    case "$hooks_path" in /*) ;; *) hooks_path="$live_checkout/$hooks_path" ;; esac
    if [ ! -f "$hooks_path/post-checkout" ] || [ ! -x "$hooks_path/post-checkout" ]; then
      echo "install-host-units: MISSING $live_checkout post-checkout"
      drift=$(( drift + 1 ))
    elif ! cmp -s "$SCRIPT_DIR/../hooks/post-checkout" "$hooks_path/post-checkout"; then
      echo "install-host-units: DRIFTED $live_checkout post-checkout (bring this checkout to main)"
      drift=$(( drift + 1 ))
    fi
  done < <(printf '%s\n' "$CLEANUP_LIVE_CHECKOUTS" | tr ':' '\n')
  # W1-T13396: acting on the derived worktrees is a host switch, written only when the installer's own environment
  # holds 1. Without it the line is unchanged and the janitor only reports.
  CLEANUP_DERIVED_ACT=""
  if [ "${RMD_CLEANUP_DERIVED_WORKTREES_ACT-}" = 1 ]; then CLEANUP_DERIVED_ACT=" RMD_CLEANUP_DERIVED_WORKTREES_ACT=1"; fi
  CLEANUP_CRON_LINE="${CLEANUP_CRON_SCHEDULE} RMD_CLEANUP_WORKTREE_ROOTS=${CLEANUP_WORKTREE_ROOTS} RMD_CLEANUP_LIVE_CHECKOUTS=${CLEANUP_LIVE_CHECKOUTS}${CLEANUP_DERIVED_ACT} ${CLEANUP_PATH} >> ${CLEANUP_LOG} 2>&1"
  cron_lines_for_janitor() { printf '%s\n' "$1" | grep -F -- "$CLEANUP_PATH" || true; }
  cron_without_janitor() { printf '%s\n' "$1" | grep -F -v -- "$CLEANUP_PATH" || true; }

  if [ ! -r "$CLEANUP_SRC" ]; then
    echo "install-host-units: FATAL -- ${CLEANUP_SRC} is missing; the janitor cannot be installed." >&2
    exit 2
  fi
  if [ ! -r "$TMP_SWEEP_SRC" ]; then
    echo "install-host-units: FATAL -- ${TMP_SWEEP_SRC} is missing; the temp sweep cannot be installed." >&2
    exit 2
  fi
  current_cron="$(crontab_read)"
  janitor_cron="$(cron_lines_for_janitor "$current_cron")"
  if [ "$MODE" = "check" ]; then
    if ! cmp -s "$SCRIPT_DIR/workspace-retirement-guard.sh" "$(dirname "$CLEANUP_PATH")/workspace-retirement-guard.sh"; then
      echo "install-host-units: DRIFTED workspace retirement guard"; drift=$(( drift + 1 ))
    fi
    if ! cmp -s "$SCRIPT_DIR/dependency-seed-guard.sh" "$(dirname "$CLEANUP_PATH")/dependency-seed-guard.sh"; then
      echo "install-host-units: DRIFTED dependency seed guard"; drift=$(( drift + 1 ))
    fi
    if ! cmp -s "$SCRIPT_DIR/rmd-transcript-enrollment.sh" "$(dirname "$CLEANUP_PATH")/rmd-transcript-enrollment.sh"; then
      echo "install-host-units: DRIFTED transcript enrollment verifier"; drift=$(( drift + 1 ))
    fi
    if [ ! -e "$CLEANUP_PATH" ]; then
      echo "install-host-units: MISSING $CLEANUP_PATH"; drift=$(( drift + 1 ))
    elif ! cmp -s "$CLEANUP_SRC" "$CLEANUP_PATH"; then
      echo "install-host-units: DRIFTED $CLEANUP_PATH (differs from deploy/rmd-host-cleanup.sh)"; drift=$(( drift + 1 ))
    else
      echo "install-host-units: ok      $CLEANUP_PATH"
    fi
    if [ -z "$janitor_cron" ]; then
      echo "install-host-units: MISSING crontab entry for $CLEANUP_PATH"; drift=$(( drift + 1 ))
    elif [ "$janitor_cron" != "$CLEANUP_CRON_LINE" ]; then
      echo "install-host-units: DRIFTED crontab entry for $CLEANUP_PATH (want exactly: $CLEANUP_CRON_LINE)"; drift=$(( drift + 1 ))
    else
      echo "install-host-units: ok      crontab entry for $CLEANUP_PATH"
    fi
    if [ ! -e "$TMP_SWEEP_PATH" ]; then
      echo "install-host-units: MISSING $TMP_SWEEP_PATH"; drift=$(( drift + 1 ))
    elif ! cmp -s "$TMP_SWEEP_SRC" "$TMP_SWEEP_PATH"; then
      echo "install-host-units: DRIFTED $TMP_SWEEP_PATH (differs from deploy/rmd-tmp-sweep.sh)"; drift=$(( drift + 1 ))
    else
      echo "install-host-units: ok      $TMP_SWEEP_PATH"
    fi
    if [ -n "$TMP_SWEEP_CRON_PATH" ]; then
      current_tmp_sweep_cron="$(cat "$TMP_SWEEP_CRON_PATH" 2>/dev/null || true)"
      if [ ! -e "$TMP_SWEEP_CRON_PATH" ]; then
        echo "install-host-units: MISSING $TMP_SWEEP_CRON_PATH"; drift=$(( drift + 1 ))
      elif [ "$current_tmp_sweep_cron" != "$TMP_SWEEP_CRON_CONTENT" ]; then
        echo "install-host-units: DRIFTED $TMP_SWEEP_CRON_PATH (hourly 6-hour guarded temp sweep differs)"; drift=$(( drift + 1 ))
      else
        echo "install-host-units: ok      $TMP_SWEEP_CRON_PATH"
      fi
    fi
  else
    mkdir -p "$(dirname "$CLEANUP_PATH")"
    install -m 0755 "$SCRIPT_DIR/dependency-seed-guard.sh" "$(dirname "$CLEANUP_PATH")/dependency-seed-guard.sh"
    install -m 0755 "$SCRIPT_DIR/workspace-retirement-guard.sh" "$(dirname "$CLEANUP_PATH")/workspace-retirement-guard.sh"
    install -m 0755 "$SCRIPT_DIR/rmd-transcript-enrollment.sh" "$(dirname "$CLEANUP_PATH")/rmd-transcript-enrollment.sh"
    # keep the differing hand-installed host copy once: adoption must not destroy its values
    if [ -e "$CLEANUP_PATH" ] && ! cmp -s "$CLEANUP_SRC" "$CLEANUP_PATH" && [ ! -e "${CLEANUP_PATH}.pre-t4770" ]; then
      cp -p "$CLEANUP_PATH" "${CLEANUP_PATH}.pre-t4770"
      echo "install-host-units: saved   ${CLEANUP_PATH}.pre-t4770 (the previous host copy)"
    fi
    tmp="${CLEANUP_PATH}.tmp.$$"
    cp "$CLEANUP_SRC" "$tmp"
    chmod 0755 "$tmp"
    mv -f "$tmp" "$CLEANUP_PATH"
    echo "install-host-units: wrote   $CLEANUP_PATH"
    mkdir -p "$(dirname "$TMP_SWEEP_PATH")"
    if [ -e "$TMP_SWEEP_PATH" ] && ! cmp -s "$TMP_SWEEP_SRC" "$TMP_SWEEP_PATH" && [ ! -e "${TMP_SWEEP_PATH}.pre-6h-sweep" ]; then
      cp -p "$TMP_SWEEP_PATH" "${TMP_SWEEP_PATH}.pre-6h-sweep"
      echo "install-host-units: saved   ${TMP_SWEEP_PATH}.pre-6h-sweep (the previous temp sweep wrapper)"
    fi
    tmp="${TMP_SWEEP_PATH}.tmp.$$"
    cp "$TMP_SWEEP_SRC" "$tmp"
    chmod 0755 "$tmp"
    mv -f "$tmp" "$TMP_SWEEP_PATH"
    echo "install-host-units: wrote   $TMP_SWEEP_PATH"
    if [ -n "$TMP_SWEEP_CRON_PATH" ]; then
      mkdir -p "$(dirname "$TMP_SWEEP_CRON_PATH")"
      current_tmp_sweep_cron="$(cat "$TMP_SWEEP_CRON_PATH" 2>/dev/null || true)"
      if [ -e "$TMP_SWEEP_CRON_PATH" ] && [ "$current_tmp_sweep_cron" != "$TMP_SWEEP_CRON_CONTENT" ] && [ ! -e "${TMP_SWEEP_CRON_PATH}.pre-6h-sweep" ]; then
        cp -p "$TMP_SWEEP_CRON_PATH" "${TMP_SWEEP_CRON_PATH}.pre-6h-sweep"
        echo "install-host-units: saved   ${TMP_SWEEP_CRON_PATH}.pre-6h-sweep (the previous temp sweep schedule)"
      fi
      tmp="${TMP_SWEEP_CRON_PATH}.tmp.$$"
      printf '%s\n' "$TMP_SWEEP_CRON_CONTENT" > "$tmp"
      chmod 0644 "$tmp"
      mv -f "$tmp" "$TMP_SWEEP_CRON_PATH"
      echo "install-host-units: wrote   $TMP_SWEEP_CRON_PATH"
    fi
    rest_cron="$(cron_without_janitor "$current_cron")"
    if [ -n "$rest_cron" ]; then
      printf '%s\n%s\n' "$rest_cron" "$CLEANUP_CRON_LINE" | crontab_write
    else
      printf '%s\n' "$CLEANUP_CRON_LINE" | crontab_write
    fi
    echo "install-host-units: wrote   crontab entry: $CLEANUP_CRON_LINE"
  fi
fi

# W1-T10756 — the fleet's own cron lines (the five-minute heartbeat and the nightly reclaim) run the
# CONVERGED install, ${STATE_DIR}/daemon-install, the checkout the launcher fetches and fast-forwards
# on every healthy tick. They were hand-installed against the daemon's old tree, which stopped moving
# when W1-T9617 put the daemon's checkout on scratch, so no change since then reached the host and
# nothing said so. No copy is made (host-update.sh --reclaim-only resolves only sibling files and
# never runs repo TypeScript, so it runs from the install). A row is REPLACED, never joined: every
# NON-COMMENT line that runs the row's script from ANY directory is dropped and one line written;
# comment lines and unrelated lines survive. Any OTHER line that runs a repo script out of a different
# checkout is reported, never rewritten. The field-trials line stays owned by its own installer, and is
# only converged where its line already exists (the 2026-10-13 site-idle ruling: never added).
# The heartbeat line reads its token as `GH_TOKEN=$(cat <file>)`; no token VALUE is ever rendered, and
# an unreadable token file is reported. Managed only where real: the default host layout on the core
# instance, or an explicit RMD_FLEET_CRON=1, so test temp trees never touch a real crontab.
FLEET_CRON="${RMD_FLEET_CRON-}"
if [ -z "$FLEET_CRON" ] && [ "$UNIT_DIR" = "/etc/systemd/system" ] && { [ -z "$INSTANCE_NAME" ] || [ "$INSTANCE_NAME" = "core" ]; }; then
  FLEET_CRON=1
fi
if [ "$FLEET_CRON" = 1 ]; then
  FLEET_INSTALL="${RMD_FLEET_INSTALL_DIR-${STATE_DIR}/daemon-install}"
  require_abs_path "RMD_FLEET_INSTALL_DIR" "$FLEET_INSTALL"
  FLEET_BRANCH="${RMD_FLEET_HEARTBEAT_BRANCH-heartbeat-azure}"
  FLEET_TOKEN_FILE="${RMD_FLEET_TOKEN_FILE-/home/${SERVICE_USER}/.gh-token}"
  FLEET_OFFHOST="${RMD_FLEET_OFFHOST-azure-disk-snapshot:SYNTHWATCH-RG/remudero-data}"
  FLEET_OFFHOST_KEEP="${RMD_FLEET_OFFHOST_KEEP-7}"
  FLEET_RECLAIM_LOG="${RMD_FLEET_RECLAIM_LOG-/home/${SERVICE_USER}/reclaim.log}"
  # W1-T16301: the test-slot sweep (W1-T15858) was hand-installed as `cd <frozen clone> && node ...`, so a merged
  # sweep fix never reached it; it now runs the converged install like the other rows.
  FLEET_NODE="${RMD_FLEET_NODE-/usr/bin/node}"
  FLEET_SLOT_DIR="${RMD_FLEET_SLOT_DIR-/mnt/scratch/rmd/test-slots}"
  FLEET_SLOT_SWEEP_LOG="${RMD_FLEET_SLOT_SWEEP_LOG-/home/${SERVICE_USER}/Remudero/test-slot-sweep.ndjson}"
  FLEET_ROWS="heartbeat reclaim slot-sweep"
  # Sets ROW_SCRIPT, ROW_ARGS, ROW_NEEDLE (what identifies a line as this row's) and ROW_LINE.
  fleet_row() {
    case "$1" in
      heartbeat)
        ROW_SCRIPT="scripts/fleet-heartbeat.sh"; ROW_ARGS=""
        # Plain, no flock: a lock around the beat deadlocked it (the W1-T3627 note in the script).
        ROW_LINE="*/5 * * * * RMD_HEARTBEAT_BRANCH=${FLEET_BRANCH} RMD_ROOT=${STATE_DIR} GH_TOKEN=\$(cat ${FLEET_TOKEN_FILE}) ${FLEET_INSTALL}/${ROW_SCRIPT} >/dev/null 2>&1" ;;
      reclaim)
        ROW_SCRIPT="deploy/host-update.sh"; ROW_ARGS="--reclaim-only"
        ROW_LINE="17 4 * * * RMD_STATE_OFFHOST=${FLEET_OFFHOST} RMD_STATE_OFFHOST_KEEP=${FLEET_OFFHOST_KEEP} ${FLEET_INSTALL}/${ROW_SCRIPT} ${ROW_ARGS} >> ${FLEET_RECLAIM_LOG} 2>&1" ;;
      slot-sweep)
        # Every minute; only released and refused rows are kept, as the hand-installed line did.
        ROW_SCRIPT="scripts/test-slot-namespace-sweep.mjs"; ROW_ARGS=""
        ROW_LINE="* * * * * cd ${FLEET_INSTALL} && ${FLEET_NODE} --import tsx ${ROW_SCRIPT} --slot-dir ${FLEET_SLOT_DIR} 2>&1 | grep -E '\"outcome\":\"(released|refused)\"' >> ${FLEET_SLOT_SWEEP_LOG}" ;;
    esac
    ROW_NEEDLE="${ROW_SCRIPT}${ROW_ARGS:+ ${ROW_ARGS}}"
  }
  # Non-comment lines of $1 that contain the fixed string $2 / the whole table minus those lines.
  fleet_lines_with() { printf '%s\n' "$1" | NEEDLE="$2" awk '!/^[[:space:]]*#/ && index($0, ENVIRON["NEEDLE"]) > 0'; }
  fleet_table_without() { printf '%s\n' "$1" | NEEDLE="$2" awk '/^[[:space:]]*#/ || index($0, ENVIRON["NEEDLE"]) == 0'; }
  fleet_install_real="$(cd -P "$FLEET_INSTALL" 2>/dev/null && pwd || true)"
  [ -n "$fleet_install_real" ] || fleet_install_real="$FLEET_INSTALL"

  fleet_cron_now="$(crontab_read)"
  if [ ! -r "$FLEET_TOKEN_FILE" ]; then
    if [ "$MODE" = "check" ]; then
      echo "install-host-units: DRIFTED fleet cron heartbeat token file ${FLEET_TOKEN_FILE} is not readable (the line reads it; nothing is guessed)"
      drift=$(( drift + 1 ))
    else
      echo "install-host-units: WARNING heartbeat token file ${FLEET_TOKEN_FILE} is not readable; the beat cannot push until it is" >&2
    fi
  fi

  if [ "$MODE" = "check" ]; then
    for fleet_name in $FLEET_ROWS; do
      fleet_row "$fleet_name"
      fleet_have="$(fleet_lines_with "$fleet_cron_now" "$ROW_NEEDLE")"
      if [ -z "$fleet_have" ]; then
        echo "install-host-units: MISSING fleet cron ${fleet_name} (${ROW_NEEDLE})"; drift=$(( drift + 1 ))
      elif [ "$fleet_have" != "$ROW_LINE" ]; then
        echo "install-host-units: DRIFTED fleet cron ${fleet_name} (want exactly: ${ROW_LINE})"; drift=$(( drift + 1 ))
      else
        echo "install-host-units: ok      fleet cron ${fleet_name}"
      fi
    done
  else
    fleet_cron_new="$fleet_cron_now"
    for fleet_name in $FLEET_ROWS; do
      fleet_row "$fleet_name"
      fleet_cron_new="$(fleet_table_without "$fleet_cron_new" "$ROW_NEEDLE")"
    done
    for fleet_name in $FLEET_ROWS; do
      fleet_row "$fleet_name"
      if [ -n "$fleet_cron_new" ]; then fleet_cron_new="$(printf '%s\n%s' "$fleet_cron_new" "$ROW_LINE")"
      else fleet_cron_new="$ROW_LINE"; fi
    done
    if [ "$fleet_cron_new" = "$fleet_cron_now" ]; then
      echo "install-host-units: ok      fleet cron lines"
    else
      printf '%s\n' "$fleet_cron_new" | crontab_write
      for fleet_name in $FLEET_ROWS; do
        fleet_row "$fleet_name"
        echo "install-host-units: wrote   fleet cron ${fleet_name}: ${ROW_LINE}"
      done
      fleet_cron_now="$fleet_cron_new"
    fi
  fi

  # The census: any line that is not one of the rows and still runs a repo script out of a checkout
  # that is not the converged install. Reported, never rewritten, so a hand-added line is visible.
  # `cd <dir> &&` or `cd <dir>;`, the dir optionally quoted; the script optionally `./`-prefixed.
  FLEET_CD_RE='(^|[[:space:];])cd[[:space:]]+["'"'"']?(/[^[:space:];&|"'"'"']+)["'"'"']?[[:space:]]*(&&|;)'
  FLEET_REL_SCRIPT_RE='(^|[[:space:];&|])(\./)?((scripts|deploy)/[^[:space:];&|"'"'"']+|bin/rmd)([[:space:];&|]|$)'
  while IFS= read -r fleet_line; do
    [ -n "$fleet_line" ] || continue
    fleet_is_row=0
    for fleet_name in $FLEET_ROWS; do
      fleet_row "$fleet_name"
      case "$fleet_line" in *"$ROW_NEEDLE"*) fleet_is_row=1 ;; esac
    done
    [ "$fleet_is_row" = 0 ] || continue
    # W1-T16304: `cd <checkout> && ... scripts/x` (or `; ./scripts/x`) runs a repo script by a RELATIVE path, which
    # the absolute-token scan below never sees (the hand-installed test-slot sweep ran a frozen clone for days that way). Such a line
    # contributes `<checkout>/<relative path>` as one more candidate, judged exactly like an absolute one.
    fleet_cd_cand=""
    if [[ "$fleet_line" =~ $FLEET_CD_RE ]]; then
      fleet_cd_dir="${BASH_REMATCH[2]%/}"
      if [[ "$fleet_line" =~ $FLEET_REL_SCRIPT_RE ]]; then fleet_cd_cand="${fleet_cd_dir}/${BASH_REMATCH[3]}"; fi
    fi
    while IFS= read -r fleet_cand; do
      fleet_co=""
      case "$fleet_cand" in
        */scripts/*) fleet_co="${fleet_cand%%/scripts/*}" ;;
        */deploy/*) fleet_co="${fleet_cand%%/deploy/*}" ;;
        */bin/rmd) fleet_co="${fleet_cand%/bin/rmd}" ;;
      esac
      { [ -n "$fleet_co" ] && [ -e "${fleet_co}/.git" ]; } || continue
      fleet_co_real="$(cd -P "$fleet_co" 2>/dev/null && pwd || true)"
      [ -n "$fleet_co_real" ] || continue
      [ "$fleet_co_real" != "$fleet_install_real" ] || continue
      fleet_sha="$(git -C "$fleet_co" rev-parse --short HEAD 2>/dev/null || checkout_git "$fleet_co" rev-parse --short HEAD 2>/dev/null || true)"
      echo "install-host-units: DRIFTED ${fleet_cand} runs ${fleet_co} at ${fleet_sha:-unknown}, not the converged install ${FLEET_INSTALL}"
      if [ "$MODE" = "check" ]; then drift=$(( drift + 1 )); fi
      break
    done < <({ [ -z "$fleet_cd_cand" ] || printf '%s\n' "$fleet_cd_cand"; printf '%s\n' "$fleet_line" | grep -oE '/[^[:space:]="]+'; } || true)
  done < <(printf '%s\n' "$fleet_cron_now" | awk '!/^[[:space:]]*#/')

  # The field-trials refresh owns its own copy and line (deploy/install-field-trials-refresh.sh). It
  # is reported and converged only where its line already exists; it is never added here.
  FIELD_TRIALS_TAG='# remudero-field-trials-refresh'
  FIELD_TRIALS_INSTALLER="${SCRIPT_DIR}/install-field-trials-refresh.sh"
  field_trials_run() {
    if [ -n "${RMD_CRONTAB_CMD+x}" ]; then
      # The seam: the installer calls plain `crontab`, so give it a shim that reaches the same table.
      local shim rc=0
      shim="$(mktemp -d)"
      printf '#!/bin/sh\nexec "%s" "$@"\n' "$RMD_CRONTAB_CMD" > "${shim}/crontab"
      chmod 0755 "${shim}/crontab"
      PATH="${shim}:${PATH}" bash "$FIELD_TRIALS_INSTALLER" "$1" || rc=$?
      rm -rf "$shim"
      return "$rc"
    elif [ "$(id -un)" = "$SERVICE_USER" ]; then
      bash "$FIELD_TRIALS_INSTALLER" "$1"
    else
      sudo -n -u "$SERVICE_USER" env HOME="/home/${SERVICE_USER}" bash "$FIELD_TRIALS_INSTALLER" "$1"
    fi
  }
  if [ -r "$FIELD_TRIALS_INSTALLER" ] && printf '%s\n' "$fleet_cron_now" | grep -qF -- "$FIELD_TRIALS_TAG"; then
    fleet_ft_rc=0
    fleet_ft_out="$(field_trials_run --check 2>&1)" || fleet_ft_rc=$?
    if [ "$fleet_ft_rc" = 0 ]; then
      echo "install-host-units: ok      field-trials refresh (${fleet_ft_out})"
    elif [ "$MODE" = "check" ]; then
      echo "install-host-units: DRIFTED field-trials refresh (${fleet_ft_out})"; drift=$(( drift + 1 ))
    else
      fleet_ft_out="$(field_trials_run --install 2>&1)" || { echo "install-host-units: FATAL -- field-trials refresh --install failed: ${fleet_ft_out}" >&2; exit 2; }
      echo "install-host-units: wrote   field-trials refresh (${fleet_ft_out})"
    fi
  fi
fi

# The session slice cap (2026-10-09). The operator capped user-<uid>.slice by hand, and a rebuilt host
# would come up without it. deploy/resource-policy.sh sizes the cap from this host's RAM; see the
# note there. MemoryHigh only, never MemoryMax, so a session is throttled and never killed. It is
# WRITTEN ONLY WHEN ITS DIRECTIVES DIFFER: a current file, even the hand-written one, is left
# untouched. It is managed in the default/core layout only, and only when the service user's uid
# resolves. An unresolvable uid or MemTotal is reported and skipped; it is never guessed.
SESSION_SLICE_DROPIN=""
SESSION_SLICE_WANT=""
SESSION_SLICE_WRITTEN=0
SESSION_CPU_DROPIN=""
SESSION_SCOPE_DROPIN=""
if [ -z "$INSTANCE_NAME" ] || [ "$INSTANCE_NAME" = "core" ]; then
  SESSION_CPU_DROPIN="${UNIT_DIR}/user.slice.d/50-rmd-cap.conf"
  SESSION_SCOPE_DROPIN="${UNIT_DIR}/session-.scope.d/50-rmd-cap.conf"
  SESSION_UID="${RMD_SERVICE_UID:-$(id -u "$SERVICE_USER" 2>/dev/null || true)}"
  case "$SESSION_UID" in
    ''|*[!0-9]*) echo "install-host-units: skipped session slice cap -- no uid for service user '${SERVICE_USER}'" ;;
    *)
      SESSION_SLICE_DROPIN="${UNIT_DIR}/user-${SESSION_UID}.slice.d/50-rmd-cap.conf"
      resource_policy_session_slice # sets RP_SESSION_* here; the render below runs in a subshell
      SESSION_SLICE_WANT="$(resource_policy_session_slice_dropin)"
      if [ -z "$SESSION_SLICE_WANT" ]; then
        echo "install-host-units: skipped session slice cap -- ${RP_SESSION_NOTE}"
        SESSION_SLICE_DROPIN=""
      fi ;;
  esac
fi
if [ -n "$SESSION_SLICE_DROPIN" ]; then
  if [ -e "$SESSION_SLICE_DROPIN" ] && [ "$(effective_directives "$SESSION_SLICE_WANT")" = "$(effective_directives "$(cat "$SESSION_SLICE_DROPIN" 2>/dev/null)")" ]; then
    echo "install-host-units: ok      $SESSION_SLICE_DROPIN"
  elif [ "$MODE" = "check" ]; then
    if [ -e "$SESSION_SLICE_DROPIN" ]; then
      echo "install-host-units: DRIFTED $SESSION_SLICE_DROPIN (want: $(effective_directives "$SESSION_SLICE_WANT" | grep -v '^\[' | paste -sd' ' -))"
    else
      echo "install-host-units: MISSING $SESSION_SLICE_DROPIN"
    fi
    drift=$(( drift + 1 ))
  else
    mkdir -p "$(dirname "$SESSION_SLICE_DROPIN")"
    tmp="${SESSION_SLICE_DROPIN}.tmp.$$"
    printf '%s\n' "$SESSION_SLICE_WANT" > "$tmp"
    chmod 0644 "$tmp"
    mv -f "$tmp" "$SESSION_SLICE_DROPIN"
    SESSION_SLICE_WRITTEN=1
    UNIT_CHANGED=1
    echo "install-host-units: wrote   $SESSION_SLICE_DROPIN (${RP_SESSION_NOTE})"
  fi
fi

converge_session_cpu_dropin() {
  local path="$1" want="$2" weight="$3" tmp="$1.tmp.$$"
  if [ -e "$path" ] && [ "$(effective_directives "$want")" = "$(effective_directives "$(cat "$path" 2>/dev/null)")" ]; then
    echo "install-host-units: ok      $path"
  elif [ "$MODE" = "check" ]; then
    if [ -e "$path" ]; then
      echo "install-host-units: DRIFTED $path (want: CPUWeight=${weight})"
    else
      echo "install-host-units: MISSING $path"
    fi
    drift=$(( drift + 1 ))
  else
    mkdir -p "$(dirname "$path")"
    printf '%s\n' "$want" > "$tmp"
    chmod 0644 "$tmp"
    mv -f "$tmp" "$path"
    UNIT_CHANGED=1
    echo "install-host-units: wrote   $path (CPUWeight ${weight})"
  fi
}
if [ -n "$SESSION_CPU_DROPIN" ]; then
  converge_session_cpu_dropin "$SESSION_CPU_DROPIN" "$SESSION_CPU_WANT" "$SESSION_CPU_WEIGHT"
  converge_session_cpu_dropin "$SESSION_SCOPE_DROPIN" "$SESSION_SCOPE_WANT" "$SESSION_SCOPE_WEIGHT"
fi

# W1-T5518 — the retired host-only user janitor (in no repo; 569 false EMERGENCY runs) is drift while
# its unit files remain. Report only; a real home is read only in the real host layout or via override.
LEGACY_JANITOR_TIMER="azure-remudero-janitor.timer"
LEGACY_JANITOR_SERVICE="azure-remudero-janitor.service"
HOST_KERNEL="${RMD_HOST_KERNEL:-$(uname -s 2>/dev/null || echo unknown)}"
LEGACY_USER_UNIT_DIR="${RMD_LEGACY_USER_UNIT_DIR-}"
if [ -z "$LEGACY_USER_UNIT_DIR" ] && [ "$UNIT_DIR" = "/etc/systemd/system" ]; then
  LEGACY_USER_UNIT_DIR="/home/${SERVICE_USER}/.config/systemd/user"
fi
legacy=0
if [ "$HOST_KERNEL" = "Linux" ] && [ -n "$LEGACY_USER_UNIT_DIR" ]; then
  for legacy_path in "${LEGACY_USER_UNIT_DIR}/${LEGACY_JANITOR_TIMER}" "${LEGACY_USER_UNIT_DIR}/${LEGACY_JANITOR_SERVICE}" \
                     "${LEGACY_USER_UNIT_DIR}"/*.wants/"${LEGACY_JANITOR_TIMER}"; do
    if [ -e "$legacy_path" ] || [ -L "$legacy_path" ]; then
      echo "install-host-units: LEGACY $legacy_path (the retired host-only user janitor; --install never edits a user unit)"
      legacy=$(( legacy + 1 ))
    fi
  done
  if [ "$legacy" -gt 0 ]; then
    echo "install-host-units: retire it as ${SERVICE_USER}: systemctl --user disable --now ${LEGACY_JANITOR_TIMER} && rm -f ${LEGACY_USER_UNIT_DIR}/${LEGACY_JANITOR_TIMER} ${LEGACY_USER_UNIT_DIR}/${LEGACY_JANITOR_SERVICE} && systemctl --user daemon-reload"
    if [ "$MODE" = "check" ]; then drift=$(( drift + legacy )); fi
  fi
fi

if [ "$MODE" = "check" ]; then
  if [ "$drift" -gt 0 ]; then
    echo "install-host-units: ${drift} unit(s) missing or drifted — re-run with --install (as root)." >&2
    if [ "$legacy" -gt 0 ]; then
      echo "install-host-units: ${legacy} of them LEGACY — --install does not retire those; run the retire command above as ${SERVICE_USER}." >&2
    fi
    exit 1
  fi
  echo "install-host-units: all units match this repo."
  exit 0
fi

# Only touch systemd when it is really systemd — the test suite renders into a temp tree, unless it
# names a fake through RMD_SYSTEMCTL_CMD. No `enable` reloads implicitly (--no-reload), and one
# already enabled is not re-enabled; the order stays write, reload if needed, then enable.
SYSTEMCTL="${RMD_SYSTEMCTL_CMD:-systemctl}"
SYSTEMD_LIVE=0
if [ -n "${RMD_SYSTEMCTL_CMD:-}" ] || { [ "$UNIT_DIR" = "/etc/systemd/system" ] && command -v systemctl >/dev/null 2>&1; }; then
  SYSTEMD_LIVE=1
fi
ensure_enabled() { # $1 = unit, $2 = "now" to start it too
  if ! "$SYSTEMCTL" is-enabled --quiet "$1" 2>/dev/null; then
    if [ "${2:-}" = now ]; then "$SYSTEMCTL" enable --no-reload --now "$1" >/dev/null
    else "$SYSTEMCTL" enable --no-reload "$1" >/dev/null; fi
  elif [ "${2:-}" = now ] && ! "$SYSTEMCTL" is-active --quiet "$1" 2>/dev/null; then
    "$SYSTEMCTL" start "$1" >/dev/null
  fi
}
if [ "$SYSTEMD_LIVE" = 1 ]; then
  if [ "$UNIT_CHANGED" = 1 ]; then
    "$SYSTEMCTL" daemon-reload
    reload_note="reloaded systemd"
  else
    echo "install-host-units: unit files unchanged; no daemon-reload ran"
    reload_note="no daemon-reload"
  fi
  ensure_enabled "${SERVICE_UNIT_NAME}"
  ensure_enabled "${WATCHDOG_TIMER_NAME}" now
  ensure_enabled "${EXIT_WATCH_SERVICE_NAME}" now
  echo "install-host-units: ${EXIT_WATCH_SERVICE_NAME} is enabled"
  if [ -z "$INSTANCE_NAME" ] || [ "$INSTANCE_NAME" = "core" ]; then
    ensure_enabled rmd-acr-login.timer now
    ensure_enabled rmd-reap-stray.timer now
    ensure_enabled rmd-session-reaper.timer now
    echo "install-host-units: ${reload_note}; ${SERVICE_UNIT_NAME}, ${WATCHDOG_TIMER_NAME}, rmd-acr-login.timer, rmd-reap-stray.timer, rmd-session-reaper.timer are enabled"
  else
    echo "install-host-units: ${reload_note}; ${SERVICE_UNIT_NAME}, ${WATCHDOG_TIMER_NAME} are enabled"
  fi
  echo "install-host-units: NOTE — the daemon itself was not started or stopped; run ${LAUNCHER} to bring it up."
fi

if [ -n "$SESSION_SCOPE_DROPIN" ] && [ "$SYSTEMD_LIVE" = 1 ]; then
  # The prefix drop-in covers new logins. Lower the weights of the live scopes before
  # reducing their parent's weight, so the user manager gains its relative weight first.
  if live_sessions="$("$SYSTEMCTL" list-units --type=scope --state=active --plain --no-legend --no-pager 'session-*.scope' 2>/dev/null)"; then
    while read -r scope _; do
      case "$scope" in
        session-*.scope)
          if ! "$SYSTEMCTL" set-property --runtime "$scope" "CPUWeight=${SESSION_SCOPE_WEIGHT}" 2>/dev/null; then
            echo "install-host-units: WARNING could not apply CPUWeight=${SESSION_SCOPE_WEIGHT} to ${scope}" >&2
          fi ;;
      esac
    done <<<"$live_sessions"
  else
    echo "install-host-units: WARNING could not list active session scopes to apply CPUWeight=${SESSION_SCOPE_WEIGHT}" >&2
  fi
fi

if [ -n "$SESSION_CPU_DROPIN" ] && [ "$SYSTEMD_LIVE" = 1 ]; then
  live_cpu="$("$SYSTEMCTL" show user.slice -p CPUWeight --value 2>/dev/null || true)"
  if [ "$live_cpu" = "$SESSION_CPU_WEIGHT" ]; then
    echo "install-host-units: user.slice CPUWeight confirmed live at ${SESSION_CPU_WEIGHT}"
  elif "$SYSTEMCTL" set-property --runtime user.slice "CPUWeight=${SESSION_CPU_WEIGHT}" 2>/dev/null; then
    echo "install-host-units: user.slice CPUWeight read ${live_cpu:-unknown}; applied ${SESSION_CPU_WEIGHT} at runtime"
  else
    echo "install-host-units: WARNING user.slice CPUWeight reads ${live_cpu:-unknown}, not ${SESSION_CPU_WEIGHT}; the file takes effect at the next boot" >&2
  fi
fi

# A rewritten slice drop-in takes effect at the daemon-reload above. Confirm it from what systemd
# holds. If systemd still holds the old value, apply the same values at runtime so the cap is live
# now and not only after the next reboot.
if [ "$SESSION_SLICE_WRITTEN" = 1 ] && [ "$SYSTEMD_LIVE" = 1 ]; then
  session_slice="user-${SESSION_UID}.slice"
  live_high="$("$SYSTEMCTL" show "$session_slice" -p MemoryHigh --value 2>/dev/null || true)"
  if [ "$live_high" = "$((RP_SESSION_HIGH_MIB * 1024 * 1024))" ]; then
    echo "install-host-units: ${session_slice} MemoryHigh confirmed live at ${RP_SESSION_HIGH_MIB} MiB"
  elif "$SYSTEMCTL" set-property --runtime "$session_slice" "MemoryHigh=${RP_SESSION_HIGH_MIB}M" "CPUWeight=${RMD_SESSION_CPU_WEIGHT}" 2>/dev/null; then
    echo "install-host-units: ${session_slice} read MemoryHigh=${live_high:-unknown} after the reload; applied ${RP_SESSION_HIGH_MIB} MiB at runtime"
  else
    echo "install-host-units: WARNING ${session_slice} MemoryHigh reads ${live_high:-unknown}, not ${RP_SESSION_HIGH_MIB} MiB; the file takes effect at the next boot" >&2
  fi
fi
