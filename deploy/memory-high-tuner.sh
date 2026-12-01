#!/usr/bin/env bash
# memory-high-tuner — a self-tuning memory.high for one fleet container, run by the watchdog
# tick (deploy/install-host-units.sh's rmd-relaunch) once per healthy tick.
#
#   deploy/memory-high-tuner.sh --container <name> --state-dir <config.root>
#
# WHY: the fixed memory.high from deploy/resource-policy.sh (#10371) evicted hot files that were then
# re-read from the 500-IOPS /mnt/rmd disk (#10451) while the host had GBs free. Measured 2026-10-09:
# console's file refaults equalled its /mnt/rmd reads (see the PR that added this file).
#
# Tiered, never a fixed ceiling:
#   GROW    throttled AND refaulting AND the host calm: + the refaulted volume in quanta, bounded by
#           half the host's headroom above two reserves, and under 95% of the container's memory.max.
#   HOLD    headroom thin (MemAvailable under two reserves) with nothing else wrong.
#   SHRINK  host pressure (thin headroom plus rising swap-in, a PSI full stall or global reclaim; or
#           MemAvailable under one reserve): the container furthest above its policy gives back a
#           quantum; under severe pressure every one gives back half its excess. NEVER below policy.
#           Hold for hot file cache; at the swap cap, budget reclaim from inactive file pages alone.
#   RESTORE the learned value after a revive from policy or a reverted write.
# The learned value lives in <state>/memory-high-tuned-<container>.json: resource-policy.sh starts the
# next recycle from it and the W1-T4267 drift check accepts it. Every adjustment appends a
# host.memory_high.adjusted ledger row. NEVER FATAL: unread own inputs hold; unknown peer ordering
# withholds only tier-2 priority shrink, not the independent floor, severe or calm decisions.

MHT_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./resource-policy.sh
. "${MHT_SELF_DIR}/resource-policy.sh"

RMD_MEMORY_HIGH_STEP_MIB="${RMD_MEMORY_HIGH_STEP_MIB:-256}" # the quantum every step is rounded to
RMD_CGROUP_ROOT="${RMD_CGROUP_ROOT:-/sys/fs/cgroup}"
RMD_VMSTAT_PATH="${RMD_VMSTAT_PATH:-/proc/vmstat}"
RMD_HOST_PSI_MEMORY_PATH="${RMD_HOST_PSI_MEMORY_PATH:-/proc/pressure/memory}"
RMD_MEMORY_HIGH_SUDO="${RMD_MEMORY_HIGH_SUDO:-sudo -n}"

mht_step() { local s="${RMD_MEMORY_HIGH_STEP_MIB}"; [ "${s}" -gt 0 ] 2>/dev/null || s=1; printf '%s' "${s}"; }
mht_round_up() { local q; q="$(mht_step)"; printf '%s' $(((($1) + q - 1) / q * q)); }
mht_round_down() { local q; q="$(mht_step)"; printf '%s' $((($1) / q * q)); }

# ── the host's pressure tier ───────────────────────────────────────────────────────────────────────
# Inputs (MiB, or counts per interval; PSI as hundredths of a percent):
#   MH_AVAIL_MIB MH_RESERVE_MIB MH_ALLOCSTALL MH_SWAPIN_RATE MH_PREV_SWAPIN_RATE MH_PSI_FULL10
# Sets MH_TIER (0 calm, 1 watch, 2 pressure, 3 severe) and MH_TIER_WHY.
#
# MEASURED 2026-10-09: the host swapped 0.6-2.8 GB per 2-3 min while MemAvailable sat at 6-11 GB —
# that swap was the containers' own limits reclaiming, and root PSI counts memory.high throttling as
# stall. So swap-in, PSI and global reclaim are pressure only while MemAvailable is actually thin;
# alone they are the very squeeze this tuner exists to relieve.
memory_high_pressure_tier() {
  local reserve="${MH_RESERVE_MIB}" avail="${MH_AVAIL_MIB}" corroborated=0 why=""
  MH_TIER=0 MH_TIER_WHY="calm: MemAvailable ${avail} MiB is over two ${reserve} MiB host reserves"
  [ "${avail}" -lt $((2 * reserve)) ] || return 0
  # W1-T15172: a swap-in this container's own memory.high throttling causes is not host pressure. The host rate
  # less the container's own anon refaults is what corroborates; the sample stores that net rate for the next tick.
  local swapin="${MH_SWAPIN_RATE:-0}" own="${MH_OWN_SWAPIN_RATE:-0}" ownwhy=""
  case "${own}" in ''|*[!0-9]*) own=0 ;; esac
  [ "${own}" -eq 0 ] || ownwhy=" after ${own} KiB/s of its own anon refaults"
  swapin=$((swapin > own ? swapin - own : 0))
  if [ "${swapin}" -gt 0 ] && [ "${swapin}" -gt "${MH_PREV_SWAPIN_RATE:-0}" ]; then
    corroborated=$((corroborated + 1)); why="${why}, swap-in rising (${MH_PREV_SWAPIN_RATE:-0} -> ${swapin} KiB/s, pswpin+zswpin; ${MH_SWAPIN_ZSWAP_BASIS:-zswpin}${ownwhy})"
  fi
  if [ "${MH_PSI_FULL10:-0}" -gt 0 ]; then
    corroborated=$((corroborated + 1)); why="${why}, PSI memory full avg10 ${MH_PSI_FULL10}/100 %"
  fi
  if [ "${MH_ALLOCSTALL:-0}" -gt 0 ]; then
    corroborated=$((corroborated + 1)); why="${why}, ${MH_ALLOCSTALL} global direct reclaim stalls"
  fi
  if [ "${avail}" -lt "${reserve}" ]; then
    MH_TIER=$((corroborated > 0 ? 3 : 2))
    MH_TIER_WHY="MemAvailable ${avail} MiB under the ${reserve} MiB host reserve${why}"
  else
    MH_TIER=$((corroborated >= 2 ? 3 : 1 + corroborated))
    MH_TIER_WHY="MemAvailable ${avail} MiB under two ${reserve} MiB host reserves${why}"
  fi
}

