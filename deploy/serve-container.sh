#!/usr/bin/env bash
# serve-container — create (or replace) the `remudero-serve` container: the operator console's
# only deployment on this fleet.
#
# WHY THIS EXISTS. The console at console.remudero.com was REACHABLE and NOTHING IN THIS REPO
# RECORDED HOW. The container was launched by hand; its shape survived only in the running
# container's own `docker inspect` output, which is lost the moment anyone runs `docker rm`. The
# one written trace was a doc comment in `resolveServeHosts` (src/lib/serve.ts) that names this
# container as a thing that exists — "`remudero-serve` closes the measured defect by SETTING
# `RMD_SERVE_HOST=0.0.0.0` and `RMD_SERVE_NETWORK=container` in its own launch config" — while no
# launch config existed anywhere. This file is that launch config. Its sibling
# `deploy/recycle-container.sh` does the same job for `remudero-daemon`, and the two are
# deliberately separate scripts because they replace separate containers (see below).
#
# THE TWO NON-OBVIOUS PARTS. Neither is discoverable from the container's flags alone, and getting
# either wrong produces a console that starts cleanly and answers nobody:
#
#   1. THE WILDCARD IS PERMITTED BY THE ENV VAR AND SELECTED BY THE FLAG — BOTH ARE REQUIRED.
#      `assertBindableHost` (src/lib/serve.ts, W1-T915) refuses `0.0.0.0` outright unless
#      `RMD_SERVE_NETWORK=container` is set, and setting that variable does NOT itself choose the
#      wildcard: with it set and no `--host`, `resolveServeHosts` still returns loopback, because
#      its default is unchanged, containerized or not ("exposure must be typed, never inherited").
#      So `-e RMD_SERVE_NETWORK=container` PERMITS and `--host 0.0.0.0` SELECTS, and a launch
#      carrying only one of the two is either refused at boot or binds loopback and is unreachable
#      from the tunnel. Loopback is the wrong bind here for a reason that has nothing to do with
#      trust: a sibling container reaches this one over its address INSIDE the container network
#      namespace, never over its loopback, so `127.0.0.1` answers no one but the container itself.
#
#   2. THE CONTAINER MUST BE ON THE SAME DOCKER NETWORK AS THE TUNNEL, BECAUSE THE TUNNEL RESOLVES
#      IT BY NAME. cloudflared's ingress rule for console.remudero.com points at
#      `http://remudero-serve:4317` — a NAME, resolved by Docker's embedded DNS, which only
#      answers for containers that share a user-defined network. `rmd-net` is that network. A
#      console on the default bridge has an address and no name, so the tunnel fails to resolve it
#      and the public hostname 502s while the container looks perfectly healthy from the host.
#      This is also why nothing here publishes a port: `-p` is not how the console is reached, and
#      adding one would put a bearer-token-guarded write surface on every network the HOST joins,
#      which is exactly the exposure W1-T915's refusal exists to prevent.
#
# WHY IT IS A SEPARATE CONTAINER FROM THE DAEMON, AND NOT A SECOND PROCESS INSIDE IT. The daemon
# container restarts itself constantly by design: `deploy/entrypoint.sh` relaunches on exit code 75
# (freshness) in-container, so docker's own restart budget is not spent. MEASURED on this host from
# the live container's log: 25 freshness restarts on 2026-08-22 and 25 on 2026-08-21, median gap
# ~39 minutes and the shortest 3. A serve process sharing that container would die on every one of
# them, so the console would be down for a few seconds several dozen times a day and would go down
# permanently whenever a restart wedged — precisely when an operator most needs the board. Separate
# containers also mean separate restart policies, and they carry different ones on purpose:
# `unless-stopped` here (a console that stops answering must come back, and there is no budget to
# exhaust) against the daemon's `on-failure:5`.
#
# NEVER RUN THIS FROM INSIDE THE IMAGE. `deploy/Dockerfile` COPYs the whole repo into `/app`, so
# this file lands inside the container like every other tracked path; that copy is incidental and
# must never be the invocation path. Section 1 refuses outright if it finds itself inside one.
#
# PLAIN BASH AND DOCKER, deliberately — the same discipline as `deploy/recycle-container.sh`,
# `deploy/host-update.sh` and `deploy/verify-image.sh`. It runs on a host that may have no node, no
# `rmd` and no checkout, and it must keep working when the thing it is inspecting is broken. An
# `rmd` verb cannot fill this role: every verb runs `checkCliFreshness` (src/lib/self-sync.ts),
# which fast-forwards the very checkout this container bind-mounts.
#
# THE TOKEN IS NEVER PRINTED, NEVER WRITTEN TO DISK, AND NEVER PUT IN ARGV. `-e GH_TOKEN` is passed
# by NAME, not as `-e GH_TOKEN=<value>`: docker reads the value out of this script's own
# environment, so it never appears in the process table where any user on the host can read it with
# `ps`. That is also what makes `--dry-run` safe to paste into a chat window.
#
# USAGE
#   ./deploy/serve-container.sh                    # create it; refuses if one already exists
#   ./deploy/serve-container.sh --replace          # stop + rm the existing one first
#   ./deploy/serve-container.sh --dry-run          # print the docker run, change nothing
#   ./deploy/serve-container.sh --instance-mount-plan  # list the instance mounts a launch adds, change nothing
#   TAG=<sha> ./deploy/serve-container.sh          # pin a build instead of :latest
#   RMD_STATE_DIR=/path ./deploy/serve-container.sh    # if the bind mount is not the daemon's
#   RMD_CLAUDE_JSON_PATH=/path ./deploy/serve-container.sh   # if ~/.claude.json is not the host's
#   RMD_GITHUB_WEBHOOK_SECRET_PATH=/path ./deploy/serve-container.sh   # arm POST /v1/hooks/github
#   RMD_OPERATOR_IDENTITY_FILE=/path ./deploy/serve-container.sh       # if not ~/.config/remudero/operator-identity.json
#   RMD_INCIDENT_INGEST_TOKEN_PATH=/path ./deploy/serve-container.sh   # if not ~/.config/remudero/incident-ingest-token
#   RMD_GH_APP_PRIVATE_KEY_HOST_PATH=/path ./deploy/serve-container.sh # the pem's HOST path, resolved
#                                                                      # without inspecting remudero-daemon
#
# W1-T2434: THE ACCOUNT FILE, MOUNTED READ-ONLY AND WIRED THROUGH THE SEAM W1-T997 ALREADY BUILT.
# `readAccountUsageFile` (src/lib/account-usage.ts) reads `~/.claude.json` for the console's
# ACCOUNT strip — email/uuid/org plus the cached usage windows. Under this container's own
# `HOME=/home/node` that path has never existed: nothing here mounted it, so every request read
# `unreadable` and the strip named no account at all, even though the identical file sits, fresh,
# on the host that launches this script (the same host `remudero-daemon` reads its credentials
# from — see `deploy/recycle-container.sh`'s `CRED_DIR`). `resolveAccountFilePath`/
# `RMD_ACCOUNT_FILE_PATH` (serve.ts, W1-T997) were built for exactly this and were never supplied
# by any deploy artifact (producer-completeness.ts's runtime-adoption audit named this gap
# directly). MOUNTED READ-ONLY, never read-write: unlike the daemon's credential directory (which
# self-refreshes and must stay writable), nothing in this container ever needs to write
# `.claude.json`, and CONTAINMENT is unaffected either way — `readAccountUsageFile` already
# projects out only six scalar fields and the parsed object never escapes that function. ABSENT IS
# NOT REFUSED: a host with no `.claude.json` yet starts and serves exactly as before this task,
# with the ACCOUNT strip reading "unknown" rather than the console failing to boot over a
# telemetry-only reading.
#
# W1-T2568: THE GITHUB WEBHOOK SECRET, MOUNTED READ-ONLY, SERVE ONLY, NEVER PRINTED (design vii).
# `src/lib/github-event-wake.ts`'s `POST /v1/hooks/github` verifies GitHub's `X-Hub-Signature-256`
# against a secret this script mounts read-only from the host — the SAME "mounted read-only when
# present, never refused when absent" shape section 4c above already uses for the account file,
# because the two failure modes are identical: a host that has not (yet) provisioned the file must
# still boot and serve exactly as before this task, with the webhook route shipping dark (a named
# `webhook_not_configured` refusal, never a boot failure). MOUNTED INTO THIS CONTAINER ONLY —
# `remudero-daemon` (recycle-container.sh) and every worker/task container never receive it: the
# daemon consumes the WAKE MARKER the shared state mount already carries, never the secret itself,
# and a worker has no legitimate reason to hold a credential that authenticates GitHub TO this
# fleet rather than this fleet to GitHub.
#
# W1-T4412: THE INCIDENT INGEST TOKEN. W1-T4383's ingest-only grantor (POST /v1/incidents/events and
# nothing else) exists only when serve holds a token. A present host file is mounted read-only and
# RMD_SERVE_INGEST_TOKEN_FILE names it; serve logs an empty or unreadable one as a refusal. Only
# presence is printed. The operator mints it ONCE (this script never generates or prints it):
#   umask 077; openssl rand -hex 32 > ~/.config/remudero/incident-ingest-token
# and gives the same value to the console's and site's Vercel env as RMD_INCIDENT_INGEST_TOKEN.
#
# W1-T2867: THE DEPLOYMENT CAPABILITY KEY. Serve signs an operator-confirmed recycle request with it and
# deploy/deployment-supervisor.sh verifies that signature. MOUNTED INTO THIS CONTAINER ONLY, read-only: the
# daemon shares the state directory the request lands in, so without the key it cannot forge one.
# deploy/install-deployment-supervisor.sh --install mints it; absent, the console's action stays disabled.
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
  if [ -r "$registry_shadow_lib" ] && . "$registry_shadow_lib" 2>/dev/null; then
    registry_shadow_start ${registry_shadow_forward[@]+"${registry_shadow_forward[@]}"}
    registry_shadow_forward+=(--selected-registry-pin "$registry_shadow_pin")
  else
    registry_shadow_observe() { :; }
    printf '%s\n' 'instance_registry.shell_shadow_unrecorded' >&2 || :
  fi
fi

REGISTRY="${REGISTRY:-synthwatcholey0620}"
IMAGE="${IMAGE:-remudero}"
TAG="${TAG:-latest}"
REF="${REGISTRY}.azurecr.io/${IMAGE}:${TAG}"

SCRIPT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLAUDE_DIRECTORY_FILE="${SCRIPT_ROOT}/deploy/claude-directory.sh"
if [ ! -r "${CLAUDE_DIRECTORY_FILE}" ]; then
  CLAUDE_DIRECTORY_FILE="${PWD}/deploy/claude-directory.sh"
fi
source "${CLAUDE_DIRECTORY_FILE}"
INSTANCE_NAME="${RMD_SERVE_INSTANCE:-}"
INSTANCE_REGISTRY="${RMD_SELECTED_INSTANCE_REGISTRY-${RMD_INSTANCE_REGISTRY-${SCRIPT_ROOT}/.remudero/daemon-instances.yaml}}"
SELECTED_REGISTRY_ACTIVE=0
SELECTED_REGISTRY_LAUNCH_ARGS=()
INSTANCE_STATE_DIR=""
INSTANCE_IMAGE=""
INSTANCE_PORT=""

CONTAINER_NAME="${RMD_SERVE_CONTAINER:-remudero-serve}"
DAEMON_CONTAINER="${RMD_DAEMON_CONTAINER:-remudero-daemon}"
TUNNEL_CONTAINER="${RMD_TUNNEL_CONTAINER:-cloudflared}"
NETWORK="${RMD_SERVE_DOCKER_NETWORK:-rmd-net}"
DAEMON_REPO="${RMD_DAEMON_REPO:-remudero}"

STATE_MOUNT_DEST="/home/node/Remudero"
DAEMON_REPO_DIR="${STATE_MOUNT_DEST}/${DAEMON_REPO}"
SERVE_REPO_DIR="${RMD_SERVE_REPO_DIR:-${HOME:-/root}/rmd-serve-repo}"
# W1-T2434: the host-side account file and where it lands in the container — see the header note
# above. W1-T12293: deploy/claude-directory.sh derives it for serve and the daemon launcher alike.
CLAUDE_JSON_PATH="$(claude_host_account_file)"
CLAUDE_JSON_MOUNT_DEST="/home/node/.claude.json"
# W1-T2568: the GitHub webhook secret — see the header note above. No default host path (unlike
# CLAUDE_JSON_PATH's `~/.claude.json` guess): a webhook secret has no conventional dotfile
# location, so this is opt-in ONLY, via an explicit RMD_GITHUB_WEBHOOK_SECRET_PATH — an empty
# value here is the "not yet provisioned" state, checked the same way CLAUDE_JSON_PATH's `-f`
# test is below.
GITHUB_WEBHOOK_SECRET_PATH="${RMD_GITHUB_WEBHOOK_SECRET_PATH:-}"
GITHUB_WEBHOOK_SECRET_MOUNT_DEST="/home/node/.rmd-github-webhook-secret"
OPERATOR_IDENTITY_FILE="${RMD_OPERATOR_IDENTITY_FILE:-${HOME:-/root}/.config/remudero/operator-identity.json}"
OPERATOR_IDENTITY_MOUNT_DEST="/home/node/.rmd-operator-identity.json"
INGEST_TOKEN_PATH="${RMD_INCIDENT_INGEST_TOKEN_PATH:-${HOME:-/root}/.config/remudero/incident-ingest-token}"
INGEST_TOKEN_MOUNT_DEST="/home/node/.rmd-incident-ingest-token"
DEPLOY_CAPABILITY_KEY_MOUNT_DEST="/home/node/.rmd-deployment-capability.key"
# W1-T2778: one file, never the daemon's whole credential directory. The host-side source is
# resolved after GH_APP_* capture because a captured value names the daemon container's namespace.
APP_PRIVATE_KEY_MOUNT_DEST="/home/node/.rmd-github-app-private-key.pem"
SERVE_PORT_OVERRIDE="${RMD_SERVE_PORT:-}"
SERVE_PORT="${SERVE_PORT_OVERRIDE:-4317}"
SERVE_BIND_HOST="0.0.0.0"
SERVE_SUPERVISOR="${RMD_SERVE_SUPERVISOR:-on}" # docs/operator-guide.md "Serve supervisor"; off = direct launch
SERVE_GENS_DIR_OVERRIDE="${RMD_SERVE_GENS_DIR:-}"
SERVE_GENS_DIR="${SERVE_GENS_DIR_OVERRIDE:-${HOME:-/root}/rmd-serve-gens}"
SERVE_GENS_MOUNT_DEST="/home/node/rmd-serve-gens"
SERVE_SUPERVISOR_ENTRY="/app/src/lib/serve-supervisor-main.ts"
# W1-T9117 (docs/adr/0008-the-daemon-main-runs-from-the-bundle.md, "Serve"): the image's resolver, asked whether the
# supervisor may start from its own bundle (a CHILD_ENTRIES entry built at image build). BAKED: it ships with the image.
SERVE_SUPERVISOR_RESOLVER="/app/scripts/build-child-entries.mjs"
SERVE_NETWORK_ENV_VALUE="container"

