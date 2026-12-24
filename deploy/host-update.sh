#!/usr/bin/env bash
# host-update — reclaim disk on the container host, then pull the current image.
#
# WHY THIS EXISTS, MEASURED ON THE AZURE VM 2026-08-08: the host ran out of disk MID-PULL, at 27G
# of 29G used, with ~20GB of docker images and a stopped container holding 4.9GB. A manual
# `docker system prune -af` reclaimed 9.5GB. That will recur on a schedule nobody sets: every ACR
# build produces a new image, the old ones are never removed, and the SAME 29GB disk also carries
# the fleet's state. So the operator needs one command, runnable from a phone, that reclaims what
# is safe and lands the host on the current image.
#
# ── THE ORDER IS RECLAIM-THEN-PULL, AND THAT IS THE WHOLE DESIGN ─────────────────────────────
# The obvious order is pull-then-prune, and it is WRONG here for two independent reasons.
#   1. It is the exact failure being fixed. The disk filled DURING a pull, because the pull needed
#      room the old images were holding. Reclaiming first is what makes the pull fit.
#   2. `docker image prune -a` removes every image no CONTAINER references — and a freshly pulled
#      image with nothing running from it has no container. Pull-then-prune therefore deletes the
#      image it just spent minutes downloading. That is not a hypothetical; it is what `-a` means.
# The cost of this order is a real window: between the prune and the pull the host has NO image. It
# is bounded deliberately — the registry login happens FIRST, before anything is destroyed, so the
# overwhelmingly likely failure (an expired ACR token) is caught while the old image is still
# there. A network failure after that point leaves the host imageless and needing a re-run. That
# residual risk is accepted, and named here rather than discovered.
#
# ── IT WILL NOT TOUCH THE STATE VOLUME, AND MUST NOT GROW A FEATURE THAT DOES ────────────────
# The state directory is a host BIND MOUNT holding the LEDGER, which is irreplaceable: roughly 63%
# of `run.start` history exists ONLY inside its gzipped rotations, and `rotateLedger` keeps just
# the newest 200 lines per step in the live file — so the archives are not a backup of anything,
# they ARE the record. It also holds inflight run locks and `service-tokens.json`, regenerating
# which invalidates a bookmarked console URL.
#
# `docker volume prune` cannot reach a bind mount, so nothing here is a near miss. This paragraph
# is not about docker semantics; it is a standing instruction to whoever edits this file next:
# DO NOT ADD STATE CLEANING HERE. Not a ledger rotation, not an archive expiry, not a worktree
# reaper (see the recommendation at the foot of this file), not "just the old ones". A disk-space
# script that can delete evidence is one bad predicate away from destroying the only copy, and the
# blast radius is the whole fleet's history. This script MEASURES the state directory, read-only,
# and on the nightly `--reclaim-only` rung COPIES every live root's `state/` (mounted read-only)
# into its sibling `state-backups/` (section 3a, W1-T3677, W1-T5545). The only thing that copy ever
# removes is one of its OWN dated snapshots beyond the keep count — never anything under `state/`.
# With RMD_STATE_OFFHOST set it then copies them OFF the VM (section 3b, W1-T5546), expiring only
# its OWN tagged Azure snapshots the same way.
#
# ── PLAIN BASH AND DOCKER, deliberately — the same discipline as deploy/verify-image.sh, which is
# this script's sibling. It runs on a host that may have no node, no rmd and no checkout, and it
# must keep working when the thing it is inspecting is broken. It also assumes NOTHING about being
# root: the operator's user is in the `docker` group, so there is no `sudo` anywhere in here, and a
# docker permission failure is reported as such rather than retried with privilege.
#
# USAGE
#   ./deploy/host-update.sh                    # reclaim, then pull :latest
#   ./deploy/host-update.sh --dry-run          # report only — reclaims nothing, pulls nothing
#   ./deploy/host-update.sh --print-daemon-run # PRINT the daemon-mode invocation and exit; starts
#                                              # nothing, and touches docker not at all
#   ./deploy/host-update.sh --tag <sha>        # a specific tag instead of :latest
#   REGISTRY=... IMAGE=... ./deploy/host-update.sh          # retarget without editing this file
#   RMD_STATE_DIR=/path ./deploy/host-update.sh            # if the bind mount is not ~/rmd-state
#   ./deploy/host-update.sh --check-state-roots            # is EVERY instance's state on /mnt/rmd?
#   ./deploy/host-update.sh --relocate-state-root <instance> <dest>  # copy one there, verified
#   ./deploy/host-update.sh --reclaim-only     # the NIGHTLY rung: snapshot every live state/, then reclaim
#   RMD_STATE_OFFHOST=azure-disk-snapshot:<rg>/<disk> ./deploy/host-update.sh --reclaim-only
#                                              # ...and an off-host copy (or azure-blob:<acct>/<ctr>)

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

# ── SUDO GUARD (W1-T3682) — an accidental `sudo` silently redirects every path to /root ─────────
# MEASURED 2026-09-16, hit by hand on the Azure host: running this script under `sudo` resolves
# ${HOME} to /root, so every RMD_*_DIR default derived below would come from /root instead of the
# operator's own home. Every section then reports "no such directory, skipping" against a path
# nothing ever wrote to, and the script exits 0 having reclaimed and pulled nothing — only caught
# because the operator re-ran it as the owning user and saw different output.
#
# THIS REFUSES THE ACCIDENT, NOT THE CONFIGURATION. A deliberately root-owned fleet stays fully
# supported: set ANY RMD_*_DIR override (RMD_STATE_DIR, RMD_CLAUDE_DIR, RMD_CODEX_DIR,
# RMD_CONTAINER_CONFIG_DIR, RMD_OP_DIR) and this step aside, because at that point the operator has
# said explicitly where things live rather than letting `sudo` decide silently. `id -u`, not
# `${EUID}` — the external command, exactly as deploy/verify-image.sh and
# deploy/install-container-runtime-mount-order.sh already read the effective uid, and the same
# reason: a stubbed `id` on PATH is how a test exercises this without real root.
if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] \
   && [ -z "${RMD_STATE_DIR:-}${RMD_CLAUDE_DIR:-}${RMD_CODEX_DIR:-}${RMD_CONTAINER_CONFIG_DIR:-}${RMD_OP_DIR:-}" ]; then
  # `|| true` on both: `getent` exiting non-zero (no such user, or absent entirely) must not abort
  # this refusal under `set -e pipefail` — an unresolvable home just falls back to the generic
  # message below, it is never a reason to skip the refusal itself.
  owning_home=""
  if command -v getent >/dev/null 2>&1; then
    owning_home="$(getent passwd "${SUDO_USER}" 2>/dev/null | cut -d: -f6)" || true
  fi
  echo "host-update: REFUSING — running via sudo as root with no RMD_*_DIR override set." >&2
  echo "  Every path this script derives from \$HOME would resolve under /root instead of" >&2
  echo "  ${SUDO_USER}'s home, and every section below would silently skip its real target." >&2
  if [ -n "${owning_home}" ]; then
    echo "  Re-run as ${SUDO_USER} (no sudo), or set the overrides explicitly, e.g.:" >&2
    echo "  RMD_STATE_DIR=${owning_home}/rmd-state RMD_OP_DIR=${owning_home}/rmd-op $0" >&2
  else
    echo "  Re-run as ${SUDO_USER} (no sudo), or set RMD_STATE_DIR / RMD_OP_DIR / RMD_CLAUDE_DIR /" >&2
    echo "  RMD_CODEX_DIR / RMD_CONTAINER_CONFIG_DIR explicitly for the fleet's real home." >&2
  fi
  exit 2
fi

# ── THE DECLARED RUNTIME VARIABLE NAMES — ONE LIST, READ HERE AND BY recycle-container.sh (W1-T1069)
# `deploy/runtime-env-vars.sh` is the single source of truth for which environment variable NAMES
# the daemon container carries at runtime; see that file's header for the full rationale, and
# deploy/recycle-container.sh's own copy of this block for how it uses the list to capture values
# off a live container. This script has no container to capture FROM (design iii: `--print-daemon-run`
# may legitimately run on a fresh host), so it only reads the NAMES, to keep the `-e` passthroughs
# below from being retyped by hand — the exact way this list drifted before W1-T1069. The inline
# fallback fires ONLY when this script has been copied away from its sibling (a test fixture does
# this on purpose); test/recycle-container.test.ts asserts this fallback, recycle-container.sh's
# own fallback, deploy/runtime-env-vars.sh's real array, and the `-e` names actually printed below
# never disagree, so neither the fallback nor the static passthrough block below can go stale
# unnoticed.
RMD_DAEMON_RUNTIME_ENV_VARS=(GH_TOKEN RMD_RESTART_THROTTLE_S RMD_FRESHNESS_RESTART_MAX GH_APP_ID GH_APP_INSTALLATION_ID GH_APP_PRIVATE_KEY_PATH RMD_GIT_AUTHOR_NAME RMD_GIT_AUTHOR_EMAIL NODE_OPTIONS RMD_OPENWEIGHT_API_KEY RMD_CASH_EASTUS_API_KEY RMD_FOUNDRY_CLAUDE_ENDPOINT RMD_FOUNDRY_CLAUDE_API_KEY RMD_INSTANCE_REGISTRY RMD_INSTANCE_REGISTRY_DIGEST RMD_INSTANCE_REGISTRY_FILE_BINDING RMD_SPAWN_HELPER)
RUNTIME_ENV_VARS_FILE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)/runtime-env-vars.sh" || true
if [ -n "${RUNTIME_ENV_VARS_FILE:-}" ] && [ -f "${RUNTIME_ENV_VARS_FILE}" ]; then
  # shellcheck source=./runtime-env-vars.sh
  source "${RUNTIME_ENV_VARS_FILE}"
fi

REGISTRY="${REGISTRY:-synthwatcholey0620}"
IMAGE="${IMAGE:-remudero}"
TAG="${TAG:-latest}"
DRY_RUN=0
RECLAIM_ONLY=0
PRINT_DAEMON_RUN=0
CHECK_STATE_ROOTS=0
RELOCATE_INSTANCE=""
RELOCATE_DEST=""

# The HOST side of the state bind mount. The CONTAINER side is /home/node/Remudero (config.root
# derives from HOME — see REQ 10 in deploy/Dockerfile), and the measured invocation binds
# ~/rmd-state to it. Only ever read.
STATE_DIR="${RMD_STATE_DIR:-${HOME:-/root}/rmd-state}"
# W1-T3677: where section 3a's nightly snapshots land — beside `state/`, never inside it (the
# snapshot would recurse into its own prior copies), and on the same persistent disk as the ledger
# rather than on the root disk that fills.
STATE_BACKUP_DIR="${RMD_STATE_BACKUP_DIR:-${STATE_DIR}/state-backups}"
# The HOST side of the CREDENTIAL bind mount, derived the same way STATE_DIR is rather than
# hardcoded to one operator's home. MEASURED 2026-08-13, on the first containerised daemon: the
# printed invocation mounted NO credential at all, and the worker preflight refused every spawn —
# "refusing to spawn a credential-dead worker" — taking the retro, containment and triage with it.
#
# IT MUST BE THE DIRECTORY AND IT MUST BE WRITABLE, and that is the subtlest of the four defects
# found that night. The credential SELF-REFRESHES on an 8-hour cycle and is rewritten IN PLACE:
# measured to the millisecond, mtime 01:05:38.540 against expiresAt 09:05:38.322, exactly 8.0 hours.
# A `:ro` mount of the FILE therefore ages out silently — the CLI cannot write the new token back —
# and `assertWorkerCredentialFile`'s own comment names the assumption that breaks: "An EXPIRED token
# is reported and allowed through: there is nothing to re-provision from on this platform, the CLI
# maintains its own refresh." Mount the directory read-write and the refresh works.
# W1-T12360: the same derivation recycle-container.sh and serve-container.sh source.
CLAUDE_DIRECTORY_FILE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)/claude-directory.sh" || true
[ -r "${CLAUDE_DIRECTORY_FILE}" ] || CLAUDE_DIRECTORY_FILE="${PWD}/deploy/claude-directory.sh"
if [ ! -r "${CLAUDE_DIRECTORY_FILE}" ]; then
  echo "host-update: REFUSING — no deploy/claude-directory.sh beside this script or under ${PWD}." >&2
  exit 2
fi
# shellcheck source=./claude-directory.sh
source "${CLAUDE_DIRECTORY_FILE}"
CRED_DIR="$(claude_host_directory)"
CLAUDE_ACCOUNT_FILE="$(claude_host_account_file)"
CLAUDE_ACCOUNT_MOUNT_DEST="/home/node/.rmd-claude-account.json"
# The container-side path the credential must land on: `config.root` derives from HOME (Dockerfile
# REQ 10), so the worker home's `.claude` symlink grant resolves to exactly this.
CRED_MOUNT_DEST="/home/node/.claude"
# Codex subscription OAuth state. The CLI is baked into the image but provider routing stays
# disabled until config opts in; mounting the state here lets that opt-in survive replacement.
CODEX_DIR="${RMD_CODEX_DIR:-${HOME:-/root}/.codex}"
CODEX_MOUNT_DEST="/home/node/.codex"
# Deliberately NOT the host CLI's ~/.config/remudero: that config can carry host-only root and
# executable paths. This host-only variable selects a bind source and therefore does not belong in
# deploy/runtime-env-vars.sh or the container environment.
CONTAINER_CONFIG_DIR="${RMD_CONTAINER_CONFIG_DIR:-${HOME:-/root}/.config/remudero-container}"
{ ! declare -F registry_shadow_mount_root >/dev/null 2>&1 || registry_shadow_mount_root "${STATE_DIR}" "${CRED_DIR}" "${CODEX_DIR}" "${CONTAINER_CONFIG_DIR}"; }
CONTAINER_CONFIG_MOUNT_DEST="/home/node/.config/remudero"
# W1-T3612: the operator's OWN checkout, alongside the daemon's own checkout under
# ${STATE_DIR}/remudero — both are inputs to section 4a's git object reclaim, below. Derived the
# same way CRED_DIR/CODEX_DIR are (env override, literal default) rather than hardcoded, so this one
# name does not drift the way STATE_DIR's own default already has (see --print-daemon-run's sibling
# check). RMD_GIT_RECLAIM_DIRS, read in section 4a, overrides the WHOLE pair when a host's fleet owns
# a different set — this var only supplies the second half of that pair's default.
RMD_OP_DIR="${RMD_OP_DIR:-${HOME:-/root}/rmd-op}"
# The repo `rmd daemon` drains. It REFUSES without `--repo` (usage dump, exit 2), which is how a
# containerised boot burned four restarts before anyone read the exit code — `daemon-plist` bakes
# the same flag for the launchd path, and the printed invocation must not be weaker.
DAEMON_REPO="${RMD_DAEMON_REPO:-remudero}"
# The container-side path, used to RECOGNISE a fleet container by what it has mounted. This is the
# check that catches a container started from a locally-tagged image such as `rmd-local:latest`,
# whose name contains nothing this script would otherwise match.
STATE_MOUNT_DEST="/home/node/Remudero"
# W1-T1222: the console's port, PUBLISHED ON THE HOST'S LOOPBACK ONLY (see the serve block below —
# never 0.0.0.0). Matches src/lib/serve.ts's DEFAULT_SERVE_PORT so the shipped dashboard's
# `?daemon=` default (http://localhost:4317) keeps resolving out of the box.
SERVE_PORT="${RMD_SERVE_PORT:-4317}"

while [ $# -gt 0 ]; do
  case "$1" in
    --tag)      TAG="${2:?--tag needs a value}"; shift 2 ;;
    --registry) REGISTRY="${2:?--registry needs a value}"; shift 2 ;;
    --image)    IMAGE="${2:?--image needs a value}"; shift 2 ;;
    --dry-run)  DRY_RUN=1; shift ;;
    # W1-T2725: the SCHEDULABLE SUBSET — image and build-cache prune only, then stop. See
    # section 1's `RECLAIM_ONLY` branch for why this mode is allowed to run with the fleet UP and
    # why `docker container prune` is deliberately NOT part of it.
    --reclaim-only) RECLAIM_ONLY=1; shift ;;
    --print-daemon-run) PRINT_DAEMON_RUN=1; shift ;;
    # W1-T3673: see the STATE ROOTS block below. Both modes exit before docker is contacted.
    --check-state-roots) CHECK_STATE_ROOTS=1; shift ;;
    --relocate-state-root)
      RELOCATE_INSTANCE="${2:?--relocate-state-root needs <instance> <dest>}"
      RELOCATE_DEST="${3:?--relocate-state-root needs <instance> <dest>}"
      shift 3 ;;
    -h|--help)  sed -n '1,60p' "$0"; exit 0 ;;
    *) echo "host-update: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

REPO_REF="${REGISTRY}.azurecr.io/${IMAGE}"
REF="${REPO_REF}:${TAG}"

# ── SIBLING SCAN (W1-T3612's --print-daemon-run check, GENERALISED for W1-T3682) ────────────────
# `--print-daemon-run` below has carried a sibling-drift detector since 2026-08-12: when the
# derived STATE_DIR holds a stale (or absent) ledger, it scans "${STATE_DIR}"* for a sibling
# directory that holds a NEWER one, and names it rather than staying silent — the rmd-state ->
# rmd-state2 shape that actually happened on the Azure host. Section 4a's git reclaim consumes the
# SAME STATE_DIR-derived default and never asked, which is the defect W1-T3682 exists to close.
# This is that one scan, lifted into a function so both call sites share it rather than each
# growing (and drifting from) their own copy.
#
# <base> is the directory whose SIBLINGS ("${base}"*, excluding <base> itself) are scanned;
# <marker> is the path relative to each sibling that must exist for that sibling to qualify. A
# directory marker (e.g. a checkout's `.git`) has no freshness to compare — existence is the whole
# signal, so the first sibling found wins. A FILE marker (e.g. `state/ledger.ndjson`) is compared
# by mtime so the most recently written sibling wins, matching the print-daemon-run check's
# original behaviour exactly. Echoes the winning "<sibling>/<marker>" path, or nothing.
find_sibling_with_marker() {
  local base="$1" marker="$2" found="" cand cpath
  for cand in "${base}"*; do
    [ "${cand}" = "${base}" ] && continue
    cpath="${cand}/${marker}"
    if [ -d "${cpath}" ] || [ -s "${cpath}" ]; then
      if [ -z "${found}" ] || { [ -f "${cpath}" ] && [ -f "${found}" ] && [ "${cpath}" -nt "${found}" ]; }; then
        found="${cpath}"
      fi
    fi
  done
  printf '%s' "${found}"
}

