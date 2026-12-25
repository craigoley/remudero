#!/usr/bin/env bash
# scratch-mounts — bind the REBUILDABLE, I/O-heavy paths of a Remudero container to the host's
# ephemeral local NVMe (/mnt/scratch) instead of the IOPS-capped data disk (/mnt/rmd).
# Why, what moves, the operator runbook and the rollback: docs/operator-guide.md "Scratch-disk mounts".
#
# INVARIANT: nothing authoritative moves. Only worktrees, the shared tmp, coverage scratch (the state
# root's and repos/'s), managed repos (re-cloned on demand), the read model's DB files, the
# per-spawn worker homes (made and reaped per spawn), each container's /tmp, the HOST-WIDE test
# slots (one dir for every container and the host, src/lib/test-slot.ts) and the rebuildable trees
# under state/ that SCRATCH_STATE_TREES names are bound here; the ledger, lanes, plan and every
# other state file, the read-model switch file included, stay put.
# DARK until RMD_SCRATCH=on or the switch file exists; an unmounted or unwritable scratch root makes
# the launch run exactly as before and say why. Falsifier: test/scratch-mounts.test.ts.
#
# A deallocate wipes scratch, so each launch records its dirs in <state-dir>/.scratch-mounts and
# `--restore` (docker.service's ExecStartPre, from install-container-runtime-mount-order.sh)
# re-creates them with that file's owner before docker restarts a container. That drop-in orders
# docker After=/Wants= rmd-scratch.service, never RequiresMountsFor=/mnt/scratch: a script mounts
# the disk, not a mount unit, so at boot that directive would order docker after nothing.
#
# W1-T9617 — THE HOT CHECKOUTS, behind their OWN switch (RMD_SCRATCH_CHECKOUTS, the file
# /etc/remudero/scratch-checkouts.on; both operator decisions, off by default). With it on, each
# build daemon's own checkout (<state-dir>/remudero, node_modules included) is bound from
# <scratch>/rmd/<key>/remudero, and serve's code dir defaults to <scratch>/rmd/<key>/serve-repo
# (serve-container.sh binds that one itself). An empty one is a re-clone: entrypoint.sh clones into
# it and runs npm ci. Off, every plan below is byte-identical to before, so no bind drifts on merge.
# The old copies stay on their disks as the rollback. Host readers of the checkout resolve it here.
#
# USAGE  . scratch-mounts.sh; scratch_plan <state-dir> <container>; scratch_prepare; scratch_fresh_tmp
#        scratch_daemon_checkout|scratch_live_checkout <state-dir> <container>; scratch_code_dir
#        scratch-mounts.sh --restore <state-dir>...                  (root, at docker start)
# SEAMS  RMD_SCRATCH_ROOT (/mnt/scratch), RMD_SCRATCH_SWITCH (/etc/remudero/scratch-mounts.on),
#        RMD_SCRATCH_CHECKOUTS_SWITCH (/etc/remudero/scratch-checkouts.on), RMD_CGROUP_ROOT
#        (/sys/fs/cgroup), RMD_SYS_DEV_BLOCK (/sys/dev/block),
#        RMD_SCRATCH_MOUNTS_FILE (/proc/mounts); the installer's RMD_SCRATCH_STATE_DIRS and
#        RMD_SCRATCH_LIB_PATH (/usr/local/bin/rmd-scratch-mounts, written only on a real host).

SCRATCH_STATE_DEST="/home/node/Remudero"
SCRATCH_CHECKOUT_DEST="${SCRATCH_STATE_DEST}/remudero"
# The coverage overlay is the one bind that this plan puts below repos. The placement check of
# serve-container.sh accepts a mount below repos only at this name (W1-T12192).
SCRATCH_REPOS_COVERAGE_DEST="${SCRATCH_STATE_DEST}/repos/.remudero-coverage"
SCRATCH_READ_MODEL_DEST="/home/node/rmd-scratch/read-model"
SCRATCH_WORKER_HOME_DEST="/home/node/rmd-scratch/worker-homes"
SCRATCH_TEST_SLOT_DEST="/home/node/rmd-scratch/test-slots"
# W1-T14483: src/lib/test-slot-queue.ts keeps a waiter's ticket in the sibling <slot dir>.queue, outside
# the slot dir on purpose. The container's /home/node/rmd-scratch is root-owned, so without this bind a
# container waiter's mkdir failed with EACCES and it polled unqueued, losing the arrival order.
SCRATCH_TEST_SLOT_QUEUE_DEST="${SCRATCH_TEST_SLOT_DEST}.queue"
SCRATCH_MANIFEST_NAME=".scratch-mounts"
# The trees under <state-dir>/state that are pure caches: the reviewer's lockfile-keyed proof installs
# (src/lib/review.ts REVIEWER_PROOF_SEED_STORE) and the deploy slots' git checkouts with their reviewer
# trees (src/lib/daemon-handoff.ts daemonSlotsDir). snapshotState already leaves both out of the
# nightly backup (src/lib/ledger.ts STATE_BACKUP_EXCLUDED_RELPATHS), yet on the state disk they still
# took its free space: on 2026-12-06 that backup refused, about 1.1 GB short. Each is bound from
# <scratch>/rmd/<key>/state-trees/<rel>, so a deallocate empties it and its owner rebuilds it.
# scratch_retire_state_trees then empties the copy left on the state disk under the mount point.
SCRATCH_STATE_TREES="proof-dependency-seeds daemon-slots"
SCRATCH_STATE_TREES_DEST="${SCRATCH_STATE_DEST}/state"