BANNER_WAIT_S="${RMD_SERVE_BANNER_WAIT_S+${RMD_SERVE_BANNER_WAIT_S:-60}}"
BANNER_POLL_S="${RMD_SERVE_BANNER_POLL_S:-3}"
DOCKERENV_PATH="${RMD_SERVE_DOCKERENV_PATH:-/.dockerenv}"

daemon_host_path_for() {
  local CONTAINER_PATH="$1"
  local BEST_SOURCE="" BEST_DEST="" SOURCE="" DEST=""
  while IFS=$'\t' read -r SOURCE DEST; do
    [ -n "${SOURCE}" ] && [ -n "${DEST}" ] || continue
    case "${CONTAINER_PATH}" in
      "${DEST}"|"${DEST}"/*)
        if [ "${#DEST}" -gt "${#BEST_DEST}" ]; then BEST_SOURCE="${SOURCE}"; BEST_DEST="${DEST}"; fi
        ;;
    esac
  done < <(docker inspect "${DAEMON_CONTAINER}" --format '{{range .Mounts}}{{printf "%s\t%s\n" .Source .Destination}}{{end}}' 2>/dev/null || true)
  [ -n "${BEST_DEST}" ] || return 1
  printf '%s%s\n' "${BEST_SOURCE}" "${CONTAINER_PATH:${#BEST_DEST}}"
}

claude_fleet_auth_plan() {
  CLAUDE_FLEET_AUTH_HOST="${RMD_CLAUDE_FLEET_AUTH_HOST_DIR:-}"
  CLAUDE_FLEET_AUTH_DEST="/home/node/.claude/fleet-auth"
  CLAUDE_FLEET_AUTH_ARGS=()
  local configured="" hint=""
  configured="$(claude_host_directory)/fleet-auth"
  if [ -z "${CLAUDE_FLEET_AUTH_HOST}" ]; then
    hint="$(daemon_host_path_for "${CLAUDE_FLEET_AUTH_DEST}" || true)"
    if [ -d "${configured}" ]; then
      CLAUDE_FLEET_AUTH_HOST="${configured}"
      if [ -d "${hint}" ] && [ "$(cd -P "${configured}" && pwd)" != "$(cd -P "${hint}" && pwd)" ]; then
        echo "serve-container: NOTE — configured fleet-auth ${configured} and daemon mount ${hint} disagree; Claude login unavailable." >&2
        return 0
      fi
    else
      CLAUDE_FLEET_AUTH_HOST="${hint}"
    fi
  fi
  if [ -n "${CLAUDE_FLEET_AUTH_HOST}" ] && [ -d "${CLAUDE_FLEET_AUTH_HOST}" ]; then
    CLAUDE_FLEET_AUTH_HOST="$(cd -P "${CLAUDE_FLEET_AUTH_HOST}" && pwd)"
    CLAUDE_FLEET_AUTH_ARGS=(-v "${CLAUDE_FLEET_AUTH_HOST}:${CLAUDE_FLEET_AUTH_DEST}")
  else
    echo "serve-container: NOTE — fleet-auth directory is absent; Claude login unavailable." >&2
  fi
}

REPLACE=0
DRY_RUN=0
FLEET_AUTH_PLAN_ONLY=0
INSTANCE_MOUNT_PLAN_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --instance) INSTANCE_NAME="${2:?--instance needs a name}"; shift 2 ;;
    --replace)   REPLACE=1; shift ;;
    --dry-run)   DRY_RUN=1; shift ;;
    --fleet-auth-plan) FLEET_AUTH_PLAN_ONLY=1; shift ;;
    --instance-mount-plan) INSTANCE_MOUNT_PLAN_ONLY=1; shift ;;
    --tag)       TAG="${2:?--tag needs a value}"; REF="${REGISTRY}.azurecr.io/${IMAGE}:${TAG}"; shift 2 ;;
    -h|--help)   sed -n '1,80p' "$0"; exit 0 ;;
    *)           echo "serve-container: unknown argument $1" >&2; exit 2 ;;
  esac
done

if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ] || [ "${RMD_INSTANCE_REGISTRY+x}" = x ]; then
  if [ ! -r "${SCRIPT_ROOT}/deploy/recycle-container.sh" ]; then
    echo "serve-container: REFUSING -- selected registry unavailable (reader_unavailable)." >&2
    exit 2
  fi
  source "${SCRIPT_ROOT}/deploy/recycle-container.sh"
  selected_registry_init "${SCRIPT_ROOT}" "${INSTANCE_NAME}" serve-container
  selected_registry_diagnostics
fi

registry_field() {
  local field="$1" input="${INSTANCE_REGISTRY}"
  if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then input=/dev/stdin; fi
  awk -v wanted_instance="${INSTANCE_NAME}" -v wanted_field="${field}" '
    $0 == "  " wanted_instance ":" { inside = 1; next }
    inside && $0 ~ /^  [A-Za-z0-9_.-]+:$/ { inside = 0 }
    inside && $0 ~ "^    " wanted_field ":" {
      sub("^    " wanted_field ": *", "")
      print
      exit
    }
  ' "$input" <<< "${SELECTED_REGISTRY_TEXT-}"
}

if [ -n "${INSTANCE_NAME}" ]; then
  case "${INSTANCE_NAME}" in
    *[!a-zA-Z0-9_.-]*|"")
      echo "serve-container: REFUSING — instance name is not Docker-safe: ${INSTANCE_NAME}" >&2
      exit 2
      ;;
  esac
  if [ ! -r "${INSTANCE_REGISTRY}" ]; then
    echo "serve-container: REFUSING — instance registry is not readable: ${INSTANCE_REGISTRY}" >&2
    echo "  Set RMD_INSTANCE_REGISTRY to the daemon registry used by the host installers." >&2
    exit 1
  fi
  INSTANCE_REPO="$(registry_field repo)"
  INSTANCE_GITHUB_REPO="$(registry_field github_repo)"
  INSTANCE_STATE_DIR="$(registry_field state_dir)"
  DAEMON_CONTAINER="$(registry_field container_name)"
  INSTANCE_IMAGE="$(registry_field image)"
  for pair in "repo:${INSTANCE_REPO}" "state_dir:${INSTANCE_STATE_DIR}" "container_name:${DAEMON_CONTAINER}" "image:${INSTANCE_IMAGE}"; do
    field="${pair%%:*}"
    value="${pair#*:}"
    if [ -z "${value}" ]; then
      echo "serve-container: REFUSING — instance '${INSTANCE_NAME}' is missing '${field}' in ${INSTANCE_REGISTRY}." >&2
      exit 2
    fi
  done
  DAEMON_REPO="${INSTANCE_REPO}"
  REF="${INSTANCE_IMAGE}"
  CONTAINER_NAME="${RMD_SERVE_CONTAINER:-remudero-${INSTANCE_NAME}-serve}"
  case "${INSTANCE_NAME}" in
    core) INSTANCE_PORT=4317 ;;
    site) INSTANCE_PORT=4318 ;;
    console) INSTANCE_PORT=4319 ;;
    *) INSTANCE_PORT="" ;;
  esac
  if [ -n "${SERVE_PORT_OVERRIDE}" ]; then
    SERVE_PORT="${SERVE_PORT_OVERRIDE}"
  elif [ -n "${INSTANCE_PORT}" ]; then
    SERVE_PORT="${INSTANCE_PORT}"
  else
    echo "serve-container: REFUSING — instance '${INSTANCE_NAME}' needs RMD_SERVE_PORT." >&2
    exit 2
  fi
fi

DAEMON_REPO_DIR="${STATE_MOUNT_DEST}/${DAEMON_REPO}"
if [ -n "${INSTANCE_NAME}" ]; then SERVE_SUPERVISOR=off; fi

if [ "${FLEET_AUTH_PLAN_ONLY}" -eq 1 ]; then
  claude_fleet_auth_plan
  if [ "${#CLAUDE_FLEET_AUTH_ARGS[@]}" -gt 0 ]; then
    printf 'bind\t%s\t%s\n' "${CLAUDE_FLEET_AUTH_HOST}" "${CLAUDE_FLEET_AUTH_DEST}"
  fi
  exit 0
fi

# ── 1. REFUSE TO RUN INSIDE A CONTAINER ─────────────────────────────────────────────────────────
# Same refusal, same reason, as recycle-container.sh section 1: this file is COPYed into the image
# incidentally and a run from in there would be operating on the docker socket of a host it cannot
# see, or on nothing at all.
if [ -f "${DOCKERENV_PATH}" ]; then
  echo "serve-container: REFUSING — this is running INSIDE a container (${DOCKERENV_PATH} exists)." >&2
  echo "  Run it from the host shell. deploy/Dockerfile copies this file in incidentally; that copy" >&2
  echo "  is never the invocation path." >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "serve-container: REFUSING — no docker on PATH." >&2
  exit 1
fi

# ── 2. THE NETWORK MUST ALREADY EXIST, AND THIS SCRIPT DOES NOT CREATE IT ───────────────────────
# Part 2 of the header: name resolution is the whole mechanism, and it is a property of the
# network, not of this container. Creating one silently would produce a NEW empty network with the
# right name and the tunnel on the old one — a console that resolves nothing, reported as success.
if ! docker network inspect "${NETWORK}" >/dev/null 2>&1; then
  echo "serve-container: REFUSING — docker network ${NETWORK} does not exist." >&2
  echo "  The tunnel resolves this container BY NAME over that network; a console anywhere else is" >&2
  echo "  unreachable no matter how it binds. Create it deliberately, then re-run:" >&2
  echo "    docker network create ${NETWORK}" >&2
  exit 1
fi

# ── 3. THE STATE MOUNT MUST BE THE DAEMON'S, NOT A LOOKALIKE ────────────────────────────────────
# The console renders the fleet it can READ. Pointed at a different tree it comes up healthy and
# shows a different fleet's board — the hardest failure here to see, because nothing errors. So the
# source of truth is the LIVE daemon container's own mount, read off it rather than retyped; an
# explicit RMD_STATE_DIR must AGREE with it when a daemon exists, and only stands alone when no
# daemon does (a first-run host, where there is nothing to disagree with).
DAEMON_STATE_DIR=""
if docker inspect "${DAEMON_CONTAINER}" >/dev/null 2>&1; then
  DAEMON_STATE_DIR="$(docker inspect "${DAEMON_CONTAINER}" \
    --format "{{range .Mounts}}{{if eq .Destination \"${STATE_MOUNT_DEST}\"}}{{.Source}}{{end}}{{end}}" 2>/dev/null || true)"
fi
STATE_DIR="${RMD_STATE_DIR:-${DAEMON_STATE_DIR:-${INSTANCE_STATE_DIR:-${HOME:-/root}/rmd-state}}}"
if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ] && [ "${STATE_DIR}" != "${INSTANCE_STATE_DIR}" ]; then
  selected_registry_refuse target_missing_or_mismatched
  exit 2
fi

if [ -n "${DAEMON_STATE_DIR}" ] && [ "${STATE_DIR}" != "${DAEMON_STATE_DIR}" ]; then
  echo "serve-container: REFUSING — the state mount disagrees with the running daemon." >&2
  echo "  ${DAEMON_CONTAINER} mounts: ${DAEMON_STATE_DIR}" >&2
  echo "  this run would mount:      ${STATE_DIR}" >&2
  echo "  A console on a different tree renders a different fleet and reports no error at all." >&2
  exit 1
fi
if [ ! -d "${STATE_DIR}" ]; then
  echo "serve-container: REFUSING — state dir ${STATE_DIR} does not exist." >&2
  echo "  Set RMD_STATE_DIR to the tree the fleet actually uses." >&2
  exit 1
fi

SERVE_DAEMON_CHECKOUT="${STATE_DIR}/remudero" # W1-T9617: scratch-checkouts on moves both code dirs (scratch-mounts.sh)
if [ -f "${SCRIPT_ROOT}/deploy/scratch-mounts.sh" ]; then
  . "${SCRIPT_ROOT}/deploy/scratch-mounts.sh"
  if [ -z "${RMD_SERVE_REPO_DIR:-}" ] && SERVE_SCRATCH_REPO_DIR="$(scratch_code_dir "${STATE_DIR}" "${CONTAINER_NAME}")"; then
    SERVE_REPO_DIR="${SERVE_SCRATCH_REPO_DIR}"
  fi
  SERVE_DAEMON_CHECKOUT="$(scratch_daemon_checkout "${STATE_DIR}" "${DAEMON_CONTAINER}")" || SERVE_DAEMON_CHECKOUT="${STATE_DIR}/remudero"
fi

INSTANCE_STATE_BASE="/home/node/rmd-instances"
INSTANCE_STATE_ARGS=()
list_registry_state_dirs() {
  awk '
    { sub(/[[:space:]]+#.*/, "") }
    /^[[:space:]]*$/ { next }
    /^[^ ]/ { if (name != "") print name, dir, retired, container; name = ""; inside = ($0 ~ /^instances:[[:space:]]*$/); next }
    inside && $0 ~ /^  [A-Za-z0-9_-]+:[[:space:]]*$/ {
      if (name != "") print name, dir, retired, container
      name = $1; sub(/:$/, "", name); dir = "-"; retired = "false"; container = "-"; next
    }
    inside && name != "" && $0 ~ /^    state_dir:/ { dir = $2 }
    inside && name != "" && $0 ~ /^    retired:/ { retired = $2 }
    inside && name != "" && $0 ~ /^    container_name:/ { container = $2 }
    END { if (name != "") print name, dir, retired, container }
  ' "$1"
}
# W1-T12126: managed repos may overlay a foreign daemon's durable root.
# Read only Mounts from its declared container; never infer repos from a code checkout.
FOREIGN_REPOS_NAMES=() FOREIGN_REPOS_DIRS=() FOREIGN_REPOS_CONTAINERS=() FOREIGN_REPOS_SNAPSHOTS=()
FOREIGN_REPOS_REGISTRY_ROWS=""
foreign_repos_snapshot() {
  local state_dir="$1" container="$2" mounts=""
  if [ "$container" = "-" ]; then
    if declare -F scratch_enabled >/dev/null 2>&1 && scratch_enabled; then
      printf '%s\n' unavailable
    else
      printf '%s\n' legacy
    fi
    return 0
  fi
  case "$container" in ""|-*|*[!A-Za-z0-9_.-]*)
    echo "serve-container: REFUSING — foreign repos container name is unavailable or malformed." >&2
    return 1 ;;
  esac
  if ! mounts="$(docker inspect "$container" --format '{{json .Mounts}}' 2>/dev/null)"; then
    printf '%s\n' unavailable
    return 0
  fi
  # W1-T12192: the scratch plan binds the coverage overlay below repos in every daemon container.
  # That one bind is a known placement. Every other mount below repos still refuses.
  node - "$state_dir" "$mounts" "${SCRATCH_REPOS_COVERAGE_DEST:-}" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