# ── --print-daemon-run: PRINT THE INVOCATION, RUN NOTHING ────────────────────────────────────
# This branch exists so the daemon-mode command lives somewhere an operator can find it, rather
# than in a chat message. IT DELIBERATELY STARTS NOTHING and exits before this script touches
# docker at all — no pull, no prune, no `docker info`. Copy what it prints, read the caveats, and
# decide; the script will not decide for you.
#
# THE DAEMON IS NOT READY TO RUN UNATTENDED, and the reason is stated here rather than left in a
# report nobody opens: launchd's 60s ThrottleInterval has no docker equivalent, so a crash loop
# cycles far faster in a container than the floor this repo earned from a measured restart storm.
# The daemon's own crash-loop detector survives a restart but only opens a needs-human issue, which
# is not a bound when nobody is reading. The full recon was written under `state/`, which is
# GITIGNORED and does not survive the container that wrote it — so REQ 5 in deploy/Dockerfile
# carries the conclusions instead, and this block carries the command.
if [ "${PRINT_DAEMON_RUN}" -eq 1 ]; then
  registry_shadow_observe host-update "" "" host "$STATE_DIR|$DAEMON_REPO"
  CODEX_MOUNT_LINE=""
  if [ -d "${CODEX_DIR}" ]; then
    printf -v CODEX_MOUNT_LINE '    -v %s:%s \\\n' "${CODEX_DIR}" "${CODEX_MOUNT_DEST}"
    echo "host-update: Codex home present — the printed daemon mounts ${CODEX_DIR}."
  else
    echo "host-update: NOTE — no Codex home at ${CODEX_DIR}; the printed daemon stays Claude-only." >&2
    echo "  Authenticate it first or set RMD_CODEX_DIR; no empty root-owned bind directory will be created." >&2
  fi
  CLAUDE_ACCOUNT_MOUNT_LINE=""
  if [ -f "${CLAUDE_ACCOUNT_FILE}" ]; then
    printf -v CLAUDE_ACCOUNT_MOUNT_LINE '    -v %s:%s:ro \\\n' "${CLAUDE_ACCOUNT_FILE}" "${CLAUDE_ACCOUNT_MOUNT_DEST}"
  else
    echo "host-update: NOTE — no Claude account file at ${CLAUDE_ACCOUNT_FILE}; printing the daemon without an account file mount" >&2
  fi
  CONTAINER_CONFIG_MOUNT_LINE=""
  if [ -d "${CONTAINER_CONFIG_DIR}" ]; then
    printf -v CONTAINER_CONFIG_MOUNT_LINE '    -v %s:%s \\\n' "${CONTAINER_CONFIG_DIR}" "${CONTAINER_CONFIG_MOUNT_DEST}"
    echo "host-update: container config present — the printed daemon mounts ${CONTAINER_CONFIG_DIR}."
  else
    echo "host-update: NOTE — no container config directory at ${CONTAINER_CONFIG_DIR}; the printed daemon keeps its existing Claude-only provider policy." >&2
    echo "  Commission it first or set RMD_CONTAINER_CONFIG_DIR; no empty root-owned bind directory will be created." >&2
  fi
  # The real launchers (the rendered rmd-relaunch, serve-container.sh, recycle-container.sh) add
  # deploy/scratch-mounts.sh's binds when its switch is on; print the same lines, planned only.
  DAEMON_SCRATCH_LINES=""
  SERVE_SCRATCH_LINES=""
  SCRATCH_MKDIR_LINE=""
  SCRATCH_LIB="$(dirname "$0")/scratch-mounts.sh"
  [ -r "${SCRATCH_LIB}" ] || SCRATCH_LIB="/usr/local/bin/rmd-scratch-mounts"
  if [ -r "${SCRATCH_LIB}" ]; then
    . "${SCRATCH_LIB}"
    for scratch_container in remudero-daemon remudero-serve; do
      scratch_lines=""
      if scratch_plan "${STATE_DIR}" "${scratch_container}"; then
        for ((i = 0; i < ${#SCRATCH_ARGS[@]}; i += 2)); do
          printf -v scratch_lines '%s    %s %s \\\n' "${scratch_lines}" "${SCRATCH_ARGS[i]}" "${SCRATCH_ARGS[i + 1]}"
        done
        for scratch_dir in "${SCRATCH_DIRS[@]}" "${STATE_DIR}/repos/.remudero-coverage"; do
          case " ${SCRATCH_MKDIR_LINE} " in *" ${scratch_dir} "*) ;; *) SCRATCH_MKDIR_LINE="${SCRATCH_MKDIR_LINE} ${scratch_dir}" ;; esac
        done
      fi
      [ "${scratch_container}" = remudero-daemon ] && DAEMON_SCRATCH_LINES="${scratch_lines}" || SERVE_SCRATCH_LINES="${scratch_lines}"
    done
    echo "host-update: scratch mounts ${SCRATCH_NOTE}"
    [ -n "${SCRATCH_MKDIR_LINE}" ] && printf -v SCRATCH_MKDIR_LINE '  mkdir -p%s   # the scratch binds, owned by you, before docker run\n' "${SCRATCH_MKDIR_LINE}"
  fi
  # W1-T9071: the same Codex sessions bind the recycle and the rendered rmd-relaunch add, once this
  # state dir's stopped-window copy made it ready.
  CODEX_SESSIONS_LINE=""
  CODEX_SESSIONS_LIB="$(dirname "$0")/codex-sessions-mount.sh"
  if [ -n "${CODEX_MOUNT_LINE}" ] && [ -r "${CODEX_SESSIONS_LIB}" ]; then
    . "${CODEX_SESSIONS_LIB}"
    if codex_sessions_plan "${STATE_DIR}"; then
      printf -v CODEX_SESSIONS_LINE '    -v %s:%s \\\n' "${CODEX_SESSIONS_SRC}" "${CODEX_SESSIONS_DEST}"
    fi
    echo "host-update: codex sessions ${CODEX_SESSIONS_NOTE}"
  fi
  # ── THE PRINTED PATH IS CHECKED BEFORE IT IS PRINTED ───────────────────────────────────────
  # MEASURED 2026-08-12, and this is the failure being fixed: on the Azure host `${HOME}/rmd-state`
  # holds a ledger that STOPS ON AUG 8 (100,330 bytes) while `${HOME}/rmd-state2` is live
  # (492,406 bytes, Aug 12) — every drain this week ran `-v ~/rmd-state2:/home/node/Remudero`. The
  # volume moved and this default did not, so the block below printed a mount, a PAUSE lever and a
  # STOP lever all pointing at an abandoned directory. The script already warns three lines later
  # that "a PAUSE written to the wrong path is a lever that silently does nothing"; it just never
  # checked its own.
  #
  # WHY A CHECK AND NOT A NEW LITERAL. Editing `rmd-state` to `rmd-state2` fixes today and goes
  # stale the next time the volume moves — which the comment below records has already happened
  # ONCE. The derivation is not the bug; printing an UNVERIFIED path is. So: state what was
  # derived, prove it holds a ledger, and when it does not, name the siblings that do. This is
  # also the ONLY code path in this script that did not check — `${STATE_DIR}` is validated later
  # for the disk measurement (`if [ -d "${STATE_DIR}" ]`), just never here.
  #
  # IT NEVER PICKS FOR YOU AND NEVER REFUSES. Silently mounting a different volume than the one
  # printed last week is its own hazard, and a fresh host provisioning a fleet legitimately has no
  # ledger yet — refusing there would be a bound firing on a healthy condition. Three states, the
  # same discipline `verify-image.sh` uses for the CLI pin: PASS names the evidence, UNKNOWN says
  # so without a verdict, and only a real disagreement is loud.
  # PRESENCE IS NOT THE SIGNAL — FRESHNESS IS. The abandoned volume DOES hold a ledger; that is
  # precisely why nobody noticed. `rmd-state/state/ledger.ndjson` is 100,330 bytes and stops on
  # Aug 8, while `rmd-state2`'s is 492,406 bytes and was written Aug 12. A check that asked only
  # "is there a ledger here" answers YES on the dead volume and stays silent — the same
  # readable-but-not-current shape this repo has been caught by before. So the derived path is
  # compared against its siblings, and a sibling written MORE RECENTLY is the finding.
  state_ledger="${STATE_DIR}/state/ledger.ndjson"
  describe_ledger() { # path -> "N bytes, YYYY-MM-DD HH:MM"
    printf '%s bytes, %s' "$(wc -c <"$1" | tr -d ' ')" "$(date -r "$1" '+%Y-%m-%d %H:%M' 2>/dev/null || echo 'mtime unknown')"
  }
  # Siblings are only ever REPORTED, never chosen: silently mounting a different volume than the
  # one printed last week is its own hazard. `find_sibling_with_marker "${STATE_DIR}" ...` catches
  # the rmd-state -> rmd-state2 shape that actually happened without hardcoding either name.
  newer_sibling=""
  sib_ledger="$(find_sibling_with_marker "${STATE_DIR}" "state/ledger.ndjson")"
  if [ -n "${sib_ledger}" ] && { [ ! -s "${state_ledger}" ] || [ "${sib_ledger}" -nt "${state_ledger}" ]; }; then
    newer_sibling="${sib_ledger}"
  fi

  if [ -n "${newer_sibling}" ]; then
    if [ -s "${state_ledger}" ]; then
      echo "host-update: WARNING — ${state_ledger} ($(describe_ledger "${state_ledger}")) is STALER than a sibling." >&2
    else
      echo "host-update: WARNING — ${STATE_DIR} holds no ledger at state/ledger.ndjson." >&2
    fi
    echo "  more recently written: ${newer_sibling} ($(describe_ledger "${newer_sibling}"))" >&2
    echo "  THE MOUNT AND BOTH LEVERS BELOW POINT AT ${STATE_DIR}. If that is the wrong volume, the" >&2
    echo "  PAUSE and STOP files land where nothing reads them and silently do nothing." >&2
    echo "  Re-run with the volume you mean: RMD_STATE_DIR=<path> $0 --print-daemon-run" >&2
  elif [ -s "${state_ledger}" ]; then
    echo "host-update: state volume OK — ${state_ledger} ($(describe_ledger "${state_ledger}")), newest of its siblings"
  else
    # No ledger anywhere under this prefix. Expected while provisioning a host, so it is a NOTE
    # rather than a warning — refusing here would be a bound firing on a healthy condition.
    echo "host-update: NOTE — no ledger under ${STATE_DIR} or its siblings; expected on a fresh host." >&2
  fi

  # ── THE CREDENTIAL IS CHECKED THE SAME WAY, AND EXPIRY IS THE CHECK THAT MATTERS ────────────
  # Three states, same discipline as the state volume above: absent, present-but-expired, and OK.
  # EXPIRY EARNS ITS PLACE because it is the failure that cost four container restarts to find —
  # a mounted, readable, genuine credential whose token had aged out reads as fully healthy to
  # every other check. `assertWorkerCredentialFile` deliberately lets an expired token through
  # (the CLI is expected to refresh it), so nothing downstream complains either; the probe just
  # reports `rate_limits_available: false` and the governor goes blind.
  #
  # `expiresAt` is epoch MILLISECONDS. Extracted with grep/cut rather than jq or node: this script
  # is documented to run on a host with no node, no rmd and no checkout, and jq is not present on
  # the measured host either.
  cred_file="${CRED_DIR}/.credentials.json"
  if [ ! -r "${cred_file}" ]; then
    echo "host-update: WARNING — no readable credential at ${cred_file}." >&2
    echo "  The worker preflight REFUSES every spawn without one (\"credential-dead worker\"), which" >&2
    echo "  also takes down the retro, containment and triage rungs. Point at the right home with:" >&2
    echo "  RMD_CLAUDE_DIR=<path> $0 --print-daemon-run" >&2
  else
    cred_exp="$(grep -ao '"expiresAt":[0-9]*' "${cred_file}" 2>/dev/null | head -1 | cut -d: -f2)"
    cred_now="$(( $(date +%s) * 1000 ))"
    if [ -z "${cred_exp}" ]; then
      # A credential with no stated expiry is NOT a failure — a bare token legitimately carries
      # none. Say so rather than inventing a verdict either way.
      echo "host-update: NOTE — ${cred_file} states no expiresAt; freshness not checkable." >&2
    elif [ "${cred_exp}" -le "${cred_now}" ]; then
      echo "host-update: WARNING — the credential at ${cred_file} EXPIRED $(( (cred_now - cred_exp) / 60000 )) minute(s) ago." >&2
      echo "  It will still authenticate enough to pass the worker preflight, so nothing downstream" >&2
      echo "  will complain — but the headroom probe returns rate_limits_available:false and the" >&2
      echo "  governor runs blind. The CLI refreshes this file IN PLACE, so mount the DIRECTORY" >&2
      echo "  read-write (as printed below); a :ro or single-FILE mount can never be refreshed." >&2
    else
      echo "host-update: credential OK — ${cred_file}, valid for $(( (cred_exp - cred_now) / 60000 )) more minute(s)"
    fi
  fi
  echo
  cat <<PRINTED
host-update: DAEMON-MODE INVOCATION — printed only. Nothing has been started and nothing was run.

${SCRATCH_MKDIR_LINE}
  # THE DAEMON. --restart=on-failure matches launchd KeepAlive{SuccessfulExit:false}: exit 0 means
  # a deliberate stop (daemonExitCode maps 'stopped' and 'max_reached' to 0) and must NOT restart;
  # nonzero includes 'stale', which REQUIRES the restart to pick up merged code (W1-T126).
  #
  # RATE AND COUNT ARE TWO DIFFERENT BOUNDS, AND BOTH ARE SET HERE. \`--restart=on-failure:5\` caps
  # the COUNT; docker has no rate control at all, which is why deploy/entrypoint.sh grew
  # RMD_RESTART_THROTTLE_S — launchd's ThrottleInterval counterpart, a sleep BEFORE the non-zero
  # exit so docker's own restart is what gets rate-limited (an in-container retry loop would re-run
  # against the same tree and 'stale' would never clear). Exit 0 is never throttled, so a STOP
  # still stops immediately. It is passed through from THIS SHELL's environment below.
  #
  # THERE IS DELIBERATELY NO DEFAULT VALUE HERE, and that is a finding rather than an omission.
  # A throttle shorter than the time from container start to first useful dispatch just burns a
  # restart; longer than necessary just idles the fleet. This block used to say NOBODY HAD MEASURED
  # THAT INTERVAL, because no daemon had ever run in a container. ONE HAS NOW, and the supervised
  # boot this comment asked for was taken on the Azure instance at 2026-08-13T06:04Z:
  #   06:04:17.1  entrypoint fetch + \`checkout --detach\` complete (.git/packed-refs, .git/HEAD)
  #   06:04:18.3  first \`daemon.*\` ledger row — the process is up 1.2s after the checkout
  #   06:04:29.2  \`daemon.start\` — the 10.9s gap is ONE call, \`board_gateway.fetch_bytes\`
  #               (26,680,472 bytes over 14 REST calls); it is the whole of boot cost
  #   06:05:45.3  first \`run.start\` (W1-T404) — the first tick sweeps and idles, so useful
  #               dispatch lands one poll interval later
  # CONTAINER START → FIRST USEFUL DISPATCH IS ~88s, and 73-88s across the four boots in that
  # ledger that dispatched at all. So a throttle BELOW ~90s cannot save a restart, and the
  # provisional 300s currently set on the running container is ~3.4x above the measurement.
  #
  # THE NUMBER IS NOT THE WHOLE ANSWER, THOUGH, AND THE REST ARGUES AGAINST 0 RATHER THAN FOR IT.
  # \`stale\` exits NON-ZERO, so once \`DaemonDeps.checkFreshness\` is wired every freshness
  # self-restart pays this sleep too. Measured on origin/main over 14 days: 645 commits, and after
  # absorbing those a restart would already cover, 13-30 restarts/day (worst day 20-61) depending
  # on how much of the day the daemon spends inside a dispatch — measured at 18.2%, p50 28.3 min.
  # At 300s that is 1.4-3.2h/day of deliberate downtime. At 0s it is 19-44 min/day, but the densest
  # 10-minute window then holds 4 boots against \`DEFAULT_CRASHLOOP_WINDOW\`'s maxBoots of 5 — one
  # boot of margin before W1-T215's invariant escalates a needs-human issue on a HEALTHY fleet.
  # A value near the measurement (~90-120s) keeps both bounds comfortable; that is the recommendation
  # this block now carries, and the operator still sets it, because \`--restart=on-failure:5\`'s own
  # count cap is the other half and only they can watch it. Unset, the entrypoint resolves
  # \`\${RMD_RESTART_THROTTLE_S:-0}\` to 0 and behaves exactly as it does today.
  # THE CREDENTIAL IS A DIRECTORY MOUNT, READ-WRITE, AND NOT AN ENV TOKEN. A bare
  # CLAUDE_CODE_OAUTH_TOKEN authenticates but carries NO PLAN CONTEXT: measured A/B, same account,
  # same binary — with the credential FILE, subscription_type "max" and rate_limits_available true;
  # with the token alone, subscription_type null and rate_limits null. The SDK's own doc names that
  # bucket ("false for API key, Bedrock, Vertex, or missing profile scope"), so the governor cannot
  # read headroom at all. Mount the directory READ-WRITE: the token self-refreshes on an 8-hour
  # cycle and is rewritten in place, so :ro or a single-FILE mount ages out silently.
  #
  # --repo IS REQUIRED. \`rmd daemon\` refuses without it (usage dump, exit 2) and the restart
  # throttle then sleeps before exiting, so the failure looks like a hang. --allow-self-target is
  # printed BECAUSE THIS FLEET DRAINS ITS OWN SOURCE REPO, and it is the consent record W1-T109
  # exists to capture: if you are pointing this at a DIFFERENT repo, delete the flag rather than
  # carrying it by habit. Read this line before you paste it.
  #
  # NO LONGER \`--privileged\` (W1-T508). MEASURED on this host in throwaway containers: bubblewrap's
  # nested user+mount namespace needs settable seccomp, settable AppArmor and an unmasked /proc — not
  # a capability — so \`--cap-drop ALL\` plus the three \`--security-opt\` relaxations below pass the
  # fleet's own containment preflight (\`defaultExecutor\`, src/lib/containment.ts) IDENTICALLY to
  # \`--privileged\`, while emptying the bounding capability set (41 -> 0) and removing all 16 host
  # block devices \`--privileged\` exposes, \`nvme0n1p1\` (the host root disk) among them. This is NOT
  # a sandboxed container — seccomp and AppArmor are both off for the whole thing — it is fewer
  # capabilities and no device access. See deploy/Dockerfile's REQ 9 comment for the full doctrine.
  # THIS ONLY CHANGES THE PRINTED TEXT: the operator re-runs \`docker run\` by hand to apply it.
  #
  # RMD_FRESHNESS_RESTART_MAX, THE THREE GH_APP_* VARIABLES, AND RMD_GIT_AUTHOR_* (W1-T1069,
  # W1-T3454). All are declared in deploy/runtime-env-vars.sh alongside GH_TOKEN and
  # RMD_RESTART_THROTTLE_S above — this printed invocation carries a passthrough for EVERY declared
  # name now, not just the two that existed when this block was first written. GH_APP_ID,
  # GH_APP_INSTALLATION_ID and GH_APP_PRIVATE_KEY_PATH configure src/lib/github-app.ts's
  # installation-token refresh; RMD_GIT_AUTHOR_NAME and RMD_GIT_AUTHOR_EMAIL configure
  # deploy/entrypoint.sh's Git identity override; unset means "not commissioned", not an error. But
  # a printed command that silently omitted them handed an operator the exact silent-drop outage.
  docker run -d --name remudero-daemon \\
    --restart=on-failure:5 \\
    --cap-drop ALL \\
    --security-opt seccomp=unconfined \\
    --security-opt apparmor=unconfined \\
    --security-opt systempaths=unconfined \\
    --user 1000:1000 \\
    -e GH_TOKEN="\$GH_TOKEN" \\
    -e RMD_RESTART_THROTTLE_S="\${RMD_RESTART_THROTTLE_S:-}" \\
    -e RMD_FRESHNESS_RESTART_MAX="\${RMD_FRESHNESS_RESTART_MAX:-}" \\
    -e GH_APP_ID="\${GH_APP_ID:-}" \\
    -e GH_APP_INSTALLATION_ID="\${GH_APP_INSTALLATION_ID:-}" \\
    -e GH_APP_PRIVATE_KEY_PATH="\${GH_APP_PRIVATE_KEY_PATH:-}" \\
    -e RMD_GIT_AUTHOR_NAME="\${RMD_GIT_AUTHOR_NAME:-}" \\
    -e RMD_GIT_AUTHOR_EMAIL="\${RMD_GIT_AUTHOR_EMAIL:-}" \\
    -e NODE_OPTIONS="\${NODE_OPTIONS:-}" \\
    -e RMD_OPENWEIGHT_API_KEY="\${RMD_OPENWEIGHT_API_KEY:-}" \\
    -e RMD_CASH_EASTUS_API_KEY \\
    -e RMD_FOUNDRY_CLAUDE_ENDPOINT="\${RMD_FOUNDRY_CLAUDE_ENDPOINT:-}" \\
    -e RMD_FOUNDRY_CLAUDE_API_KEY="\${RMD_FOUNDRY_CLAUDE_API_KEY:-}" \\
    -e RMD_INSTANCE_REGISTRY \\
    -e RMD_INSTANCE_REGISTRY_DIGEST \\
    -e RMD_INSTANCE_REGISTRY_FILE_BINDING \\
    -e RMD_SPAWN_HELPER="\${RMD_SPAWN_HELPER:-}" \\
${CODEX_MOUNT_LINE}${CODEX_SESSIONS_LINE}${CONTAINER_CONFIG_MOUNT_LINE}    -v ${STATE_DIR}:${STATE_MOUNT_DEST} \\
    -v ${CRED_DIR}:${CRED_MOUNT_DEST} \\
${CLAUDE_ACCOUNT_MOUNT_LINE}${DAEMON_SCRATCH_LINES}    ${REF} \\
    ./bin/rmd daemon --repo ${DAEMON_REPO} --allow-self-target

  # THE CONSOLE, IF WANTED, IS A SEPARATE CONTAINER WITH A DIFFERENT POLICY. serve returns 0 on a
  # clean shutdown and must come back from EVERY exit, so it takes unless-stopped, not on-failure.
  # launchd.ts records daemon-independence as a requirement: stopping the fleet must never blind
  # the operator, which is why this is not folded into the container above.
  #
  # W1-T1222: THE PUBLISH AND THE BIND HOST, TOGETHER, ARE WHAT GIVE THIS CONTAINER AN ADDRESS.
  # Before this block, remudero-serve ran with no -p and no RMD_SERVE_HOST, so
  # src/lib/serve.ts's DEFAULT_SERVE_HOST (127.0.0.1) bound loopback INSIDE the container's own
  # network namespace — reachable from nothing outside it, Docker's -p NAT included, so seven
  # merged console features arrived on a surface with no address.
  #
  # -p BINDS THE HOST'S loopback, never 0.0.0.0 — assertBindableHost's refusal (R-5) is deliberate
  # and this does not widen it; a published port is still an operator act, same as it always was.
  # RMD_SERVE_HOST=0.0.0.0 and RMD_SERVE_NETWORK=container are the pair resolveServeHosts (that
  # same file) requires TOGETHER before it accepts a wildcard bind — the one carve-out W1-T915
  # shipped, and it opens only the container's own namespace, never the host's other networks or
  # the public internet on its own (co-locating the Cloudflare tunnel client, or another -p, stay
  # separate operator acts). RMD_SERVE_HOST keeps its own default here rather than a fixed value so
  # an operator can still override it to a tailnet address instead (see resolveServeHosts's own
  # doc); RMD_SERVE_NETWORK is the container-namespace declaration itself and is not a value an
  # operator has any reason to change, but stays a passthrough rather than a literal so a copy of
  # this line never drifts from what src/lib/serve.ts actually reads.
  docker run -d --name remudero-serve \\
    --restart=unless-stopped \\
    --user 1000:1000 \\
    -p 127.0.0.1:${SERVE_PORT}:${SERVE_PORT} \\
    -e RMD_SERVE_HOST="\${RMD_SERVE_HOST:-0.0.0.0}" \\
    -e RMD_SERVE_NETWORK="\${RMD_SERVE_NETWORK:-container}" \\
    -v ${STATE_DIR}:${STATE_MOUNT_DEST} \\
${SERVE_SCRATCH_LINES}    ${REF} \\
    ./bin/rmd serve

  # W1-T2568: this printed block carries no secret-file mount at all (it never has — neither the
  # GH_APP_* passthrough nor the account file was ever threaded back here; both landed straight
  # in deploy/serve-container.sh, the REAL production launcher). The signed GitHub-event wake's
  # optional secret
  # (RMD_GITHUB_WEBHOOK_SECRET_PATH -> RMD_GITHUB_WEBHOOK_SECRET_FILE) is armed by THAT script,
  # not this printed one — see deploy/serve-container.sh and docs/operator-guide.md's webhook
  # commissioning section. Copy-pasting the block above still boots a console; it just ships the
  # webhook route dark (a named refusal, never a boot failure) until commissioned the real way.

  # STOPPING IT FROM OUTSIDE — no exec, no console, works from a phone. Both are plain files under
  # the state root, which is the host side of the bind mount above.
  #   PAUSE  (soft) new dispatch halts within the poll, in-flight work finishes, container keeps
  #          running. Persistent until cleared.
  touch ${STATE_DIR}/state/PAUSE     # and: rm ${STATE_DIR}/state/PAUSE  to resume
  #   STOP   (hard) the daemon exits 0, so --restart=on-failure does NOT restart it and the
  #          container stays down. The flag auto-consumes, so it cannot block a future start.
  touch ${STATE_DIR}/state/STOP

  # VERIFY THE MOUNT rather than trusting ${STATE_DIR} above — the source directory has changed once
  # already, and a PAUSE written to the wrong path is a lever that silently does nothing:
  docker inspect -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{end}}' remudero-daemon

  # THE DEPLOY SUPERVISOR HAS NO CONTAINER EQUIVALENT AND NEEDS NONE. Its two jobs are getting new
  # code onto the machine and restarting the daemon onto it; here the entrypoint clones or
  # fast-forwards on every boot, and this script's own pull replaces the image wholesale.