# ── the decision ───────────────────────────────────────────────────────────────────────────────────
# Inputs (MiB unless named): MH_LIVE_MIB (live memory.high), MH_POLICY_MIB (resource-policy.sh's value,
# the floor), MH_MAX_MIB (memory.max; empty = none), MH_LEARNED_MIB (recorded; empty = none),
# MH_HIGH_EVENTS (memory.events high delta), MH_REFAULT_MIB (file refaults this interval, per 5 min),
# MH_FURTHEST (1 furthest above policy, 0 another peer is further, unknown ordering unavailable),
# plus the tier inputs above. Sets MH_ACTION (grow|shrink|restore|floor|hold), MH_TARGET_MIB, MH_REASON.
# W1-T15172: MH_ANON_MIB and MH_FILE_MIB (reclaimable file pages) bound a shrink; empty means unknown.
memory_high_decide() {
  local live="${MH_LIVE_MIB}" policy="${MH_POLICY_MIB}" cap="" headroom room step target excess anonfloor
  memory_high_pressure_tier
  MH_ACTION=hold MH_TARGET_MIB="${live}" MH_REASON=""
  [ -n "${MH_MAX_MIB:-}" ] && cap=$((MH_MAX_MIB * RMD_MEMORY_HIGH_MAX_PCT / 100))
  # Policy floor first, whatever the host says: a value under the policy is someone else's mistake.
  if [ "${live}" -lt "${policy}" ]; then
    MH_ACTION=floor MH_TARGET_MIB="${policy}"
    MH_REASON="live ${live} MiB is under the policy's ${policy} MiB; the policy is the floor"
    return 0
  fi
  headroom=$((MH_AVAIL_MIB - 2 * MH_RESERVE_MIB))
  room="$(mht_round_down $((headroom / 2)))"
  if [ "${MH_TIER}" -ge 2 ]; then
    excess=$((live - policy))
    if [ "${excess}" -le 0 ]; then
      MH_REASON="tier ${MH_TIER} (${MH_TIER_WHY}); already at the policy's ${policy} MiB"
      return 0
    fi
    if [ "${MH_TIER}" -ge 3 ]; then
      step="$(mht_round_up $(((excess + 1) / 2)))"
    elif [ "${MH_FURTHEST:-0}" = unknown ]; then
      MH_REASON="tier 2 (${MH_TIER_WHY}); peer ordering unavailable (${MH_PEER_WHY:-unreadable peer inputs})"
      return 0
    elif [ "${MH_FURTHEST:-0}" = 1 ]; then
      step="$(mht_step)"
    else
      MH_REASON="tier 2 (${MH_TIER_WHY}); another container is further above its policy and gives back first"
      return 0
    fi
    target=$((live - step)); [ "${target}" -ge "${policy}" ] || target="${policy}"
    # W1-T15172: memory.high frees only what the kernel reclaims without swapping. With no file cache to give back,
    # or a target under the anon the container holds, a shrink pushes it into swap and frees nothing on the host.
    if [ -n "${MH_FILE_MIB:-}" ] && [ "${MH_FILE_MIB}" -lt "$(mht_step)" ]; then
      MH_REASON="tier ${MH_TIER} (${MH_TIER_WHY}); only ${MH_FILE_MIB} MiB of file cache to give back, under one $(mht_step) MiB quantum: a shrink would swap its anon"
      return 0
    fi
    if [ -n "${MH_ANON_MIB:-}" ]; then
      anonfloor="$(mht_round_up $((MH_ANON_MIB + $(mht_step))))"
      [ "${target}" -ge "${anonfloor}" ] || target="${anonfloor}"
      if [ "${target}" -ge "${live}" ]; then
        MH_REASON="tier ${MH_TIER} (${MH_TIER_WHY}); ${MH_ANON_MIB} MiB anon plus one quantum is not under the live ${live} MiB"
        return 0
      fi
    fi
    MH_ACTION=shrink MH_TARGET_MIB="${target}"
    MH_REASON="tier ${MH_TIER} (${MH_TIER_WHY}); ${excess} MiB above the policy's ${policy} MiB"
    return 0
  fi
  if [ "${MH_TIER}" -eq 1 ]; then
    MH_REASON="tier 1 (${MH_TIER_WHY}); holding"
    return 0
  fi
  if [ -n "${MH_LEARNED_MIB:-}" ] && [ "${MH_LEARNED_MIB}" -gt "${live}" ]; then
    target="${MH_LEARNED_MIB}"
    [ "${room}" -gt 0 ] || { MH_REASON="calm, but no headroom to restore the learned ${MH_LEARNED_MIB} MiB"; return 0; }
    [ "${target}" -le $((live + room)) ] || target=$((live + room))
    [ -z "${cap}" ] || [ "${target}" -le "${cap}" ] || target="${cap}"
    if [ "${target}" -gt "${live}" ]; then
      MH_ACTION=restore MH_TARGET_MIB="${target}"
      MH_REASON="live ${live} MiB is under the learned ${MH_LEARNED_MIB} MiB (a revive from policy, or a reverted write); ${MH_TIER_WHY}"
      return 0
    fi
  fi
  if [ "${MH_HIGH_EVENTS:-0}" -le 0 ] || [ "${MH_REFAULT_MIB:-0}" -le 0 ]; then
    MH_REASON="no squeeze: ${MH_HIGH_EVENTS:-0} high events, ${MH_REFAULT_MIB:-0} MiB file refaults per 5 min"
    return 0
  fi
  if [ "${room}" -le 0 ]; then
    MH_REASON="throttled and refaulting, but half the headroom above two reserves rounds to nothing (MemAvailable ${MH_AVAIL_MIB} MiB)"
    return 0
  fi
  step="$(mht_round_up "${MH_REFAULT_MIB}")"
  [ "${step}" -le "${room}" ] || step="${room}"
  target=$((live + step))
  [ -z "${cap}" ] || [ "${target}" -le "${cap}" ] || target="${cap}"
  if [ "${target}" -le "${live}" ]; then
    MH_REASON="throttled and refaulting, but already at ${RMD_MEMORY_HIGH_MAX_PCT}% of memory.max (${cap} MiB)"
    return 0
  fi
  MH_ACTION=grow MH_TARGET_MIB="${target}"
  MH_REASON="${MH_HIGH_EVENTS} high events and ${MH_REFAULT_MIB} MiB of file refaults per 5 min; step bounded by half the ${headroom} MiB headroom above two reserves"
}

# ── reading the live system ──────────────────────────────────────────────────────────────────────
mht_stat() { awk -v k="$1" '$1 == k { print $2; found = 1 } END { exit found ? 0 : 1 }' "$2" 2>/dev/null; }
mht_meminfo_mib() { awk -v k="$1:" '$1 == k { printf "%d", $2 / 1024; found = 1 } END { exit found ? 0 : 1 }' "${RMD_MEMINFO_PATH:-/proc/meminfo}" 2>/dev/null; }
mht_bytes_mib() { case "$1" in ''|max|*[!0-9]*) return 1 ;; esac; printf '%s' $(($1 / 1048576)); }