try {
  const root = "/home/node/Remudero", repos = root + "/repos";
  const validPath = value => typeof value === "string" && path.isAbsolute(value) &&
    !/[\r\n\t:|]/.test(value) && path.normalize(value) === value;
  const mounts = JSON.parse(process.argv[3]);
  if (!Array.isArray(mounts) || mounts.some(m => !m || !validPath(m.Destination)))
    throw Error("malformed Mounts");
  const roots = mounts.filter(m => m.Destination === root);
  const relevant = mounts.filter(m => m.Destination === repos || repos.startsWith(m.Destination + "/"));
  const below = mounts.filter(m => m.Destination.startsWith(repos + "/"));
  const overlayDest = process.argv[4] || "";
  const knownOverlay = m => m.Destination === overlayDest && m.Type === "bind" && validPath(m.Source);
  if (roots.length !== 1 || relevant.some(m => m.Type !== "bind" || !validPath(m.Source)) ||
      new Set(relevant.map(m => m.Destination)).size !== relevant.length ||
      below.length > 1 || !below.every(knownOverlay))
    throw Error("ambiguous or unsupported repos placement");
  const directory = p => {
    const canonical = fs.realpathSync(p), st = fs.statSync(canonical);
    if (!validPath(canonical) || !st.isDirectory()) throw Error("repos source is not a directory");
    fs.accessSync(canonical, fs.constants.R_OK | fs.constants.X_OK);
    return [canonical, st.dev + ":" + st.ino];
  };
  const registryRoot = directory(process.argv[2]), mountedRoot = directory(roots[0].Source);
  if (registryRoot[0] !== mountedRoot[0] || registryRoot[1] !== mountedRoot[1]) throw Error("declared instance root disagrees with Mounts");
  const selected = relevant.sort((a, b) => b.Destination.length - a.Destination.length)[0];
  if (!selected) throw Error("repos source is absent");
  const source = directory(selected.Source + repos.slice(selected.Destination.length));
  // Directory identity, not mtime: normal repository writes are not placement drift.
  console.log([source[0], source[1], mountedRoot[0], mountedRoot[1], selected.Destination].join("\t"));
} catch (error) {
  console.error("serve-container: REFUSING — foreign repos placement unavailable: " + error.message);
  process.exitCode = 1;
}
NODE
}