PRINTED
  exit 0
fi

# ── STATE ROOTS (W1-T3673) — every instance's ledger on the PERSISTENT data disk ─────────────
# MEASURED 2026-09-16: core (bind from /mnt/rmd/state2) and console (/mnt/rmd/...) lived on the
# managed data disk; site's ~/rmd-site-state lived on /dev/root, the 29 GiB OS disk that filled that
# day and panicked the host. Full measurement: plan/tasks.d/W1-T3673-*.yaml.
#
# RESOLVED BY FILESYSTEM, NOT BY PATH. `df -P` names the device a path actually lives on, and a bind
# mount reports its SOURCE device — so core's ~/rmd-state2 passes and a bare ~/rmd-site-state fails,
# which a string prefix check against /mnt/rmd would get wrong in both directions.
#
# /mnt/scratch IS REFUSED, NOT MERELY REPORTED. It is the Azure EPHEMERAL resource disk (440 GiB, 1%
# used, mounted by waagent, absent from dataDisks): a ledger there reads as durable and is gone on
# the first deallocation. And a /mnt/rmd that is not its own mounted disk (its `nofail` fstab line
# failed) is refused too — otherwise every root beneath it would "match" while sitting on /dev/root.
#
# NOT A BACKUP: one managed disk is three replicas in one datacentre. This puts every instance under
# ONE root that W1-T3670's snapshot can copy whole; it does not replace that snapshot.
if [ "${CHECK_STATE_ROOTS}" -eq 1 ] || [ -n "${RELOCATE_INSTANCE}" ]; then
  PERSISTENT_ROOT="${RMD_PERSISTENT_ROOT:-/mnt/rmd}"
  EPHEMERAL_ROOT="${RMD_EPHEMERAL_ROOT:-/mnt/scratch}"
  SR_REGISTRY="${RMD_INSTANCE_REGISTRY:-$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." 2>/dev/null && pwd)/.remudero/daemon-instances.yaml}"
  registry_shadow_observe host-update "$RELOCATE_INSTANCE" "" host "$SR_REGISTRY|$RELOCATE_DEST"
  fs_device() { df -P "$1" 2>/dev/null | awk 'NR==2 {print $1}'; }
  resolve_dir() { (cd "$1" 2>/dev/null && pwd -P); }
  # name<TAB>state_dir<TAB>container_name<TAB>retired, one line per declared instance — the same
  # 2-space-key grammar deploy/recycle-container.sh's registry reader uses.
  list_state_roots() {
    awk '
      function flush() { if (name != "") print name "\t" sd "\t" cn "\t" ret; name = "" }
      { sub(/[[:space:]]+#.*/, "") }
      /^[[:space:]]*$/ { next }
      /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { flush(); name = $1; sub(/:$/, "", name); sd = ""; cn = ""; ret = ""; next }
      name != "" && /^    (state_dir|container_name|retired):/ {
        key = $1; sub(/:$/, "", key); v = $0; sub(/^    [a-z_]+:[[:space:]]*/, "", v); gsub(/^"|"$/, "", v)
        if (key == "state_dir") sd = v; else if (key == "container_name") cn = v; else ret = v
      }
      END { flush() }
    ' "$1"
  }
  if [ ! -r "${SR_REGISTRY}" ]; then
    echo "host-update: REFUSING — instance registry '${SR_REGISTRY}' is not readable (set RMD_INSTANCE_REGISTRY)." >&2
    exit 2
  fi
  PERSIST_REAL="$(resolve_dir "${PERSISTENT_ROOT}")" || PERSIST_REAL=""
  PERSIST_DEV="$( [ -n "${PERSIST_REAL}" ] && fs_device "${PERSIST_REAL}")" || PERSIST_DEV=""
  EPH_REAL="$(resolve_dir "${EPHEMERAL_ROOT}")" || EPH_REAL=""
  EPH_DEV="$( [ -n "${EPH_REAL}" ] && fs_device "${EPH_REAL}")" || EPH_DEV=""
  ROOT_DEV="$(fs_device /)"
  if [ -z "${PERSIST_DEV}" ] || [ "${PERSIST_DEV}" = "${ROOT_DEV}" ] || [ "${PERSIST_DEV}" = "${EPH_DEV}" ]; then
    echo "host-update: REFUSING — persistent root ${PERSISTENT_ROOT} is not its own mounted disk" >&2
    echo "  (device '${PERSIST_DEV:-none}'; / is '${ROOT_DEV:-unknown}', ephemeral is '${EPH_DEV:-absent}')." >&2
    echo "  Mount the managed data disk there first (sudo mount -a), or set RMD_PERSISTENT_ROOT." >&2
    exit 2
  fi
  # persistent | ephemeral | missing | other:<device> — the ephemeral test is by path AND device,
  # so a directory BIND-MOUNTED from /mnt/scratch into $HOME is caught too.
  state_root_class() {
    local real dev
    real="$(resolve_dir "$1")" || real=""
    [ -n "${real}" ] || { echo missing; return 0; }
    dev="$(fs_device "${real}")"
    if [ -n "${EPH_REAL}" ]; then case "${real}/" in "${EPH_REAL}/"*) echo ephemeral; return 0 ;; esac; fi
    if [ -n "${EPH_DEV}" ] && [ "${dev}" = "${EPH_DEV}" ]; then echo ephemeral; return 0; fi
    if [ "${dev}" = "${PERSIST_DEV}" ]; then echo persistent; return 0; fi
    echo "other:${dev:-unknown}"
  }
fi

if [ "${CHECK_STATE_ROOTS}" -eq 1 ]; then
  echo "host-update: state roots — persistent disk ${PERSISTENT_ROOT} (${PERSIST_DEV}), registry ${SR_REGISTRY}"
  sr_seen=0; sr_bad=""; sr_refused=""
  while IFS=$'\t' read -r sr_name sr_dir _sr_container sr_retired; do
    [ -n "${sr_name}" ] || continue
    sr_seen=$((sr_seen + 1))
    if [ "${sr_retired}" = "true" ]; then echo "  ${sr_name}  retired — not checked"; continue; fi
    if [ -z "${sr_dir}" ]; then
      echo "  ${sr_name}  declares NO state_dir — NOT on the persistent data disk" >&2
      sr_bad="${sr_bad} ${sr_name}"; continue
    fi
    sr_class="$(state_root_class "${sr_dir}")"
    case "${sr_class}" in
      persistent) echo "  ${sr_name}  ${sr_dir}  ok — on the persistent data disk (${PERSIST_DEV})" ;;
      ephemeral)
        echo "  ${sr_name}  ${sr_dir}  REFUSED — on the EPHEMERAL resource disk ${EPHEMERAL_ROOT}; lost on deallocation" >&2
        sr_refused="${sr_refused} ${sr_name}" ;;
      missing)
        echo "  ${sr_name}  ${sr_dir}  does not exist on this host — NOT on the persistent data disk" >&2
        sr_bad="${sr_bad} ${sr_name}" ;;
      *)
        echo "  ${sr_name}  ${sr_dir}  NOT on the persistent data disk — it is on ${sr_class#other:}" >&2
        sr_bad="${sr_bad} ${sr_name}" ;;
    esac
  done < <(list_state_roots "${SR_REGISTRY}")
  if [ "${sr_seen}" -eq 0 ]; then
    echo "host-update: ${SR_REGISTRY} declares no instances — nothing was proven." >&2
    exit 1
  fi
  if [ -n "${sr_refused}" ]; then
    echo "host-update: REFUSING — state root(s) on the EPHEMERAL resource disk:${sr_refused}" >&2
    exit 2
  fi
  if [ -n "${sr_bad}" ]; then
    echo "host-update: state root(s) NOT on the persistent data disk:${sr_bad}" >&2
    echo "  Relocate each with: $0 --relocate-state-root <instance> ${PERSISTENT_ROOT}/<instance>-state" >&2
    exit 1
  fi
  echo "host-update: every declared instance's state root is on the persistent data disk."
  exit 0
fi