# Apply the live reclaim constraints to a proposed tier-2 or tier-3 shrink. Compare bytes before rounding.
mht_guard_shrink() {
  local cg="$1" file_bytes="$2" refault_bytes="$3" current inactive swap swap_max capped=1 v working floor target reclaim
  current="$(cat "${cg}/memory.current" 2>/dev/null)" || current=""
  inactive="$(mht_stat inactive_file "${cg}/memory.stat")" || inactive=""
  swap="$(cat "${cg}/memory.swap.current" 2>/dev/null)" || swap=""
  swap_max="$(cat "${cg}/memory.swap.max" 2>/dev/null)" || swap_max=""
  if [ "${swap_max}" = max ]; then capped=0; swap_max=0; fi
  for v in "${current}" "${inactive}" "${swap}" "${swap_max}"; do
    case "${v}" in
      ''|*[!0-9]*)
        MH_ACTION=hold MH_TARGET_MIB="${MH_LIVE_MIB}"
        MH_REASON="tier ${MH_TIER} (${MH_TIER_WHY}); a shrink counter is unreadable"
        return 0 ;;
    esac
  done

  target="${MH_TARGET_MIB}"
  if [ "${capped}" -eq 1 ] && [ "${swap}" -ge "${swap_max}" ]; then
    # Full swap leaves only inactive file pages to give back. Keep a quantum above the working set.
    working=$((current > inactive ? current - inactive : 0))
    floor="$(mht_round_up $(((working + 1048575) / 1048576 + $(mht_step))))"
    if [ "${floor}" -ge "${MH_LIVE_MIB}" ]; then
      MH_ACTION=hold MH_TARGET_MIB="${MH_LIVE_MIB}"
      MH_REASON="tier ${MH_TIER} (${MH_TIER_WHY}); swap at cap, inactive file floor ${floor} MiB; ${MH_REFAULT_MIB} MiB file refaults per 5 min"
      return 0
    fi
    [ "${target}" -ge "${floor}" ] || target="${floor}"
  fi
  # Only usage above the target creates reclaim, and file reclaim cannot exceed the file cache.
  reclaim=$((current - target * 1048576))
  [ "${reclaim}" -le "${file_bytes}" ] || reclaim="${file_bytes}"
  if [ "${reclaim}" -gt 0 ] && [ "${refault_bytes}" -ge "${reclaim}" ]; then
    MH_ACTION=hold MH_TARGET_MIB="${MH_LIVE_MIB}"
    MH_REASON="tier ${MH_TIER} (${MH_TIER_WHY}); ${MH_REFAULT_MIB} MiB file refaults per 5 min cover the file cache this shrink would reclaim"
    return 0
  fi
  if [ "${target}" -gt "${MH_TARGET_MIB}" ]; then
    MH_TARGET_MIB="${target}"
    MH_REASON="${MH_REASON}; swap at cap, inactive file floor ${target} MiB"
  fi
}

# The cgroup directory of container id $1 (systemd driver first, then cgroupfs).
mht_cgroup_dir() {
  local d
  for d in "${RMD_CGROUP_ROOT}/system.slice/docker-$1.scope" "${RMD_CGROUP_ROOT}/docker/$1"; do
    [ -r "${d}/memory.high" ] && { printf '%s' "${d}"; return 0; }
  done
  return 1
}

# The policy value (the floor) for container $1, from the same file the launchers apply.
mht_policy_mib() {
  # Serve's hard ceiling differs from the host-sized build ceiling. Read the same
  # role-specific floor its launcher applies, including that policy's soft cap.
  case "$1" in
    "${RMD_SERVE_CONTAINER_NAME:-remudero-serve}") resource_policy_serve_args >/dev/null 2>&1 ;;
    *) resource_policy_build_args "$1" >/dev/null 2>&1 ;;
  esac
  [ -n "${RP_HIGH_POLICY:-}" ] || return 1
  printf '%s' "${RP_HIGH_POLICY}"
}

# One `docker ps` per tick, shared by the cpu.weight record and the peer order. Sets MHT_FLEET_PS; never call it in a
# command substitution (the cache would die with the subshell). Status 1: discovery failed.
mht_fleet_list() {
  [ -n "${MHT_FLEET_LISTED:-}" ] && return "${MHT_FLEET_PS_RC}"
  MHT_FLEET_LISTED=1 MHT_FLEET_PS_RC=0
  MHT_FLEET_PS="$(docker ps --no-trunc --format '{{.Names}} {{.ID}}' 2>/dev/null)" || MHT_FLEET_PS_RC=1
  return "${MHT_FLEET_PS_RC}"
}

# Only tier 2 needs peer priority; unavailable discovery must not suppress the floor,
# severe give-back or calm guards. Publish 1/0 only after the whole peer list is read.
mht_peer_order() {
  local container="$1" id="$2" others name oid extra ocg olive opol furthest=1 seen=0
  MH_FURTHEST=unknown MH_PEER_WHY="peer discovery unavailable"
  mht_fleet_list || return 0
  others="${MHT_FLEET_PS}"
  [ -n "${others}" ] || { MH_PEER_WHY="peer discovery empty"; return 0; }
  while read -r name oid extra; do
    case "${name}" in remudero-*daemon|"${RMD_SERVE_CONTAINER_NAME:-remudero-serve}") : ;; *) continue ;; esac
    if [ "${#oid}" -ne 64 ] || [[ "${oid}" = *[!0-9a-f]* ]] || [ -n "${extra}" ]; then
      MH_PEER_WHY="peer identity unavailable"; return 0
    fi
    if [ "${name}" = "${container}" ]; then
      if [ "${oid}" != "${id}" ] || [ "${seen}" -ne 0 ]; then
        MH_PEER_WHY="current peer identity unavailable"; return 0
      fi
      seen=1
      continue
    fi
    if [ "${oid}" = "${id}" ]; then MH_PEER_WHY="peer identity aliases the current container"; return 0; fi
    ocg="$(mht_cgroup_dir "${oid}")" || { MH_PEER_WHY="peer cgroup unreadable"; return 0; }
    olive="$(mht_bytes_mib "$(cat "${ocg}/memory.high" 2>/dev/null)")" ||
      { MH_PEER_WHY="peer memory.high unreadable"; return 0; }
    opol="$(mht_policy_mib "${name}")" || { MH_PEER_WHY="peer policy unavailable"; return 0; }
    case "${opol}" in ''|*[!0-9]*) MH_PEER_WHY="peer policy unreadable"; return 0 ;; esac
    [ $((olive - opol)) -gt $((MH_LIVE_MIB - MH_POLICY_MIB)) ] && furthest=0
  done <<< "${others}"
  [ "${seen}" -eq 1 ] || { MH_PEER_WHY="current peer identity missing"; return 0; }
  MH_FURTHEST="${furthest}" MH_PEER_WHY=""
}