# W1-T19316 -- A DAEMON CONTAINER THAT IS BEING SWAPPED IS NOT A CHANGED PLACEMENT. A recycle leaves its container
# absent for a few seconds. On 2026-12-27 one such swap between two readings failed a serve replace, and the failure held
# the next one for an hour. Such a replace is now held, and the next tick asks again. A hold says that the old console was
# left untouched, so it is given only while that is true: not once docker stop has run.
SERVE_OLD_STOPPED=0
foreign_repos_recheck() {
  local i current=""
  [ -n "$FOREIGN_REPOS_REGISTRY_ROWS" ] || return 0
  if [ "$(list_registry_state_dirs "$INSTANCE_REGISTRY")" != "$FOREIGN_REPOS_REGISTRY_ROWS" ]; then
    echo "serve-container: REFUSING — foreign repos registry placement changed; launch refused." >&2
    exit 1
  fi
  for ((i=0; i<${#FOREIGN_REPOS_NAMES[@]}; i++)); do
    if ! current="$(foreign_repos_snapshot "${FOREIGN_REPOS_DIRS[i]}" "${FOREIGN_REPOS_CONTAINERS[i]}")" ||
       [ "$current" != "${FOREIGN_REPOS_SNAPSHOTS[i]}" ]; then
      if { [ "$current" = unavailable ] || { [ -n "$current" ] && [ "${FOREIGN_REPOS_SNAPSHOTS[i]}" = unavailable ]; }; } &&
         [ "${CONTAINER_EXISTS}" -eq 1 ] && [ "${SERVE_OLD_STOPPED}" -eq 0 ]; then
        serve_replace_hold instance_swap "the ${FOREIGN_REPOS_NAMES[i]} daemon's container was absent at one of two readings, as it is while it is being swapped"
      fi
      echo "serve-container: REFUSING — instance ${FOREIGN_REPOS_NAMES[i]} repos placement changed or became unavailable." >&2
      exit 1
    fi
  done
}
# W1-T14591: the one loop that names the instance mounts a launch adds. `plan` prints each one
# and adds nothing; a launch with --instance mounts none.
instance_mount_rows() {
  [ -z "${INSTANCE_NAME}" ] && [ -r "${INSTANCE_REGISTRY}" ] || return 0
  FOREIGN_REPOS_REGISTRY_ROWS="$(list_registry_state_dirs "${INSTANCE_REGISTRY}")"
  while read -r other_name other_dir other_retired other_container; do
    if [ "${other_name}" = "core" ] || [ "${other_retired}" = "true" ] || [ "${other_dir}" = "${STATE_DIR}" ]; then
      continue
    fi
    if [ "${other_dir}" = "-" ] || [ ! -d "${other_dir}/state" ]; then
      echo "serve-container: NOTE — instance ${other_name}'s state (${other_dir}/state) is absent here; the gateway will answer /v1/i/${other_name}/ as unavailable." >&2
      continue
    fi
    other_repos_snapshot="$(foreign_repos_snapshot "${other_dir}" "${other_container}")" || exit 1
    FOREIGN_REPOS_NAMES+=("${other_name}")
    FOREIGN_REPOS_DIRS+=("${other_dir}")
    FOREIGN_REPOS_CONTAINERS+=("${other_container}")
    FOREIGN_REPOS_SNAPSHOTS+=("${other_repos_snapshot}")
    if [ "${other_repos_snapshot}" = unavailable ]; then
      echo "serve-container: NOTE — instance ${other_name} repos placement unavailable; the gateway will answer /v1/i/${other_name}/ as unavailable." >&2
      continue
    fi
    if [ "${1:-}" = plan ]; then
      printf 'instance\t%s\t%s\n' "${other_name}" "${INSTANCE_STATE_BASE}/${other_name}"
      continue
    fi
    INSTANCE_STATE_ARGS+=(-v "${other_dir}:${INSTANCE_STATE_BASE}/${other_name}:ro" -v "${other_dir}/state:${INSTANCE_STATE_BASE}/${other_name}/state")
    if [ "${other_repos_snapshot}" != legacy ]; then
      other_repos_source="${other_repos_snapshot%%$'\t'*}"
      if [ "${other_repos_source}" != "${other_dir%/}/repos" ]; then
        INSTANCE_STATE_ARGS+=(-v "${other_repos_source}:${INSTANCE_STATE_BASE}/${other_name}/repos:ro")
      fi
    fi
    { ! declare -F registry_shadow_mount_root >/dev/null 2>&1 || registry_shadow_mount_root "${other_dir}"; }
    echo "serve-container: instance ${other_name} state ${other_dir} mounted at ${INSTANCE_STATE_BASE}/${other_name} (read-only except state/)"
  done <<< "${FOREIGN_REPOS_REGISTRY_ROWS}"
}

if [ "${INSTANCE_MOUNT_PLAN_ONLY}" -eq 1 ]; then
  instance_mount_rows plan
  exit 0
fi

# ── W1-T13278: A REPLACE SWAPS IN A WARM REPLACEMENT BEFORE THE OLD CONSOLE STOPS ────────────────
# Inside one container the supervisor already hands serve over with no gap; a container replace
# (an image deploy, a policy change) stopped the only listener and the console was dark through a
# cold boot (2026-11-15 to 11-17: 13 replaces, each about 75 s of refused or 503 answers). With the
# switch on, the replacement starts as ${CONTAINER_NAME}-next OFF the tunnel's network, is polled
# from inside until its active generation answers /v1/ready and every smoke route with 200 (the
# supervisor's own standby check), then joins the network under the alias the tunnel resolves.
# Only then is the old container stopped, and the replacement renamed to the name every other
# tool uses. Docker's embedded DNS answers the alias with both while both run, so no request
# finds nobody (measured on Docker 29.10: 0 failed of about 1,000 requests across four swaps,
# against 9 to 11 failed for one plain restart). A replacement not ready inside the bound is
# removed and the old container keeps serving (`serve.recycle_aborted`).
# The replacement runs beside the live container, so it gets its own code checkout, generations
# dir and /tmp: the colour (label rmd.serve.color, absent is blue) alternates on each swap, and
# green's dirs are blue's with a -green suffix.
# INVARIANT switch-off-is-today: with RMD_SERVE_BLUE_GREEN unset and no switch file, every
# argument and step below is what it was before this block.
SERVE_BLUE_GREEN_MODE="${RMD_SERVE_BLUE_GREEN:-auto}"
SERVE_BLUE_GREEN_SWITCH="${RMD_SERVE_BLUE_GREEN_SWITCH:-/etc/remudero/serve-blue-green.on}"
SERVE_NEXT_NAME="${CONTAINER_NAME}-next"
SERVE_COLOR_LABEL="rmd.serve.color"
# BACKSTOP: the supervisor's STANDBY_READY_BOUND_MS (330 s), about 5x the slowest boot measured.
SERVE_BLUE_GREEN_READY_S="${RMD_SERVE_BLUE_GREEN_READY_S:-330}"
SERVE_STANDBY_READY_S=330
SERVE_BLUE_GREEN_POLL_S="${RMD_SERVE_BLUE_GREEN_POLL_S:-3}"
SERVE_BLUE_GREEN_WARM_NETWORK="${RMD_SERVE_BLUE_GREEN_WARM_NETWORK:-bridge}"
# The supervisor's SMOKE_PATHS (src/lib/serve-supervisor.ts); a test holds the two lists equal.
SERVE_SMOKE_PATHS=(/v1/version /v1/status /v1/views/versions)
serve_blue_green_switch_on() {
  case "${SERVE_BLUE_GREEN_MODE}" in
    on) return 0 ;;
    off) return 1 ;;
  esac
  # Like the scratch switches, a test process never reads the host's real switch file.
  [ -z "${NODE_TEST_CONTEXT:-}" ] || [ -n "${RMD_SERVE_BLUE_GREEN_SWITCH:-}" ] || return 1
  [ -e "${SERVE_BLUE_GREEN_SWITCH}" ]
}
SERVE_BLUE_GREEN=0
SERVE_LIVE_COLOR=blue
SERVE_NEXT_COLOR=blue
SERVE_COLOR_SUFFIX=""
if serve_blue_green_switch_on; then
  if [ "${DRY_RUN}" -ne 1 ] && ! docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1 &&
    [ "$(docker inspect --format '{{.State.Running}}' "${SERVE_NEXT_NAME}" 2>/dev/null || true)" = "true" ] &&
    docker rename "${SERVE_NEXT_NAME}" "${CONTAINER_NAME}"; then
    # A swap that ended between removing the old console and the rename left the replacement
    # serving under the alias alone (edge-heal would otherwise start a second console beside it).
    # Finishing the rename makes it the console; nothing is replaced.
    echo "serve-container: finished an interrupted swap — ${SERVE_NEXT_NAME} is now ${CONTAINER_NAME}; run again to replace it" >&2
    exit 0
  elif [ "${REPLACE}" -ne 1 ] || [ -n "${INSTANCE_NAME}" ] || [ "${SERVE_SUPERVISOR}" != "on" ]; then
    echo "serve-container: blue-green swap not used — it needs --replace of the core console with the supervisor on" >&2
  elif [ "$(docker inspect --format '{{.State.Running}}' "${CONTAINER_NAME}" 2>/dev/null || true)" != "true" ]; then
    echo "serve-container: blue-green swap not used — ${CONTAINER_NAME} is not running, so there is no console to keep up" >&2
  else
    SERVE_BLUE_GREEN=1
    SERVE_LIVE_COLOR="$(docker inspect --format "{{index .Config.Labels \"${SERVE_COLOR_LABEL}\"}}" "${CONTAINER_NAME}" 2>/dev/null || true)"
    [ "${SERVE_LIVE_COLOR}" = green ] || SERVE_LIVE_COLOR=blue
    if [ "${SERVE_LIVE_COLOR}" = green ]; then SERVE_NEXT_COLOR=blue; else SERVE_NEXT_COLOR=green; SERVE_COLOR_SUFFIX="-green"; fi
    SERVE_REPO_DIR="${SERVE_REPO_DIR}${SERVE_COLOR_SUFFIX}"
    echo "serve-container: blue-green swap ON — live ${CONTAINER_NAME} is ${SERVE_LIVE_COLOR}; the replacement is ${SERVE_NEXT_COLOR}, code ${SERVE_REPO_DIR}"
  fi
fi

{ ! declare -F registry_shadow_mount_root >/dev/null 2>&1 || registry_shadow_mount_root "${STATE_DIR}" "${SERVE_REPO_DIR}" "${SERVE_GENS_DIR}"; }
if [ -L "${SERVE_REPO_DIR}" ]; then
  echo "serve-container: REFUSING — RMD_SERVE_REPO_DIR must be a real directory, not a symlink." >&2
  echo "  A symlink can silently resolve back to the daemon checkout and reintroduce the shared-code race." >&2
  exit 1
fi
if [ -e "${SERVE_REPO_DIR}" ] && [ ! -d "${SERVE_REPO_DIR}" ]; then
  echo "serve-container: REFUSING — RMD_SERVE_REPO_DIR exists but is not a directory: ${SERVE_REPO_DIR}" >&2
  exit 1
fi
if [ -d "${SERVE_REPO_DIR}" ] && { [ "$(cd -P "${SERVE_REPO_DIR}" && pwd)" = "$(cd -P "${STATE_DIR}/remudero" 2>/dev/null && pwd)" ] ||
   [ "$(cd -P "${SERVE_REPO_DIR}" && pwd)" = "$(cd -P "${SERVE_DAEMON_CHECKOUT}" 2>/dev/null && pwd)" ]; }; then
  echo "serve-container: REFUSING — serve code directory is the daemon checkout: ${SERVE_REPO_DIR}" >&2
  echo "  Give serve its own checkout; state stays shared, loaded code must not." >&2
  exit 1
fi

# ── 4. GH_TOKEN — CAPTURED, NEVER RETYPED, NEVER PRINTED ────────────────────────────────────────
# The console reads GitHub for the board. The token exists only in an environment: this shell's, or
# the live daemon container's (deploy/entrypoint.sh deliberately never writes it to disk). Prefer
# the shell's and fall back to the daemon's. THE CREDENTIAL DECISION IS DEFERRED until after the App
# inputs are resolved below: a complete App identity plus a readable key is itself a durable
# credential and mints GH_TOKEN in-process, so requiring a second static token would make App-only
# deployments impossible. A launch with neither form still refuses before touching the container.
GH_TOKEN_SOURCE="the invoking shell"
if [ -z "${GH_TOKEN:-}" ] && [ -n "${DAEMON_STATE_DIR}" ]; then
  CAPTURED="$(docker inspect "${DAEMON_CONTAINER}" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
    | sed -n 's/^GH_TOKEN=//p' | head -1 || true)"
  if [ -n "${CAPTURED}" ]; then
    GH_TOKEN="${CAPTURED}"
    GH_TOKEN_SOURCE="captured from ${DAEMON_CONTAINER}"
  fi
  unset CAPTURED
fi
# ── 4b. GH_APP_* — OPTIONAL, CAPTURED THE SAME WAY, NEVER REFUSED (W1-T2269) ────────────────────
# `src/lib/github-app.ts`'s `startInstallationTokenRefresh` lets the console mint its OWN
# installation tokens in-process, straight from GitHub's token-exchange endpoint — it never asks
# the daemon for one (a design constraint: a renewal path that reached INTO the daemon would make
# the console's `--restart=unless-stopped` lifetime depend on the daemon's, exactly what these two
# containers are split apart to avoid — see this file's own "WHY IT IS A SEPARATE CONTAINER" note
# above). Captured the SAME way GH_TOKEN is above — prefer this shell's own, else whatever the
# live daemon container's environment carries — because that IS how the running console holds
# these three today: inherited from whoever's shell happened to launch it, never from a committed
# script. This closes that: any launch through THIS script now carries them the same way GH_TOKEN
# always has, rather than only when the launching operator's shell happened to.
#
# ABSENT IS NOT REFUSED, on any of the three — mirrors `startInstallationTokenRefresh`'s own
# contract exactly: a console with none of them set starts and serves precisely as it did before
# this task, `GH_TOKEN` (whatever it holds at spawn) keeps authenticating every `gh`/`git` call,
# and the operator sees an explicit "static (no renewal configured)" chip on the board rather than
# a silent behaviour change. W1-T2778 resolves the configured path to one readable HOST file and
# mounts only that file below. If it cannot, the launch still degrades the same graceful way:
# `refreshInstallationToken` reports "private key unreadable", ledgers it, and leaves `GH_TOKEN`
# exactly as it found it — never a boot failure, never a masked one either (see the board chip).
for VAR_NAME in GH_APP_ID GH_APP_INSTALLATION_ID GH_APP_PRIVATE_KEY_PATH; do
  CURRENT="${!VAR_NAME:-}"
  if [ -n "${CURRENT}" ]; then
    export "${VAR_NAME}"
    echo "serve-container: ${VAR_NAME} from the invoking shell (value never printed, never written to disk)"
  elif [ -n "${DAEMON_STATE_DIR}" ]; then
    CAPTURED="$(docker inspect "${DAEMON_CONTAINER}" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null \
      | sed -n "s/^${VAR_NAME}=//p" | head -1 || true)"
    if [ -n "${CAPTURED}" ]; then
      printf -v "${VAR_NAME}" '%s' "${CAPTURED}"
      export "${VAR_NAME}"
      echo "serve-container: ${VAR_NAME} captured from ${DAEMON_CONTAINER} (value never printed, never written to disk)"
    fi
    unset CAPTURED
  fi
done
unset CURRENT VAR_NAME

# A value captured from remudero-daemon names a path in THAT container's mount namespace. Passing
# it through unchanged was W1-T2778's measured defect: Serve had all three env names, no `.claude`
# mount, and therefore no readable key. Translate through the daemon's ACTUAL mounts rather than
# assuming where the operator keeps credentials on the host. Longest destination wins so a nested
# mount is never shadowed by a broader parent. Paths are metadata, not secret material; key CONTENT
# is never read here.
# ── W1-T2834: THE KEY'S HOST PATH IS CONFIGURATION, NOT AN INFERENCE ABOUT A SIBLING ────────────
#
# `daemon_host_path_for` inspects `remudero-daemon` ONCE, at docker-run time, and is never
# re-evaluated. MEASURED 2026-09-04: nine consecutive `github_app.token_refresh_failed` rows from
# 17:20:03Z, reason `private key unreadable`, one every five minutes for over an hour, with NO RED
# CHECK ANYWHERE. The daemon's process started 16:54:23Z and serve launched 16:54:54Z — thirty-one
# seconds apart, on a day the daemon was crash-looping — so serve almost certainly inspected a
# container mid-creation and saw an absent or incomplete mount table. That cannot be proven now
# (the container is gone), but it explains why every precondition holds today while the launch
# failed, and restarting serve only re-runs the same one-shot resolution against whatever the
# daemon happens to be doing at that second.
#
# THREE SHAPES WERE WEIGHED. Re-evaluating at USE time removes the race but puts container-topology
# knowledge — a `docker inspect` — on a live path inside a container that has no docker socket.
# FAILING LOUDLY is the smallest change and the wrong one: the degrade is deliberate, GH_TOKEN is a
# real fallback, and refusing to start the console over a credential it can live without is a worse
# failure than the one it replaces. DECOUPLING is what ships: take the host path from configuration
# directly, and keep the sibling inspection as a FALLBACK HINT. The race is removed rather than
# narrowed, no socket is needed, and the graceful degrade survives for hosts with no key at all.
APP_KEY_DEGRADED=0
APP_KEY_HOST_DECLARED="${RMD_GH_APP_PRIVATE_KEY_HOST_PATH:-}"
APP_PRIVATE_KEY_ARGS=()
APP_KEY_DECLARED="${GH_APP_PRIVATE_KEY_PATH:-}"
APP_KEY_HOST=""
APP_KEY_SOURCE=""
if [ -n "${APP_KEY_HOST_DECLARED}" ]; then
  # FIRST, AND WITHOUT ASKING ANOTHER CONTAINER ANYTHING. An operator who states the host path is
  # not overridden by a mount table, and is not made to depend on the daemon being up.
  APP_KEY_HOST="${APP_KEY_HOST_DECLARED}"
  APP_KEY_SOURCE="RMD_GH_APP_PRIVATE_KEY_HOST_PATH"
fi
if [ -z "${APP_KEY_HOST}" ] && [ -n "${APP_KEY_DECLARED}" ]; then
  if [ -f "${APP_KEY_DECLARED}" ] && [ -s "${APP_KEY_DECLARED}" ] && [ -r "${APP_KEY_DECLARED}" ]; then
    APP_KEY_HOST="${APP_KEY_DECLARED}"
    APP_KEY_SOURCE="GH_APP_PRIVATE_KEY_PATH (already a host path)"
  elif [ -n "${DAEMON_STATE_DIR}" ]; then
    APP_KEY_HOST="$(daemon_host_path_for "${APP_KEY_DECLARED}" || true)"
    [ -n "${APP_KEY_HOST}" ] && APP_KEY_SOURCE="${DAEMON_CONTAINER} mount table (fallback hint)"
  fi
fi
if [ -n "${APP_KEY_DECLARED}" ] || [ -n "${APP_KEY_HOST_DECLARED}" ]; then
  if [ -n "${APP_KEY_HOST}" ] && [ -f "${APP_KEY_HOST}" ] && [ -s "${APP_KEY_HOST}" ] && [ -r "${APP_KEY_HOST}" ]; then
    APP_PRIVATE_KEY_ARGS=(-v "${APP_KEY_HOST}:${APP_PRIVATE_KEY_MOUNT_DEST}:ro")
    GH_APP_PRIVATE_KEY_PATH="${APP_PRIVATE_KEY_MOUNT_DEST}"
    export GH_APP_PRIVATE_KEY_PATH
    echo "serve-container: GitHub App private key mounted as one read-only file, resolved from ${APP_KEY_SOURCE} (content never read or printed)"
  else
    APP_KEY_HOST=""
    # W1-T2834 — THE PATH IS DELIBERATELY RETAINED, AND THAT IS W1-T2778'S RULING, NOT AN
    # OVERSIGHT. Blanking it here was tried and REVERTED: W1-T2778's own tests assert "the
    # refresher retains the unreadable path so its existing telemetry names the failure", so
    # emptying it would delete the signal `refreshInstallationToken` reports the failure WITH, and
    # overturn a ratified decision from inside a task that never argued for it. This task's own
    # design weighed exactly three shapes and recommended DECOUPLING — the explicit host path
    # above — not a change to what the degrade exports.
    #
    # WHAT WAS ACTUALLY WRONG WAS THE SILENCE. Nine `github_app.token_refresh_failed` rows an hour
    # produced no line any human or check would see; the WARNING below is that line.
    APP_KEY_DEGRADED=1
    echo "serve-container: NOTE — configured GitHub App private key is unreadable or cannot be resolved through ${DAEMON_CONTAINER}'s mounts." >&2
    echo "  Not a refusal: GH_TOKEN remains the fallback, and the declared path is passed through so" >&2
    echo "  the refresher's own telemetry names the failure (W1-T2778)." >&2
  fi
fi

# W1-T2834 — WHAT THE CONTAINER WILL ACTUALLY RECEIVE, STATED. `-e GH_APP_PRIVATE_KEY_PATH` passes
# the NAME only, so the value is invisible in the printed `docker run` and a reader (or a test)
# cannot tell a mounted key from an unmountable path carried through. This line is the effective
# value, which is the thing that decides whether token refresh can work. It is a PATH, never key
# material — the same class of metadata this script already prints for every other mount.
echo "serve-container: GH_APP_PRIVATE_KEY_PATH -> ${GH_APP_PRIVATE_KEY_PATH:-(empty — App auth unconfigured)}"

# W1-T2834 — THE SILENT HALF, REMOVED. What made this cost an hour was not the degrade; it was that
# the degrade produced no line anywhere a human or a check could read. This is a WARNING and not a
# FAIL — the same shape the tunnel check below uses — because GH_TOKEN is a working fallback and
# the console is up. It is emitted HERE rather than in the post-launch section because `--dry-run`
# exits before that section: a preview must show this, and a test must be able to reach it without
# launching a container.
if [ "${APP_KEY_DEGRADED}" -ne 0 ]; then
  echo "serve-container: WARNING — GitHub App private key NOT mounted; App auth is unconfigured in this container." >&2
  echo "  GH_TOKEN is carrying authentication. Serve will report token refresh failing against the" >&2
  echo "  declared path (W1-T2778's telemetry) until this is resolved — that reporting is the" >&2
  echo "  symptom, and THIS line is the cause it never had." >&2
  echo "  To restore App auth WITHOUT depending on ${DAEMON_CONTAINER} being up and settled:" >&2
  echo "    RMD_GH_APP_PRIVATE_KEY_HOST_PATH=<host path to the pem> ./deploy/serve-container.sh" >&2
fi

# W1-T2836: decide whether the launch has A CREDENTIAL only after both credential forms have been
# measured. This is the same boundary recycle-container.sh already enforces for the daemon: a
# static GH_TOKEN is usable immediately; a complete App identity with a readable mounted key is
# durable and mints its own token at process start. In the latter case define GH_TOKEN as empty so
# Docker's name-only `-e GH_TOKEN` remains deterministic and no stale token is invented. A partial
# or unreadable App configuration is not a credential and cannot weaken the original refusal.
if [ -n "${GH_TOKEN:-}" ]; then
  export GH_TOKEN
  echo "serve-container: GH_TOKEN ${GH_TOKEN_SOURCE} (value never printed, never written to disk)"
elif [ -n "${GH_APP_ID:-}" ] && [ -n "${GH_APP_INSTALLATION_ID:-}" ] && [ -n "${APP_KEY_HOST}" ]; then
  GH_TOKEN=""
  export GH_TOKEN
  echo "serve-container: no static GH_TOKEN; GitHub App auth is fully configured and will mint in-process"
else
  echo "serve-container: REFUSING — no GH_TOKEN is available, and GitHub App auth is not usable either." >&2
  echo "  Provide a static GH_TOKEN, or configure GH_APP_ID, GH_APP_INSTALLATION_ID, and a readable" >&2
  echo "  GH_APP_PRIVATE_KEY_PATH. Nothing has been changed." >&2
  exit 1
fi
unset APP_KEY_DECLARED APP_KEY_HOST APP_KEY_HOST_DECLARED APP_KEY_SOURCE APP_KEY_DEGRADED

# ── 4c. THE ACCOUNT FILE — MOUNTED READ-ONLY WHEN PRESENT, NEVER REFUSED WHEN ABSENT (W1-T2434) ──
# See the header note for the defect this closes. `-f` (a regular file, not a directory) is the
# right test: `~/.claude.json` is a FILE beside `~/.claude/`, never the directory itself, and a
# host where the two got swapped should read as "absent" rather than mount the wrong thing.
claude_fleet_auth_plan
ACCOUNT_FILE_ARGS=()
if [ -f "${CLAUDE_JSON_PATH}" ]; then
  ACCOUNT_FILE_ARGS=(-v "${CLAUDE_JSON_PATH}:${CLAUDE_JSON_MOUNT_DEST}:ro" -e "RMD_ACCOUNT_FILE_PATH=${CLAUDE_JSON_MOUNT_DEST}")
  echo "serve-container: account file ${CLAUDE_JSON_PATH} -> ${CLAUDE_JSON_MOUNT_DEST} (read-only)"
else
  echo "serve-container: NOTE — no account file at ${CLAUDE_JSON_PATH}; the ACCOUNT strip will read unknown." >&2
  echo "  Not a refusal: identity is telemetry, not a serving requirement. Set RMD_CLAUDE_JSON_PATH" >&2
  echo "  if the operator's ~/.claude.json lives somewhere else on this host." >&2
fi

# ── 4d. THE GITHUB WEBHOOK SECRET — MOUNTED READ-ONLY WHEN PRESENT, NEVER REFUSED WHEN ABSENT
# (W1-T2568) — see the header note. `-f`, matching the account-file check above: a regular file,
# never a directory. Reports PRESENCE only — the content is never echoed by this script, by
# `rmd serve`'s own boot banner, or by any ledger line `github-event-wake.ts` writes.
#
# W1-T2837: `--replace` must preserve the old container's explicit one-file secret mount when the
# invoking shell does not repeat its host path. Unlike the account file this secret deliberately
# has no guessed default, so the outgoing container is the only durable launch record available at
# replacement time. Resolve the source by the exact destination before `docker rm`; never mount a
# directory and never override an explicit path supplied for this invocation.
if [ "${REPLACE}" -eq 1 ] && [ -z "${GITHUB_WEBHOOK_SECRET_PATH}" ] && docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1; then
  EXISTING_WEBHOOK_SECRET_SOURCE="$(docker inspect "${CONTAINER_NAME}" \
    --format "{{range .Mounts}}{{if eq .Destination \"${GITHUB_WEBHOOK_SECRET_MOUNT_DEST}\"}}{{.Source}}{{end}}{{end}}" 2>/dev/null || true)"
  if [ -n "${EXISTING_WEBHOOK_SECRET_SOURCE}" ] && [ -f "${EXISTING_WEBHOOK_SECRET_SOURCE}" ]; then
    GITHUB_WEBHOOK_SECRET_PATH="${EXISTING_WEBHOOK_SECRET_SOURCE}"
    echo "serve-container: preserving the existing webhook-secret file mount for replacement"
  fi
  unset EXISTING_WEBHOOK_SECRET_SOURCE
fi
GITHUB_WEBHOOK_SECRET_ARGS=()
if [ -n "${GITHUB_WEBHOOK_SECRET_PATH}" ] && [ -f "${GITHUB_WEBHOOK_SECRET_PATH}" ]; then
  GITHUB_WEBHOOK_SECRET_ARGS=(-v "${GITHUB_WEBHOOK_SECRET_PATH}:${GITHUB_WEBHOOK_SECRET_MOUNT_DEST}:ro" -e "RMD_GITHUB_WEBHOOK_SECRET_FILE=${GITHUB_WEBHOOK_SECRET_MOUNT_DEST}")
  echo "serve-container: github webhook secret ${GITHUB_WEBHOOK_SECRET_PATH} -> ${GITHUB_WEBHOOK_SECRET_MOUNT_DEST} (read-only, content never printed)"
else
  echo "serve-container: NOTE — no github webhook secret mounted; POST /v1/hooks/github ships dark (webhook_not_configured)." >&2
  echo "  Not a refusal: the console starts and serves exactly as before this task. Set" >&2
  echo "  RMD_GITHUB_WEBHOOK_SECRET_PATH to a host file to arm the GitHub-event wake — see" >&2
  echo "  docs/operator-guide.md's webhook commissioning section." >&2
fi

# ── 4d-bis. THE WEBHOOK LISTENER PORT — PASSED WHEN SET, KEPT ACROSS A REPLACE (W1-T15499, for W1-T14986's listener)
# The serve supervisor starts its ack-first webhook listener only when RMD_SERVE_HOOK_PORT is set
# (src/lib/github-hook-listener.ts), so a launch that drops the name turns the listener off with no
# error. Like the webhook secret above, `--replace` keeps the outgoing container's value when the
# invoking shell does not repeat it, so a host update or a blue-green swap never darkens it. An
# explicit value for this invocation always wins; the listener itself names a value that is no port.
SERVE_HOOK_PORT="${RMD_SERVE_HOOK_PORT:-}"
if [ "${REPLACE}" -eq 1 ] && [ -z "${SERVE_HOOK_PORT}" ] && docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1; then
  SERVE_HOOK_PORT="$(docker inspect "${CONTAINER_NAME}" \
    --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^RMD_SERVE_HOOK_PORT=//p' | head -n 1 || true)"
  if [ -n "${SERVE_HOOK_PORT}" ]; then
    echo "serve-container: preserving the existing webhook listener port ${SERVE_HOOK_PORT} for replacement"
  fi
fi
SERVE_HOOK_PORT_ARGS=()
if [ -n "${SERVE_HOOK_PORT}" ]; then
  SERVE_HOOK_PORT_ARGS=(-e "RMD_SERVE_HOOK_PORT=${SERVE_HOOK_PORT}")
  echo "serve-container: webhook listener on port ${SERVE_HOOK_PORT} (POST /v1/hooks/github, off serve's main threads)"
fi

# ── 4e. OPERATOR IDENTITY (serve.operatorIdentity) — as 4c: survives --replace, never printed ──
OPERATOR_IDENTITY_ARGS=()
if [ -f "${OPERATOR_IDENTITY_FILE}" ]; then
  OPERATOR_IDENTITY_ARGS=(-v "${OPERATOR_IDENTITY_FILE}:${OPERATOR_IDENTITY_MOUNT_DEST}:ro" -e "RMD_OPERATOR_IDENTITY_PATH=${OPERATOR_IDENTITY_MOUNT_DEST}")
  echo "serve-container: operator identity ${OPERATOR_IDENTITY_FILE} -> ${OPERATOR_IDENTITY_MOUNT_DEST} (read-only, content never printed)"
else
  echo "serve-container: NOTE — no operator identity file at ${OPERATOR_IDENTITY_FILE}; operator sessions ship dark unless config.json sets serve.operatorIdentity." >&2
  echo "  Not a refusal. Set RMD_OPERATOR_IDENTITY_FILE if the file lives somewhere else on this host." >&2
fi

# ── 4f. INCIDENT INGEST TOKEN (W1-T4412) — as 4e: mounted when present, presence only printed ──
INGEST_TOKEN_ARGS=()
INGEST_TOKEN_STATE="absent"
if [ -f "${INGEST_TOKEN_PATH}" ]; then
  INGEST_TOKEN_ARGS=(-v "${INGEST_TOKEN_PATH}:${INGEST_TOKEN_MOUNT_DEST}:ro" -e "RMD_SERVE_INGEST_TOKEN_FILE=${INGEST_TOKEN_MOUNT_DEST}")
  INGEST_TOKEN_STATE="supplied"
  echo "serve-container: incident ingest token ${INGEST_TOKEN_PATH} -> ${INGEST_TOKEN_MOUNT_DEST} (read-only, content never printed)"
else
  echo "serve-container: NOTE — no incident ingest token at ${INGEST_TOKEN_PATH}; POST /v1/incidents/events accepts only the write bearer, so the site cannot report." >&2
  echo "  Not a refusal. Mint it once with the command in this script's header, or set RMD_INCIDENT_INGEST_TOKEN_PATH." >&2
fi

# ── 4g. DEPLOYMENT CAPABILITY KEY (W1-T2867) — as 4e: mounted when present, presence only printed ──
DEPLOY_CAPABILITY_ARGS=()
DEPLOY_CAPABILITY_KEY_PATH="${RMD_DEPLOY_CAPABILITY_KEY_PATH:-${HOME:-/root}/.config/remudero/deployment-capability-${INSTANCE_NAME:-core}.key}"
if [ -f "${DEPLOY_CAPABILITY_KEY_PATH}" ]; then
  DEPLOY_CAPABILITY_ARGS=(-v "${DEPLOY_CAPABILITY_KEY_PATH}:${DEPLOY_CAPABILITY_KEY_MOUNT_DEST}:ro" -e "RMD_DEPLOY_CAPABILITY_KEY_FILE=${DEPLOY_CAPABILITY_KEY_MOUNT_DEST}")
  echo "serve-container: deployment capability key ${DEPLOY_CAPABILITY_KEY_PATH} -> ${DEPLOY_CAPABILITY_KEY_MOUNT_DEST} (read-only, content never printed)"
else
  echo "serve-container: NOTE — no deployment capability key at ${DEPLOY_CAPABILITY_KEY_PATH}; the console's deployment action stays disabled." >&2
fi

# ── 5. AN EXISTING CONTAINER IS NEVER SILENTLY REPLACED ─────────────────────────────────────────
# Replacing the console is a deliberate act: it is frequently the only surface an operator has on a
# fleet they are away from, and this script is also the natural thing to re-run "just to check".
#
# --dry-run is exempt from the refusal, not from the report: a dry run must stay runnable on the
# host that already HAS a console — that is the host you want to inspect the launch on — so it
# prints what a real run would do AND that a real run would refuse. A --dry-run that exits 1
# because the thing it is describing exists teaches an operator to stop using it.
CONTAINER_EXISTS=0
if docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1; then
  CONTAINER_EXISTS=1
fi
if [ "${CONTAINER_EXISTS}" -eq 1 ] && [ "${REPLACE}" -ne 1 ] && [ "${DRY_RUN}" -ne 1 ]; then
  echo "serve-container: REFUSING — ${CONTAINER_NAME} already exists." >&2
  echo "  Re-run with --replace to stop and remove it first. Nothing has been changed." >&2
  exit 1
fi

instance_mount_rows

RESOURCE_POLICY_SERVE_ARGS=() # W1-T4102: serve's host share; see deploy/resource-policy.sh
RESOURCE_POLICY_SERVE_HIGH_MIB="" # read back from the cgroup after start; see resource_policy_probe_memory_high
if [ -f "${SCRIPT_ROOT}/deploy/resource-policy.sh" ]; then
  . "${SCRIPT_ROOT}/deploy/resource-policy.sh"
  resource_policy_serve_args
  echo "serve-container: resource policy — ${RESOURCE_POLICY_NOTE}"
else
  echo "serve-container: resource policy NOT applied — ${SCRIPT_ROOT}/deploy/resource-policy.sh is absent"
fi

SERVE_REPLACE_ADMISSION="${RMD_SERVE_REPLACE_ADMISSION:-}"
SERVE_REPLACE_HELD_EXIT=75
ADMIT_MEMINFO_PATH="${RMD_SERVE_ADMIT_MEMINFO_PATH:-/proc/meminfo}"
ADMIT_VMSTAT_PATH="${RMD_SERVE_ADMIT_VMSTAT_PATH:-/proc/vmstat}"
ADMIT_PSI_PATH="${RMD_SERVE_ADMIT_PSI_PATH:-/proc/pressure/memory}"
ADMIT_SAMPLE_S="${RMD_SERVE_ADMIT_SAMPLE_S:-1}"

serve_replace_hold() {
  echo "serve-container: HELD (${1}) — ${2}. ${CONTAINER_NAME} was left untouched." >&2
  exit "${SERVE_REPLACE_HELD_EXIT}"
}

admit_number() { [[ "${1}" =~ ^[0-9]+([.][0-9]+)?$ ]]; }

serve_resident_mib() {
  docker stats --no-stream --format '{{.MemUsage}}' "${CONTAINER_NAME}" 2>/dev/null | awk '
    { u = $1; n = u; sub(/[A-Za-z]+$/, "", n); unit = u; sub(/^[0-9.]+/, "", unit)
      f["B"] = 1/1048576; f["KiB"] = 1/1024; f["kB"] = 1000/1048576; f["MiB"] = 1; f["MB"] = 1000000/1048576
      f["GiB"] = 1024; f["GB"] = 1000000000/1048576
      if (n ~ /^[0-9.]+$/ && (unit in f)) { printf "%d\n", n * f[unit]; exit } }'
}

serve_replace_admission() {
  local stage="$1"
  [ "${SERVE_REPLACE_ADMISSION}" = "required" ] || return 0
  [ "${CONTAINER_EXISTS}" -eq 1 ] || return 0
  local reserve="${RMD_SERVE_ADMIT_HOST_RESERVE_MIB:-}" swap_max="${RMD_SERVE_ADMIT_SWAPIN_MAX:-}"
  local some_max="${RMD_SERVE_ADMIT_PSI_SOME_AVG10_MAX:-}" full_max="${RMD_SERVE_ADMIT_PSI_FULL_AVG10_MAX:-}"
  local candidate="${RMD_SERVE_ADMIT_CANDIDATE_MIB:-}"
  local t
  for t in "${reserve}" "${swap_max}" "${some_max}" "${full_max}"; do
    admit_number "${t}" || serve_replace_hold policy_unread "a host budget threshold is missing or not a number (${stage})"
  done
  { admit_number "${candidate}" && [ "${candidate%%.*}" -gt 0 ]; } ||
    serve_replace_hold peak_unknown "no positive candidate cold-start peak was given (${stage})"
  local p1 p2 z1 z2 zbasis avail some full
  p1="$(awk '$1 == "pswpin" { print $2 }' "${ADMIT_VMSTAT_PATH}" 2>/dev/null || true)"
  z1="$(awk '$1 == "zswpin" { print $2; f = 1 } END { if (!f) print 0 }' "${ADMIT_VMSTAT_PATH}" 2>/dev/null || true)"
  sleep "${ADMIT_SAMPLE_S}"
  p2="$(awk '$1 == "pswpin" { print $2 }' "${ADMIT_VMSTAT_PATH}" 2>/dev/null || true)"
  z2="$(awk '$1 == "zswpin" { print $2; f = 1 } END { if (!f) print 0 }' "${ADMIT_VMSTAT_PATH}" 2>/dev/null || true)"
  zbasis="zswpin"
  awk '$1 == "zswpin" { f = 1 } END { exit !f }' "${ADMIT_VMSTAT_PATH}" 2>/dev/null || zbasis="no zswpin line (zswap not compiled in): 0"
  avail="$(awk '$1 == "MemAvailable:" { printf "%d\n", $2 / 1024 }' "${ADMIT_MEMINFO_PATH}" 2>/dev/null || true)"
  some="$(awk '$1 == "some" { for (i = 2; i <= NF; i++) if ($i ~ /^avg10=/) { sub(/^avg10=/, "", $i); print $i } }' "${ADMIT_PSI_PATH}" 2>/dev/null || true)"
  full="$(awk '$1 == "full" { for (i = 2; i <= NF; i++) if ($i ~ /^avg10=/) { sub(/^avg10=/, "", $i); print $i } }' "${ADMIT_PSI_PATH}" 2>/dev/null || true)"
  admit_number "${p1}" && admit_number "${p2}" || serve_replace_hold pressure_unread "${ADMIT_VMSTAT_PATH} pswpin unreadable (${stage})"
  admit_number "${z1}" && admit_number "${z2}" || serve_replace_hold pressure_unread "${ADMIT_VMSTAT_PATH} zswpin unreadable (${stage})"
  admit_number "${avail}" || serve_replace_hold pressure_unread "${ADMIT_MEMINFO_PATH} MemAvailable unreadable (${stage})"
  admit_number "${some}" && admit_number "${full}" || serve_replace_hold pressure_unread "${ADMIT_PSI_PATH} some/full avg10 unreadable (${stage})"
  admit_number "${ADMIT_SAMPLE_S}" && awk -v s="${ADMIT_SAMPLE_S}" 'BEGIN { exit !(s > 0) }' ||
    serve_replace_hold pressure_unread "no swap-in window (${stage})"
  local rate disk_rate zswap_rate
  disk_rate="$(awk -v a="${p1}" -v b="${p2}" -v s="${ADMIT_SAMPLE_S}" 'BEGIN { d = b - a; if (d < 0) d = 0; printf "%.1f\n", d / s }')"
  zswap_rate="$(awk -v a="${z1}" -v b="${z2}" -v s="${ADMIT_SAMPLE_S}" 'BEGIN { d = b - a; if (d < 0) d = 0; printf "%.1f\n", d / s }')"
  rate="$(awk -v a="${disk_rate}" -v b="${zswap_rate}" 'BEGIN { printf "%.1f\n", a + b }')"
  awk -v r="${rate}" -v m="${swap_max}" 'BEGIN { exit !(r > m) }' &&
    serve_replace_hold swap_in "swap-in ${rate} pages/s (disk ${disk_rate} + zswap ${zswap_rate}, ${zbasis}) > ${swap_max} (${stage})"
  awk -v a="${some}" -v b="${some_max}" -v c="${full}" -v d="${full_max}" 'BEGIN { exit !(a > b || c > d) }' &&
    serve_replace_hold psi "memory PSI some avg10 ${some} (max ${some_max}), full avg10 ${full} (max ${full_max}) (${stage})"
  local freed need
  # W1-T13278: a blue-green swap runs the replacement BESIDE the live console, which frees nothing.
  if [ "${SERVE_ADMIT_OVERLAP:-0}" = 1 ]; then freed=0; else freed="$(serve_resident_mib || true)"; fi
  admit_number "${freed}" || freed=0
  need="$(awk -v r="${reserve}" -v c="${candidate}" -v f="${freed}" 'BEGIN { x = c - f; if (x < 0) x = 0; printf "%d\n", r + x }')"
  [ "${avail}" -ge "${need}" ] ||
    serve_replace_hold host_headroom "MemAvailable ${avail} MiB < need ${need} MiB (reserve ${reserve} + candidate ${candidate} - freed ${freed}) (${stage})"
  echo "serve-container: replace admitted (${stage}) — MemAvailable ${avail} MiB >= need ${need} MiB, swap-in ${rate} pages/s (disk ${disk_rate} + zswap ${zswap_rate}, ${zbasis}), PSI some ${some} full ${full}"
}

SCRATCH_ARGS=() # deploy/scratch-mounts.sh: rebuildable I/O on the local NVMe; dark until switched on
if [ -f "${SCRIPT_ROOT}/deploy/scratch-mounts.sh" ]; then
  . "${SCRIPT_ROOT}/deploy/scratch-mounts.sh"
  if scratch_plan "${STATE_DIR}" "${CONTAINER_NAME}"; then
    SERVE_SCRATCH_GENS_DIR="${SCRATCH_CONTAINER_TMP%/containers/*/tmp}/serve-gens${SERVE_COLOR_SUFFIX}"
    [ -z "${SERVE_COLOR_SUFFIX}" ] || scratch_serve_colour "${SERVE_COLOR_SUFFIX}" # W1-T13278
    if [ -z "${SERVE_GENS_DIR_OVERRIDE}" ] && [ "${SERVE_SUPERVISOR}" = "on" ]; then SCRATCH_DIRS+=("${SERVE_SCRATCH_GENS_DIR}"); fi
    if [ "${DRY_RUN}" -ne 1 ]; then scratch_prepare || true; fi
    if [ -z "${SERVE_GENS_DIR_OVERRIDE}" ] && [ "${#SCRATCH_ARGS[@]}" -gt 0 ]; then SERVE_GENS_DIR="${SERVE_SCRATCH_GENS_DIR}"; fi
  fi
  echo "serve-container: scratch mounts ${SCRATCH_NOTE}"
fi
# W1-T13278: off scratch (or with the scratch plan unusable) green's generations sit beside blue's.
case "${SERVE_GENS_DIR}" in *"${SERVE_COLOR_SUFFIX}") ;; *) SERVE_GENS_DIR="${SERVE_GENS_DIR}${SERVE_COLOR_SUFFIX}" ;; esac