# ── --relocate-state-root <instance> <dest>: COPY, VERIFY EVERY BYTE, THEN STOP ─────────────────
# The ledger is irreplaceable, so this never deletes, merges or overwrites: it refuses a live
# container (a copy taken mid-append is not the ledger), refuses an existing <dest>, copies into a
# staging sibling ON THE SAME DISK, `cmp`s every regular file against its source and installs <dest>
# only if all match. The swap itself (stop, move the original aside, bind <dest> over it via
# /etc/fstab exactly as core's /mnt/rmd/state2 is) needs root and is PRINTED, never performed.
if [ -n "${RELOCATE_INSTANCE}" ]; then
  rl_line="$(list_state_roots "${SR_REGISTRY}" | awk -F'\t' -v w="${RELOCATE_INSTANCE}" '$1 == w && !seen++')"
  if [ -z "${rl_line}" ]; then
    echo "host-update: REFUSING — instance '${RELOCATE_INSTANCE}' is not declared in ${SR_REGISTRY}." >&2
    exit 2
  fi
  IFS=$'\t' read -r _rl_name rl_src rl_container _rl_retired <<<"${rl_line}"
  rl_src_real="$(resolve_dir "${rl_src:-/nonexistent}")" || rl_src_real=""
  if [ -z "${rl_src_real}" ]; then
    echo "host-update: REFUSING — ${RELOCATE_INSTANCE}'s state root '${rl_src}' does not exist." >&2
    exit 2
  fi
  case "${RELOCATE_DEST}" in /*) : ;; *) echo "host-update: REFUSING — <dest> must be absolute." >&2; exit 2 ;; esac
  RELOCATE_DEST="${RELOCATE_DEST%/}"
  if [ -e "${RELOCATE_DEST}" ] || [ -L "${RELOCATE_DEST}" ]; then
    echo "host-update: REFUSING — ${RELOCATE_DEST} already exists; this never merges into or overwrites a directory." >&2
    exit 2
  fi
  rl_class="$(state_root_class "$(dirname "${RELOCATE_DEST}")")"
  case "${rl_class}" in
    persistent) : ;;
    ephemeral)
      echo "host-update: REFUSING — ${RELOCATE_DEST} is on the EPHEMERAL resource disk ${EPHEMERAL_ROOT}; nothing copied." >&2
      exit 2 ;;
    *)
      echo "host-update: REFUSING — ${RELOCATE_DEST} is not on the persistent data disk (${rl_class}); nothing copied." >&2
      exit 2 ;;
  esac
  if command -v docker >/dev/null 2>&1; then
    if ! rl_running="$(docker ps --format '{{.Names}}' 2>/dev/null)"; then
      echo "host-update: REFUSING — docker is not answering, so '${rl_container}' cannot be proven stopped." >&2
      exit 2
    fi
    if [ -n "${rl_container}" ] && grep -qx -- "${rl_container}" <<<"${rl_running}"; then
      echo "host-update: REFUSING — container ${rl_container} is RUNNING and may be appending to the ledger." >&2
      echo "  Stop it first (docker stop ${rl_container}); a copy taken mid-append is not the ledger." >&2
      exit 2
    fi
  fi
  rl_stage="${RELOCATE_DEST}.relocating.$$"
  registry_shadow_observe host-update "$RELOCATE_INSTANCE" "" host "$rl_src_real|$RELOCATE_DEST"
  mkdir -p -- "${rl_stage}"
  if ! cp -a -- "${rl_src_real}/." "${rl_stage}/"; then
    rm -rf -- "${rl_stage}"
    echo "host-update: relocation FAILED — the copy did not complete; nothing installed, source untouched." >&2
    exit 1
  fi
  rl_files=0; rl_mismatch=""
  while IFS= read -r -d '' rl_f; do
    rl_rel="${rl_f#"${rl_src_real}"/}"
    rl_files=$((rl_files + 1))
    cmp -s -- "${rl_f}" "${rl_stage}/${rl_rel}" || rl_mismatch="${rl_mismatch} ${rl_rel}"
  done < <(find "${rl_src_real}" -type f -print0)
  if [ -n "${rl_mismatch}" ]; then
    rm -rf -- "${rl_stage}"
    echo "host-update: relocation FAILED — copied bytes differ from the source:${rl_mismatch}" >&2
    echo "  The copy was discarded; nothing installed at ${RELOCATE_DEST}; the source is untouched." >&2
    exit 1
  fi
  registry_shadow_observe host-update "$RELOCATE_INSTANCE" "" host "$rl_src_real|$RELOCATE_DEST"
  mv -- "${rl_stage}" "${RELOCATE_DEST}"
  echo "host-update: relocated ${RELOCATE_INSTANCE}: ${rl_files} file(s) byte-identical at ${RELOCATE_DEST}"
  echo "  The source ${rl_src} is UNTOUCHED. To switch ${RELOCATE_INSTANCE} over (root, instance stopped):"
  echo "    sudo mv ${rl_src} ${rl_src}.pre-relocate && sudo mkdir ${rl_src}"
  echo "    echo '${RELOCATE_DEST} ${rl_src} none bind,nofail 0 0' | sudo tee -a /etc/fstab && sudo mount ${rl_src}"
  echo "  Then re-run: $0 --check-state-roots"
  exit 0
fi

echo "host-update: target ${REF}"
[ "${DRY_RUN}" -eq 1 ] && echo "host-update: DRY RUN — nothing will be reclaimed and nothing pulled"

# ── 0a. TEMPORARY FILES ARE PER-INVOCATION, BECAUSE THIS HOST HAS TWO REAL ACCOUNTS ──────────
# MEASURED 2026-09-04: this script wrote two FIXED paths, `/tmp/host-update-docker.err` and
# `/tmp/host-update-pull.log`. `/tmp` is sticky, so whichever account ran first owned both names
# permanently and the second account's redirect failed outright:
#
#   deploy/host-update.sh: line 427: /tmp/host-update-docker.err: Permission denied
#
# CI never saw it — a runner has a clean /tmp and one uid — and the collision is specific to a
# shared host, which is what this machine is.
#
# `mktemp`, NOT A PID SUFFIX. A pid is reusable and does not defend against a name someone
# pre-created; mktemp creates the file ATOMICALLY and fails if it cannot, which is exactly the
# property the fixed names lacked.
#
# THE `rmd-` PREFIX IS LOAD-BEARING. `src/lib/tmp.ts`'s sweepStaleTempDirs reaps only names
# starting with it (W1-T2773), so a per-invocation name WITHOUT it would trade a collision for a
# fresh permanent leak — the exact thing that campaign exists to stop. The trap is the primary
# cleanup; the prefix is what catches the run that dies before it fires.
HOST_UPDATE_TMPDIR="${TMPDIR:-/tmp}"
DOCKER_ERR=""
PULL_LOG=""
OFFHOST_TAR=""
# Installed BEFORE the first mktemp on purpose: if the SECOND allocation fails, the first is
# already registered and still gets removed.
host_update_cleanup_tmp() {
  [ -n "${DOCKER_ERR}" ] && rm -f "${DOCKER_ERR}"
  [ -n "${PULL_LOG}" ] && rm -f "${PULL_LOG}"
  [ -n "${OFFHOST_TAR}" ] && rm -f "${OFFHOST_TAR}"
  [ -n "${HOST_RECYCLE_LOCK_TAKEN:-}" ] && rmd_release_host_recycle_lock "${HOST_RECYCLE_LOCK_TAKEN}"
  return 0
}
trap host_update_cleanup_tmp EXIT
registry_shadow_observe host-update "" "" host "$STATE_DIR|$DAEMON_REPO"
if ! DOCKER_ERR="$(mktemp "${HOST_UPDATE_TMPDIR%/}/rmd-host-update-docker-err.XXXXXX" 2>/dev/null)"; then
  # NAME WHAT ACTUALLY FAILED. Under the old fixed path this branch did not exist: the redirect
  # failed, the conditional fell through, and the script announced "docker is not answering" —
  # sending an operator to diagnose a healthy daemon. A wrong diagnosis costs more than the
  # original failure, so a temp-file problem is reported as one, with the directory named.
  echo "host-update: cannot create a temporary file in ${HOST_UPDATE_TMPDIR%/}." >&2
  echo "  This is a TEMP-FILE problem, not a docker problem — docker has not been contacted yet." >&2
  echo "  Check the directory is writable by this account, or set TMPDIR to one that is." >&2
  exit 1
fi

# ── 0. DOCKER MUST ANSWER, AND A PERMISSION FAILURE IS ITS OWN MESSAGE ───────────────────────
# `docker info` failing means one of two very different things, and the raw error buries which.
if ! DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>"${DOCKER_ERR}")"; then
  echo "host-update: docker is not answering." >&2
  sed 's/^/  /' "${DOCKER_ERR}" >&2 || true
  if grep -qi 'permission denied' "${DOCKER_ERR}" 2>/dev/null; then
    echo "  This is a PERMISSIONS failure, not a broken daemon. The operator user must be in the" >&2
    echo "  docker group: 'sudo usermod -aG docker \$USER', then log out and back in." >&2
    echo "  This script deliberately does not re-run itself under sudo." >&2
  # THE REMEDIATION LINE IS PLATFORM-SPECIFIC AND USED NOT TO BE. `systemctl` does not exist on
  # macOS, which is the platform this host runs, so an operator following the old line verbatim
  # got `command not found` while chasing a problem that was never docker's.
  elif [ "$(uname -s 2>/dev/null || echo unknown)" = "Darwin" ]; then
    echo "  Check Docker Desktop is running (open -a Docker), then re-run." >&2
  else
    echo "  Check the daemon is up: 'systemctl status docker'." >&2
  fi
  exit 1
fi
[ -n "${DOCKER_ROOT}" ] || DOCKER_ROOT=/var/lib/docker
echo "host-update: docker data root ${DOCKER_ROOT}"

# ── 1. REFUSE WHILE A FLEET CONTAINER IS UP ──────────────────────────────────────────────────
# THIS IS THE MOST IMPORTANT REFUSAL IN THE FILE. `docker container prune` removes STOPPED
# containers only, but the images and build cache a running container depends on are a different
# question, and a reclaim run against a live dispatch is how a worktree gets discarded MID-IMPLEMENT
# — hours of work and real money, with the symptom appearing much later as an inexplicably empty
# tree. This operator has already lost two runs tonight to unrelated causes; a third to a disk
# script would be self-inflicted.
#
# DETECTION IS BY IMAGE NAME **OR** STATE MOUNT, and both halves are needed:
#   - the image test catches anything run from this registry, including old tags;
#   - the MOUNT test catches a container run from a locally-built tag (the measured runs used
#     `rmd-local:latest`), which no name test would match.
# Nothing here matches by container NAME: the measured invocations are ad-hoc `docker run --rm`
# with no --name at all, so a name filter would find nothing and report a false all-clear.
#
# THE REFUSAL IS DELIBERATELY BROAD. From outside the container, a `serve` process and a container
# hosting a mid-dispatch worker look identical — same image, same mount. Refusing on both is the
# only fail-direction that cannot destroy work, and stopping a serve container costs a restart.
fleet_containers() {
  ids="$(docker ps -q 2>/dev/null || true)"
  [ -n "${ids}" ] || return 0
  for id in ${ids}; do
    info="$(docker inspect --format \
      '{{.Name}}|{{.Config.Image}}|{{range .Mounts}}{{.Destination}} {{end}}' "${id}" 2>/dev/null || true)"
    case "${info}" in
      *"${IMAGE}"*|*"${STATE_MOUNT_DEST}"*) printf '%s %s\n' "${id}" "${info}" ;;
    esac
  done
}
LIVE="$(fleet_containers)"
# W1-T2725 — THE ONE CARVE-OUT, AND WHY IT DOES NOT WEAKEN THE REFUSAL ABOVE.
# That refusal exists because `docker container prune` removes STOPPED containers, and an ad-hoc
# worker that has exited is indistinguishable from junk from outside. `--reclaim-only` DOES NOT RUN
# `docker container prune` for exactly that reason (see section 4), so the work it could destroy is
# not in its blast radius at all.
#
# What it does run is `docker image prune -a` and `docker builder prune -a`, and a RUNNING container
# holds a reference to its own image, so neither can remove an image the fleet is using. MEASURED
# 2026-09-02 on this host: `docker image prune -a -f` with remudero-daemon, remudero-serve and
# cloudflared all UP reclaimed 5.775GB and left all three running — the three old ACR tags went, the
# in-use ones did not.
#
# This is the whole reason the mode exists: a reclaim that refuses whenever the fleet is up can
# never run on a schedule, and this script's own header says the disk fills "on a schedule nobody
# sets".
if [ -n "${LIVE}" ] && [ "${RECLAIM_ONLY}" -eq 1 ]; then
  echo "host-update: fleet container(s) RUNNING — proceeding anyway under --reclaim-only"
  printf '%s\n' "${LIVE}" | sed 's/^/  /'
  echo "  Image and build-cache prunes run; a running container's own image is referenced and"
  echo "  therefore untouchable, and 'docker container prune' is not run at all. The git rung runs"
  echo "  only 'git maintenance' in an idle checkout, and the history rung keeps every open file."
elif [ -n "${LIVE}" ]; then
  echo "host-update: REFUSING — a fleet container is RUNNING." >&2
  printf '%s\n' "${LIVE}" | sed 's/^/  /' >&2
  echo "  Reclaiming under a live run risks discarding a worktree mid-implement, which costs the" >&2
  echo "  whole run and shows up later as an empty tree rather than as an error here." >&2
  echo "  Stop it first ('docker stop <id>'), then re-run. Nothing has been changed." >&2
  # THE DILEMMA THIS REFUSAL USED TO CREATE, and the answer to it. An operator with an
  # eight-minute `preflight --ci-parity` in that container faced a choice between keeping a result
  # he could not read and reclaiming disk — the run's only artifact was a terminal buffer, and
  # `docker rm` takes `docker logs` with it. `preflightCommand` now writes its verdict to
  # coverage/preflight-summary.json inside the checkout, which lives on the mounted state volume,
  # so the result survives the container. Say so here rather than leaving it to be rediscovered.
  echo "  If that container is running a preflight, its verdict is written to" >&2
  echo "    <state-volume>/remudero/coverage/preflight-summary.json" >&2
  echo "  and SURVIVES removal — you do not have to choose between the result and the disk." >&2
  exit 1
fi
[ -n "${LIVE}" ] || echo "host-update: no fleet container running"

# ── 2. AUTHENTICATE BEFORE DESTROYING ANYTHING ───────────────────────────────────────────────
# W1-T2725: skipped under --reclaim-only. The login exists to bound the imageless window before a
# PULL; that mode pulls nothing, so an expired ACR token must not fail a disk reclaim. Doing it
# anyway would make the schedule depend on a short-lived credential it never uses.
# ACR tokens are short-lived and the pull failed with "authentication required" once today. Doing
# the login HERE — before the reclaim — is what bounds the imageless window described in the header:
# the likeliest failure is caught while the old image is still on disk.
if [ "${DRY_RUN}" -eq 0 ] && [ "${RECLAIM_ONLY}" -eq 0 ]; then
  if command -v az >/dev/null 2>&1; then
    echo "host-update: az acr login -n ${REGISTRY}"
    source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/acr-login.sh"
    if ! rmd_acr_login "${REGISTRY}"; then
      echo "host-update: FAILED to authenticate to ${REGISTRY}." >&2
      echo "  ACR access tokens expire; this is the expected failure after a while away." >&2
      echo "    az login && az acr login -n ${REGISTRY}" >&2
      echo "  NOTHING has been reclaimed — the login runs before the prune for exactly this reason." >&2
      exit 1
    fi
  else
    echo "host-update: the Azure CLI is NOT installed on this host." >&2
    echo "  Authenticate docker by hand and re-run:" >&2
    echo "    docker login ${REGISTRY}.azurecr.io" >&2
    echo "  REFUSING to continue — an unauthenticated pull after a reclaim would leave this host" >&2
    echo "  with no image at all." >&2
    exit 1
  fi
fi

# ── 3. MEASURE BEFORE ────────────────────────────────────────────────────────────────────────
free_kb() { df -Pk "$1" 2>/dev/null | awk 'NR==2 {print $4}'; }
human_kb() { awk -v k="${1:-0}" 'BEGIN{ split("KB MB GB TB",u," "); i=1; while(k>=1024 && i<4){k/=1024;i++} printf "%.1f%s", k, u[i] }'; }
digest_of() {
  docker image inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$1" 2>/dev/null || true
}
# PRESENCE IS A DIFFERENT QUESTION FROM REGISTRY IDENTITY, and conflating them is a measured defect.
# `digest_of` reads `RepoDigests`, which is EMPTY for an image that was never pulled from a registry
# — a locally built tag, or one loaded from a file. So "the digest is empty" was being read as "the
# host had no image", and after the reclaim removed a perfectly real local image the run reported
# `FIRST PULL` for something byte-identical to what it had just deleted. That reads as progress when
# nothing changed, which is the exact class of false verdict this script exists to remove.
#
# The image ID answers presence and nothing else, and it is captured HERE — before the reclaim —
# alongside the digest, so the distinction costs no new information, only the asking.
id_of() {
  docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true
}
# W1-T3612: the size (KB) of a checkout's `.git` directory, used by section 4a to report git object
# reclaim PER CHECKOUT. `|| true` on the pipeline, and printf as the function's last command
# regardless of outcome — the same guard digest_of/id_of use above, needed here because an unguarded
# failing `du` inside a plain assignment (not an if/while) aborts the whole script under `set -e`.
git_dir_kb() {
  local kb
  kb="$(du -sk "$1" 2>/dev/null | awk '{print $1}')" || true
  [ -n "${kb}" ] && printf '%s' "${kb}" || printf '0'
}

BEFORE_DIGEST="$(digest_of "${REF}")"
BEFORE_ID="$(id_of "${REF}")"
BEFORE_FREE="$(free_kb "${DOCKER_ROOT}")"
echo
echo "host-update: BEFORE"
if [ -n "${BEFORE_DIGEST}" ]; then echo "  image on host   ${BEFORE_DIGEST}"; else echo "  image on host   (none for ${REF})"; fi
echo "  free on ${DOCKER_ROOT}   $(human_kb "${BEFORE_FREE}")"
echo "  docker usage:"
# CAPTURE, THEN PRINT — never `cmd | sed || fallback`. A pipeline reports its LAST stage, so the
# `||` would be testing sed, which always succeeds, and the fallback could never fire. This is the
# same trap recorded against the socat probe in deploy/Dockerfile and the check() helper in
# deploy/verify-image.sh; it is written this way in all three places on purpose.
if usage="$(docker system df 2>&1)"; then printf '%s\n' "${usage}" | sed 's/^/    /'
else echo "    (docker system df unavailable)"; fi

# THE STATE DIRECTORY IS MEASURED, NEVER TOUCHED. This is here because `docker system df` answers
# only for docker, and on this host the state volume is the other half of the 29GB. An operator
# seeing "docker reclaimed 9.5GB and the disk is still full" needs this number to know why.
if [ -d "${STATE_DIR}" ]; then
  echo "  state volume (READ ONLY, never reclaimed by this script):"
  # Captured for the same reason as above: `du | sed || echo` would test sed and never fall back.
  # `-x` keeps it on one filesystem so a nested mount cannot turn this into a whole-disk walk, and
  # the timeout bounds a tree that can hold several worktrees plus their node_modules.
  if command -v timeout >/dev/null 2>&1; then du_out="$(timeout 60 du -sxh "${STATE_DIR}" 2>&1)" && du_rc=0 || du_rc=$?
  else du_out="$(du -sxh "${STATE_DIR}" 2>&1)" && du_rc=0 || du_rc=$?; fi
  if [ "${du_rc}" -eq 0 ]; then printf '%s\n' "${du_out}" | sed 's/^/    /'
  else echo "    ${STATE_DIR} (size not measured — large tree or unreadable; not an error)"; fi
else
  echo "  state volume:   ${STATE_DIR} does not exist on this host"
fi

# ── 3a. NIGHTLY STATE SNAPSHOT (W1-T3677, W1-T5545) — before the reclaim, which can remove the image ──
# `snapshotState` (src/lib/ledger.ts, W1-T234) was built and tested and had never run: nothing
# scheduled it and no snapshot existed on the host. This rung already runs nightly, so the snapshot
# rides it — one maintenance story, not two.
#
# IT RUNS INSIDE THE FLEET IMAGE, because the host is assumed to have no node and no checkout (see
# the header) and the image has both. `state/` is mounted READ-ONLY, the network is off, and
# `--pull never` makes a missing image a loud failure rather than a download. It runs BEFORE section
# 4 because, with no fleet container up, `docker image prune -a` removes that very image.
#
# W1-T5545 — EVERY LIVE ROOT, WITH THE FLEET UP. Until then this section had never succeeded: it
# refused whenever a fleet container ran (always), and the cron sets no RMD_STATE_DIR, so it read
# ~/rmd-state, an empty decoy, while the daemons mounted ~/rmd-state2, ~/rmd-site-state and
# /mnt/rmd/remudero-console-state. So the roots are now DERIVED: the host side of every running
# container's ${STATE_MOUNT_DEST} mount, plus RMD_STATE_DIR when set, and ${STATE_DIR} only when
# neither names one. Each lands in its own <root>/state-backups. snapshotState is live-safe (whole
# ledger lines, a mid-copy rotation re-copied, unchanged rotations hard-linked to the previous
# archive), so there is no LIVE refusal: a race it cannot settle is a failure it reports itself.
#
# A ROOT WHOSE state/ HOLDS NO LEDGER beside a sibling directory whose state/ does fails the rung,
# naming both — the rmd-state -> rmd-state2 drift. An EXISTING empty state/ no longer passes.
#
# VERIFY, DON'T TRUST: success is an archive the HOST can see holding files, never a zero exit. Any
# failure sets `state_snapshot_failed`, which section 4c turns into a non-zero exit; the reclaim
# still runs, because disk pressure does not wait on a backup.
#
# FALSIFIERS: test/the-state-snapshot-actually-runs-on-this-host.test.ts (the invocation, a failure
# exits non-zero, a live container no longer refuses), test/the-nightly-rung-snapshots-the-state-
# root-each-running-daemon-mounts.test.ts and test/a-derived-state-dir-with-no-ledger-beside-a-
# sibling-that-has-one-fails-the-rung.test.ts.
state_snapshot_failed=0
state_snapshot_reason=""
state_snapshot_offhost=not-configured
state_snapshot_fail() {
  echo "$1" >&2
  state_snapshot_failed=1
  if [ -z "${state_snapshot_reason}" ]; then state_snapshot_reason="$1"; fi
}
# W1-T12174: config may hold secrets. A fresh private directory prevents destination symlinks;
# -P also prevents dereferencing a source replaced by a link after the regular-file check.
snapshot_container_config() (
  umask 077
  local dest="$1" file copied component="${CONTAINER_CONFIG_DIR}"
  # A trailing slash hides a directory link from -L; check every component without it.
  while [ -n "${component}" ]; do
    case "${component}" in */) component="${component%/}"; continue ;; esac
    [ ! -L "${component}" ] || return 1
    case "${component}" in
      */*) component="${component%/*}" ;;
      *) break ;;
    esac
  done
  [ -d "${CONTAINER_CONFIG_DIR}" ] \
    && [ -r "${CONTAINER_CONFIG_DIR}" ] && [ -x "${CONTAINER_CONFIG_DIR}" ] || return 1
  mkdir -m 700 -- "${dest}" && chmod 700 "${dest}" || return 1
  for file in "${CONTAINER_CONFIG_DIR}"/* "${CONTAINER_CONFIG_DIR}"/.[!.]* "${CONTAINER_CONFIG_DIR}"/..?*; do
    [ ! -L "${file}" ] && [ -f "${file}" ] || continue
    [ -r "${file}" ] || return 1
    copied="${dest}/${file##*/}"
    cp -P -- "${file}" "${copied}" || return 1
    if [ -L "${copied}" ]; then rm -f -- "${copied}"; return 1; fi
    chmod 600 "${copied}" || return 1
  done
)
STATE_SNAPSHOT_ARCHIVES=()
if [ "${RECLAIM_ONLY}" -eq 1 ]; then
  echo
  STATE_SNAPSHOT_IMAGE="${RMD_STATE_SNAPSHOT_IMAGE:-${REF}}"
  # Operator ruling 2026-10-06: keep the newest 2 nightly snapshots (was 7). They stay on the
  # durable state disk (<root>/state-backups), never /mnt/scratch, which deallocation wipes.
  STATE_BACKUP_KEEP="${RMD_STATE_BACKUP_KEEP:-2}"
  case "${STATE_BACKUP_KEEP}" in
    ''|*[!0-9]*|0) echo "host-update: REFUSING — RMD_STATE_BACKUP_KEEP must be a positive integer, got '${STATE_BACKUP_KEEP}'." >&2; exit 2 ;;
  esac
  # The container-side paths. The image's source tree is /app (deploy/Dockerfile's WORKDIR).
  SNAP_IN_STATE="/rmd-snapshot/state"
  SNAP_IN_BACKUPS="/rmd-snapshot/backups"
  SNAP_JS="import { snapshotState } from '/app/src/lib/ledger.ts';