mht_json_escape() { printf '%s' "$1" | tr -d '"\\' | tr '\n\t' '  '; }

# Read container identities even when a registry's state mount has moved. Live Docker
# inspection supplies the mount paths separately.
mht_cpu_registry_rows() {
  local registry="${RMD_INSTANCE_REGISTRY-${RMD_RESOURCE_POLICY_REGISTRY:-}}"
  [ -n "${registry}" ] && [ -r "${registry}" ] || return 0
  awk '
    function flush() {
      if (!retired && name ~ /^[A-Za-z0-9_.-]+$/) print (primary ? "primary" : "daemon"), name
    }
    { sub(/[[:space:]]+#.*/, "") }
    /^[^ ]/ || /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { flush(); primary = retired = 0; name = "" }
    /^    primary:[[:space:]]*true([[:space:]]|$)/ { primary = 1 }
    /^    retired:[[:space:]]*true([[:space:]]|$)/ { retired = 1 }
    /^    container_name:/ { name = $2; gsub(/"/, "", name) }
    END { flush() }
  ' "${registry}"
}

mht_cpu_is_daemon() {
  case "$1" in remudero-*daemon) return 0 ;; esac
  [[ "$2" = *$'\n'"$1"$'\n'* ]]
}

# Legacy watchdogs don't receive one another's launch environment. Identify the unique
# container started with the same core daemon command used by recycle-container.sh.
mht_cpu_legacy_primary() {
  local name id extra match primary=""
  while read -r name id extra; do
    case "${name}" in remudero-*daemon) : ;; *) continue ;; esac
    [ "${#id}" -eq 64 ] && [[ "${id}" != *[!0-9a-f]* ]] && [ -z "${extra}" ] || continue
    match="$(docker inspect --format '{{if ge (len .Config.Cmd) 4}}{{if and (eq (index .Config.Cmd 0) "./bin/rmd") (eq (index .Config.Cmd 1) "daemon") (eq (index .Config.Cmd 2) "--repo") (eq (index .Config.Cmd 3) "remudero")}}{{.Id}}{{end}}{{end}}' "${id}" 2>/dev/null)" || continue
    [ "${match}" = "${id}" ] || continue
    [ -z "${primary}" ] || return 1
    primary="${id}"
  done <<< "${MHT_FLEET_PS}"
  [ -n "${primary}" ] || return 1
  printf '%s' "${primary}"
}

# Flow snapshots name the running container’s state bind mount, including after a launch override.
mht_cpu_bind_state() {
  local root
  root="$(docker inspect --format '{{range .Mounts}}{{if and (eq .Type "bind") (eq .Destination "/home/node/Remudero")}}{{.Source}}{{end}}{{end}}' "$1" 2>/dev/null)" || return 1
  [[ "${root}" = /* && "${root}" != *$'\n'* && -d "${root}/state" ]] || return 1
  printf '%s/state' "${root}"
}

mht_cpu_instance() {
  local id="$1" pid dir mountinfo key
  pid="$(docker inspect --format '{{.State.Pid}}' "${id}" 2>/dev/null)" || pid=""
  case "${pid}" in
    ''|0|*[!0-9]*) ;;
    *)
      # Match defaultInstance(): use the container's mountinfo root field verbatim.
      mountinfo="${RMD_CPU_PROC_ROOT:-/proc}/${pid}/mountinfo"
      key="$(awk '$5 == "/home/node/Remudero" {
        if ($4 == "/") print "Remudero"; else { n = split($4, parts, "/"); print parts[n] }
        exit
      }' "${mountinfo}" 2>/dev/null)" || key=""
      if [ -n "${key}" ]; then printf '%s' "${key}"; return; fi
      ;;
  esac
  # Older Docker adapters may omit the host PID. Use the source basename in mountinfo's encoding.
  dir="$(mht_cpu_bind_state "${id}")" || return 1
  dir="${dir%/state}"
  dir="${dir%/}"
  python3 -I - "${dir##*/}" <<'PYTHON'
import sys
mountinfo_escapes = str.maketrans({" ": r"\040", "\t": r"\011", "\n": r"\012", "\\": r"\134"})
print(sys.argv[1].translate(mountinfo_escapes), end="")
PYTHON
}

# The resident Linux observer supplies a revision for every external write, including a
# same-value write. Tests supply a client against their disposable cgroup trees.
mht_cpu_observer() {
  if [ -n "${RMD_CPU_WEIGHT_OBSERVER_CLIENT:-}" ]; then
    "${RMD_CPU_WEIGHT_OBSERVER_CLIENT}" "$@"
  else
    python3 -I "${MHT_SELF_DIR}/cpu-weight-observer.py" "$@"
  fi
}

# Read the newest flow.allocation and the daemon.tick that supplies its poll interval.
# Scan the live tail, then rotations in reverse order. An old, shadow, or unreadable decision releases tuner-owned weights.
mht_cpu_targets() {
  python3 -I - "$@" <<'PY'
import gzip
import json
import os
import re
import sys
import tempfile
import time
from datetime import datetime

ledger, ownership_path, *fleet = sys.argv[1:]
instances = fleet[::4]
container_ids = fleet[1::4]
live = dict(zip(container_ids, map(int, fleet[2::4])))
stamps = dict(zip(container_ids, fleet[3::4]))

def newest_lines(source):
    cursor = source.seek(0, 2)
    carry = b""
    while cursor:
        size = min(cursor, 64 * 1024)
        cursor -= size
        source.seek(cursor)
        carry, *lines = (source.read(size) + carry).split(b"\n")
        yield from reversed(lines)
    yield carry

EVENTS = (b'"flow.allocation"', b'"daemon.tick"', b'"daemon.cycle_phases"')
ROTATION = re.compile(r"ledger[.]\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z[.]ndjson(?:[.]gz)?")

def relevant(line):
    return any(event in line for event in EVENTS)

def recent_lines():
    if not ledger:
        return
    try:
        with open(ledger, "rb") as source:
            yield from filter(relevant, newest_lines(source))
    except FileNotFoundError:
        pass
    # Rotation publishes the archive before replacing the live file. Discover archives after
    # reading live so a concurrent rotation cannot move a decision past both reads.
    directory = os.path.dirname(ledger)
    names = sorted((name for name in os.listdir(directory) if ROTATION.fullmatch(name)), reverse=True)
    for name in names:
        path = os.path.join(directory, name)
        if name.endswith(".gz"):
            # Gzip rotations cannot seek backwards. Keep only the records the tuner reads.
            with gzip.open(path, "rb") as source:
                yield from reversed(list(filter(relevant, source)))
        else:
            with open(path, "rb") as source:
                yield from filter(relevant, newest_lines(source))

def enforced_lanes():
    allocation = None
    cycle_ms = 0
    for line in recent_lines():
        row = json.loads(line)
        if not isinstance(row, dict):
            continue
        if allocation is None and row.get("step") == "flow.allocation":
            if row.get("mode") != "enforce" or not row.get("run_id"):
                return {}
            allocation = row
        elif allocation is None and row.get("step") == "daemon.cycle_phases":
            observed = row.get("total_ms")
            if type(observed) is int and observed > 0:
                cycle_ms = observed
        elif allocation and row.get("step") == "daemon.tick" and row.get("run_id") == allocation["run_id"]:
            at = datetime.fromisoformat(allocation["ts"].replace("Z", "+00:00"))
            interval = row.get("poll_interval_ms")
            age_ms = (time.time() - at.timestamp()) * 1000
            freshness_ms = max(2 * interval, 2 * cycle_ms) if type(interval) is int and interval > 0 else 0
            if freshness_ms <= 0 or not 0 <= age_ms <= freshness_ms:
                return {}
            lanes = {}
            for entry in allocation["instances"]:
                name = entry["instance"]
                counts = [entry["shares"][kind] for kind in ("build", "review", "fix")]
                if not isinstance(name, str) or not name or name in lanes or any(type(n) is not int or n < 0 for n in counts):
                    return {}
                lanes[name] = sum(counts)
            return lanes
    return {}

try:
    lanes = enforced_lanes()
except (OSError, EOFError, ValueError, TypeError, KeyError, AttributeError, OverflowError):
    lanes = {}  # A missing ledger or malformed decision releases tuner-owned weights.

def valid_weight(weight):
    return type(weight) is int and 1 <= weight <= 10000

def write_state(state):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=os.path.dirname(ownership_path), delete=False) as tmp:
        try:
            json.dump(state, tmp, separators=(",", ":"))
            tmp.flush()
            os.replace(tmp.name, ownership_path)
        finally:
            if os.path.exists(tmp.name):
                os.unlink(tmp.name)

try:
    with open(ownership_path, encoding="utf-8") as source:
        saved = json.load(source)
except FileNotFoundError:
    saved = {}

if len(live) != len(container_ids) or not all(map(valid_weight, live.values())):
    sys.exit("invalid live CPU weights")
# Earlier ownership records had no write revision and cannot prove attribution.
if isinstance(saved, dict) and all(
    isinstance(record, list) and 2 <= len(record) <= 3 and all(map(valid_weight, record))
    for record in saved.values()
):
    saved = {}
if not isinstance(saved, dict) or not all(
    isinstance(record, list) and 3 <= len(record) <= 4 and isinstance(record[0], str)
    and all(map(valid_weight, record[1:]))
    for record in saved.values()
):
    sys.exit("invalid saved CPU weights")

# Records are [observer revision, baseline, target, optional prior tuner value].
# Claim only values this tuner wrote or may have written before an interrupted tick.
# A different live value is an external change, so preserve it as the new baseline.
baseline = dict(live)
for cid, record in saved.items():
    if stamps.get(cid) == record[0] and live[cid] in record[2:]:
        baseline[cid] = record[1]

remaining = sum(baseline.values())
if not lanes:
    weights = [baseline[cid] for cid in container_ids]
else:
    units = [max(1, lanes.get(name, 0)) for name in instances]
    weights = [0] * len(units)
    pending = list(range(len(units)))
    while pending:
        total_units = sum(units[i] for i in pending)
        # Pin out-of-range quotas before distributing the remainder in kernel weight units.
        caps = [i for i in pending if remaining * units[i] > 10000 * total_units]
        floors = [i for i in pending if remaining * units[i] < total_units]
        if caps or floors:
            pinned, weight = (caps, 10000) if caps else (floors, 1)
            for i in pinned:
                weights[i] = weight
                remaining -= weight
                pending.remove(i)
            continue
        remainders = {}
        for i in pending:
            weights[i], remainders[i] = divmod(remaining * units[i], total_units)
        extra = remaining - sum(weights[i] for i in pending)
        for i in sorted(pending, key=lambda i: (-remainders[i], instances[i]))[:extra]:
            weights[i] += 1
        break

# Save the in-flight ownership before touching any cgroup. If a tick is interrupted,
# either the prior tuner weight or the planned weight can still be restored safely.
pending_state = {}
committed_state = {}
for cid, target in zip(container_ids, weights):
    original = baseline[cid]
    if target != original:
        committed_state[cid] = [stamps[cid], original, target]
    if target != original or live[cid] != original:
        pending_state[cid] = [stamps[cid], original, *dict.fromkeys((target, live[cid]))]
if pending_state != saved:
    write_state(pending_state)
print(*weights)
print(json.dumps(committed_state, separators=(",", ":")))
PY
}

# W1-T11129 -- EVERY FLEET CONTAINER'S cpu.weight, FOR THE DAEMON'S SHARE. A container reads only its own
# /sys/fs/cgroup/cpu.weight (core 59); its siblings' (serve 303) are visible only here, under their scopes. A daemon
# tick writes them all into its instance's state dir as cpu-weights.json, which the lane governor's reader turns into
# the share review capacity judges PSI against. Serve is tuned from core's tick and state dir: it writes nothing, so
# the file always names the daemon that reads it. All or nothing: one unreadable weight writes no file, and the last
# one then ages out (previous_updated_at_s is the write interval the reader judges staleness by).
# applied_weights lists the daemon targets confirmed live by this tick.
mht_record_cpu_weights() {
  local container="$1" id="$2" state="$3" cg="$4" primary role registered ledger=""
  local primary_name="${RMD_DAEMON_CONTAINER:-remudero-daemon}" daemon_names=$'\n'
  local serve="${RMD_SERVE_CONTAINER_NAME:-remudero-serve}"
  local host_state="${XDG_STATE_HOME:-${HOME}/.local/state}/remudero" ownership
  [ "${container}" != "${serve}" ] || return 0
  while read -r role registered; do
    [ -n "${registered}" ] || continue
    daemon_names="${daemon_names}${registered}"$'\n'
    [ "${role}" != primary ] || primary_name="${registered}"
  done <<< "$(mht_cpu_registry_rows)"
  daemon_names="${daemon_names}${primary_name}"$'\n'
  mht_cpu_is_daemon "${container}" "${daemon_names}" || return 0
  mht_fleet_list || return 1
  [ -r "${cg}/cpu.weight" ] || return 1
  if ! command -v python3 >/dev/null || ! command -v flock >/dev/null; then
    mht_cpu_snapshot "${container}" "${id}" "${state}" "" "" "${daemon_names}"
    return
  fi
  if primary="$(mht_cpu_bind_state "${primary_name}")"; then
    ledger="${primary}/ledger.ndjson"
  elif [ -z "${RMD_INSTANCE_REGISTRY:-}${RMD_RESOURCE_POLICY_REGISTRY:-}${RMD_DAEMON_CONTAINER:-}" ] &&
       primary_name="$(mht_cpu_legacy_primary)" &&
       primary="$(mht_cpu_bind_state "${primary_name}")"; then
    ledger="${primary}/ledger.ndjson"
  fi
  ownership="${host_state}/cpu-weight-ownership.json"
  if [ -z "${ledger}" ] && [ ! -e "${ownership}" ]; then
    mht_cpu_snapshot "${container}" "${id}" "${state}" "" "" "${daemon_names}"
    return
  fi
  # Lock and ownership are tied to the host account. A primary recycle can move the ledger
  # while sibling cgroups still need their previously applied weights restored.
  (umask 077; mkdir -p "${host_state}") || return 1
  (
    flock -x 9 || exit 1
    mht_cpu_snapshot "${container}" "${id}" "${state}" "${ledger}" "${ownership}" "${daemon_names}"
  ) 9>>"${host_state}/cpu-weights.lock"
}

mht_cpu_snapshot() {
  local container="$1" id="$2" state="$3" ledger="$4" ownership="$5" daemon_names="$6" file="${3}/cpu-weights.json"
  local name oid extra ocg w stamp instance seen=0 observed=1 now prev tmp i j k targets weights="" applied=""
  local serve="${RMD_SERVE_CONTAINER_NAME:-remudero-serve}"
  local names=() paths=() live=() stamps=() daemons=() fleet=() target=()
  while read -r name oid extra; do
    [ "${name}" = "${serve}" ] || mht_cpu_is_daemon "${name}" "${daemon_names}" || continue
    if [ "${#oid}" -ne 64 ] || [[ "${oid}" = *[!0-9a-f]* || "${name}" = *[!a-zA-Z0-9_.-]* ]] || [ -n "${extra}" ]; then return 1; fi
    if [ "${name}" = "${container}" ]; then
      [ "${oid}" = "${id}" ] && [ "${seen}" -eq 0 ] || return 1
      seen=1
    fi
    ocg="$(mht_cgroup_dir "${oid}")" || return 1
    w="$(cat "${ocg}/cpu.weight" 2>/dev/null)"
    case "${w}" in ''|0*|*[!0-9]*) return 1 ;; esac
    stamp=""
    if [ -n "${ownership}" ] && [ "${name}" != "${serve}" ]; then
      if [ "${observed}" -eq 1 ]; then
        stamp="$(mht_cpu_observer observe "${ocg}/cpu.weight")" || observed=0
      fi
      instance="$(mht_cpu_instance "${oid}")" || instance=""
      daemons+=("${#names[@]}")
      fleet+=("${instance}" "${oid}" "${w}" "${stamp}")
    fi
    names+=("${name}") paths+=("${ocg}") live+=("${w}") stamps+=("${stamp}")
  done <<< "${MHT_FLEET_PS}"
  [ "${seen}" -eq 1 ] || return 1
  if [ -n "${ownership}" ] && [ "${observed}" -eq 1 ]; then
    local decreases=() increases=() attempted=()
    local committed ownership_tmp
    targets="$(mht_cpu_targets "${ledger}" "${ownership}" "${fleet[@]}")" || return 1
    read -ra target <<< "${targets%%$'\n'*}"
    committed="${targets#*$'\n'}"
    [ "${#target[@]}" -eq "${#daemons[@]}" ] || return 1
    for j in "${!daemons[@]}"; do
      i="${daemons[j]}" w="${target[j]}"
      if [ "${w}" -lt "${live[i]}" ]; then
        decreases+=("${j}")
      elif [ "${w}" -gt "${live[i]}" ]; then
        increases+=("${j}")
      fi
    done
    # Give back weight first. On failure, try to restore the prior weights in reverse order.
    for j in "${decreases[@]}" "${increases[@]}"; do
      i="${daemons[j]}" w="${target[j]}"
      attempted+=("${j}")
      if ! mht_cpu_observer write "${paths[i]}/cpu.weight" "${stamps[i]}" "${live[i]}" "${w}"; then
        for ((k = ${#attempted[@]} - 1; k >= 0; k--)); do
          j="${attempted[k]}"
          i="${daemons[j]}"
          mht_cpu_observer write "${paths[i]}/cpu.weight" "${stamps[i]}" "${target[j]}" "${live[i]}" || true
        done
        return 1
      fi
    done
    if [ "$(cat "${ownership}" 2>/dev/null)" != "${committed}" ] &&
       { [ "${committed}" != '{}' ] || [ -e "${ownership}" ]; }; then
      ownership_tmp="$(mktemp "${ownership}.XXXXXX")" || return 1
      if ! { printf '%s\n' "${committed}" > "${ownership_tmp}" && mv -f "${ownership_tmp}" "${ownership}"; }; then
        rm "${ownership_tmp}"
        return 1
      fi
    fi
    for j in "${!daemons[@]}"; do
      i="${daemons[j]}"
      live[i]="${target[j]}"
      applied="${applied}${applied:+,}\"${names[i]}\":${live[i]}"
    done
  fi
  for i in "${!names[@]}"; do
    weights="${weights}${weights:+,}\"${names[i]}\":${live[i]}"
  done
  now="$(date -u +%s)"
  prev="$(sed -n 's/.*"updated_at_s":\([0-9][0-9]*\).*/\1/p' "${file}" 2>/dev/null | head -n 1)"
  [ -n "${prev}" ] || prev=null
  tmp="${file}.tmp.$$"
  printf '{"self":"%s","weights":{%s},"applied_weights":{%s},"updated_at_s":%s,"previous_updated_at_s":%s}\n' \
    "${container}" "${weights}" "${applied}" "${now}" "${prev}" > "${tmp}" && mv -f "${tmp}" "${file}"
}

mht_record() {
  local file="$1" container="$2" high="$3" policy="$4" reason="$5" tmp
  tmp="${file}.tmp.$$"
  printf '{"container":"%s","high_mib":%s,"policy_mib":%s,"updated_at":"%s","reason":"%s"}\n' \
    "${container}" "${high}" "${policy}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(mht_json_escape "${reason}")" > "${tmp}" &&
    mv -f "${tmp}" "${file}"
}

mht_ledger() {
  local ledger="$1" container="$2" action="$3" before="$4" after="$5" policy="$6" tier="$7" path="$8" reason="$9"
  printf '{"ts":"%s","run_id":"HOST-MEMORY-HIGH","task_id":"HOST","step":"host.memory_high.adjusted","lane":"host","container":"%s","action":"%s","before_mib":%s,"after_mib":%s,"policy_mib":%s,"tier":%s,"write":"%s","reason":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "${container}" "${action}" "${before}" "${after}" "${policy}" "${tier}" "${path}" \
    "$(mht_json_escape "${reason}")" >> "${ledger}"
}

# Write memory.high = $3 bytes for unit $1 / cgroup dir $2; sets MHT_WRITE_PATH. Read back, always.
# Through `systemctl set-property --runtime <scope>` first: runc's systemd driver gives the scope its
# limits as unit properties (read 2026-10-09: the console scope holds MemoryHigh, MemoryMax and
# MemorySwapMax), so systemd re-applies ITS value whenever it re-realizes the cgroup, and a bare file
# write would silently revert to the policy value. The /run drop-in dies with the scope. The cgroup
# file is the fallback only where set-property fails (a cgroupfs-driver host).
mht_apply() {
  local unit="$1" cg="$2" bytes="$3" live
  MHT_WRITE_PATH=""
  # shellcheck disable=SC2086 # RMD_MEMORY_HIGH_SUDO is a command prefix ("sudo -n")
  if [ -n "${unit}" ] && ${RMD_MEMORY_HIGH_SUDO} systemctl set-property --runtime "${unit}" "MemoryHigh=${bytes}" >/dev/null 2>&1; then
    MHT_WRITE_PATH=systemd
  elif printf '%s\n' "${bytes}" | ${RMD_MEMORY_HIGH_SUDO} tee "${cg}/memory.high" >/dev/null 2>&1; then
    MHT_WRITE_PATH=cgroupfs
  else
    return 1
  fi
  live="$(cat "${cg}/memory.high" 2>/dev/null)"
  [ "${live}" = "${bytes}" ]
}

memory_high_tune() {
  local container="" state_root=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --container) container="$2"; shift 2 ;;
      --state-dir) state_root="$2"; shift 2 ;;
      *) echo "memory-high-tuner: unknown argument $1" >&2; return 2 ;;
    esac
  done
  [ -n "${container}" ] && [ -n "${state_root}" ] || { echo "memory-high-tuner: --container and --state-dir are required" >&2; return 2; }
  local state="${state_root}/state" id cg rc=0
  # shellcheck disable=SC2034 # read by resource-policy.sh's resource_policy_tuned_file
  STATE_DIR="${state_root}"
  MHT_FLEET_LISTED=""
  mkdir -p "${state}" 2>/dev/null || true
  id="$(docker inspect --format '{{.Id}}' "${container}" 2>/dev/null)" && [ -n "${id}" ] ||
    { echo "memory-high-tuner: ${container} — hold: no running container"; return 0; }
  if [ "${#id}" -ne 64 ] || [[ "${id}" = *[!0-9a-f]* ]]; then
    echo "memory-high-tuner: ${container} — hold: container identity unavailable"; return 0
  fi
  cg="$(mht_cgroup_dir "${id}")" || { echo "memory-high-tuner: ${container} — hold: cgroup of ${id:0:12} unreadable"; return 0; }
  mht_tune_memory "${container}" "${state}" "${id}" "${cg}" || rc=$?
  # A systemd memory update can reapply unit CPU settings. Reconcile CPU at the end of this tick.
  mht_record_cpu_weights "${container}" "${id}" "${state}" "${cg}" ||
    echo "memory-high-tuner: ${container} — could not confirm the fleet's cpu.weight; cpu-weights.json not refreshed"
  return "${rc}"
}