SERVE_GENS_ARGS=()
SERVE_CMD=(./bin/rmd serve --host "${SERVE_BIND_HOST}" --port "${SERVE_PORT}")
if [ "${SERVE_SUPERVISOR}" = "on" ]; then
  SERVE_GENS_ARGS=(-v "${SERVE_GENS_DIR}:${SERVE_GENS_MOUNT_DEST}" -e "RMD_SERVE_GENS_DIR=${SERVE_GENS_MOUNT_DEST}")
  # W1-T9117: the supervisor starts from the image's bundle under plain node with source maps on when the image's resolver
  # answers bundle (current, maps beside it, no unsettled attempt of this source); on any doubt, today's tsx line.
  # RMD_MAIN_ENTRY names the choice for serve.supervisor_start, which settles a bundled start's attempt.
  SERVE_SUPERVISOR_PICK="c=\$(node ${SERVE_SUPERVISOR_RESOLVER} --root /app --main-entry serve-supervisor 2>/dev/null); k=\$(printf '%s' \"\$c\" | cut -f1); r=\$(printf '%s' \"\$c\" | cut -f2); b=\$(printf '%s' \"\$c\" | cut -f3); if [ \"\$k\" = bundle ] && [ -f \"\$b\" ]; then export RMD_MAIN_ENTRY=\"bundle:\$r\"; exec node --enable-source-maps \"\$b\" -- serve --host ${SERVE_BIND_HOST} --port ${SERVE_PORT}; fi; export RMD_MAIN_ENTRY=\"tsx:\${r:-resolver-gave-no-answer}\";"
  SERVE_CMD=(sh -c "if [ -f ${SERVE_SUPERVISOR_ENTRY} ]; then ${SERVE_SUPERVISOR_PICK} exec node --import /app/node_modules/tsx/dist/loader.mjs ${SERVE_SUPERVISOR_ENTRY} -- serve --host ${SERVE_BIND_HOST} --port ${SERVE_PORT}; fi; echo 'rmd-serve: this image has no serve supervisor; serving directly' >&2; exec ./bin/rmd serve --host ${SERVE_BIND_HOST} --port ${SERVE_PORT}")