const s = snapshotState('${SNAP_IN_STATE}', '${SNAP_IN_BACKUPS}');
console.log('RMD_STATE_SNAPSHOT', s.archiveDir.split('/').pop(), s.entries.length, s.linked.length, s.vanished.length, s.ledgerTrimmedBytes);"
  # Only names snapshotState itself writes (`state-backup.<ISO stamp, : and . as ->`) are ever
  # listed or expired — nothing else under a backup dir is this rung's to judge.
  is_snapshot_name() {
    case "$1" in
      state-backup.[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]-[0-9][0-9]-[0-9][0-9]-[0-9][0-9][0-9]Z) return 0 ;;
    esac
    return 1
  }
  # Every snapshot under <backup dir>, oldest first (the ISO stamp sorts chronologically).
  list_snapshots() {
    [ -d "$1" ] || return 0
    local n
    find "$1" -mindepth 1 -maxdepth 1 -type d -name 'state-backup.*' 2>/dev/null | while IFS= read -r n; do
      n="${n##*/}"
      if is_snapshot_name "${n}"; then printf '%s\n' "${n}"; fi
    done | sort
  }
  # The state/ paths snapshotState leaves out — src/lib/ledger.ts STATE_BACKUP_EXCLUDED_RELPATHS,
  # word for word. The estimate below leaves out the same ones; on 2026-12-05 it still counted
  # proof-dependency-seeds, which PR #21603 had taken out of the copy, and refused a backup that fit.
  # test/a-failed-nightly-backup-alarms-the-fleet.test.ts walks the TypeScript set, so a path added
  # there and not here fails CI instead of a night.
  STATE_BACKUP_EXCLUDED_RELPATHS="status.json engines/worktrees daemon-slots proof-dependency-seeds cache/rotation-digests"
  # W1-T14396: the bytes one snapshot of <state> into <backups> needs. Every regular file the
  # snapshot copies (every path above is left out, as a file or as a directory), minus each file the
  # newest archive already holds at the same path, size and modification second (snapshotState
  # hard-links it, W1-T16222), plus a margin of 5% and at least 64 MiB. The live ledger is always
  # copied. snapshotState links only on a match to the millisecond, so a file this counts as linked
  # and the copy does not is one rewritten inside that second; the margin covers it.
  # `find -printf` is GNU-only, so each file's mtime, size and path come from `stat`, probed once:
  # GNU stat accepts `-c`; BSD stat accepts `-f`.
  state_snapshot_estimate_bytes() {
    local state="$1" backups="$2" image="$3" total sums prev="" margin engine_glob="" i e rel name
    local -a skip=() statcmd=(stat -f '%m %z %N')
    stat -c '%Y' "${state}" >/dev/null 2>&1 && statcmd=(stat -c '%Y %s %n')
    for ((i = 0; i < 64; i++)); do engine_glob="${engine_glob}[0-9a-f]"; done
    for rel in ${STATE_BACKUP_EXCLUDED_RELPATHS}; do skip+=(! -path "${state}/${rel}" ! -path "${state}/${rel}/*"); done
    prev="$(list_snapshots "${backups}" | tail -n 1)"
    # At each engine root (engines/<64 hex>/) snapshotState copies only the evidence: engine.json, the
    # pin files and node_modules (a link is kept as a link; a real directory is copied). Anything else
    # there is left out of the archive, so it is left out of the estimate too.
    # An unreadable file is left out rather than failing the rung: the margin covers it.
    sums="$( {
      if [ -n "${prev}" ]; then
        find "${backups}/${prev}" -type f -exec "${statcmd[@]}" {} + 2>/dev/null | sed 's/^/P /' || true
      fi
      {
        find "${state}" -type f "${skip[@]}" ! -path "${state}/engines/${engine_glob}/*" -exec "${statcmd[@]}" {} + 2>/dev/null || true
        for e in "${state}"/engines/${engine_glob}; do
          [ -d "${e}" ] || continue
          for name in engine.json package.json package-lock.json npm-shrinkwrap.json yarn.lock pnpm-lock.yaml; do
            [ -f "${e}/${name}" ] && { "${statcmd[@]}" "${e}/${name}" 2>/dev/null || true; }
          done
          if [ -d "${e}/node_modules" ] && [ ! -L "${e}/node_modules" ]; then
            find "${e}/node_modules" -type f -exec "${statcmd[@]}" {} + 2>/dev/null || true
          fi
        done
      } | sed 's/^/S /'
      true; } \
      | awk -v sroot="${state}/" -v proot="${backups}/${prev}/" '
          { tag = $1; m = $2; z = $3; p = substr($0, length(tag) + length(m) + length(z) + 4) }
          tag == "P" && index(p, proot) == 1 { prior[substr(p, length(proot) + 1)] = m " " z; next }
          tag == "S" && index(p, sroot) == 1 {
            r = substr(p, length(sroot) + 1)
            same = r != "ledger.ndjson" && (r in prior) && prior[r] == m " " z
            if (!same) all += z
            if (!same || r !~ /^ledger\.[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[^\/]*\.ndjson(\.gz)?$/) rot += z
          }
          END { printf "%.0f %.0f\n", all + 0, rot + 0 }')" || return 1
    # W1-T16222 — the host checkout and the snapshot image update independently. A rotation unchanged since the
    # newest archive is linked by every image; any other unchanged file only by an image that says so. Ask
    # the same cached image the copy will run (--pull never) before counting those files out.
    total="${sums#* }"
    if [ "${sums%% *}" != "${total}" ] && docker run --rm --pull never --network none --entrypoint node -w /app \
        "${image}" --import tsx --input-type=module \
        -e "import { STATE_SNAPSHOT_LINKS_EVERY_UNCHANGED_FILE as f } from '/app/src/lib/ledger.ts'; process.exit(f === true ? 0 : 3);" \
        </dev/null >/dev/null 2>&1; then
      total="${sums%% *}"
    fi
    margin=$((total / 20))
    [ "${margin}" -ge 67108864 ] || margin=67108864
    printf '%d\n' "$((total + margin))"
  }
  # The free bytes of the file system that holds <dir>, from POSIX `df -Pk` (1024-byte blocks).
  state_disk_free_bytes() {
    local kb
    kb="$(df -Pk -- "$1" 2>/dev/null | awk 'NR == 2 { print $4 }')" || return 1
    case "${kb}" in ''|*[!0-9]*) return 1 ;; esac
    printf '%d\n' "$((kb * 1024))"
  }
  # The roots, one per line, deduplicated. A docker that does not answer is a FAILURE, not "no
  # containers": falling back to the default would snapshot the decoy and report success.
  snap_roots=""
  if ! snap_ids="$(docker ps -q 2>&1)"; then
    state_snapshot_fail "host-update: STATE SNAPSHOT FAILED — docker ps did not answer, so the mounted state roots"
    echo "  cannot be derived: ${snap_ids}" >&2
  else
    for snap_id in ${snap_ids}; do
      snap_src="$(docker inspect --format "{{range .Mounts}}{{if eq .Destination \"${STATE_MOUNT_DEST}\"}}{{.Source}}{{end}}{{end}}" "${snap_id}" 2>/dev/null)" || snap_src=""
      [ -n "${snap_src}" ] && snap_roots="${snap_roots}${snap_src%/}"$'\n'
    done
    [ -n "${RMD_STATE_DIR:-}" ] && snap_roots="${RMD_STATE_DIR%/}"$'\n'"${snap_roots}"
    if [ -z "${snap_roots}" ]; then
      echo "host-update: state snapshot — no running container mounts ${STATE_MOUNT_DEST} and RMD_STATE_DIR is unset; using ${STATE_DIR}"
      snap_roots="${STATE_DIR}"$'\n'
    fi
    snap_roots="$(printf '%s' "${snap_roots}" | awk 'NF && !seen[$0]++')"
  fi
  # The rebuildable trees under state/ that deploy/scratch-mounts.sh binds from scratch leave a copy
  # on the state disk, hidden under the mount point. It is emptied here, BEFORE any free-space check
  # below, once every running container binding that root binds the tree from scratch (the same
  # disk holds every root, so each root's retirement frees space for all of them). The installed
  # restore copy may predate the function; then nothing is retired and the rung goes on.
  RETIRE_SCRATCH_LIB="$(dirname "$0")/scratch-mounts.sh"
  [ -r "${RETIRE_SCRATCH_LIB}" ] || RETIRE_SCRATCH_LIB="/usr/local/bin/rmd-scratch-mounts"
  if [ "${DRY_RUN}" -eq 0 ] && [ -r "${RETIRE_SCRATCH_LIB}" ]; then
    while IFS= read -r snap_root; do
      [ -n "${snap_root}" ] || continue
      ( . "${RETIRE_SCRATCH_LIB}" && if declare -F scratch_retire_state_trees >/dev/null; then scratch_retire_state_trees "${snap_root}"; fi ) 2>&1 \
        | sed 's/^/host-update: /' || true
    done <<<"${snap_roots}"
  fi
  while IFS= read -r snap_root; do
    [ -n "${snap_root}" ] || continue
    snap_state="${snap_root}/state"
    snap_backups="${snap_root}/state-backups"
    [ "${snap_root}" = "${STATE_DIR%/}" ] && snap_backups="${STATE_BACKUP_DIR}"
    if [ ! -s "${snap_state}/ledger.ndjson" ]; then
      sib_ledger="$(find_sibling_with_marker "${snap_root}" "state/ledger.ndjson")"
      if [ -n "${sib_ledger}" ]; then
        state_snapshot_fail "host-update: STATE SNAPSHOT FAILED — ${snap_state}/ledger.ndjson does not exist or is empty, but"
        echo "  ${sib_ledger} does. Set RMD_STATE_DIR if that is the volume you mean." >&2
        continue
      fi
      if [ ! -d "${snap_state}" ]; then
        echo "host-update: state snapshot — ${snap_state} does not exist on this host; nothing to snapshot"
        continue
      fi
    fi
    if [ "${DRY_RUN}" -eq 1 ]; then
      echo "host-update: state snapshot (DRY RUN) — would copy ${snap_state} (read-only) into ${snap_backups}"
      echo "  via ${STATE_SNAPSHOT_IMAGE}, keeping the newest ${STATE_BACKUP_KEEP}; nothing written"
      continue
    fi
    if ! mkdir -p "${snap_backups}"; then
      state_snapshot_fail "host-update: STATE SNAPSHOT FAILED — cannot create ${snap_backups}."
      continue
    fi
    # W1-T14396 — FREE SPACE FIRST (invariant backup-never-fills-the-state-disk). A copy on a nearly full
    # state disk filled /mnt/rmd on 2026-11-22, and every ledger write then failed. The estimate is the
    # bytes snapshotState will copy (top-level rotations the newest archive holds at the same size are
    # hard-linked, not copied) plus a margin. Too little free space writes nothing, expires nothing
    # and fails the rung, so the existing archives stay and the alarm names both numbers.
    if ! snap_need="$(state_snapshot_estimate_bytes "${snap_state}" "${snap_backups}" "${STATE_SNAPSHOT_IMAGE}")"; then
      state_snapshot_fail "host-update: STATE SNAPSHOT FAILED — cannot estimate the size of ${snap_state}; nothing written."
      continue
    fi
    if ! snap_free="$(state_disk_free_bytes "${snap_backups}")"; then
      state_snapshot_fail "host-update: STATE SNAPSHOT FAILED — cannot read the free space of ${snap_backups}; nothing written."
      continue
    fi
    if [ "${snap_free}" -lt "${snap_need}" ]; then
      state_snapshot_fail "host-update: STATE SNAPSHOT FAILED — not enough free space: the snapshot of ${snap_state} needs about ${snap_need} bytes, ${snap_backups} has ${snap_free} free; nothing written, nothing expired."
      continue
    fi
    echo "host-update: state snapshot — ${snap_state} -> ${snap_backups} via ${STATE_SNAPSHOT_IMAGE}"
    # The snapshot child is launched after earlier Docker and filesystem work. Its own
    # boundary must recheck the startup pin, even if the selected file changed meanwhile.
    registry_shadow_observe host-update "" "" host "$snap_root|$STATE_SNAPSHOT_IMAGE"
    # The copy runs the cached image's own snapshotState, which may predate a path added to the list above:
    # the estimate would leave the path out and the copy would still write it. An empty tmpfs over each
    # listed directory hides it from any image. The mount point exists, so the read-only bind allows it.
    snap_hide=()
    for rel in ${STATE_BACKUP_EXCLUDED_RELPATHS}; do
      if [ -d "${snap_state}/${rel}" ] && [ ! -L "${snap_state}/${rel}" ]; then
        snap_hide+=(--tmpfs "${SNAP_IN_STATE}/${rel}:ro,size=64k,mode=0555")
      fi
    done
    snap_out="$(docker run --rm --pull never --network none --entrypoint node -w /app \
      -v "${snap_state}:${SNAP_IN_STATE}:ro" -v "${snap_backups}:${SNAP_IN_BACKUPS}" \
      "${snap_hide[@]+"${snap_hide[@]}"}" \
      "${STATE_SNAPSHOT_IMAGE}" --import tsx --input-type=module -e "${SNAP_JS}" 2>&1 </dev/null)" && snap_rc=0 || snap_rc=$?
    snap_line="$(printf '%s\n' "${snap_out}" | awk '$1 == "RMD_STATE_SNAPSHOT" { l = $0 } END { print l }')"
    read -r _snap_tag snap_name snap_files snap_linked snap_vanished snap_trimmed <<<"${snap_line}" || true
    is_snapshot_name "${snap_name:-}" || snap_name=""
    if [ "${snap_rc}" -ne 0 ]; then
      state_snapshot_fail "host-update: STATE SNAPSHOT FAILED — the snapshot of ${snap_state} exited ${snap_rc}:"
      printf '%s\n' "${snap_out}" | sed 's/^/  /' >&2
      continue
    fi
    if [ -z "${snap_name}" ] || [ ! -d "${snap_backups}/${snap_name}" ] \
       || [ -z "$(find "${snap_backups}/${snap_name}" -type f 2>/dev/null | head -1)" ]; then
      state_snapshot_fail "host-update: STATE SNAPSHOT FAILED — it exited 0 but published no archive this host can see"
      echo "  under ${snap_backups} (reported: '${snap_name:-nothing}'). Output was:" >&2
      printf '%s\n' "${snap_out}" | sed 's/^/  /' >&2
      continue
    fi
    echo "host-update: state snapshot — ${snap_backups}/${snap_name} verified"
    echo "  ${snap_files} file(s): ${snap_linked} unchanged file(s) hard-linked to the previous archive," \
      "${snap_vanished} removed by a live writer mid-copy, ${snap_trimmed} torn ledger byte(s) left out"
    STATE_SNAPSHOT_ARCHIVES+=("${snap_backups}/${snap_name}")
    snap_config="${snap_backups}/${snap_name}/container-config"
    echo "host-update: container config copy — ${snap_config}"
    if ! snapshot_container_config "${snap_config}" >/dev/null 2>&1; then
      state_snapshot_fail "host-update: STATE SNAPSHOT CONFIG COPY FAILED — ${CONTAINER_CONFIG_DIR} -> ${snap_config}"
      continue
    fi
    # Retention, only after a verified NEW snapshot: keep the newest STATE_BACKUP_KEEP, never the
    # one just written. A failed night expires nothing. Removing an archive only unlinks: a rotation
    # hard-linked into a newer archive keeps its bytes there.
    snap_all="$(list_snapshots "${snap_backups}")"
    snap_count="$(printf '%s\n' "${snap_all}" | grep -c . || true)"
    snap_excess=$((snap_count - STATE_BACKUP_KEEP))
    # NO PIPE (W1-T9560): `printf | head -n <excess> | while` let head exit while printf still had
    # names to write, so printf died of SIGPIPE, pipefail made 141 the pipeline's status and set -e
    # ended the rung before the reclaim and the off-host copy. The loop reads the whole list from a
    # here-string, which bash writes before the loop starts, and counts its own way to the excess.
    # Never `|| true` or a 141 exemption here: either hides the next real failure of this expiry.
    if [ "${snap_excess}" -gt 0 ]; then
      snap_seen=0
      while IFS= read -r old_snap; do
        snap_seen=$((snap_seen + 1))
        [ "${snap_seen}" -le "${snap_excess}" ] || break
        [ -n "${old_snap}" ] && [ "${old_snap}" != "${snap_name}" ] || continue
        rm -rf -- "${snap_backups:?}/${old_snap}"
        echo "  expired ${old_snap} (keeping the newest ${STATE_BACKUP_KEEP})"
      done <<<"${snap_all}"
    fi
  done <<<"${snap_roots}"
  # ── 3b. THE OFF-HOST COPY (W1-T5546) ──────────────────────────────────────────────────────
  # Every archive above lands on the SAME Azure managed disk as the state it copies (remudero-data,
  # /mnt/rmd), so a lost disk loses the ledger and every backup of it together. RMD_STATE_OFFHOST
  # names where a copy goes OFF the VM. An UNSET target is one line, not a failure: an off-host copy
  # has a recurring storage cost, and that is an operator decision, not this script's.
  #   azure-disk-snapshot:<resource-group>/<disk>  an INCREMENTAL snapshot of the whole disk — every
  #       root and every archive at once — after a `sync`, in the disk's own region, named
  #       <disk>-<UTC stamp> and tagged purpose=fleet-state-backup created-by=host-update. Only after
  #       it verifies are the newest RMD_STATE_OFFHOST_KEEP (default 7) of THOSE kept. A snapshot
  #       missing either tag, or not named <disk>-<UTC stamp>, is never deleted — an operator's
  #       hand-taken one (created-by=operator-session) included.
  #   azure-blob:<account>/<container>  each archive verified above, as a .tar.gz named
  #       <backup dir>/<archive>.tar.gz, uploaded with the host's `az login` (--auth-mode login).
  #       No expiry here: a lifecycle rule on the container is the place for one.
  # VERIFY, DON'T TRUST, again: success is `az snapshot show` reporting Succeeded with both tags, or
  # the blob's contentLength equal to the local tarball's — never an exit code. Any failure sets
  # state_snapshot_failed, so section 4c exits non-zero. RMD_STATE_OFFHOST_AZ replaces `az`.
  # FALSIFIER: test/the-nightly-state-snapshot-has-an-off-host-copy.test.ts.
  OFFHOST_TARGET="${RMD_STATE_OFFHOST:-}"
  if [ -n "${OFFHOST_TARGET}" ]; then state_snapshot_offhost=failed; fi
  OFFHOST_AZ="${RMD_STATE_OFFHOST_AZ:-az}"
  OFFHOST_KEEP="${RMD_STATE_OFFHOST_KEEP:-7}"
  offhost_fail() { # <what failed> [command output, indented beneath]
    state_snapshot_fail "host-update: STATE SNAPSHOT OFF-HOST COPY FAILED — $1"
    [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/  /' >&2
    state_snapshot_offhost=failed
  }
  # The names on stdin that are this rung's own: <disk>-<UTC stamp>, nothing else. The `case` lives
  # here, not inside the $(...) that calls it: Bash 3.2 (the Mac's /bin/bash) re-parses a command
  # substitution when it runs it, and a case pattern's bare `)` there is a syntax error (W1-T6594).
  offhost_own_names() { # <disk>
    local old
    while IFS= read -r old; do
      case "${old}" in
        "$1"-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z) printf '%s\n' "${old}" ;;
      esac
    done
  }
  offhost_disk_snapshot() { # <resource group> <disk>
    local rg="$1" disk="$2" out rc disk_id disk_loc name got want all count excess old seen=0
    if ! out="$(sync 2>&1)"; then
      offhost_fail "sync failed, so a disk snapshot could miss tonight's archives:" "${out}"
      return
    fi
    out="$("${OFFHOST_AZ}" disk show -g "${rg}" -n "${disk}" --query "join('|', [id, location])" -o tsv 2>&1)" && rc=0 || rc=$?
    disk_id="${out%%|*}"; disk_loc="${out#*|}"
    if [ "${rc}" -ne 0 ] || [ -z "${disk_id}" ] || [ -z "${disk_loc}" ] || [ "${disk_loc}" = "${out}" ]; then
      offhost_fail "az disk show -g ${rg} -n ${disk} exited ${rc} without an id|location:" "${out}"
      return
    fi
    name="${disk}-$(date -u +%Y%m%dT%H%M%SZ)"
    out="$("${OFFHOST_AZ}" snapshot create -g "${rg}" -n "${name}" --source "${disk_id}" -l "${disk_loc}" \
      --incremental true --tags purpose=fleet-state-backup created-by=host-update -o none 2>&1)" && rc=0 || rc=$?
    if [ "${rc}" -ne 0 ]; then
      offhost_fail "az snapshot create -g ${rg} -n ${name} exited ${rc}:" "${out}"
      return
    fi
    got="$("${OFFHOST_AZ}" snapshot show -g "${rg}" -n "${name}" \
      --query "join('|', [provisioningState, tags.purpose, tags.\"created-by\", creationData.sourceResourceId])" -o tsv 2>&1)" && rc=0 || rc=$?
    want="Succeeded|fleet-state-backup|host-update|${disk_id}"
    # ARM ids are case-insensitive and come back in whatever case the resource was created with.
    if [ "${rc}" -ne 0 ] || [ "$(printf '%s' "${got}" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "${want}" | tr '[:upper:]' '[:lower:]')" ]; then
      offhost_fail "az snapshot create exited 0 but az snapshot show -g ${rg} -n ${name} (exit ${rc}) does not report '${want}':" "${got}"
      return
    fi
    echo "host-update: state snapshot off-host copy — azure disk snapshot ${rg}/${name} verified (incremental, of ${disk})"
    # Retention, only after a verified NEW snapshot, and only of this rung's own (both tags, and the
    # <disk>-<stamp> name it writes), oldest first by creation time.
    all="$("${OFFHOST_AZ}" snapshot list -g "${rg}" \
      --query "sort_by([?tags.purpose=='fleet-state-backup' && tags.\"created-by\"=='host-update'], &timeCreated)[].name" -o tsv 2>&1)" && rc=0 || rc=$?
    if [ "${rc}" -ne 0 ]; then
      offhost_fail "az snapshot list -g ${rg} exited ${rc}, so no snapshot beyond the newest ${OFFHOST_KEEP} was expired:" "${all}"
      return
    fi
    all="$(printf '%s\n' "${all}" | offhost_own_names "${disk}")"
    count="$(printf '%s\n' "${all}" | grep -c . || true)"
    excess=$((count - OFFHOST_KEEP))
    [ "${excess}" -gt 0 ] || return 0
    # The same shape as section 3a's expiry (W1-T9560): no `printf | head` that a short read can
    # kill mid-list. This one's status was already discarded by the here-string, so it is consistency.
    while IFS= read -r old; do
      seen=$((seen + 1))
      [ "${seen}" -le "${excess}" ] || break
      [ -n "${old}" ] && [ "${old}" != "${name}" ] || continue
      if out="$("${OFFHOST_AZ}" snapshot delete -g "${rg}" -n "${old}" 2>&1)"; then
        echo "  expired azure disk snapshot ${rg}/${old} (keeping the newest ${OFFHOST_KEEP})"
      else
        offhost_fail "az snapshot delete -g ${rg} -n ${old} failed; it is still billed:" "${out}"
      fi
    done <<<"${all}"
  }
  offhost_blob() { # <account> <container>
    local account="$1" container="$2" archive backups name blob size remote out rc
    for archive in "${STATE_SNAPSHOT_ARCHIVES[@]}"; do
      backups="${archive%/*}"; name="${archive##*/}"
      blob="${backups#/}/${name}.tar.gz"
      if ! OFFHOST_TAR="$(mktemp "${backups}/.rmd-offhost-upload.XXXXXX" 2>&1)"; then
        offhost_fail "cannot create a temporary tarball in ${backups} for ${name}:" "${OFFHOST_TAR}"
        OFFHOST_TAR=""
        continue
      fi
      if ! out="$(tar -czf "${OFFHOST_TAR}" -C "${backups}" "${name}" 2>&1)"; then
        offhost_fail "tar of ${archive} failed:" "${out}"
      else
        size="$(wc -c <"${OFFHOST_TAR}" | tr -d ' ')"
        out="$("${OFFHOST_AZ}" storage blob upload --auth-mode login --account-name "${account}" \
          --container-name "${container}" --name "${blob}" --file "${OFFHOST_TAR}" --only-show-errors -o none 2>&1)" && rc=0 || rc=$?
        if [ "${rc}" -ne 0 ]; then
          offhost_fail "az storage blob upload of ${archive} to ${account}/${container} exited ${rc}:" "${out}"
        else
          remote="$("${OFFHOST_AZ}" storage blob show --auth-mode login --account-name "${account}" \
            --container-name "${container}" --name "${blob}" --query properties.contentLength -o tsv 2>&1)" && rc=0 || rc=$?
          if [ "${rc}" -ne 0 ] || [ "${remote}" != "${size}" ]; then
            offhost_fail "az storage blob show reports '${remote}' (exit ${rc}) for ${account}/${container}/${blob}, not the ${size} bytes uploaded"
          else
            echo "host-update: state snapshot off-host copy — ${archive} -> azure-blob ${account}/${container}/${blob} verified (${size} bytes)"
          fi
        fi
      fi
      rm -f -- "${OFFHOST_TAR}"
      OFFHOST_TAR=""
    done
  }
  offhost_kind="" offhost_a="" offhost_b=""
  if [ -n "${OFFHOST_TARGET}" ]; then
    offhost_kind="${OFFHOST_TARGET%%:*}"
    offhost_spec="${OFFHOST_TARGET#*:}"
    offhost_a="${offhost_spec%%/*}"; offhost_b="${offhost_spec#*/}"
    case "${offhost_kind}" in azure-disk-snapshot|azure-blob) ;; *) offhost_kind="" ;; esac
    if [ -z "${offhost_kind}" ] || [ -z "${offhost_a}" ] || [ -z "${offhost_b}" ] \
       || [ "${offhost_b}" = "${offhost_spec}" ] || [[ "${offhost_b}" == */* ]]; then
      offhost_fail "RMD_STATE_OFFHOST='${OFFHOST_TARGET}' is neither azure-disk-snapshot:<resource-group>/<disk> nor azure-blob:<account>/<container>."
      offhost_kind=""
    fi
    case "${OFFHOST_KEEP}" in
      ''|*[!0-9]*|0) offhost_fail "RMD_STATE_OFFHOST_KEEP must be a positive integer, got '${OFFHOST_KEEP}'."; offhost_kind="" ;;
    esac
  fi
  if [ -z "${OFFHOST_TARGET}" ]; then
    echo "host-update: state snapshot off-host copy — NOT CONFIGURED: every archive above is on the same disk as"
    echo "  the state it copies. Set RMD_STATE_OFFHOST=azure-disk-snapshot:<resource-group>/<disk> or"
    echo "  azure-blob:<account>/<container>; enabling it is an operator COST decision (recurring storage)."
  elif [ -z "${offhost_kind}" ]; then
    : # refused above, already failing the rung
  elif [ "${DRY_RUN}" -eq 1 ]; then
    echo "host-update: state snapshot off-host copy (DRY RUN) — would copy to ${OFFHOST_TARGET}; nothing sent"
  elif [ "${#STATE_SNAPSHOT_ARCHIVES[@]}" -eq 0 ]; then
    if [ "${state_snapshot_failed}" -eq 1 ]; then
      echo "host-update: state snapshot off-host copy — skipped: no archive was verified tonight (see above)" >&2
    else
      echo "host-update: state snapshot off-host copy — skipped: there was no state to snapshot tonight"
    fi
  elif ! command -v "${OFFHOST_AZ}" >/dev/null 2>&1; then
    offhost_fail "RMD_STATE_OFFHOST is set but '${OFFHOST_AZ}' is not a command on PATH: install the Azure CLI and 'az login', or unset RMD_STATE_OFFHOST."
  elif [ "${offhost_kind}" = "azure-disk-snapshot" ]; then
    state_snapshot_offhost=ok
    offhost_disk_snapshot "${offhost_a}" "${offhost_b}"
  else
    state_snapshot_offhost=ok
    offhost_blob "${offhost_a}" "${offhost_b}"
  fi
fi

# ── 4. RECLAIM ───────────────────────────────────────────────────────────────────────────────
# TARGETED PRUNES, NOT `docker system prune -af`, and the difference is worth stating because the
# brief is right that `-a` is easy to run without understanding its scope.
#   `docker system prune`      removes stopped containers, dangling images, unused networks and
#                              build cache. It does NOT remove volumes unless --volumes is added,
#                              and it can never remove a BIND MOUNT under any flag.
#   `docker system prune -a`   ADDS every image not referenced by a container — which is where the
#                              ~20GB lives, and also why the pull must come afterwards.
# The three commands below are that same scope, split so each line's blast radius is legible and so
# `--volumes` cannot be added by accident to a combined command later. Volume pruning is absent on
# purpose and there is no flag here to enable it.
#
# ORDER WITHIN THE RECLAIM: containers first. A stopped container holds its own writable layer (the
# measured one held 4.9GB) AND keeps its image referenced, so removing containers first is what
# makes the image prune able to reach anything.
if [ "${DRY_RUN}" -eq 1 ]; then
  echo
  echo "host-update: DRY RUN — would run, in this order:"
  if [ "${RECLAIM_ONLY}" -eq 0 ]; then echo "    docker container prune -f --filter 'label!=rmd.keep'"; else echo "    (docker container prune -f SKIPPED under --reclaim-only)"; fi
  echo "    docker image prune -af"
  echo "    docker builder prune -af"
  if [ "${RECLAIM_ONLY}" -eq 0 ]; then echo "    docker pull ${REF}"; else echo "    (no pull, no restart under --reclaim-only)"; fi
  echo "  The RECLAIMABLE column in 'docker system df' above is docker's own estimate of what those"
  echo "  would free. No volume prune, ever. ${STATE_DIR} is MEASURED above and never written to,"
  echo "  moved or removed — by this branch or any other."
else
  echo
  echo "host-update: reclaiming (stopped containers, unused images, build cache)"
  # `|| true` on each: a prune failure is NON-FATAL on purpose. Its error text still prints (2>&1
  # is inside the pipe), and the free-space delta below reports what was actually recovered, so a
  # partial reclaim is visible rather than silent. Aborting here would skip the pull and leave the
  # host on an old image because a cache prune complained — the wrong failure direction, since the
  # pull is the part the operator came for.
  # W1-T2725: `container prune` is the ONE command in this trio that can destroy work — it removes
  # STOPPED containers, and an ad-hoc worker that has exited looks identical to junk from here.
  # That is what section 1's refusal protects, so `--reclaim-only` (which runs with the fleet UP)
  # must not run it. The other two cannot reach a running container's image or cache.
  # A container labelled rmd.keep holds the last image a daemon booted, for a rollback (src/lib/deployer.ts).
  if [ "${RECLAIM_ONLY}" -eq 0 ]; then
    docker container prune -f --filter 'label!=rmd.keep' 2>&1 | sed 's/^/  /' || true
  else
    echo "  (skipping 'docker container prune' — --reclaim-only never removes a container)"
  fi
  # The image prune takes deploy/recycle-container.sh's host lock (deploy/host-recycle-lock.sh): an
  # instance mid-recycle holds a pulled image no container references yet, and `image prune -a`
  # would delete it. A held lock past the wait SKIPS this prune and says why — never prunes under it.
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/host-recycle-lock.sh"
  HOST_RECYCLE_LOCK="$(rmd_host_recycle_lock_path)"
  if rmd_take_host_recycle_lock "${HOST_RECYCLE_LOCK}" "host-update" \
      "${RMD_RECLAIM_LOCK_WAIT_S:-600}" "${RMD_RECYCLE_LOCK_POLL_S:-5}"; then
    HOST_RECYCLE_LOCK_TAKEN="${HOST_RECYCLE_LOCK}"
    docker image     prune -af 2>&1 | tail -1 | sed 's/^/  /' || true
    docker builder   prune -af 2>&1 | tail -1 | sed 's/^/  /' || true
    rmd_release_host_recycle_lock "${HOST_RECYCLE_LOCK}"
    HOST_RECYCLE_LOCK_TAKEN=""
  else
    echo "  SKIPPING image and build-cache prune — ${RMD_HOST_RECYCLE_LOCK_HOLDER} holds the host recycle lock (${HOST_RECYCLE_LOCK}); a later run reclaims."
  fi
fi

# ── 4-0. CODEX THREAD HISTORY, BESIDE LIVE CONTAINERS ──────────────────────────────────────────
# The rows in the live Codex databases, by deploy/codex-history-live.mjs. Section 4b's age sweep never
# deletes a database, and the recycle's own prune waits for a moment no container mounts the shared
# Codex home, which a host with several instances never has. This step takes SQLite's write lock in
# short turns instead, so it needs no container stopped. Under a test process a Codex home that comes
# from HOME is skipped, as in section 4b.
if [ "${RECLAIM_ONLY}" -eq 1 ] && [ -d "${CODEX_DIR}" ] &&
  { [ -z "${NODE_TEST_CONTEXT:-}" ] || [ -n "${RMD_CODEX_DIR:-}" ]; }; then
  codex_live_say() { echo "host-update: codex history — ${CODEX_DIR}: deleted nothing — $1"; }
  codex_live_tool="$(cd "$(dirname "$0")" && pwd)/codex-history-live.mjs"
  codex_live_args=()
  [ "${DRY_RUN}" -eq 0 ] || codex_live_args+=(--dry-run)
  # The script asks Docker for each instance's sessions folder; these two are named here as well, for an
  # instance whose container does not exist right now.
  codex_live_dir="${RMD_CODEX_SESSIONS_DIR:-/mnt/rmd/codex-sessions}"
  [ ! -d "${codex_live_dir}" ] || codex_live_args+=(--sessions "${codex_live_dir}")
  [ ! -r "${STATE_DIR}/codex-sessions.ready" ] || codex_live_args+=(--sessions "$(head -n 1 "${STATE_DIR}/codex-sessions.ready")")
  if ! node --no-warnings -e "require('node:sqlite')" >/dev/null 2>&1; then
    codex_live_say "no node with node:sqlite on this host"
  else
    nice -n 19 node --no-warnings "${codex_live_tool}" "${CODEX_DIR}" "${codex_live_args[@]+"${codex_live_args[@]}"}" 2>&1 ||
      echo "host-update: codex history — ${CODEX_DIR}: the live prune failed; each committed batch stays"
  fi
fi

# ── 4a. GIT OBJECT RECLAIM (W1-T3612) — the OTHER filesystem the disk actually fills on ─────────
# Everything above prunes docker, which lives on `/mnt/rmd`. The checkouts the fleet owns live on the
# ROOT filesystem and nothing above touches it.
#
# TRAP: a `.git/gc.log` makes git decline automatic gc FOREVER (git-gc(1)) — it never retries, so the
# objects behind it are never reclaimed by anything except this rung.
#
# W1-T12495 — INVARIANT no-prune-beside-a-live-fleet. `git gc` can prune objects a live lane still
# needs, so while any fleet container is LIVE this rung never runs `git gc` or a prune. It judges
# each checkout alone: a git directory (linked worktrees' included) with a lock file, gc.pid, or a
# file written in the last 30 minutes is kept with its reason. An idle one gets only `git maintenance
# run` with the loose-objects, incremental-repack and pack-refs tasks, which prune no unreachable
# object (git-maintenance(1)). Report bytes per checkout, never one sum — a combined "0B" cannot
# distinguish "nothing to do" from "nothing to do HERE, and a gigabyte elsewhere".
#
# NEVER STATE CLEANING: this reads, writes and measures nothing under `${STATE_DIR}/state` — the
# ledger, run locks and service tokens the file header protects are untouched.
#
# FALSIFIER: skip the idle proof, or run `git gc` beside a live container, and
# test/deploy/the-nightly-reclaim-reaches-the-root-disk-while-the-fleet-runs.test.ts fails; collapse
# the per-checkout report into one total and the split assertion fails.
#
# Why: docs/forensics/host-update.md — the 2026-09-15 measurement (985 MiB, 53,380 loose objects,
# root at 85%), the 2026-09-16 outage it corroborates, and the rejected alternatives.
#
# W1-T3682: A NAMED TARGET THAT DOES NOT RESOLVE IS A WARNING, NOT A NOTE — same discipline as
# --print-daemon-run's own sibling check above, reused here via find_sibling_with_marker rather
# than reimplemented, because this is the SAME STATE_DIR-derived default that check already knows
# how to go stale. And a run that reaches NONE of its named targets is not a clean no-op: section
# 4c below reads `git_reclaim_reached` (set per-target in the loop below) and exits non-zero when
# it stayed 0, so an all-miss is distinguishable from a real reclaim that simply had nothing to
# free. A single target reached is enough to succeed — this is about reaching NOTHING, never about
# freeing nothing.
# <git dir>: print why the checkout must be kept beside a live fleet, or nothing when it is idle.
git_reclaim_kept_reason() {
  local found
  if ! found="$(find "$1" \( -name '*.lock' -o -name gc.pid \) -print -quit 2>/dev/null)"; then
    echo "idle-check-failed: its git directory could not be read in full"; return
  fi
  if [ -n "${found}" ]; then echo "git-lock: ${found#"$1"/} is present"; return; fi
  if ! found="$(find "$1" -mmin -30 -print -quit 2>/dev/null)"; then
    echo "idle-check-failed: its git directory could not be read in full"; return
  fi
  [ -z "${found}" ] || echo "recent-write: ${found#"$1"/} was written in the last 30 minutes"
}
if [ "${RECLAIM_ONLY}" -eq 1 ]; then
  echo
  # W1-T9617: the daemon's checkout is the one its next launch binds — on scratch when the hot
  # checkouts moved it (deploy/scratch-mounts.sh), never the stale copy left on the state disk.
  RECLAIM_DAEMON_CHECKOUT="${STATE_DIR}/remudero"
  RECLAIM_SCRATCH_LIB="$(dirname "$0")/scratch-mounts.sh"
  [ -r "${RECLAIM_SCRATCH_LIB}" ] || RECLAIM_SCRATCH_LIB="/usr/local/bin/rmd-scratch-mounts"
  if [ -r "${RECLAIM_SCRATCH_LIB}" ]; then
    RECLAIM_DAEMON_CHECKOUT="$(. "${RECLAIM_SCRATCH_LIB}" && scratch_daemon_checkout "${STATE_DIR}" remudero-daemon)" ||
      RECLAIM_DAEMON_CHECKOUT="${STATE_DIR}/remudero"
  fi
  IFS=':' read -r -a GIT_RECLAIM_DIRS <<<"${RMD_GIT_RECLAIM_DIRS:-${RECLAIM_DAEMON_CHECKOUT}:${RMD_OP_DIR}}"
  git_reclaim_reached=0
  for gdir in "${GIT_RECLAIM_DIRS[@]}"; do
    [ -n "${gdir}" ] || continue
    if [ ! -d "${gdir}/.git" ]; then
      sib_git="$(find_sibling_with_marker "$(dirname "${gdir}")" "$(basename "${gdir}")/.git")"
      if [ -n "${sib_git}" ]; then
        echo "host-update: WARNING — git reclaim target ${gdir} has no .git, but" >&2
        echo "  $(dirname "${sib_git}") does. Set RMD_GIT_RECLAIM_DIRS if that is the volume you mean." >&2
      else
        echo "host-update: WARNING — git reclaim target ${gdir} has no .git; skipping." >&2
      fi
      continue
    fi
    git_reclaim_reached=1
    gc_log="${gdir}/.git/gc.log"
    had_gc_log="(no gc.log)"
    [ -f "${gc_log}" ] && had_gc_log="(gc.log present — auto-gc has been declining forever)"
    if [ -n "${LIVE}" ]; then
      kept_reason="$(git_reclaim_kept_reason "${gdir}/.git")"
      if [ -n "${kept_reason}" ]; then
        echo "host-update: git reclaim — ${gdir}: kept — ${kept_reason}; a fleet container is RUNNING"
        continue
      fi
      if [ "${DRY_RUN}" -eq 1 ]; then
        echo "host-update: git reclaim (DRY RUN) — ${gdir}: would run 'git maintenance' (no gc, no prune) beside a live fleet container ${had_gc_log}"
        continue
      fi
      before_kb="$(git_dir_kb "${gdir}/.git")"
      gc_status=0
      git -C "${gdir}" maintenance run --quiet --task=loose-objects --task=incremental-repack --task=pack-refs 2>&1 |
        sed 's/^/  /' || gc_status=1
      after_kb="$(git_dir_kb "${gdir}/.git")"
      freed_kb=$((before_kb - after_kb))
      [ "${freed_kb}" -lt 0 ] && freed_kb=0
      if [ "${gc_status}" -eq 0 ]; then
        echo "host-update: git reclaim — ${gdir}: freed $(human_kb "${freed_kb}") with 'git maintenance' beside a live fleet container; no gc, no prune ${had_gc_log}"
      else
        echo "host-update: git reclaim — ${gdir}: 'git maintenance' FAILED beside a live fleet container; nothing was pruned. ${had_gc_log}" >&2
      fi
      continue
    fi
    if [ "${DRY_RUN}" -eq 1 ]; then
      echo "host-update: git reclaim (DRY RUN) — ${gdir}: would remove gc.log and run 'git gc' ${had_gc_log}"
      continue
    fi
    before_kb="$(git_dir_kb "${gdir}/.git")"
    rm -f "${gc_log}"
    gc_status=0
    git -C "${gdir}" gc --quiet 2>&1 | sed 's/^/  /' || gc_status=1
    after_kb="$(git_dir_kb "${gdir}/.git")"
    freed_kb=$((before_kb - after_kb))
    [ "${freed_kb}" -lt 0 ] && freed_kb=0
    if [ "${gc_status}" -eq 0 ]; then
      echo "host-update: git reclaim — ${gdir}: freed $(human_kb "${freed_kb}") ${had_gc_log}"
    else
      echo "host-update: git reclaim — ${gdir}: 'git gc' FAILED; gc.log was still removed so the" >&2
      echo "  next auto-gc can retry on its own. ${had_gc_log}" >&2
    fi
  done
fi

# ── 4b. AGENT HISTORY RECLAIM (W1-T3626) — the LARGER share of the disk this host fills on ────────
# `~/.codex` and `~/.claude/projects` held 6.7 GiB with NO retention anywhere in this repo, growing
# ~580 MiB/day — about seven times section 4a's own git object reclaim. Full measurement, the outage
# it corroborates, and why this is not W1-T3612's problem: plan/tasks.d/W1-T3626-*.yaml.
#
# AGE-TIERED, NOT A FIXED CEILING (the trap a byte-size cap falls into: firing near-full silently
# destroys the exact runs an incident review needs). Removes files strictly OLDER than
# RMD_AGENT_HISTORY_MAX_AGE_DAYS (default 14) under the configured trees; an actively-growing file's
# own mtime keeps it out of scope with no extra logic.
#
# OLDEST FIRST, and REPORT BYTES PER TREE — never one combined total, the same reason section 4a's
# own report is never summed: one number cannot distinguish "nothing old on THIS tree" from
# "nothing old here, and a gigabyte on the other one".
#
# W1-T12495 — BESIDE A LIVE FLEET (section 1's `LIVE`), EACH FILE PROVES ITSELF CLOSED. A running
# lane may still write the very session/thread file this would remove. So the rung reads one lsof
# list of the open files of this user (the fleet containers run as the same uid; a container that
# does not makes the list incomplete), maps each container path to its host path by the containers'
# mount sources, and keeps an old file a process holds open (`open-by-process`). When it cannot read
# that list in full, which is every night while a sandbox runs, it asks the kernel file by file (W1-T18120,
# agent_history_lease_sweep). A host whose kernel can't answer removes nothing (`open-check-unreadable`,
# verdict REFUSED). No database is compacted
# beside a live fleet; its free pages are reported as `live-fleet-container`.
#
# NEVER STATE CLEANING: this reclaim never reads STATE_DIR state — it only ever walks ${CODEX_DIR}
# and ${CRED_DIR}/projects (or RMD_AGENT_HISTORY_DIRS's override), never ${STATE_DIR}, so the
# ledger, run locks and service tokens the file header protects are untouched by this rung too.
#
# W1-T3676 — THE BYTES ARE INSIDE TWO ALWAYS-CURRENT FILES. MEASURED 2026-09-16: 3.72 GiB of the
# 6.5 GiB sat in thread_history_1.sqlite and state_5.sqlite, live databases whose mtime is today on
# every run, so the age tier above can never match them and freed 29.6 MiB. Lowering the tier would
# delete more history and still miss every byte that matters, and deleting a live database risks an
# in-flight session. So after the age sweep, each tree's IN-TIER real SQLite files (checked by the
# file header, never the name) are COMPACTED IN PLACE — `wal_checkpoint(TRUNCATE)` + `VACUUM`, which
# releases the free pages the owning tool's own deletes left inside the file and keeps every row.
# This runs only when no fleet container is up, with
# busy_timeout=0 so a writer the LIVE check cannot see makes it fail rather than wait, and only when
# the file's filesystem has twice its size free (VACUUM writes a full copy). The engine is `sqlite3`
# on PATH, else `node` with node:sqlite; RMD_AGENT_HISTORY_SQLITE_ENGINE=sqlite3|node|none pins it.
#
# AND EVERY TREE SAYS WHAT IT COULD NOT REACH, AND WHY: `could not reach <bytes> — reason: <r>`, one
# line per reason — within-age-tier, live-rows (still held by rows the owning tool keeps),
# no-sqlite-engine, insufficient-free-space, compaction-failed, live-fleet-container, open-by-process,
# another-owner, unproved
# and open-check-unreadable. A refusal is a refusal, not a run with nothing to do: section 4c prints
# the closing verdict `agent history reclaim: REFUSED` or `COMPLETED`. The exit code stays 0 on a
# refusal, on purpose — this fleet is always up, so a non-zero refusal would fail every nightly and bury the
# snapshot alarm (W1-T5545) under a permanent false one.
#
# W1-T12409 — THE AGE SWEEP REMOVES HISTORY ONLY. The Codex home also holds the Codex login
# (auth.json), its config, installation_id, the installed CLI (packages/) and work checkouts. In
# the Codex home the sweep removes old files only under its history folders; in every tree it never
# removes auth.json, .credentials.json, installation_id or a *.toml file. The old files it keeps
# are reported as `never-removed`. Under a test process (NODE_TEST_CONTEXT) a tree that comes from
# HOME is skipped, so no test run walks or prunes the real home (the scratch-mounts.sh rule).
#
# FALSIFIER: skip the open-file check and a fixture's open old file is reclaimed beside a live
# container; collapse the per-tree report into one total and the split assertion fails. Sweep by
# mtime alone, or report only bytes freed, and test/agent-history-reclaim-reaches-the-bulk.test.ts
# fails against a real SQLite fixture whose mtime is always current.
agent_history_verdict=""
if [ "${RECLAIM_ONLY}" -eq 1 ]; then
  echo
  AGENT_HISTORY_MAX_AGE_DAYS="${RMD_AGENT_HISTORY_MAX_AGE_DAYS:-14}"
  IFS=':' read -r -a AGENT_HISTORY_DIRS <<<"${RMD_AGENT_HISTORY_DIRS:-${CODEX_DIR}:${CRED_DIR}/projects}"
  if [ -n "${NODE_TEST_CONTEXT:-}" ] && [ -z "${RMD_AGENT_HISTORY_DIRS:-}" ]; then
    if [ -z "${RMD_CODEX_DIR:-}" ]; then
      echo "host-update: agent history reclaim — ${CODEX_DIR}: skipped — a test process never walks the agent history under HOME; set RMD_CODEX_DIR"
      AGENT_HISTORY_DIRS[0]=""
    fi
    if [ -z "${RMD_CLAUDE_DIR:-}" ]; then
      echo "host-update: agent history reclaim — ${CRED_DIR}/projects: skipped — a test process never walks the agent history under HOME; set RMD_CLAUDE_DIR"
      AGENT_HISTORY_DIRS[1]=""
    fi
  fi
  # `find -printf` is GNU-only. BSD find has the same `-print0` primitive, so keep the traversal
  # portable and ask the host's `stat` for the two metadata fields separately. The format is probed
  # once per tree: GNU stat accepts `-c`; BSD stat accepts `-f`.
  agent_history_probe_stat() {
    AGENT_HISTORY_STAT_FORMAT="bsd"
    if stat -c '%Y %s' "$1" >/dev/null 2>&1; then AGENT_HISTORY_STAT_FORMAT="gnu"; fi
  }
  agent_history_file_metadata() {
    if [ "${AGENT_HISTORY_STAT_FORMAT}" = "gnu" ]; then
      stat -c '%Y %s' "$1"
    else
      stat -f '%m %z' "$1"
    fi
  }
  # Bytes of a file plus its SQLite companions (a database's WAL and shared-memory files belong to it).
  agent_history_held_bytes() {
    local total=0 f m
    for f in "$1" "$1-wal" "$1-shm"; do
      [ -f "${f}" ] || continue
      m="$(agent_history_file_metadata "${f}")" || continue
      total=$((total + ${m#* }))
    done
    printf '%s' "${total}"
  }
  agent_history_is_sqlite() { [ -f "$1" ] && [ "$(head -c 15 "$1" 2>/dev/null)" = "SQLite format 3" ]; }
  # <tree> <label> <bytes> <reason> <files> <why>
  agent_history_unreached() {
    echo "host-update: agent history reclaim${2} — ${1}: could not reach $(human_kb $(($3 / 1024))) — reason: ${4} (${5} file(s)); ${6}"
  }
  AGENT_HISTORY_CODEX_HISTORY=(sessions archived_sessions log shell_snapshots)
  AGENT_HISTORY_KEPT_N=0
  AGENT_HISTORY_HELD_N=0
  # <tree>: the old files the age sweep may remove, NUL-separated.
  agent_history_old_removable() {
    local sub found=0
    local -a roots
    roots=("$1")
    if [ "${1%/}" = "${CODEX_DIR%/}" ]; then
      for sub in "${AGENT_HISTORY_CODEX_HISTORY[@]}"; do
        if [ -d "$1/${sub}" ]; then roots[found]="$1/${sub}"; found=$((found + 1)); fi
      done
      [ "${found}" -gt 0 ] || return 0
    fi
    find "${roots[@]}" -type f -mtime "+${AGENT_HISTORY_MAX_AGE_DAYS}" ! -name auth.json ! -name .credentials.json \
      ! -name installation_id ! -name '*.toml' -print0 2>/dev/null
  }
  # <tree> <label>: name, on one line, the old files the age sweep may not remove.
  agent_history_report_kept() {
    local path m all_n=0 all_b=0 rm_n=0 rm_b=0
    while IFS= read -r -d '' path; do
      m="$(agent_history_file_metadata "${path}")" || continue
      all_n=$((all_n + 1)); all_b=$((all_b + ${m#* }))
    done < <(find "$1" -type f -mtime "+${AGENT_HISTORY_MAX_AGE_DAYS}" -print0 2>/dev/null)
    while IFS= read -r -d '' path; do
      m="$(agent_history_file_metadata "${path}")" || continue
      rm_n=$((rm_n + 1)); rm_b=$((rm_b + ${m#* }))
    done < <(agent_history_old_removable "$1")
    AGENT_HISTORY_KEPT_N=$((all_n - rm_n))
    [ "${AGENT_HISTORY_KEPT_N}" -eq 0 ] || agent_history_unreached "$1" "$2" $((all_b - rm_b)) never-removed "${AGENT_HISTORY_KEPT_N}" \
      "older than ${AGENT_HISTORY_MAX_AGE_DAYS}d, but a login or config file, or outside the Codex history folders; never removed"
  }
  agent_history_verdict=completed
  [ "${DRY_RUN}" -eq 1 ] && agent_history_verdict=dry-run
  # W1-T12495: the open files of this user, read once with lsof (deploy/rmd-host-cleanup.sh's
  # is_open), each container path also mapped to its host path. AGENT_HISTORY_OPEN_STATE is ok or
  # unreadable; AGENT_HISTORY_OPEN_WHY names why.
  AGENT_HISTORY_OPEN_STATE=""
  AGENT_HISTORY_OPEN_WHY=""
  AGENT_HISTORY_OPEN_LIST=""
  agent_history_read_open() {
    local uid out id info user mounts=""
    [ -z "${AGENT_HISTORY_OPEN_STATE}" ] || return 0
    AGENT_HISTORY_OPEN_STATE=unreadable
    uid="$(id -u)"
    if ! command -v lsof >/dev/null 2>&1; then AGENT_HISTORY_OPEN_WHY="lsof is not installed"; return 0; fi
    while read -r id _; do
      [ -n "${id}" ] || continue
      if ! info="$(docker inspect --format '{{.Config.User}}{{range .Mounts}}|{{.Source}}>{{.Destination}}{{end}}' "${id}" 2>/dev/null)"; then
        AGENT_HISTORY_OPEN_WHY="docker inspect of fleet container ${id} failed"; return 0
      fi
      user="${info%%|*}"; user="${user%%:*}"
      if [ "${uid}" != 0 ] && [ "${user}" != "${uid}" ]; then
        AGENT_HISTORY_OPEN_WHY="fleet container ${id} runs as '${user:-root}', not uid ${uid}, so lsof cannot see its open files"; return 0
      fi
      case "${info}" in *"|"*) mounts="${mounts}${info#*|}|" ;; esac
    done <<<"${LIVE}"
    if [ "${uid}" = 0 ]; then
      out="$(lsof -Fn 2>/dev/null)" || { AGENT_HISTORY_OPEN_WHY="lsof failed"; return 0; }
    else
      out="$(lsof -u "${uid}" -Fn 2>/dev/null)" || { AGENT_HISTORY_OPEN_WHY="lsof failed"; return 0; }
    fi
    case "${out}" in
      *"Permission denied"*) AGENT_HISTORY_OPEN_WHY="lsof returned incomplete visibility (Permission denied)"; return 0 ;;
    esac
    AGENT_HISTORY_OPEN_LIST="$(printf '%s\n' "${out}" | awk -v m="${mounts}" '
      BEGIN { n = split(m, ms, "|"); for (i = 1; i <= n; i++) { k = index(ms[i], ">"); if (k > 1) { src[i] = substr(ms[i], 1, k - 1); dst[i] = substr(ms[i], k + 1) } } }
      /^n/ { p = substr($0, 2); print p
        for (i in dst) if (dst[i] != "" && (p == dst[i] || index(p, dst[i] "/") == 1)) print src[i] substr(p, length(dst[i]) + 1) }')"
    AGENT_HISTORY_OPEN_STATE=ok
  }
  # W1-T18120: the kernel's own answer, for when the list can't be read in full. Linux grants a write lease only while no
  # process has the file open, in any container and for any user. <remove|check>, old files on stdin (NUL-separated): one
  # "removed" line per file, then one "total <closed|open|another-owner|unproved> <files> <bytes>" line each. Exit 3: this
  # host can't answer, nothing was touched. The lease covers the last age check and the removal of one file, no more: whoever
  # opens that file waits for it. A database is never asked.
  agent_history_lease_sweep() {
    command -v python3 >/dev/null 2>&1 || return 3
    python3 -I -c '
import collections, errno, fcntl, os, signal, stat, sys, tempfile, time
mode, days = sys.argv[1], int(sys.argv[2])
if not hasattr(fcntl, "F_SETLEASE"):
    sys.exit(3)
signal.signal(signal.SIGIO, signal.SIG_IGN)  # the default for a broken lease ends the process

def lease(fd):
    try:
        fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
        return True
    except OSError as error:
        return False if error.errno == errno.EAGAIN else None

# The kernel must grant a lease on a closed file and refuse one on an open file, or its answers mean nothing here.
with tempfile.NamedTemporaryFile() as held:
    probe = os.open(held.name, os.O_RDONLY)
    refused = lease(probe)
    held.file.close()
    granted = lease(probe)
    os.close(probe)
if refused is not False or granted is not True:
    sys.exit(3)

files, size = collections.Counter(), collections.Counter()
limit = time.time() - (days + 1) * 86400  # as find -mtime +N, which counts whole days
for path in sys.stdin.buffer.read().split(b"\0"):
    if not path:
        continue
    found = b".sqlite" not in os.path.basename(path) and os.path.lexists(path) and os.lstat(path)
    if not found or not stat.S_ISREG(found.st_mode):
        continue
    verdict = "another-owner"
    if found.st_uid == os.geteuid():
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            fd = None
        verdict = "unproved"
        if fd is not None:
            try:
                answer = lease(fd)
                verdict = {True: "closed", False: "open", None: "unproved"}[answer]
                if answer:
                    if os.fstat(fd).st_mtime > limit:
                        continue
                    if mode == "remove":
                        os.unlink(path)
                        print("  removed " + os.fsdecode(path).encode("utf8", "replace").decode())
            except OSError:
                verdict = "unproved"
            finally:
                os.close(fd)  # gives the lease back
    files[verdict] += 1
    size[verdict] += found.st_size
for verdict in ("closed", "open", "another-owner", "unproved"):
    print("total", verdict, files[verdict], size[verdict])
' "$1" "${AGENT_HISTORY_MAX_AGE_DAYS}"
  }
  # <tree>: sweep it by lease and report. Returns 1 when this host can't answer.
  agent_history_sweep_by_lease() {
    local mode=remove label="" out rc=0 word verdict n bytes
    [ "${DRY_RUN}" -eq 0 ] || { mode=check; label=" (DRY RUN)"; }
    out="$(agent_history_old_removable "$1" | agent_history_lease_sweep "${mode}")" || rc=$?
    [ "${rc}" -eq 0 ] || return 1
    printf '%s\n' "${out}" | grep '^  removed ' || true
    while read -r word verdict n bytes; do
      [ "${word}" = total ] || continue
      case "${verdict}" in
        closed)
          if [ "${mode}" = check ]; then
            echo "host-update: agent history reclaim (DRY RUN) — $1: would free $(human_kb $((bytes / 1024))) across files older than ${AGENT_HISTORY_MAX_AGE_DAYS}d; nothing removed"
          else
            echo "host-update: agent history reclaim — $1: freed $(human_kb $((bytes / 1024))) across ${n} file(s) older than ${AGENT_HISTORY_MAX_AGE_DAYS}d, each proved closed by the kernel"
          fi ;;
        open) [ "${n}" -eq 0 ] || agent_history_unreached "$1" "${label}" "${bytes}" open-by-process "${n}" "older than ${AGENT_HISTORY_MAX_AGE_DAYS}d, but a process holds it open; kept" ;;
        *) [ "${n}" -eq 0 ] || agent_history_unreached "$1" "${label}" "${bytes}" "${verdict}" "${n}" "older than ${AGENT_HISTORY_MAX_AGE_DAYS}d, but the kernel could not prove it closed for this user; kept" ;;
      esac
    done <<<"${out}"
  }
  # <file>: held open, by its own path or its physical one?
  agent_history_is_open() {
    local dir
    dir="$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)" || dir="$(dirname "$1")"
    grep -Fxq -e "$1" -e "${dir}/$(basename "$1")" <<<"${AGENT_HISTORY_OPEN_LIST}"
  }
  AGENT_HISTORY_SQLITE_ENGINE="${RMD_AGENT_HISTORY_SQLITE_ENGINE:-auto}"
  if [ "${AGENT_HISTORY_SQLITE_ENGINE}" = "auto" ]; then
    AGENT_HISTORY_SQLITE_ENGINE=none
    if command -v sqlite3 >/dev/null 2>&1; then
      AGENT_HISTORY_SQLITE_ENGINE=sqlite3
    elif command -v node >/dev/null 2>&1 && node --no-warnings -e "require('node:sqlite')" >/dev/null 2>&1; then
      AGENT_HISTORY_SQLITE_ENGINE=node
    fi
  fi
  case "${AGENT_HISTORY_SQLITE_ENGINE}" in
    sqlite3|node|none) ;;
    *) echo "host-update: WARNING — RMD_AGENT_HISTORY_SQLITE_ENGINE='${AGENT_HISTORY_SQLITE_ENGINE}' is not sqlite3|node|none; compacting nothing." >&2
       AGENT_HISTORY_SQLITE_ENGINE=none ;;
  esac
  AGENT_HISTORY_NODE_SQLITE="const { DatabaseSync } = require('node:sqlite');
const [mode, file] = process.argv.slice(1);
try {
if (mode === 'measure') {
  const db = new DatabaseSync(file, { readOnly: true });
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  const free = db.prepare('PRAGMA freelist_count').get().freelist_count;
  db.close();
  console.log(pageSize * free);
} else {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=0');
  if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error('database is busy (WAL checkpoint)');
  db.exec('VACUUM');
  db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  db.close();
}
} catch (e) { console.error(String(e && e.message || e).split('\n')[0]); process.exit(1); }"
  # <measure|compact> <db>: measure prints the free-page bytes; compact prints nothing on success.
  # Either prints one reason line on failure.
  agent_history_sqlite() {
    local out
    if [ "${AGENT_HISTORY_SQLITE_ENGINE}" = "node" ]; then
      SQLITE_TMPDIR="$(dirname "$2")" node --no-warnings -e "${AGENT_HISTORY_NODE_SQLITE}" "$1" "$2" 2>&1 </dev/null
      return
    fi
    if [ "$1" = "measure" ]; then
      out="$(sqlite3 -readonly -batch "$2" 'PRAGMA page_size;' 'PRAGMA freelist_count;' 2>&1 </dev/null)" || { printf '%s\n' "${out}" | head -1; return 1; }
      printf '%s\n' "${out}" | awk 'NR == 1 { p = $1 } NR == 2 { f = $1 } END { if (p !~ /^[0-9]+$/ || f !~ /^[0-9]+$/) exit 1; print p * f }'
      return
    fi
    out="$(SQLITE_TMPDIR="$(dirname "$2")" sqlite3 -batch -bail "$2" 'PRAGMA busy_timeout=0;' \
      'PRAGMA wal_checkpoint(TRUNCATE);' 'VACUUM;' 'PRAGMA wal_checkpoint(TRUNCATE);' 2>&1 </dev/null)" || { printf '%s\n' "${out}" | head -1; return 1; }
    if printf '%s\n' "${out}" | grep -q '^1|'; then echo "database is busy (WAL checkpoint)"; return 1; fi
  }
  # Section 4b's second pass over one tree: compact its in-tier SQLite files and say, per reason,
  # what it could not reach. Runs after the age sweep, so what is left is in the tier by definition.
  agent_history_compact_tree() {
    local tree="$1" path held after freed avail_kb out label=""
    local done_n=0 done_b=0 tier_b=0 tier_n=0 rows_b=0 rows_n=0 eng_b=0 eng_n=0 space_b=0 space_n=0 fail_b=0 fail_n=0 fail_why=""
    local live_b=0 live_n=0
    [ "${DRY_RUN}" -eq 1 ] && label=" (DRY RUN)"
    while IFS= read -r -d '' path; do
      case "${path}" in
        *-wal|*-shm|*-journal) if agent_history_is_sqlite "${path%-*}"; then continue; fi ;;
      esac
      held="$(agent_history_held_bytes "${path}")"
      if ! agent_history_is_sqlite "${path}"; then
        tier_b=$((tier_b + held)); tier_n=$((tier_n + 1)); continue
      fi
      if [ "${AGENT_HISTORY_SQLITE_ENGINE}" = "none" ]; then
        eng_b=$((eng_b + held)); eng_n=$((eng_n + 1)); continue
      fi
      if [ "${DRY_RUN}" -eq 1 ] || [ -n "${LIVE}" ]; then
        if ! out="$(agent_history_sqlite measure "${path}")"; then
          fail_b=$((fail_b + held)); fail_n=$((fail_n + 1)); [ -n "${fail_why}" ] || fail_why="${path}: ${out}"; continue
        fi
        [ "${out}" -le "${held}" ] || out="${held}"
        if [ -n "${LIVE}" ]; then
          live_b=$((live_b + out)); live_n=$((live_n + 1)); rows_b=$((rows_b + held - out)); rows_n=$((rows_n + 1))
          continue
        fi
        echo "  would compact ${path}: $(human_kb $((out / 1024))) of $(human_kb $((held / 1024))) is free pages"
        done_n=$((done_n + 1)); done_b=$((done_b + out)); rows_b=$((rows_b + held - out)); rows_n=$((rows_n + 1))
        continue
      fi
      avail_kb="$(df -Pk "$(dirname "${path}")" 2>/dev/null | awk 'NR == 2 { print $4 }')"
      if ! [ "${avail_kb:-0}" -ge $((2 * held / 1024 + 1)) ] 2>/dev/null; then
        space_b=$((space_b + held)); space_n=$((space_n + 1)); continue
      fi
      if ! out="$(agent_history_sqlite compact "${path}")"; then
        fail_b=$((fail_b + held)); fail_n=$((fail_n + 1)); [ -n "${fail_why}" ] || fail_why="${path}: ${out}"; continue
      fi
      after="$(agent_history_held_bytes "${path}")"
      freed=$((held - after)); [ "${freed}" -ge 0 ] || freed=0
      echo "  compacted ${path}: $(human_kb $((held / 1024))) -> $(human_kb $((after / 1024))), freed $(human_kb $((freed / 1024)))"
      done_n=$((done_n + 1)); done_b=$((done_b + freed)); rows_b=$((rows_b + after)); rows_n=$((rows_n + 1))
    done < <(find "${tree}" -type f ! -mtime "+${AGENT_HISTORY_MAX_AGE_DAYS}" -print0 2>/dev/null)
    if [ "${done_n}" -gt 0 ]; then
      if [ "${DRY_RUN}" -eq 1 ]; then
        echo "host-update: agent history reclaim (DRY RUN) — ${tree}: would compact ${done_n} live database(s) in place, freeing up to $(human_kb $((done_b / 1024))); nothing changed"
      else
        echo "host-update: agent history reclaim — ${tree}: compacted ${done_n} live database(s) in place, freed $(human_kb $((done_b / 1024)))"
      fi
    fi
    [ "${tier_n}" -eq 0 ] || agent_history_unreached "${tree}" "${label}" "${tier_b}" within-age-tier "${tier_n}" "younger than ${AGENT_HISTORY_MAX_AGE_DAYS}d and not a database; kept by the age tier"
    [ "${rows_n}" -eq 0 ] || agent_history_unreached "${tree}" "${label}" "${rows_b}" live-rows "${rows_n}" "held by rows the owning tool still keeps; only its own retention can release them"
    [ "${eng_n}" -eq 0 ] || agent_history_unreached "${tree}" "${label}" "${eng_b}" no-sqlite-engine "${eng_n}" "live SQLite database(s), and no sqlite3 (or node with node:sqlite) on this host to compact them"
    [ "${space_n}" -eq 0 ] || agent_history_unreached "${tree}" "${label}" "${space_b}" insufficient-free-space "${space_n}" "VACUUM needs twice the file's size free on its filesystem"
    [ "${fail_n}" -eq 0 ] || agent_history_unreached "${tree}" "${label}" "${fail_b}" compaction-failed "${fail_n}" "${fail_why}"
    [ "${live_n}" -eq 0 ] || agent_history_unreached "${tree}" "${label}" "${live_b}" live-fleet-container "${live_n}" \
      "free pages inside live database(s); a fleet container is RUNNING, so no database was compacted"
    if [ $((tier_n + rows_n + eng_n + space_n + fail_n + live_n + AGENT_HISTORY_KEPT_N + AGENT_HISTORY_HELD_N)) -eq 0 ] &&
      [ "${AGENT_HISTORY_OPEN_STATE}" != unreadable ]; then
      echo "host-update: agent history reclaim${label} — ${tree}: could not reach 0.0KB — every byte was in scope"
    fi
  }
  for hdir in "${AGENT_HISTORY_DIRS[@]}"; do
    [ -n "${hdir}" ] || continue
    if [ ! -d "${hdir}" ]; then
      echo "host-update: agent history reclaim — ${hdir}: no such directory, skipping"
      continue
    fi
    agent_history_probe_stat "${hdir}"
    AGENT_HISTORY_HELD_N=0
    held_bytes=0
    if [ -n "${LIVE}" ]; then
      agent_history_read_open
      if [ "${AGENT_HISTORY_OPEN_STATE}" != ok ]; then
        if agent_history_sweep_by_lease "${hdir}"; then
          agent_history_report_kept "${hdir}" "$([ "${DRY_RUN}" -eq 0 ] || echo ' (DRY RUN)')"
          agent_history_compact_tree "${hdir}"
          continue
        fi
        [ "${DRY_RUN}" -eq 1 ] || agent_history_verdict=refused
        unread_bytes=0
        while IFS= read -r -d '' path; do
          metadata="$(agent_history_file_metadata "${path}")" || continue
          unread_bytes=$((unread_bytes + ${metadata#* }))
          AGENT_HISTORY_HELD_N=$((AGENT_HISTORY_HELD_N + 1))
        done < <(agent_history_old_removable "${hdir}")
        echo "host-update: agent history reclaim — ${hdir}: removed nothing — ${AGENT_HISTORY_OPEN_WHY}"
        agent_history_unreached "${hdir}" "" "${unread_bytes}" open-check-unreadable "${AGENT_HISTORY_HELD_N}" \
          "a fleet container is RUNNING and the list of open files could not be read in full, so no file was proved closed"
        agent_history_report_kept "${hdir}" ""
        agent_history_compact_tree "${hdir}"
        continue
      fi
    fi
    if [ "${DRY_RUN}" -eq 1 ]; then
      would_bytes=0
      while IFS= read -r -d '' path; do
        metadata="$(agent_history_file_metadata "${path}")" || continue
        file_size="${metadata#* }"
        if [ -n "${LIVE}" ] && agent_history_is_open "${path}"; then
          held_bytes=$((held_bytes + file_size)); AGENT_HISTORY_HELD_N=$((AGENT_HISTORY_HELD_N + 1)); continue
        fi
        would_bytes=$((would_bytes + file_size))
      done < <(agent_history_old_removable "${hdir}")
      would_kb=$((would_bytes / 1024))
      echo "host-update: agent history reclaim (DRY RUN) — ${hdir}: would free $(human_kb "${would_kb:-0}") across files older than ${AGENT_HISTORY_MAX_AGE_DAYS}d; nothing removed"
      [ "${AGENT_HISTORY_HELD_N}" -eq 0 ] || agent_history_unreached "${hdir}" " (DRY RUN)" "${held_bytes}" open-by-process \
        "${AGENT_HISTORY_HELD_N}" "older than ${AGENT_HISTORY_MAX_AGE_DAYS}d, but a process holds it open; kept"
      agent_history_report_kept "${hdir}" " (DRY RUN)"
      agent_history_compact_tree "${hdir}"
      continue
    fi
    freed_bytes=0
    removed=0
    while IFS=$'\t' read -r _mtime size path; do
      [ -n "${path}" ] || continue
      if [ -n "${LIVE}" ] && agent_history_is_open "${path}"; then
        held_bytes=$((held_bytes + size)); AGENT_HISTORY_HELD_N=$((AGENT_HISTORY_HELD_N + 1)); continue
      fi
      if rm -f -- "${path}"; then
        freed_bytes=$((freed_bytes + size))
        removed=$((removed + 1))
        echo "  removed ${path}"
      fi
    done < <(
      agent_history_old_removable "${hdir}" |
        while IFS= read -r -d '' path; do
          metadata="$(agent_history_file_metadata "${path}")" || continue
          printf '%s\t%s\t%s\n' "${metadata%% *}" "${metadata#* }" "${path}"
        done |
        sort -n
    )
    freed_kb=$((freed_bytes / 1024))
    echo "host-update: agent history reclaim — ${hdir}: freed $(human_kb "${freed_kb}") across ${removed} file(s) older than ${AGENT_HISTORY_MAX_AGE_DAYS}d, oldest first"
    [ "${AGENT_HISTORY_HELD_N}" -eq 0 ] || agent_history_unreached "${hdir}" "" "${held_bytes}" open-by-process \
      "${AGENT_HISTORY_HELD_N}" "older than ${AGENT_HISTORY_MAX_AGE_DAYS}d, but a process holds it open; kept"
    agent_history_report_kept "${hdir}" ""
    agent_history_compact_tree "${hdir}"
  done
fi

# ── 4c. RECLAIM-ONLY STOPS HERE (W1-T2725) ───────────────────────────────────────────────────
# Everything below pulls an image and restarts a container. On a timer that is exactly wrong: it
# would restart the daemon mid-run, on a cadence, with no operator watching. Reclaim alone is safe
# to repeat — it removes only what no container references — so this mode returns after section 4
# and reports the space it freed.
#
# ⚠ WHY THIS MODE HAS TO EXIST AT ALL, rather than the daemon doing its own housekeeping: the
# daemon container has NO docker binary and NO /var/run/docker.sock (verified 2026-09-02), which is
# a deliberate security posture, not an oversight. `rmd` therefore cannot reclaim images from
# inside; only the host can, so the schedule has to live here.
if [ "${RECLAIM_ONLY}" -eq 1 ]; then
  registry_shadow_observe host-update "" "" host "$STATE_DIR|$DAEMON_REPO"
  AFTER_AVAIL="$(df -Pk / | awk 'NR==2 {print $4}')"
  echo
  echo "host-update: reclaim-only — no pull, no restart. Free on / : ${AFTER_AVAIL} KiB"
  # W1-T3676: section 4b's verdict, so a refusal never reads as a clean run with nothing to do.
  case "${agent_history_verdict}" in
    refused)
      echo "host-update: agent history reclaim: REFUSED — a fleet container was RUNNING and the list of open files"
      echo "  could not be read in full, so the age sweep removed nothing and no database was compacted."
      echo "  This is NOT a clean nothing-to-do run: the per-tree 'could not reach'"
      echo "  lines above name what each tree still holds." ;;
    completed) echo "host-update: agent history reclaim: COMPLETED — see the per-tree 'freed' and 'could not reach' lines above." ;;
    dry-run) echo "host-update: agent history reclaim: DRY RUN — nothing was removed or compacted." ;;
  esac
  if [ "${DRY_RUN}" -eq 0 ]; then
    snapshot_receipt="${RMD_STATE_SNAPSHOT_RECEIPT:-${XDG_STATE_HOME:-$HOME/.local/state}/remudero/state-snapshot.receipt}"
    snapshot_result=ok
    if [ "${state_snapshot_failed}" -eq 1 ] || [ "${state_snapshot_offhost}" = failed ]; then
      snapshot_result=failed
    fi
    snapshot_reason="${state_snapshot_reason//$'\n'/ }"
    snapshot_reason="${snapshot_reason//$'\r'/ }"
    if ! mkdir -p "$(dirname "${snapshot_receipt}")" \
       || [ -d "${snapshot_receipt}" ] \
       || ! snapshot_receipt_tmp="$(mktemp "${snapshot_receipt}.XXXXXX")"; then
      echo "host-update: cannot prepare state snapshot receipt ${snapshot_receipt}" >&2
      exit 1
    fi
    registry_shadow_observe host-update "" "" host "$STATE_DIR|$DAEMON_REPO"
    if ! printf 'result=%s\nts=%s\narchives=%s\noffhost=%s\nreason=%s\n' \
      "${snapshot_result}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${#STATE_SNAPSHOT_ARCHIVES[@]}" \
      "${state_snapshot_offhost}" "${snapshot_reason}" >"${snapshot_receipt_tmp}" \
      || ! mv -f -- "${snapshot_receipt_tmp}" "${snapshot_receipt}"; then
      rm -f -- "${snapshot_receipt_tmp}"
      echo "host-update: cannot publish state snapshot receipt ${snapshot_receipt}" >&2
      exit 1
    fi
  fi
  # W1-T3677/W1-T5545: section 3a's snapshot of some live root failed, or a root held no ledger
  # beside a sibling that does. The reclaim above still ran; the rung must not report success.
  if [ "${state_snapshot_failed}" -eq 1 ]; then
    echo "host-update: the nightly STATE SNAPSHOT did not leave a verified, recent archive — see above." >&2
    exit 1
  fi
  # W1-T3682: a git object reclaim that reached none of its named targets must not report the same
  # exit code as a clean run. `git_reclaim_reached` is set inside section 4a's loop and left unset
  # whenever that loop never ran (RECLAIM_ONLY=0, unreachable here); beside a live fleet the exit
  # stays as before W1-T12495 — neither case is read as a false all-miss. The
  # docker/image/build prune and agent-history reclaim above still ran and are still reported; only
  # the verdict for THIS mode's exit code changes, so a monitor watching the exit code (rather than
  # reading output) still catches the all-miss.
  if [ -z "${LIVE}" ] && [ "${git_reclaim_reached:-1}" -eq 0 ]; then
    echo "host-update: git object reclaim reached NONE of its named targets — see the WARNING(s)" >&2
    echo "  above; the default RMD_GIT_RECLAIM_DIRS named a path that does not exist on this host." >&2
    exit 1
  fi
  exit 0
fi

# ── 5. PULL, AFTER THE SPACE EXISTS ──────────────────────────────────────────────────────────
PULL_RC=0
if [ "${DRY_RUN}" -eq 0 ]; then
  echo
  echo "host-update: docker pull ${REF}"
  # TWO SEPARATE TRAPS HERE, AND THE SECOND WAS FOUND BY RUNNING THIS BRANCH, NOT BY READING IT.
  #
  # 1. ${PIPESTATUS[0]}, NOT the pipeline's own status. `if ! docker pull | tee | sed` tests SED,
  #    which always succeeds, so a failed pull would read as a success and the run would go on to
  #    report an update it never made. tee is kept so a multi-GB pull still shows progress.
  #
  # 2. `set -o pipefail` + `set -e` KILLS THE SCRIPT HERE unless the pipeline is guarded. With
  #    pipefail the pipeline inherits docker's non-zero status, so an unguarded failing pull aborted
  #    the run before PULL_RC was ever assigned — no auth diagnosis, no AFTER section, just a bare
  #    exit 1 with a raw docker error above it. That is precisely the confusing failure this script
  #    exists to replace, so the guard is the point rather than a style choice.
  set +e
  # W1-T2848: the second of the two fixed names, allocated the same way and for the same reason —
  # see section 0a. Allocated HERE rather than beside the first so a run that never reaches the
  # pull does not create a file it will not write to.
  if ! PULL_LOG="$(mktemp "${HOST_UPDATE_TMPDIR%/}/rmd-host-update-pull-log.XXXXXX" 2>/dev/null)"; then
    echo "host-update: cannot create a temporary file in ${HOST_UPDATE_TMPDIR%/} for the pull log." >&2
    echo "  This is a TEMP-FILE problem, not a pull failure — nothing has been pulled." >&2
    exit 1
  fi
  docker pull "${REF}" 2>&1 | tee "${PULL_LOG}" | sed 's/^/  /'
  PULL_RC="${PIPESTATUS[0]}"
  set -e
  if grep -qiE 'authentication required|unauthorized|denied' "${PULL_LOG}" 2>/dev/null; then
    PULL_RC=1
    echo "host-update: the pull was REJECTED for authentication." >&2
    echo "  The ACR token expired between the login above and the pull, or the login did not take." >&2
    echo "    az login && az acr login -n ${REGISTRY} && $0" >&2
    echo "  THIS HOST MAY NOW HAVE NO IMAGE — the reclaim already ran. Re-run once authenticated." >&2
  fi
fi

# ── 6. MEASURE AFTER, AND SAY WHETHER ANYTHING ACTUALLY CHANGED ──────────────────────────────
registry_shadow_observe host-update "" "" host "$STATE_DIR|$DAEMON_REPO"
AFTER_DIGEST="$(digest_of "${REF}")"
AFTER_ID="$(id_of "${REF}")"
AFTER_FREE="$(free_kb "${DOCKER_ROOT}")"
echo
echo "host-update: AFTER"
echo "  free on ${DOCKER_ROOT}   $(human_kb "${AFTER_FREE}")"
# THE df DELTA IS THE AUTHORITATIVE NUMBER, not the prunes' own "Total reclaimed space" lines. Those
# are per-command, human-formatted, and exclude anything the pull then consumed — so they can read
# as a large win on a host that ended up with LESS free space than it started with. This subtracts
# the pull, which is the number the operator actually needs.
if [ "${DRY_RUN}" -eq 1 ]; then
  : # a dry run changes nothing, so a "net change" line would be noise dressed as a measurement
elif [ -n "${BEFORE_FREE:-}" ] && [ -n "${AFTER_FREE:-}" ]; then
  DELTA=$((AFTER_FREE - BEFORE_FREE))
  if [ "${DELTA}" -ge 0 ]; then
    echo "  net change      +$(human_kb "${DELTA}") free (reclaim minus whatever the pull consumed)"
  else
    echo "  net change      -$(human_kb "$((0 - DELTA))") free — the pull was larger than the reclaim"
  fi
fi

echo "  image on host:"
if [ -z "${AFTER_DIGEST}" ] && [ "${DRY_RUN}" -eq 0 ]; then
  echo "    NONE — ${REF} is not present after this run." >&2
  PULL_RC=1
elif [ "${DRY_RUN}" -eq 1 ]; then
  echo "    unchanged (dry run)"
elif [ "${PULL_RC}" -ne 0 ]; then
  # A FAILED PULL MUST NOT BE REPORTED AS A TAG VERDICT. Found by driving this branch: with the
  # ordinary comparison, an auth-rejected pull printed "NO CHANGE — the tag did not move", which is
  # a claim about the REGISTRY that a pull which never completed cannot support. The digest is
  # unchanged because nothing was fetched, and that is a different fact with a different remedy.
  echo "    UNCHANGED, BUT THE PULL FAILED — this is the pre-existing image, not a verdict on the tag"
  echo "      ${AFTER_DIGEST}"
elif [ -z "${BEFORE_ID}" ]; then
  # GENUINELY FIRST — no image of any kind was on the host when this run started. `BEFORE_ID`, not
  # `BEFORE_DIGEST`, decides this: see `id_of`. Both were captured before the reclaim, so neither is
  # describing a state this script created.
  echo "    FIRST PULL   ${AFTER_DIGEST}"
elif [ -z "${BEFORE_DIGEST}" ]; then
  # THE HOST HAD AN IMAGE, IT JUST CARRIED NO REGISTRY DIGEST — a locally built tag, most often
  # `rmd-local:latest` from the measured runs. This is NOT a first pull, and saying so would be the
  # false-progress report this branch exists to prevent. The IDs still answer whether the bits moved.
  if [ "${BEFORE_ID}" = "${AFTER_ID}" ]; then
    echo "    RE-FETCHED, IDENTICAL — the host had a local image with no registry digest, and the"
    echo "    pull returned the same bits. Nothing changed; this was NOT a first pull."
    echo "      ${AFTER_DIGEST}"
  else
    echo "    REPLACED a local image that carried no registry digest (so no from/to digest pair exists)"
    echo "      local before  ${BEFORE_ID}"
    echo "      pulled now    ${AFTER_DIGEST}"
  fi
elif [ "${BEFORE_DIGEST}" = "${AFTER_DIGEST}" ]; then
  # A no-op pull must not read as a successful update. This is the same trap deploy/verify-image.sh
  # was built around: a command that appears to have done something, on an artefact that predates
  # the change being looked for.
  echo "    NO CHANGE    ${AFTER_DIGEST}"
  echo "    The tag did not move. If a build was expected to publish, it did not, and anything"
  echo "    verified against this host now describes the OLDER image."
else
  echo "    UPDATED"
  echo "      from  ${BEFORE_DIGEST}"
  echo "      to    ${AFTER_DIGEST}"
fi

echo
if [ "${PULL_RC}" -eq 0 ]; then
  echo "host-update: OK"
  [ "${DRY_RUN}" -eq 0 ] && echo "  Next: ./deploy/verify-image.sh --expect ${AFTER_DIGEST#*@}"
else
  echo "host-update: FAILED — see above." >&2
fi
exit "${PULL_RC}"

# ── RECOMMENDED, NOT BUILT: THE WORKTREE REAPER BELONGS IN THE FLEET, NOT IN THIS SCRIPT ─────
# The question was whether abandoned worktrees on the state volume should be reaped here. They
# should not, and the premise that nothing reaps them without a daemon is only half right.
#
# WHAT IS ACTUALLY TRUE AT THIS SHA. `reapStaleWorktrees` (src/lib/worker.ts) is wrapped by
# `runWorktreeReapRung`, which has TWO call sites in src/run-task.ts: the daemon's per-poll sweep
# hook AND `rmd sweep`, a real operator verb. So the reaper IS reachable without a daemon today.
#
# WHY THAT DOES NOT SOLVE IT. `rmd sweep` is not a disk verb. Its primary action is PR disposition —
# its own usage string says "mergeable->arm auto-merge" and "stale/superseded->close-with-reason".
# An operator running it to reclaim disk would ARM AUTO-MERGE on every mergeable open PR as a side
# effect. And the obvious dodge does not work either: the reap is guarded by `if (!dryRun)`, so
# `rmd sweep --dry-run` takes no reap at all. There is no reap-only path.
#
# WHY NOT REIMPLEMENT IT HERE. Because the predicate is the hard part and shell cannot express it.
# `reapStaleWorktrees` keeps a tree when a run lock names a LIVE pid, when its branch is live, or on
# recent activity, and it resolves each entry's parent repo from that entry's OWN `.git` gitdir
# pointer. A `.git` FILE marks a LINKED WORKTREE whose objects live in the parent clone, so `rm -rf`
# on one destroys work while leaving the admin record behind — which is exactly how an agent's
# working tree was destroyed twice on 2026-07-31, and why `clone-reaper.ts` requires a `.git`
# DIRECTORY before it will touch anything. A shell reaper on the state volume would be a second,
# worse implementation of a predicate that has already caused data loss once.
#
# RECOMMENDATION: A BOOT RUNG IN THE FLEET. `reapStaleClones` already has one in src/run-task.ts,
# which is the precedent and the right shape: in a one-shot container world every container start IS
# the cadence, so a boot rung fires exactly as often as work happens, needs no operator, and reuses
# the predicate that already knows about live pids and linked worktrees. That is a src/ change with
# its own tests and it needs its own shard — deliberately not folded in here, and not filed by this
# PR either.
#
# NOT RECOMMENDED IN EITHER PLACE: ledger deletion. The archives are the evidence base and roughly
# 63% of history exists only inside them. See the header.