scratch_root() { printf '%s' "${RMD_SCRATCH_ROOT:-/mnt/scratch}"; }

# A TEST PROCESS NEVER RESOLVES THE HOST'S REAL SCRATCH ROOT. W1-T5631's dead switch lives in the
# suite's --import setup, so a run without it (a bare `node --import tsx --test <file>` on the host)
# still read the real switch and mkdir'd ~70 fixture state dirs (recycle-state-*, state-root, ...)
# under /mnt/scratch/rmd. Hand-built child envs lose NODE_TEST_CONTEXT, so temporary state paths
# also require an explicit root. An rmd-* ancestor identifies a fixture outside the OS temp root;
# the state dir's own name is excluded (real instances include rmd-state2 and rmd-site-state).
scratch_root_refused() {
  [ -z "${RMD_SCRATCH_ROOT:-}" ] || return 1
  [ -z "${NODE_TEST_CONTEXT:-}" ] || return 0
  local state_dir="${1:-}" temp_root
  state_dir="${state_dir%/}"
  [ -n "${state_dir}" ] || return 1
  if [ -d "${state_dir}" ]; then
    state_dir="$(cd "${state_dir}" && pwd -P)" || return 0
  fi
  for temp_root in /tmp /var/tmp /private/tmp /var/folders /private/var/folders "${TMPDIR:-}" "${TMP:-}" "${TEMP:-}"; do
    [ -n "${temp_root}" ] || continue
    temp_root="${temp_root%/}"
    case "${state_dir}" in "${temp_root}"|"${temp_root}/"*) return 0 ;; esac
  done
  case "${state_dir}" in */rmd-*/*) return 0 ;; esac
  return 1
}
SCRATCH_REFUSED_NOTE="NOT USED — a test process (NODE_TEST_CONTEXT) or temporary state dir never uses the host's /mnt/scratch; set RMD_SCRATCH_ROOT"

# True when the scratch root is itself a mounted filesystem: a bare directory at that path sits on
# the 29 GB OS disk, and worktrees there would fill it.
scratch_root_is_mounted() {
  local root mounts mnt
  root="$(scratch_root)"
  mounts="${RMD_SCRATCH_MOUNTS_FILE:-/proc/mounts}"
  [ -r "${mounts}" ] || return 1
  while IFS=' ' read -r _ mnt _; do
    [ "${mnt}" = "${root}" ] && return 0
  done < "${mounts}"
  return 1
}

# ONE directory for the whole host, not per state dir: every container and the host operator's own
# runs (test-slot.ts resolves /mnt/scratch/rmd/test-slots) must see the same slot files.
scratch_test_slot_dir() { printf '%s/rmd/test-slots' "$(scratch_root)"; }
# W1-T14483: the slot dir's queue sibling, shared by the same uids on the same terms.
scratch_test_slot_queue_dir() { printf '%s.queue' "$(scratch_test_slot_dir)"; }
# True for either shared test-slot dir: the slot dir or its queue sibling.
scratch_is_test_slot_dir() { [ "$1" = "$(scratch_test_slot_dir)" ] || [ "$1" = "$(scratch_test_slot_queue_dir)" ]; }

# Every container user and the host operator reclaim each other's slot records, so the directory is
# 0777 and NOT sticky (a sticky bit would stop one uid unlinking another's dead record). Never fatal.
scratch_open_test_slots() {
  local dir="$1"
  scratch_is_test_slot_dir "${dir}" || return 0
  chmod 0777 "${dir}" 2>/dev/null || true
  return 0
}

scratch_enabled() {
  case "${RMD_SCRATCH:-auto}" in
    on) return 0 ;;
    off) return 1 ;;
    *) [ -e "${RMD_SCRATCH_SWITCH:-/etc/remudero/scratch-mounts.on}" ] ;;
  esac
}

# W1-T9617: the hot checkouts' own switch. It only ever adds to a scratch plan that is already on.
# Like the scratch root (W1-T5631), a test process never reads the host's real switch file.
scratch_checkouts_enabled() {
  case "${RMD_SCRATCH_CHECKOUTS:-auto}" in
    on) return 0 ;;
    off) return 1 ;;
  esac
  [ -z "${NODE_TEST_CONTEXT:-}" ] || [ -n "${RMD_SCRATCH_CHECKOUTS_SWITCH:-}" ] || return 1
  [ -e "${RMD_SCRATCH_CHECKOUTS_SWITCH:-/etc/remudero/scratch-checkouts.on}" ]
}

# Serve's code dir is its own checkout (serve-container.sh binds it); a build daemon's is the
# shared <state-dir>/remudero. `remudero-serve` is the only serve container the fleet names.
scratch_is_serve() { case "$1" in *-serve) return 0 ;; esac; return 1; }

# Sets SCRATCH_BASE (<scratch>/rmd/<key>), or SCRATCH_NOTE and returns 1 when the scratch binds are
# off or cannot be used for this state dir and container. Reads nothing but the switch and mounts.
scratch_base_for() {
  local state_dir="$1" container="$2" key
  SCRATCH_BASE=""
  if ! scratch_enabled; then
    SCRATCH_NOTE="off (RMD_SCRATCH=${RMD_SCRATCH:-auto}, no ${RMD_SCRATCH_SWITCH:-/etc/remudero/scratch-mounts.on}): worktrees, tmp, coverage, repos and the read model stay on the state disk"
    return 1
  fi
  if scratch_root_refused "${state_dir}"; then
    SCRATCH_NOTE="${SCRATCH_REFUSED_NOTE}"
    return 1
  fi
  if ! scratch_root_is_mounted; then
    SCRATCH_NOTE="NOT USED — $(scratch_root) is not a mounted filesystem; launching with everything on the state disk"
    return 1
  fi
  key="$(basename "${state_dir}" | tr -c 'A-Za-z0-9_.\n-' '_')"
  case "${key}" in ""|.|..) SCRATCH_NOTE="NOT USED — state dir ${state_dir} has no usable name"; return 1 ;; esac
  case "${container}" in ""|*[!A-Za-z0-9_.-]*) SCRATCH_NOTE="NOT USED — container name '${container}' is not Docker-safe"; return 1 ;; esac
  SCRATCH_BASE="$(scratch_root)/rmd/${key}"
}

# Prints the scratch placement of <container>'s code checkout and returns 0 when the hot checkouts
# move (both switches on, scratch usable); prints nothing and returns 1 otherwise.
scratch_code_dir() {
  scratch_checkouts_enabled && scratch_base_for "$1" "$2" || return 1
  if scratch_is_serve "$2"; then printf '%s/serve-repo\n' "${SCRATCH_BASE}"; else printf '%s/remudero\n' "${SCRATCH_BASE}"; fi
}

# The checkout a build daemon's NEXT launch binds: on scratch when the switch moves it, else the
# literal <state-dir>/remudero. The recycle's repo marker and shared-checkout guard read this one.
scratch_daemon_checkout() {
  scratch_code_dir "$1" "${2:-remudero-daemon}" || printf '%s/remudero\n' "${1%/}"
}

# The checkout the RUNNING <container> binds at /home/node/Remudero/remudero — what a host tick that
# runs bin/rmd, fast-forwards or reads edits must use. A container that binds none there reads the
# state dir's own copy; one docker cannot inspect falls back to the planned placement. Switching the
# placement therefore moves no host reader before the recycle that moves the container itself.
scratch_live_checkout() {
  local state_dir="$1" container="$2" mounts src dest found=""
  if mounts="$(docker inspect --format '{{range .Mounts}}{{.Destination}}{{"\t"}}{{.Source}}{{"\n"}}{{end}}' "${container}" 2>/dev/null)"; then
    while IFS='	' read -r dest src; do
      [ "${dest}" = "${SCRATCH_CHECKOUT_DEST}" ] && [ -n "${src}" ] && found="${src}"
    done <<EOF
${mounts}
EOF
    printf '%s\n' "${found:-${state_dir%/}/remudero}"
    return 0
  fi
  scratch_daemon_checkout "${state_dir}" "${container}"
}

# Sets SCRATCH_ARGS (docker run arguments), SCRATCH_BINDS (host<TAB>container per line),
# SCRATCH_DIRS (host dirs to create), SCRATCH_CONTAINER_TMP and SCRATCH_NOTE. Returns 1, with
# SCRATCH_ARGS empty, when the binds are off or cannot be used. Changes nothing on disk.
scratch_plan() {
  local state_dir="$1" container="$2" base checkout_bind="" code_dir=""
  SCRATCH_ARGS=()
  SCRATCH_BINDS=""
  SCRATCH_DIRS=()
  SCRATCH_CONTAINER_TMP=""
  SCRATCH_CODE_DIR=""
  SCRATCH_STATE_DIR="${state_dir}"
  scratch_base_for "${state_dir}" "${container}" || return 1
  base="${SCRATCH_BASE}"
  # W1-T9617: a build daemon's checkout is one more bind; serve's code dir is only recorded (and
  # created) here, because serve-container.sh binds it at that same path itself.
  if code_dir="$(scratch_code_dir "${state_dir}" "${container}")"; then
    SCRATCH_CODE_DIR="${code_dir}"
    if scratch_is_serve "${container}"; then SCRATCH_DIRS+=("${code_dir}"); else checkout_bind="${code_dir}	${SCRATCH_CHECKOUT_DEST}
"; fi
  fi
  SCRATCH_CONTAINER_TMP="${base}/containers/${container}/tmp"
  SCRATCH_BINDS="${checkout_bind}${base}/worktrees	${SCRATCH_STATE_DEST}/worktrees
${base}/tmp	${SCRATCH_STATE_DEST}/tmp
${base}/remudero-coverage	${SCRATCH_STATE_DEST}/.remudero-coverage
${base}/repos	${SCRATCH_STATE_DEST}/repos
${base}/repos-coverage	${SCRATCH_REPOS_COVERAGE_DEST}
$(for rel in ${SCRATCH_STATE_TREES}; do printf '%s/state-trees/%s\t%s/%s\n' "${base}" "${rel}" "${SCRATCH_STATE_TREES_DEST}" "${rel}"; done)
${base}/read-model	${SCRATCH_READ_MODEL_DEST}
${base}/worker-homes	${SCRATCH_WORKER_HOME_DEST}
${SCRATCH_CONTAINER_TMP}	/tmp
$(scratch_test_slot_dir)	${SCRATCH_TEST_SLOT_DEST}
$(scratch_test_slot_queue_dir)	${SCRATCH_TEST_SLOT_QUEUE_DEST}"
  local src dest
  while IFS='	' read -r src dest; do
    [ -n "${src}" ] || continue
    SCRATCH_DIRS+=("${src}")
    SCRATCH_ARGS+=(-v "${src}:${dest}")
  done <<EOF
${SCRATCH_BINDS}
EOF
  SCRATCH_ARGS+=(-e "RMD_READ_MODEL_DB_DIR=${SCRATCH_STATE_DEST}/state:${SCRATCH_READ_MODEL_DEST}")
  SCRATCH_ARGS+=(-e "RMD_WORKER_HOME_DIR=${SCRATCH_STATE_DEST}:${SCRATCH_WORKER_HOME_DEST}")
  SCRATCH_ARGS+=(-e "RMD_TEST_SLOT_DIR=${SCRATCH_TEST_SLOT_DEST}")
  SCRATCH_NOTE="on — worktrees, tmp, coverage, repos, state/{${SCRATCH_STATE_TREES// /,}}, the read model, worker homes and /tmp under ${base}; test slots shared at $(scratch_test_slot_dir)"
  [ -z "${SCRATCH_CODE_DIR}" ] || SCRATCH_NOTE="${SCRATCH_NOTE}; the code checkout at ${SCRATCH_CODE_DIR} (scratch-checkouts on)"
  return 0
}

# W1-T13278: a blue-green serve replacement runs BESIDE the live one, so it cannot share the live
# container's /tmp (each supervisor names its generation sockets by its own pid, and both pids are
# small numbers in their own pid namespaces) or its code checkout (the entrypoint checks out main in
# it). Call after scratch_plan with the colour's suffix ("" is blue, today's placement): it moves
# the per-container /tmp and the serve code dir to their suffixed twins, and nothing else, so both
# colours share every other scratch bind. The moved dirs stay in SCRATCH_DIRS, so scratch_prepare
# records them for the boot-time restore.
scratch_serve_colour() {
  local suffix="${1:-}" old_tmp="${SCRATCH_CONTAINER_TMP}" old_code="${SCRATCH_CODE_DIR:-}" new_tmp i bind binds=""
  [ -n "${suffix}" ] && [ -n "${old_tmp}" ] || return 0
  new_tmp="${old_tmp%/tmp}${suffix}/tmp"
  SCRATCH_CONTAINER_TMP="${new_tmp}"
  while IFS= read -r bind; do
    [ "$bind" != "${old_tmp}"$'\t/tmp' ] || bind="${new_tmp}"$'\t/tmp'
    binds="${binds}${bind}"$'\n'
  done <<< "$SCRATCH_BINDS"
  SCRATCH_BINDS="${binds%$'\n'}"
  for i in "${!SCRATCH_ARGS[@]}"; do
    [ "${SCRATCH_ARGS[i]}" = "${old_tmp}:/tmp" ] && SCRATCH_ARGS[i]="${new_tmp}:/tmp"
  done
  for i in "${!SCRATCH_DIRS[@]}"; do
    if [ "${SCRATCH_DIRS[i]}" = "${old_tmp}" ]; then SCRATCH_DIRS[i]="${new_tmp}"
    elif [ -n "${old_code}" ] && [ "${SCRATCH_DIRS[i]}" = "${old_code}" ]; then SCRATCH_DIRS[i]="${old_code}${suffix}"; fi
  done
  [ -z "${old_code}" ] || SCRATCH_CODE_DIR="${old_code}${suffix}"
  return 0
}

# Creates the planned directories and records them in <state-dir>/.scratch-mounts (the boot-time
# restore's list). On any failure the plan is dropped, so the caller launches without the binds.
scratch_prepare() {
  [ "${#SCRATCH_ARGS[@]}" -gt 0 ] || return 1
  local dir manifest tmp
  for dir in "${SCRATCH_DIRS[@]}"; do
    if scratch_is_test_slot_dir "${dir}"; then
      # Shared with other uids: one it cannot write degrades only the slot (test-slot.ts names
      # slot_unavailable), never the launch's other binds.
      mkdir -p "${dir}" 2>/dev/null || true
      scratch_open_test_slots "${dir}"
      { [ -d "${dir}" ] && [ -w "${dir}" ]; } || SCRATCH_NOTE="${SCRATCH_NOTE}; WARNING: ${dir} is not a writable directory, so test runs here go unslotted"
      continue
    fi
    if ! mkdir -p "${dir}" 2>/dev/null || [ ! -w "${dir}" ]; then
      SCRATCH_NOTE="NOT USED — could not create a writable ${dir}; launching with everything on the state disk"
      SCRATCH_ARGS=()
      return 1
    fi
  done
  # Docker would create a missing mount point on the state disk as root, and a rollback would then
  # leave e.g. repos/.remudero-coverage unwritable to the fleet. Make each one ours first.
  local src dest
  while IFS='	' read -r src dest; do
    case "${dest}" in "${SCRATCH_STATE_DEST}/"*) mkdir -p "${SCRATCH_STATE_DIR}/${dest#"${SCRATCH_STATE_DEST}/"}" 2>/dev/null || true ;; esac
  done <<EOF
${SCRATCH_BINDS}
EOF
  manifest="${SCRATCH_STATE_DIR}/${SCRATCH_MANIFEST_NAME}"
  tmp="${manifest}.tmp.$$"
  if { [ -r "${manifest}" ] && cat "${manifest}"; printf '%s\n' "${SCRATCH_DIRS[@]}"; } | sort -u > "${tmp}" 2>/dev/null; then
    mv -f "${tmp}" "${manifest}"
  else
    rm -f "${tmp}"
    SCRATCH_NOTE="${SCRATCH_NOTE}; WARNING: ${manifest} not written, so a deallocate needs this launch re-run"
  fi
  return 0
}

# A new container has always started with an empty /tmp; the scratch-backed one keeps that.
# Call it only after the old container is removed: it empties the directory that container used.
scratch_fresh_tmp() {
  [ "${#SCRATCH_ARGS[@]}" -gt 0 ] && [ -n "${SCRATCH_CONTAINER_TMP}" ] || return 0
  case "${SCRATCH_CONTAINER_TMP}" in
    "$(scratch_root)/rmd/"*/containers/*/tmp) ;;
    *) return 0 ;;
  esac
  # Never fatal: a launch must not die after the old container is gone; scratch_prepare made it.
  rm -rf "${SCRATCH_CONTAINER_TMP}" 2>/dev/null || true
  mkdir -p "${SCRATCH_CONTAINER_TMP}" 2>/dev/null || true
  # tsx keeps no cache under a group-writable /tmp, which a launch from a umask 002 shell would make.
  chmod 755 "${SCRATCH_CONTAINER_TMP}" 2>/dev/null || true
  return 0
}

# Empties the state-disk copy of each SCRATCH_STATE_TREES tree of <state-dir> once nothing reads it:
# every running container that binds <state-dir> at the state root must also bind that tree from
# under the scratch root, so the copy is hidden under the mount point in each of them. One that does
# not (a launch from before the move, a switched-off plan, an ad-hoc `docker run`) keeps the copy,
# and so do a docker that does not answer and a host with no such container. The directory itself
# stays: it is the mount point. Prints one line per tree it judges and never fails its caller
# (host-update.sh's nightly rung runs it before the snapshot's free-space check).
# Falsifier: test/ledger/rebuildable-state-trees-live-on-scratch.test.ts.
scratch_retire_state_trees() {
  local state_dir="${1%/}" real ids id mounts src dest rel tree kb binders refused binds_root binds_tree
  if ! real="$(cd "${state_dir}" 2>/dev/null && pwd -P)"; then
    echo "scratch-mounts: retire — ${state_dir} is not a directory; nothing retired"
    return 0
  fi
  if ! ids="$(docker ps -q 2>/dev/null)"; then
    echo "scratch-mounts: retire — docker ps did not answer; nothing retired under ${real}"
    return 0
  fi
  for rel in ${SCRATCH_STATE_TREES}; do
    tree="${real}/state/${rel}"
    if [ -L "${tree}" ] || [ ! -d "${tree}" ]; then continue; fi
    binders=0
    refused=""
    for id in ${ids}; do
      if ! mounts="$(docker inspect --format '{{range .Mounts}}{{.Source}}{{"\t"}}{{.Destination}}{{"\n"}}{{end}}' "${id}" 2>/dev/null)"; then
        refused="container ${id} could not be inspected"
        break
      fi
      binds_root=0
      binds_tree=0
      while IFS='	' read -r src dest; do
        [ -n "${dest}" ] || continue
        if [ "${dest}" = "${SCRATCH_STATE_DEST}" ] && [ "$(cd "${src}" 2>/dev/null && pwd -P)" = "${real}" ]; then binds_root=1; fi
        if [ "${dest}" = "${SCRATCH_STATE_TREES_DEST}/${rel}" ]; then
          case "${src}" in "$(scratch_root)/rmd/"*) binds_tree=1 ;; esac
        fi
      done <<MOUNTS
${mounts}
MOUNTS
      [ "${binds_root}" -eq 1 ] || continue
      binders=$((binders + 1))
      if [ "${binds_tree}" -ne 1 ]; then
        refused="container ${id} still reads state/${rel} from the state disk"
        break
      fi
    done
    if [ -n "${refused}" ]; then
      echo "scratch-mounts: retire — kept ${tree}: ${refused}"
      continue
    fi
    if [ "${binders}" -eq 0 ]; then
      echo "scratch-mounts: retire — kept ${tree}: no running container binds ${real}"
      continue
    fi
    [ -n "$(find "${tree}" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ] || continue
    kb="$(du -sk "${tree}" 2>/dev/null | awk '{ print $1 }')"
    # Seed generations are written read-only (src/lib/dependency-seeds.ts): make them removable first.
    chmod -R u+w "${tree}" 2>/dev/null || true
    find "${tree}" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
    if [ -z "$(find "${tree}" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then
      echo "scratch-mounts: retire — emptied ${tree} (${kb:-?} KiB; ${binders} container(s) bind it from scratch)"
    else
      echo "scratch-mounts: retire — could not fully empty ${tree}; $(du -sk "${tree}" 2>/dev/null | awk '{ print $1 }') KiB left"
    fi
  done
  return 0
}

# ── W1-T9617: THE PLACEMENT PROVES ITSELF ──────────────────────────────────────────────────────
# Each recycle with the scratch plan on appends a recycle.checkout_placement row: where its checkout
# sits, whether it starts cold (no .git yet: a re-clone), and what the OUTGOING container read
# from each whole disk over its life (cgroup io.stat, cumulative, with its age). Rows written before
# the switch flips measure the data-disk generation and rows after it the scratch one, so reads/s
# per disk is rios / outgoing_age_s on each side. A cold row's rebuild time is the gap from its ts
# to that container's first daemon.boot row. Every read here is best-effort and never fails a launch.

# The whole disk holding <path> (nvme0n1 for a partition on it); nothing when unreadable.
scratch_disk_of() {
  local mm sys="${RMD_SYS_DEV_BLOCK:-/sys/dev/block}" uevent
  mm="$(stat -c '%Hd:%Ld' "$1" 2>/dev/null)" || return 1
  uevent="${sys}/${mm}/uevent"
  [ ! -e "${sys}/${mm}/partition" ] || uevent="${sys}/${mm}/../uevent"
  sed -n 's/^DEVNAME=//p' "${uevent}" 2>/dev/null | head -n 1
}

# `"outgoing_age_s":N,"outgoing_reads":{"<disk>":{"rios":N,"rbytes":N},...}` for <container>, read
# before it stops. Returns 1 and prints nothing when docker, its cgroup or io.stat is unreadable.
scratch_outgoing_reads() {
  local sys="${RMD_SYS_DEV_BLOCK:-/sys/dev/block}" cgroot="${RMD_CGROUP_ROOT:-/sys/fs/cgroup}"
  local inspect id started cg="" d mm rest kv rios rbytes name reads="" start age=null
  inspect="$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$1" 2>/dev/null)" || return 1
  id="${inspect%% *}"
  started="${inspect#* }"
  case "${id}" in ""|*[!0-9a-f]*) return 1 ;; esac
  for d in "${cgroot}/system.slice/docker-${id}.scope" "${cgroot}/docker/${id}"; do
    if [ -r "${d}/io.stat" ]; then cg="${d}"; break; fi
  done
  [ -n "${cg}" ] || return 1
  while read -r mm rest; do
    rios=""
    rbytes=""
    for kv in ${rest}; do
      case "${kv}" in rios=*) rios="${kv#rios=}" ;; rbytes=*) rbytes="${kv#rbytes=}" ;; esac
    done
    case "${rios}" in ""|*[!0-9]*) continue ;; esac
    case "${rbytes}" in ""|*[!0-9]*) continue ;; esac
    name="$(sed -n 's/^DEVNAME=//p' "${sys}/${mm}/uevent" 2>/dev/null | head -n 1)"
    case "${name}" in ""|*[!A-Za-z0-9_.-]*) name="${mm}" ;; esac
    reads="${reads}${reads:+,}\"${name}\":{\"rios\":${rios},\"rbytes\":${rbytes}}"
  done < "${cg}/io.stat"
  if start="$(date -u -d "${started}" +%s 2>/dev/null)" && [ "${start}" -le "$(date -u +%s)" ]; then
    age=$(($(date -u +%s) - start))
  fi
  printf '"outgoing_age_s":%s,"outgoing_reads":{%s}' "${age}" "${reads}"
}

# W1-T15596: append one row from stdin to the live ledger, under the append lock src/lib/ledger.ts shares with
# rotation, so the row waits a rotation out. A row written after the wait ran out, and found behind that rotation's
# seal, is appended again. Every copy in deploy/ is identical.
ledger_append() { # <ledger>
  local row="" lock="" mine="" held="" stale="" owned="" late="" failed="" misses=0 deadline=0
  local holder='"pid":([0-9]+),"host":"([^"]*)"'
  IFS= read -r row || [ -n "${row}" ] || return 1
  case "$1" in */*) lock="${1%/*}/.${1##*/}.append.lock" ;; *) lock=".$1.append.lock" ;; esac
  mine="{\"pid\":${BASHPID:-$$},\"host\":\"${HOSTNAME:-}\",\"startedAt\":\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\",\"owner\":\"$$-${RANDOM}${RANDOM}\"}"
  deadline=$((SECONDS + 60))
  while :; do
    if (set -C; printf '%s' "${mine}" >"${lock}") 2>/dev/null; then owned=1; break; fi
    if [ -e "${lock}" ]; then misses=0; else misses=$((misses + 1)); fi
    [ "${misses}" -lt 20 ] || break # no lock can be made here, and the write below reports why
    held="$(cat "${lock}" 2>/dev/null)" || held=""
    stale=""
    if [[ "${held}" =~ ${holder} ]] && [ "${BASH_REMATCH[2]}" = "${HOSTNAME:-}" ]; then
      if [ -d /proc/self ] && [ ! -d "/proc/${BASH_REMATCH[1]}" ]; then stale=1; fi
    elif [ -n "$(find "${lock}" -mmin +1 2>/dev/null)" ]; then
      stale=1
    fi
    if [ -n "${stale}" ] && [ "$(cat "${lock}" 2>/dev/null)" = "${held}" ]; then rm -f "${lock}" && continue; fi
    if [ "${SECONDS}" -ge "${deadline}" ]; then
      echo "ledger_append: ${lock} still held after 60s; writing without it" >&2
      break
    fi
    sleep 0.05
  done
  {
    if ! printf '%s\n' "${row}" >&9; then
      failed=1
    elif [ ! /dev/fd/9 -ef "$1" ] &&
      LEDGER_ROW="${row}" awk 'index($0, "\"step\":\"ledger.rotation_sealed\"") { sealed = 1; next }
        sealed && $0 == ENVIRON["LEDGER_ROW"] { late = 1 } END { exit !late }' /proc/self/fd/9 2>/dev/null; then
      late=1
    fi
  } 9>>"$1" || failed=1
  if [ -n "${owned}" ] && [ "$(cat "${lock}" 2>/dev/null)" = "${mine}" ]; then rm -f "${lock}"; fi
  [ -z "${failed}" ] || return 1
  [ -z "${late}" ] || printf '%s\n' "${row}" | ledger_append "$1" || return 1
}