fi
# W1-T13278: a blue-green replacement starts under its own name, off the tunnel's network, carrying
# its colour; with the switch off these are the container's name, the network and nothing.
SERVE_RUN_NAME="${CONTAINER_NAME}"
SERVE_RUN_NETWORK="${NETWORK}"
SERVE_LABEL_ARGS=()
if [ "${SERVE_BLUE_GREEN}" -eq 1 ]; then
  SERVE_RUN_NAME="${SERVE_NEXT_NAME}"
  SERVE_RUN_NETWORK="${SERVE_BLUE_GREEN_WARM_NETWORK}"
  SERVE_LABEL_ARGS=(--label "${SERVE_COLOR_LABEL}=${SERVE_NEXT_COLOR}")
fi
RUN_ARGS=(
  run -d --name "${SERVE_RUN_NAME}"
  --restart=unless-stopped
  --network "${SERVE_RUN_NETWORK}"
  "${SERVE_LABEL_ARGS[@]+"${SERVE_LABEL_ARGS[@]}"}"
  --user 1000:1000
  "${RESOURCE_POLICY_SERVE_ARGS[@]+"${RESOURCE_POLICY_SERVE_ARGS[@]}"}"
  -e GH_TOKEN
  -e GH_APP_ID
  -e GH_APP_INSTALLATION_ID
  -e GH_APP_PRIVATE_KEY_PATH
  -e "RMD_SERVE_NETWORK=${SERVE_NETWORK_ENV_VALUE}"
  "${SELECTED_REGISTRY_LAUNCH_ARGS[@]+"${SELECTED_REGISTRY_LAUNCH_ARGS[@]}"}"
  -v "${STATE_DIR}:${STATE_MOUNT_DEST}"
  -v "${SERVE_REPO_DIR}:${DAEMON_REPO_DIR}"
  "${INSTANCE_STATE_ARGS[@]+"${INSTANCE_STATE_ARGS[@]}"}"
  # W1-T2778: same bash-3.2-safe optional-array form as the two optional mounts below. This is
  # exactly one regular, non-empty, host-readable key file and is always read-only.
  "${APP_PRIVATE_KEY_ARGS[@]+"${APP_PRIVATE_KEY_ARGS[@]}"}"
  # W1-T2434: the `[@]+"..."` form, not a bare `"${ACCOUNT_FILE_ARGS[@]}"`. Under `set -u` (line 1)
  # bash BEFORE 4.4 treats expanding an EMPTY array as an unbound variable and aborts the script —
  # MEASURED on bash 3.2.57, which is what `/usr/bin/env bash` resolves to on macOS: `EMPTY[@]:
  # unbound variable`, exit 1. That fires on exactly the ABSENT-account-file path this block's own
  # header promises is "not a refusal", so the bare form would refuse to launch the console on the
  # one host state it was written to tolerate. The production host is bash 5.2.21 (measured) where
  # either form works; this one works on both.
  "${ACCOUNT_FILE_ARGS[@]+"${ACCOUNT_FILE_ARGS[@]}"}"
  "${CLAUDE_FLEET_AUTH_ARGS[@]+"${CLAUDE_FLEET_AUTH_ARGS[@]}"}"
  # W1-T2568: same bash-3.2-safe empty-array form as ACCOUNT_FILE_ARGS immediately above — see
  # that splice's own comment for why the bare `"${ARR[@]}"` form is unsafe under `set -u`.
  "${GITHUB_WEBHOOK_SECRET_ARGS[@]+"${GITHUB_WEBHOOK_SECRET_ARGS[@]}"}"
  "${SERVE_HOOK_PORT_ARGS[@]+"${SERVE_HOOK_PORT_ARGS[@]}"}"
  "${OPERATOR_IDENTITY_ARGS[@]+"${OPERATOR_IDENTITY_ARGS[@]}"}"
  "${INGEST_TOKEN_ARGS[@]+"${INGEST_TOKEN_ARGS[@]}"}"
  "${DEPLOY_CAPABILITY_ARGS[@]+"${DEPLOY_CAPABILITY_ARGS[@]}"}"
  "${SERVE_GENS_ARGS[@]+"${SERVE_GENS_ARGS[@]}"}"
  "${SCRATCH_ARGS[@]+"${SCRATCH_ARGS[@]}"}"
)
SERVE_IMAGE_ARG_INDEX="${#RUN_ARGS[@]}"
RUN_ARGS+=("${REF}" "${SERVE_CMD[@]}")
SELECTED_REGISTRY_BROAD_MOUNT_ARGS=("${RUN_ARGS[@]}")
{ ! declare -F registry_shadow_mount_args >/dev/null 2>&1 || registry_shadow_mount_args "${RUN_ARGS[@]}"; }
if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then selected_registry_mounts "${RUN_ARGS[@]}"; fi

