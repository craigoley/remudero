#!/usr/bin/env bash
# install-deployment-supervisor — the systemd timer for deploy/deployment-supervisor.sh (W1-T2867).
# The DEFAULT is a read-only check: it reports drift, changes nothing and exits 1. Only --install writes the
# capability key (once), the units, and enables the timer. It never creates a deployment request.
#
# Run it from a checkout the daemon does NOT mount: the unit executes these scripts on the host.
#
# USAGE: deploy/install-deployment-supervisor.sh [--check]
#        sudo deploy/install-deployment-supervisor.sh --install [--instance <name>]
# ENV:   RMD_SERVICE_USER RMD_STATE_DIR RMD_DEPLOY_CAPABILITY_KEY_PATH RMD_DEPLOY_NODE RMD_UNIT_DIR
#        RMD_INSTANCE_REGISTRY, RMD_SYSTEMCTL_CMD (test seam)
set -euo pipefail

MODE=check
INSTANCE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --check) MODE=check; shift ;;
    --install) MODE=install; shift ;;
    --instance) INSTANCE="${2:?--instance needs a value}"; shift 2 ;;
    -h|--help) sed -n '1,12p' "$0"; exit 0 ;;
    *) echo "install-deployment-supervisor: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

refuse() { echo "install-deployment-supervisor: REFUSING -- $1" >&2; exit 2; }
case "${INSTANCE}" in *[!a-zA-Z0-9_-]*) refuse "invalid instance name." ;; esac

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
REGISTRY_FILE="${RMD_INSTANCE_REGISTRY:-${REPO_DIR}/.remudero/daemon-instances.yaml}"
case "${REGISTRY_FILE}" in /*) ;; *) REGISTRY_FILE="${PWD}/${REGISTRY_FILE}" ;; esac
SERVICE_USER="${RMD_SERVICE_USER:-${SUDO_USER:-$(id -un)}}"
SERVICE_HOME="$(getent passwd "${SERVICE_USER}" 2>/dev/null | cut -d: -f6 || true)"
SERVICE_HOME="${SERVICE_HOME:-/home/${SERVICE_USER}}"
STATE_DIR="${RMD_STATE_DIR:-${SERVICE_HOME}/rmd-state}"
CONTAINER="${RMD_DAEMON_CONTAINER:-remudero-daemon}"
CLAUDE_DIR="${RMD_CLAUDE_DIR:-${SERVICE_HOME}/.claude}"
CODEX_DIR="${RMD_CODEX_DIR:-${SERVICE_HOME}/.codex}"
CONFIG_DIR="${RMD_CONTAINER_CONFIG_DIR:-${SERVICE_HOME}/.config/remudero-container}"
if [ -n "${INSTANCE}" ]; then
  registry_field() {
    awk -v want="${INSTANCE}" -v field="$1:" '
    { sub(/[[:space:]]+#.*/, "") }
    /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { name = $1; sub(/:$/, "", name); next }
    name == want && /^    [A-Za-z_]+:/ && $1 == field { sub(/^    [A-Za-z_]+:[[:space:]]*/, ""); gsub(/^"|"$/, ""); print; exit }
    ' "${REGISTRY_FILE}"
  }
  STATE_DIR="$(registry_field state_dir)"
  [ -n "${STATE_DIR}" ] || refuse "instance '${INSTANCE}' declares no state_dir in ${REGISTRY_FILE}."
  CONTAINER="$(registry_field container_name)"
  [ -n "${CONTAINER}" ] || refuse "instance '${INSTANCE}' declares no container_name in ${REGISTRY_FILE}."
  CLAUDE_DIR="$(registry_field claude_dir)"
  CODEX_DIR="$(registry_field codex_dir)"
  CONFIG_DIR="$(registry_field container_config_dir)"
elif [ -r "${REGISTRY_FILE}" ] && grep -qE '^  [A-Za-z0-9_-]+:[[:space:]]*$' "${REGISTRY_FILE}"; then
  refuse "${REGISTRY_FILE} declares instances; pass --instance <name>, as recycle-container.sh requires."
fi
KEY_PATH="${RMD_DEPLOY_CAPABILITY_KEY_PATH:-${SERVICE_HOME}/.config/remudero/deployment-capability-${INSTANCE:-core}.key}"
NODE="${RMD_DEPLOY_NODE:-$(command -v node || true)}"
[ -n "${NODE}" ] || refuse "node is not on PATH; set RMD_DEPLOY_NODE."
UNIT_DIR="${RMD_UNIT_DIR:-/etc/systemd/system}"
SYSTEMCTL="${RMD_SYSTEMCTL_CMD:-systemctl}"
NAME="rmd-deployment-supervisor${INSTANCE:+-${INSTANCE}}"
MANUAL="${STATE_DIR}/state/DEPLOY_IMAGE_MANUAL"