# Appends one recycle.checkout_placement row to <ledger> for <container>, whose launch binds the
# checkout <checkout>; <cold> is true when that checkout held no .git before the launch, and
# <outgoing> is scratch_outgoing_reads' text (empty when unread). Never fails the caller.
scratch_placement_row() {
  local ledger="$1" container="$2" checkout="$3" cold="$4" outgoing="$5" placement=state-disk disk switch=off
  [ -d "$(dirname "${ledger}")" ] || return 0
  case "${checkout}" in "$(scratch_root)/rmd/"*) placement=scratch ;; esac
  disk="$(scratch_disk_of "${checkout}" 2>/dev/null || true)"
  case "${disk}" in ""|*[!A-Za-z0-9_.:-]*) disk=null ;; *) disk="\"${disk}\"" ;; esac
  case "${cold}" in true|false) ;; *) cold=null ;; esac
  ! scratch_checkouts_enabled || switch=on
  printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.checkout_placement","lane":"deploy","container":"%s","placement":"%s","checkout":"%s","checkout_disk":%s,"cold":%s,"checkouts_switch":"%s"%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "${container}" "${placement}" "$(printf '%s' "${checkout}" | tr -d '"\\')" \
    "${disk}" "${cold}" "${switch}" "${outgoing:+,${outgoing}}" | ledger_append "${ledger}" 2>/dev/null || true
  return 0
}