foreign_repos_recheck
if [ "${DRY_RUN}" -eq 1 ]; then
  registry_shadow_observe serve "$INSTANCE_NAME" "${INSTANCE_GITHUB_REPO:-}" host "$STATE_DIR|$CONTAINER_NAME"
  echo "serve-container: --dry-run, nothing changed. The launch would be:"
  echo "  docker ${RUN_ARGS[*]}"
  echo "  (-e NAME passes the NAME only; each value is read from this script's own environment —"
  echo "   docker drops a name this script never set, so the three GH_APP_* names are optional.)"
  if [ "${CONTAINER_EXISTS}" -eq 1 ] && [ "${REPLACE}" -ne 1 ]; then
    echo "  NOTE: ${CONTAINER_NAME} already exists — a real run would REFUSE without --replace."
  fi
  exit 0
fi

serve_replace_admission "before the image pull"

# W1-T12244: one recycle.phase row as each step of a replace ends. A failed write never stops it.
serve_phase_row() {
  printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.phase","lane":"deploy","container":"%s","phase":"%s","seconds":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "${CONTAINER_NAME}" "$1" "$((SECONDS - SERVE_PHASE_AT_S))" \
    >> "${STATE_DIR}/state/ledger.ndjson" 2>/dev/null || true
  SERVE_PHASE_AT_S="${SECONDS}"
}

serve_boot_started() {
  SERVE_BOOT_STARTED_S="${SECONDS}"
  SERVE_BOOT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}

if [ ! -d "${SERVE_REPO_DIR}" ]; then
  mkdir -p "${SERVE_REPO_DIR}"
fi
if [ ! -w "${SERVE_REPO_DIR}" ]; then
  echo "serve-container: REFUSING — serve code directory is not writable by this host user: ${SERVE_REPO_DIR}" >&2
  echo "  The container runs as uid 1000 and must be able to clone and update its own checkout." >&2
  exit 1
fi

source "${SCRIPT_ROOT}/deploy/acr-login.sh"
REGISTRY="${REF%%/*}"
REGISTRY="${REGISTRY%.azurecr.io}"
if command -v az >/dev/null 2>&1; then
  if ! rmd_acr_login "${REGISTRY}"; then
    echo "serve-container: REFUSING — registry login failed; existing container was left untouched. Run az login on this host." >&2
    exit 1
  fi
else
  echo "serve-container: az unavailable; checking the host's existing docker login with the preflight pull." >&2
fi
echo "serve-container: preflight docker pull ${REF}"
SERVE_PHASE_AT_S="${SECONDS}"
if ! docker pull "${REF}" >/dev/null 2>&1; then
  echo "serve-container: REFUSING — target image ${REF} could not be pulled; existing container was left untouched." >&2
  exit 1
fi
serve_phase_row pull
foreign_repos_recheck
SERVE_SELECTED_IMAGE=""
if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then
  if ! SERVE_SELECTED_IMAGE="$(selected_registry_docker_read image inspect --format '{{.Id}}' "${REF}")" || [ -z "${SERVE_SELECTED_IMAGE}" ]; then
    selected_registry_refuse image_reader_unknown
    exit 2
  fi
  selected_registry_image "${SERVE_SELECTED_IMAGE}"
  RUN_ARGS[SERVE_IMAGE_ARG_INDEX]="${SERVE_SELECTED_IMAGE}"
fi

if [ "${SERVE_SUPERVISOR}" = "on" ]; then
  mkdir -p "${SERVE_GENS_DIR}"
  if [ ! -w "${SERVE_GENS_DIR}" ]; then
    echo "serve-container: REFUSING — serve generations directory is not writable by this host user: ${SERVE_GENS_DIR}" >&2
    echo "  The supervisor checks out and installs the next serve generation there as uid 1000." >&2
    exit 1
  fi
  echo "serve-container: serve supervisor ON — generations in ${SERVE_GENS_DIR} (touch ${SERVE_GENS_DIR}/handoff.off to recycle the old way)"
fi

SERVE_OUTGOING_READS="" # W1-T9617: the replaced generation's reads per disk, read before it stops
SERVE_CHECKOUT_COLD=false
[ -e "${SERVE_REPO_DIR}/.git" ] || SERVE_CHECKOUT_COLD=true

# ── W1-T13278: the blue-green swap's steps (see the block that turns it on) ─────────────────────
serve_ledger_row() { # <step> <extra json fields, without braces>; a failed write never stops a replace
  printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"%s","lane":"deploy","container":"%s",%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "$1" "${CONTAINER_NAME}" "$2" >> "${STATE_DIR}/state/ledger.ndjson" 2>/dev/null || true
}
json_text() { printf '%s' "$1" | tr -d '\000-\037' | cut -c1-400 | sed 's/\\/\\\\/g; s/"/\\"/g'; }
serve_run_arg_set() { # <flag> <value>: replace the value after <flag> in RUN_ARGS
  local i
  for i in "${!RUN_ARGS[@]}"; do
    if [ "${RUN_ARGS[i]}" = "$1" ]; then RUN_ARGS[i + 1]="$2"; return 0; fi
  done
  return 1
}
# Runs inside the replacement as its own user: the newest generation socket's /v1/ready, then each
# smoke route through that socket (which adds the read token), exactly the supervisor's cold check.
# Prints one JSON line; exits 0 only when every answer is 200.
SERVE_READY_PROBE_JS='
const fs = require("fs"), http = require("http");
const dir = process.env.RMD_SERVE_PROBE_DIR || "/tmp", paths = process.argv.slice(2);
let socks = [];
try {
  socks = fs.readdirSync(dir).filter((n) => /^rmd-serve-gen-.+\.sock$/.test(n)).map((n) => dir + "/" + n)
    .map((p) => [p, fs.statSync(p).mtimeMs]).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
} catch (e) { /* no /tmp listing yet: no socket */ }
if (socks.length === 0) { console.log(JSON.stringify({ ok: false, reason: "no_generation_socket" })); process.exit(4); }
const get = (path) => new Promise((done) => {
  const q = http.request({ socketPath: socks[0], path, timeout: 10000 }, (res) => { res.resume(); res.on("end", () => done(res.statusCode)); });
  q.on("timeout", () => q.destroy(new Error("timeout")));
  q.on("error", (e) => done(String(e.code || e.message)));
  q.end();
});
(async () => {
  const out = { socket: socks[0], ready: await get("/v1/ready"), smoke: {} };
  if (out.ready === 200) for (const p of paths) out.smoke[p] = await get(p);
  out.ok = out.ready === 200 && paths.every((p) => out.smoke[p] === 200);
  console.log(JSON.stringify(out));
  process.exit(out.ok ? 0 : 3);
})();
'
SERVE_BLUE_GREEN_PROMOTED=0
serve_blue_green_cleanup() { # an exit before promotion never leaves a half-started replacement
  if [ "${SERVE_BLUE_GREEN}" -eq 1 ] && [ "${SERVE_BLUE_GREEN_PROMOTED}" -eq 0 ]; then
    docker rm -f "${SERVE_NEXT_NAME}" >/dev/null 2>&1 || true
  fi
}
serve_blue_green_abort() { # <reason> <waited_s> <last probe>
  echo "serve-container: ABORTED — ${SERVE_NEXT_NAME} was not ready (${1}) after ${2}s; it is removed and ${CONTAINER_NAME} keeps serving." >&2
  [ -z "${3}" ] || echo "  last readiness probe: ${3}" >&2
  serve_ledger_row serve.recycle_aborted "\"replacement\":\"${SERVE_NEXT_NAME}\",\"reason\":\"$(json_text "$1")\",\"waited_s\":${2},\"bound_s\":${SERVE_READY_BOUND_S},\"live_color\":\"${SERVE_LIVE_COLOR}\",\"next_color\":\"${SERVE_NEXT_COLOR}\",\"probe\":\"$(json_text "$3")\""
  docker rm -f "${SERVE_NEXT_NAME}" >/dev/null 2>&1 || true
  SERVE_BLUE_GREEN_PROMOTED=1 # removed already; nothing left for the exit trap
  exit 1
}
serve_blue_green_swap() {
  local waited=0 probe="" started_s="${SECONDS}"
  SERVE_READY_BOUND_S="${SERVE_BLUE_GREEN_READY_S}"
  # A cold checkout clones and installs before it boots; give its first boot twice the bound.
  if [ "${SERVE_CHECKOUT_COLD}" = true ]; then SERVE_READY_BOUND_S=$((SERVE_READY_BOUND_S * 2)); fi
  if docker inspect "${SERVE_NEXT_NAME}" >/dev/null 2>&1; then
    echo "serve-container: removing a leftover ${SERVE_NEXT_NAME} from an unfinished swap; ${CONTAINER_NAME} is serving"
    docker rm -f "${SERVE_NEXT_NAME}" >/dev/null
  fi
  # Chain any EXIT trap already set (the selected-registry diagnostics), and turn a TERM from the
  # watchdog's deadline into an exit, so the cleanup runs on it too.
  eval "set -- $(trap -p EXIT)"
  SERVE_PREV_EXIT_TRAP="${3:-}"
  trap "serve_blue_green_cleanup; ${SERVE_PREV_EXIT_TRAP}" EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  trap 'exit 129' HUP
  if [ "${#SCRATCH_ARGS[@]}" -gt 0 ]; then scratch_fresh_tmp; fi # the replacement's own /tmp, never the live one's
  echo "serve-container: docker run -d --name ${SERVE_NEXT_NAME} ${REF} (${SERVE_NEXT_COLOR}, on ${SERVE_RUN_NETWORK} until it is ready)"
  [ "${SELECTED_REGISTRY_ACTIVE}" != 1 ] || selected_registry_recheck # the replacement binds the same selected registry
  registry_shadow_observe serve "$INSTANCE_NAME" "${INSTANCE_GITHUB_REPO:-}" host "$STATE_DIR|$SERVE_NEXT_NAME"
  foreign_repos_recheck
  SERVE_PHASE_AT_S="${SECONDS}"
  serve_boot_started
  docker "${RUN_ARGS[@]}" >/dev/null
  serve_phase_row start_replacement
  while :; do
    if [ "$(docker inspect --format '{{.State.Running}}' "${SERVE_NEXT_NAME}" 2>/dev/null || true)" != "true" ]; then
      serve_blue_green_abort exited "${waited}" "${probe}"
    fi
    if probe="$(printf '%s' "${SERVE_READY_PROBE_JS}" | docker exec -i "${SERVE_NEXT_NAME}" node - "${SERVE_SMOKE_PATHS[@]}" 2>&1)"; then
      break
    fi
    if [ "${waited}" -ge "${SERVE_READY_BOUND_S}" ]; then
      serve_blue_green_abort not_ready "${waited}" "${probe}"
    fi
    sleep "${SERVE_BLUE_GREEN_POLL_S}"
    waited=$((SECONDS - started_s))
  done
  serve_phase_row ready
  echo "serve-container: ${SERVE_NEXT_NAME} is ready (/v1/ready and ${#SERVE_SMOKE_PATHS[@]} smoke routes 200) after ${waited}s"
  if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then
    "${SCRIPT_ROOT}/deploy/container-runtime-contract.sh" --container "${SERVE_NEXT_NAME}" \
      --expect "${SELECTED_REGISTRY_HOST_FILE}" "${SELECTED_REGISTRY_CONTAINER_FILE}" ro ||
      serve_blue_green_abort runtime_contract "${waited}" ""
  fi
  # The tunnel resolves ${CONTAINER_NAME} on ${NETWORK}: from here Docker's DNS answers it with both.
  if ! docker network connect --alias "${CONTAINER_NAME}" "${NETWORK}" "${SERVE_NEXT_NAME}" >/dev/null; then
    serve_blue_green_abort network_connect_failed "${waited}" ""
  fi
  SERVE_BLUE_GREEN_PROMOTED=1
  serve_phase_row alias
  if command -v scratch_outgoing_reads >/dev/null 2>&1; then
    SERVE_OUTGOING_READS="$(scratch_outgoing_reads "${CONTAINER_NAME}" 2>/dev/null || true)"
  fi
  echo "serve-container: docker stop ${CONTAINER_NAME} (the replacement already answers for it)"
  registry_shadow_observe serve "$INSTANCE_NAME" "${INSTANCE_GITHUB_REPO:-}" host "$STATE_DIR|$CONTAINER_NAME"
  SERVE_OLD_STOPPED=1
  docker stop "${CONTAINER_NAME}" >/dev/null || echo "serve-container: WARNING — docker stop ${CONTAINER_NAME} failed; removing it anyway" >&2
  serve_phase_row stop
  docker rm -f "${CONTAINER_NAME}" >/dev/null
  serve_phase_row remove
  docker rename "${SERVE_NEXT_NAME}" "${CONTAINER_NAME}"
  serve_phase_row rename
  serve_ledger_row serve.recycle_swapped "\"from_color\":\"${SERVE_LIVE_COLOR}\",\"to_color\":\"${SERVE_NEXT_COLOR}\",\"ready_s\":${waited},\"total_s\":$((SECONDS - started_s))"
  if [ -n "${SERVE_PREV_EXIT_TRAP}" ]; then trap -- "${SERVE_PREV_EXIT_TRAP}" EXIT; else trap - EXIT; fi
  trap - TERM INT HUP
}