# The daemon must never see the capability file or be able to change the unit's executable.
KEY_PATH="$(realpath -m -- "${KEY_PATH}")"
check_mount() {
  local mount
  [ -n "$1" ] || return 0
  mount="$(realpath -m -- "$1")"
  case "${KEY_PATH}" in "${mount%/}"|"${mount%/}"/*) refuse "the capability key would be inside a daemon mount." ;; esac
  case "${REPO_DIR}/" in "${mount%/}"/*) refuse "this checkout is inside a daemon mount." ;; esac
}
for mount in "${STATE_DIR}" "${CLAUDE_DIR}" "${CODEX_DIR}" "${CONFIG_DIR}"; do
  check_mount "${mount}"
done

render_service() {
  cat <<EOF
[Unit]
Description=Remudero deployment supervisor: publish image readiness, act on one operator-confirmed request
After=docker.service

[Service]
Type=oneshot
User=${SERVICE_USER}
Environment="HOME=${SERVICE_HOME}"
Environment="PATH=$(dirname "${NODE}"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
Environment="RMD_STATE_DIR=${STATE_DIR}"
Environment="RMD_INSTANCE_REGISTRY=${REGISTRY_FILE}"
Environment="RMD_DEPLOY_CAPABILITY_KEY_PATH=${KEY_PATH}"
Environment="RMD_DEPLOY_NODE=${NODE}"
ExecStart=/usr/bin/env bash "${REPO_DIR}/deploy/deployment-supervisor.sh"${INSTANCE:+ --instance ${INSTANCE}}
# A recycle waits for live work to drain; a unit timeout must never cut it off mid-replacement.
TimeoutStartSec=infinity
EOF
}
render_timer() {
  cat <<EOF
[Unit]
Description=Remudero deployment supervisor tick

[Timer]
OnBootSec=2min
OnUnitInactiveSec=1min
AccuracySec=10s
Unit=${NAME}.service

[Install]
WantedBy=timers.target
EOF
}

if [ "${MODE}" = check ]; then
  drift=0
  report() { echo "install-deployment-supervisor: DRIFT -- $1"; drift=1; }
  [ -s "${KEY_PATH}" ] || report "capability key absent at ${KEY_PATH}"
  [ -f "${MANUAL}" ] || report "the legacy image-watchdog opt-out is absent."
  [ ! -e "${STATE_DIR}/state/DEPLOY_AUTO" ] || report "DEPLOY_AUTO is enabled."
  [ -f "${UNIT_DIR}/${NAME}.service" ] && [ "$(cat "${UNIT_DIR}/${NAME}.service")" = "$(render_service)" ] ||
    report "${UNIT_DIR}/${NAME}.service absent or different"
  [ -f "${UNIT_DIR}/${NAME}.timer" ] && [ "$(cat "${UNIT_DIR}/${NAME}.timer")" = "$(render_timer)" ] ||
    report "${UNIT_DIR}/${NAME}.timer absent or different"
  "${SYSTEMCTL}" is-enabled --quiet "${NAME}.timer" >/dev/null 2>&1 || report "${NAME}.timer is not enabled"
  if [ "${drift}" -eq 0 ]; then echo "install-deployment-supervisor: current"; else
    echo "install-deployment-supervisor: nothing was changed. --install applies it."; fi
  exit "${drift}"
fi

[ -d "${STATE_DIR}/state" ] && [ ! -L "${STATE_DIR}/state" ] || refuse "the instance has no regular state directory."
[ ! -e "${STATE_DIR}/state/DEPLOY_AUTO" ] || refuse "disable DEPLOY_AUTO before commissioning approved image recycles."
# Include live scratch and operator-added binds as well as the declared defaults.
mounts="$(timeout --kill-after=2s 10s docker inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "${CONTAINER}")" ||
  refuse "cannot check the daemon's live mounts before installing."
while IFS= read -r mount; do
  check_mount "${mount}"
done <<< "${mounts}"
if [ ! -s "${KEY_PATH}" ]; then
  key_dir="$(dirname "${KEY_PATH}")"
  made_key_dir=0
  [ -d "${key_dir}" ] || made_key_dir=1
  mkdir -p "${key_dir}"
  (umask 077; set -C; "${NODE}" -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex") + "\n")' > "${KEY_PATH}")
  # Under sudo the service user (and Serve's uid, which is the same) must still be able to read it.
  if [ "$(id -u)" -eq 0 ]; then
    chown "${SERVICE_USER}" "${KEY_PATH}"
    [ "${made_key_dir}" -eq 0 ] || chown "${SERVICE_USER}" "${key_dir}"
  fi
  echo "install-deployment-supervisor: minted a capability key at ${KEY_PATH} (content never printed)"
fi
if [ ! -e "${MANUAL}" ]; then
  (set -C; : > "${MANUAL}")
fi
mkdir -p "${UNIT_DIR}"
render_service > "${UNIT_DIR}/${NAME}.service"
render_timer > "${UNIT_DIR}/${NAME}.timer"
"${SYSTEMCTL}" daemon-reload
"${SYSTEMCTL}" enable --now "${NAME}.timer"
printf 'install-deployment-supervisor: installed %s.timer. Replace Serve to mount the key:\n' "${NAME}"
printf 'RMD_DEPLOY_CAPABILITY_KEY_PATH=%q deploy/serve-container.sh%s --replace\n' "${KEY_PATH}" "${INSTANCE:+ --instance ${INSTANCE}}"