# Root, at docker start: re-create every directory a launch recorded, owned by whoever owns that
# launch's record. Only under the scratch root, and only when it is mounted. Never fails docker.
scratch_restore() {
  local state_dir manifest owner dir path
  if scratch_root_refused; then
    echo "scratch-mounts: ${SCRATCH_REFUSED_NOTE}; nothing restored"
    return 0
  fi
  if ! scratch_root_is_mounted; then
    echo "scratch-mounts: $(scratch_root) is not mounted; nothing restored"
    return 0
  fi
  for state_dir in "$@"; do
    if scratch_root_refused "${state_dir}"; then
      echo "scratch-mounts: ${SCRATCH_REFUSED_NOTE}; nothing restored for ${state_dir}"
      continue
    fi
    manifest="${state_dir}/${SCRATCH_MANIFEST_NAME}"
    [ -r "${manifest}" ] || { echo "scratch-mounts: no ${manifest}; nothing to restore for it"; continue; }
    owner="$(stat -c '%u:%g' "${manifest}" 2>/dev/null || stat -f '%u:%g' "${manifest}")"
    while IFS= read -r dir; do
      case "${dir}" in "$(scratch_root)/rmd/"*) ;; *) continue ;; esac
      case "${dir}" in *..*) continue ;; esac
      mkdir -p "${dir}" || continue
      path="${dir}"
      while [ "${path}" != "$(scratch_root)" ] && [ "${path}" != "/" ]; do
        chown "${owner}" "${path}" 2>/dev/null || true
        path="$(dirname "${path}")"
      done
      scratch_open_test_slots "${dir}"
      echo "scratch-mounts: restored ${dir}"
    done < "${manifest}"
  done
  return 0
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -u
  case "${1:-}" in
    --restore) shift; scratch_restore "$@" ;;
    *) echo "usage: $0 --restore <state-dir>..." >&2; exit 2 ;;
  esac
fi