if [ "${SERVE_BLUE_GREEN}" -eq 1 ]; then
  # Both consoles run through the swap; the live one's memory is not freed until it ends.
  if SERVE_BLUE_GREEN_ADMISSION="$( (SERVE_ADMIT_OVERLAP=1 serve_replace_admission "beside the live console") 2>&1)"; then
    [ -z "${SERVE_BLUE_GREEN_ADMISSION}" ] || echo "${SERVE_BLUE_GREEN_ADMISSION}"
    foreign_repos_recheck
    if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then selected_registry_image "${SERVE_SELECTED_IMAGE}"; fi
    serve_blue_green_swap
  else
    # Never stuck on memory: the old stop-then-start replace, under its own admission, still runs.
    echo "${SERVE_BLUE_GREEN_ADMISSION}" >&2
    echo "serve-container: blue-green swap held for memory — replacing the old way (stop, then start)" >&2
    serve_ledger_row serve.recycle_blue_green_fallback "\"reason\":\"$(json_text "${SERVE_BLUE_GREEN_ADMISSION}")\""
    SERVE_BLUE_GREEN=0
    serve_run_arg_set --name "${CONTAINER_NAME}"
    serve_run_arg_set --network "${NETWORK}"
  fi
fi

if [ "${SERVE_BLUE_GREEN}" -eq 0 ]; then
if [ "${CONTAINER_EXISTS}" -eq 1 ]; then
  serve_replace_admission "before docker stop"
  foreign_repos_recheck
  if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then selected_registry_image "${SERVE_SELECTED_IMAGE}"; fi
  if command -v scratch_outgoing_reads >/dev/null 2>&1; then
    SERVE_OUTGOING_READS="$(scratch_outgoing_reads "${CONTAINER_NAME}" 2>/dev/null || true)"
  fi
  echo "serve-container: docker stop ${CONTAINER_NAME}"
  registry_shadow_observe serve "$INSTANCE_NAME" "${INSTANCE_GITHUB_REPO:-}" host "$STATE_DIR|$CONTAINER_NAME"
  SERVE_PHASE_AT_S="${SECONDS}"
  SERVE_OLD_STOPPED=1
  docker stop "${CONTAINER_NAME}" >/dev/null
  serve_phase_row stop
  echo "serve-container: docker rm ${CONTAINER_NAME}"
  docker rm "${CONTAINER_NAME}" >/dev/null
  serve_phase_row remove
fi
SERVE_PHASE_AT_S="${SECONDS}"

if [ "${#SCRATCH_ARGS[@]}" -gt 0 ]; then scratch_fresh_tmp; fi
echo "serve-container: docker run -d --name ${CONTAINER_NAME} ${REF}"
if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then selected_registry_recheck; fi
registry_shadow_observe serve "$INSTANCE_NAME" "${INSTANCE_GITHUB_REPO:-}" host "$STATE_DIR|$CONTAINER_NAME"
foreign_repos_recheck
serve_boot_started
docker "${RUN_ARGS[@]}" >/dev/null
serve_phase_row start
fi # W1-T13278: the classic replace
if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then
  "${SCRIPT_ROOT}/deploy/container-runtime-contract.sh" --container "${CONTAINER_NAME}" \
    --expect "${SELECTED_REGISTRY_HOST_FILE}" "${SELECTED_REGISTRY_CONTAINER_FILE}" ro
fi
if [ "${#SCRATCH_ARGS[@]}" -gt 0 ] && command -v scratch_placement_row >/dev/null 2>&1; then
  scratch_placement_row "${STATE_DIR}/state/ledger.ndjson" "${CONTAINER_NAME}" "${SERVE_REPO_DIR}" "${SERVE_CHECKOUT_COLD}" "${SERVE_OUTGOING_READS}"
fi

# ── 6. PROVE THE THREE THINGS THAT ACTUALLY DECIDE REACHABILITY ─────────────────────────────────
# A container that started is not a console that answers. Each check below is one of the ways this
# deployment has silently failed to be reachable, checked directly rather than assumed.
FAIL=0

RUNNING="$(docker inspect --format '{{.State.Running}}' "${CONTAINER_NAME}" 2>/dev/null || echo false)"
if [ "${RUNNING}" != "true" ]; then
  echo "serve-container: FAILED — ${CONTAINER_NAME} is not running." >&2
  FAIL=1
fi
if [ "${RUNNING}" = "true" ] && [ -n "${RESOURCE_POLICY_SERVE_HIGH_MIB}" ]; then
  resource_policy_probe_memory_high "${CONTAINER_NAME}" "${RESOURCE_POLICY_SERVE_HIGH_MIB}" || true
fi

ON_NET="$(docker inspect --format "{{if index .NetworkSettings.Networks \"${NETWORK}\"}}yes{{end}}" "${CONTAINER_NAME}" 2>/dev/null || true)"
if [ "${ON_NET}" != "yes" ]; then
  echo "serve-container: FAILED — ${CONTAINER_NAME} is not attached to ${NETWORK}, so the tunnel cannot resolve its name." >&2
  FAIL=1
fi

# The banner is evidence of a bind. Keep the log private, including on images whose banner carried the read token.
BANNER_RE="listening on http://${SERVE_BIND_HOST}:${SERVE_PORT}"

serve_bound() {
  echo "serve-container: bound ${SERVE_BIND_HOST}:${SERVE_PORT} ($1) after $((SECONDS - SERVE_BOOT_STARTED_S))s"
}

serve_banner_override() {
  local waited=0
  while [ "${waited}" -lt "${BANNER_WAIT_S}" ]; do
    if docker logs "${CONTAINER_NAME}" 2>&1 | grep -F -- "${BANNER_RE}" >/dev/null; then
      serve_bound "banner matched, not printed — it carries the read token"
      return 0
    fi
    sleep "${BANNER_POLL_S}" || return 1
    waited=$((waited + BANNER_POLL_S))
  done
  echo "serve-container: FAILED — no \"${BANNER_RE}\" in the log after ${BANNER_WAIT_S}s." >&2
  echo "  Read the log yourself, and treat anything you see there as exposed:  docker logs ${CONTAINER_NAME}" >&2
  return 1
}

serve_boot_ledger_matches() {
  local mode="$1" pattern="$2" dir="${STATE_DIR}/state" archive
  local oldest="ledger.${SERVE_BOOT_AT%Z}"
  oldest="${oldest//:/-}"
  grep -aF -- "${pattern}" "${dir}/ledger.ndjson" 2>/dev/null || true
  for archive in "${dir}"/ledger.*.ndjson "${dir}"/ledger.*.ndjson.gz; do
    [ -r "${archive}" ] || continue
    if [ "${mode}" = boot ] && [[ "${archive##*/}" < "${oldest}" ]]; then continue; fi
    case "${archive}" in
      *.gz) gzip -cd -- "${archive}" 2>/dev/null | grep -aF -- "${pattern}" || true ;;
      *) grep -aF -- "${pattern}" "${archive}" 2>/dev/null || true ;;
    esac
  done
}

serve_boot_ledger() {
  local mode="$1" host="${2:-}" pattern='"step":"serve.cold_start_ready"'
  local parser=(node)
  if ! command -v node >/dev/null 2>&1; then parser=(docker exec -i "${CONTAINER_NAME}" node); fi
  if [ "${mode}" = boot ]; then pattern="\"host\":\"${host}\""; fi
  serve_boot_ledger_matches "${mode}" "${pattern}" | "${parser[@]}" -e '
    const [mode, bootAt, host] = process.argv.slice(1);
    const cutoff = Date.parse(bootAt);
    const lines = new Set();
    let readyMs = 0;
    let ready = "";
    let failure = "";
    for (const line of require("node:fs").readFileSync(0, "utf8").split("\n")) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        continue;
      }
      if (mode === "history") {
          if (row?.step === "serve.cold_start_ready" && Number.isSafeInteger(row.readyMs)) {
          readyMs = Math.max(readyMs, row.readyMs);
        }
      } else if (row?.host === host && row.task_id === "SERVE" && row.lane === "serve" &&
                 typeof row.run_id === "string" && row.run_id.startsWith("SERVE-SUPERVISOR-") && Date.parse(row.ts) > cutoff) {
        lines.add(line);
        if (row.step === "serve.cold_start_ready" || row.step === "serve.cold_start_degraded") ready = row.step;
        if (row.step === "serve.cold_start_failed" || row.step === "serve.generation_restart_failed") failure = row.step;
      }
    }
    if (mode === "history") console.log(Math.ceil(readyMs / 1000));
    else console.log(lines.size, failure || ready || "pending");
  ' "${mode}" "${SERVE_BOOT_AT}" "${host}"
}

serve_wait_for_boot() {
  local last_progress="${SERVE_BOOT_STARTED_S}" window="" elapsed silent moved
  local state running restarting host log_sample bytes banner memory ledger rows verdict history
  local last_bytes=0 last_rows=0 last_memory=""
  while :; do
    moved=""
    state="$(docker inspect --format '{{.State.Running}} {{.State.Restarting}} {{.Config.Hostname}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
    read -r running restarting host <<< "${state}"
    if [ "${restarting}" = true ] || [ "${running}" = false ]; then
      state="stopped"
      if [ "${restarting}" = true ]; then state="restarting"; fi
      echo "serve-container: FAILED — ${CONTAINER_NAME} is ${state}." >&2
      return 1
    fi

    if log_sample="$(docker logs "${CONTAINER_NAME}" 2>&1 | LC_ALL=C awk -v banner="${BANNER_RE}" '
      { bytes += length($0) + 1; if (index($0, banner)) bound = 1 }
      END { printf "%.0f %d\n", bytes, bound }')"; then
      read -r bytes banner <<< "${log_sample}"
      if [ "${banner}" = 1 ]; then
        serve_bound "banner matched, not printed — it carries the read token"
        return 0
      fi
      if [ "${bytes}" -gt "${last_bytes}" ]; then moved="log grew"; fi
      last_bytes="${bytes}"
    fi

    # appendLedger stamps the container hostname; the blue-green pair can share this ledger during a swap.
    if [ "${SERVE_SUPERVISOR}" = on ] && [ -n "${host}" ] &&
       ledger="$(serve_boot_ledger boot "${host}" 2>/dev/null)"; then
      read -r rows verdict <<< "${ledger}"
      case "${verdict}" in
        serve.cold_start_failed|serve.generation_restart_failed)
          echo "serve-container: FAILED — supervisor recorded ${verdict}." >&2
          return 1 ;;
        serve.cold_start_ready|serve.cold_start_degraded)
          serve_bound "supervisor recorded ${verdict}"
          return 0 ;;
      esac
      if [ "${rows}" -gt "${last_rows}" ]; then moved="${moved:+${moved}, }supervisor ledger advanced"; fi
      last_rows="${rows}"
    fi

    if memory="$(docker stats --no-stream --format '{{.MemUsage}}' "${CONTAINER_NAME}" 2>/dev/null)" && [ -n "${memory}" ]; then
      memory="${memory%% *}"
      if [ -n "${last_memory}" ] && [ "${memory}" != "${last_memory}" ]; then moved="${moved:+${moved}, }memory use changed"; fi
      last_memory="${memory}"
    fi

    elapsed=$((SECONDS - SERVE_BOOT_STARTED_S))
    if [ -n "${moved}" ]; then last_progress="${SECONDS}"; fi
    silent=$((SECONDS - last_progress))
    if [ -n "${window}" ] && [ "${silent}" -ge "${window}" ]; then
      echo "serve-container: UNDETERMINED — still booting, no progress for ${silent}s." >&2
      echo "  Check for new boot output: docker logs --follow ${CONTAINER_NAME}" >&2
      return 2
    fi
    echo "serve-container: still booting after ${elapsed}s (${moved:-no change this poll})"
    if [ -z "${window}" ]; then
      window="${SERVE_STANDBY_READY_S}"
      if history="$(serve_boot_ledger history 2>/dev/null)" && [ "${history}" -gt 0 ]; then window="${history}"; fi
    fi
    sleep "${BANNER_POLL_S}" || return 1
  done
}

if [ -n "${BANNER_WAIT_S}" ]; then
  serve_banner_override || FAIL=1
elif [ "${FAIL}" -eq 0 ]; then
  serve_wait_for_boot || exit "$?"
fi

# The tunnel is reported, never managed. cloudflared is configured remotely (it runs from a tunnel
# token, so its ingress rules live in Cloudflare, not in a file on this host); all this script can
# check locally is the half that IS local — that both ends share the network the name is resolved on.
if ! docker network inspect "${NETWORK}" --format '{{range .Containers}}{{.Name}} {{end}}' 2>/dev/null | grep -qw "${TUNNEL_CONTAINER}"; then
  echo "serve-container: WARNING — ${TUNNEL_CONTAINER} is not on ${NETWORK}." >&2
  echo "  The console is up, but the public hostname will not resolve it until the tunnel joins:" >&2
  echo "    docker network connect ${NETWORK} ${TUNNEL_CONTAINER}" >&2
fi

if [ "${FAIL}" -ne 0 ]; then
  exit 1
fi

if [ -n "${INSTANCE_NAME}" ]; then
  echo "serve-container: instance ${INSTANCE_NAME} gateway on ${CONTAINER_NAME}:${SERVE_PORT} for ${DAEMON_REPO}"
fi
echo "serve-container: OK — ${CONTAINER_NAME} on ${NETWORK}, state ${STATE_DIR}, code ${SERVE_REPO_DIR}, image ${REF}, incident ingest token ${INGEST_TOKEN_STATE}"
echo "  The console URL carries the read token; read it from the log or from"
echo "  ${STATE_DIR}/state/service-tokens.json (0600) rather than pasting it anywhere."