mht_tune_memory() {
  local container="$1" state="$2" id="$3" cg="$4" unit now high_b max_b events refault pswpin zswpin stall psi_full avail
  local sample prev v pts pid pev prf psw pst prate rate interval x anon file shmem refanon pra own net refault_pages
  case "${cg}" in *.scope) unit="${cg##*/}" ;; *) unit="" ;; esac
  now="$(date -u +%s)"
  high_b="$(cat "${cg}/memory.high" 2>/dev/null)"
  max_b="$(cat "${cg}/memory.max" 2>/dev/null)"
  events="$(mht_stat high "${cg}/memory.events")"
  refault="$(mht_stat workingset_refault_file "${cg}/memory.stat")"
  # W1-T15172: what a shrink can actually free. shmem (tmpfs) counts in file but only leaves through swap.
  anon="$(mht_stat anon "${cg}/memory.stat")"
  file="$(mht_stat file "${cg}/memory.stat")"
  shmem="$(mht_stat shmem "${cg}/memory.stat")" || shmem=0
  refanon="$(mht_stat workingset_refault_anon "${cg}/memory.stat")" || refanon=0
  # OPERATOR RULING 2026-10-19 (4): a swap-in served from zswap's pool counts in zswpin, never pswpin; the counter
  # is their sum. A kernel without zswap has no zswpin line: 0, and the reason names it.
  pswpin="$(mht_stat pswpin "${RMD_VMSTAT_PATH}")"
  zswpin="$(mht_stat zswpin "${RMD_VMSTAT_PATH}")" && MH_SWAPIN_ZSWAP_BASIS="zswpin" ||
    { zswpin=0; MH_SWAPIN_ZSWAP_BASIS="no zswpin line (zswap not compiled in): 0"; }
  case "${pswpin}" in ''|*[!0-9]*) ;; *) case "${zswpin}" in ''|*[!0-9]*) pswpin="" ;; *) pswpin=$((pswpin + zswpin)) ;; esac ;; esac
  stall="$(awk '$1 ~ /^allocstall_/ { s += $2; found = 1 } END { if (found) print s; exit found ? 0 : 1 }' "${RMD_VMSTAT_PATH}" 2>/dev/null)"
  psi_full="$(awk '$1 == "full" { for (i = 2; i <= NF; i++) if ($i ~ /^avg10=/) { split($i, a, "="); printf "%d", a[2] * 100 } }' "${RMD_HOST_PSI_MEMORY_PATH}" 2>/dev/null)"
  avail="$(mht_meminfo_mib MemAvailable)"
  MH_LIVE_MIB="$(mht_bytes_mib "${high_b}")" || { echo "memory-high-tuner: ${container} — hold: memory.high is '${high_b}', not a policy value"; return 0; }
  MH_MAX_MIB="$(mht_bytes_mib "${max_b}")" || MH_MAX_MIB=""
  MH_POLICY_MIB="$(mht_policy_mib "${container}")" || { echo "memory-high-tuner: ${container} — hold: no policy memory.high (${RP_HIGH_NOTE:-unreadable})"; return 0; }
  MH_LEARNED_MIB="$(resource_policy_tuned_high "${container}")" || MH_LEARNED_MIB=""
  for v in "${events}" "${refault}" "${pswpin}" "${stall}" "${avail}" "${anon}" "${file}" "${shmem}" "${refanon}"; do
    case "${v}" in ''|*[!0-9]*) echo "memory-high-tuner: ${container} — hold: a counter is unreadable"; return 0 ;; esac
  done
  # The previous sample: deltas only within the SAME container (a recycle resets its counters).
  sample="${state}/memory-high-sample-${container}.txt"
  prev="$(cat "${sample}" 2>/dev/null)"
  read -r v pts pid pev prf psw pst prate pra <<< "${prev}"
  for x in "${pts}" "${pev}" "${prf}" "${psw}" "${pst}" "${prate}"; do
    case "${x}" in ''|*[!0-9]*) v="" ;; esac
  done
  case "${pra}" in ''|*[!0-9]*) pra="" ;; esac # a sample from before W1-T15172 has no anon refault count
  interval=0; [ "${v}" = v1 ] && interval=$((now - pts))
  rate=0; [ "${interval}" -gt 0 ] && [ "${psw}" -le "${pswpin}" ] && rate=$(((pswpin - psw) * 4 / interval))
  own=0; [ "${interval}" -gt 0 ] && [ -n "${pra}" ] && [ "${pra}" -le "${refanon}" ] && own=$(((refanon - pra) * 4 / interval))
  net=$((rate > own ? rate - own : 0))
  printf 'v1 %s %s %s %s %s %s %s %s\n' "${now}" "${id}" "${events}" "${refault}" "${pswpin}" "${stall}" "${net}" "${refanon}" \
    > "${sample}.tmp.$$" 2>/dev/null && mv -f "${sample}.tmp.$$" "${sample}" 2>/dev/null
  if [ "${v}" != v1 ] || [ "${pid}" != "${id}" ] || [ "${interval}" -le 0 ] || [ "${pev}" -gt "${events}" ] || [ "${prf}" -gt "${refault}" ]; then
    echo "memory-high-tuner: ${container} — hold: first sample of ${id:0:12}; deltas next tick (memory.high ${MH_LIVE_MIB} MiB)"
    return 0
  fi
  MH_HIGH_EVENTS=$((events - pev))
  refault_pages=$((refault - prf))
  MH_REFAULT_MIB=$((refault_pages * 4 * 300 / 1024 / interval))
  MH_SWAPIN_RATE="${rate}" MH_PREV_SWAPIN_RATE="${prate}" MH_OWN_SWAPIN_RATE="${own}"
  file=$((file > shmem ? file - shmem : 0))
  MH_ANON_MIB=$((anon / 1048576)) MH_FILE_MIB=$((file / 1048576))
  MH_ALLOCSTALL=$((stall - pst)); [ "${MH_ALLOCSTALL}" -ge 0 ] || MH_ALLOCSTALL=0
  MH_PSI_FULL10="${psi_full:-0}" MH_AVAIL_MIB="${avail}" MH_RESERVE_MIB="${RMD_HOST_RESERVE_MIB}"
  mht_peer_order "${container}" "${id}"
  memory_high_decide
  if [ "${MH_ACTION}" = shrink ]; then
    mht_guard_shrink "${cg}" "${file}" $((refault_pages * 4096))
  fi
  if [ "${MH_ACTION}" = hold ]; then
    echo "memory-high-tuner: ${container} — hold at ${MH_LIVE_MIB} MiB (policy ${MH_POLICY_MIB}): ${MH_REASON}"
    return 0
  fi
  if ! mht_apply "${unit}" "${cg}" $((MH_TARGET_MIB * 1048576)); then
    echo "memory-high-tuner: ${container} — ${MH_ACTION} ${MH_LIVE_MIB} -> ${MH_TARGET_MIB} MiB FAILED (write ${MHT_WRITE_PATH:-refused}; memory.high reads $(cat "${cg}/memory.high" 2>/dev/null)); the next tick re-asks" >&2
    return 0
  fi
  mht_record "$(resource_policy_tuned_file "${container}")" "${container}" "${MH_TARGET_MIB}" "${MH_POLICY_MIB}" "${MH_ACTION}: ${MH_REASON}" || true
  mht_ledger "${state}/ledger.ndjson" "${container}" "${MH_ACTION}" "${MH_LIVE_MIB}" "${MH_TARGET_MIB}" "${MH_POLICY_MIB}" "${MH_TIER}" "${MHT_WRITE_PATH}" "${MH_REASON}" || true
  echo "memory-high-tuner: ${container} — ${MH_ACTION} ${MH_LIVE_MIB} -> ${MH_TARGET_MIB} MiB via ${MHT_WRITE_PATH} (policy ${MH_POLICY_MIB}): ${MH_REASON}"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  memory_high_tune "$@"
fi
