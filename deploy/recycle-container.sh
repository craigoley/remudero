#!/usr/bin/env bash
# Shared selected-registry guards only when sourced; ordinary execution still reaches the full lifecycle below.
selected_registry_refuse() {
  local reason="${1:-reader_unavailable}"
  case "$reason" in ""|*[!a-z_]*) reason=reader_unavailable ;; esac
  if [ "${SELECTED_REGISTRY_CALLER:-}" = recycle-container ] && declare -F recycle_reason >/dev/null; then
    recycle_reason "recycle-container: REFUSING -- selected registry unavailable (${reason})." >&2
    selected_registry_print_remedy >&2
  else
    echo "${SELECTED_REGISTRY_CALLER:-launcher}: REFUSING -- selected registry unavailable (${reason})." >&2
  fi
  return 2
}
selected_registry_print_remedy() {
  [ "${SELECTED_REGISTRY_CALLER:-}" = recycle-container ] || return 0
  local instance="${SELECTED_REGISTRY_NAME:-<instance>}"
  case "${instance}" in ""|*[!a-zA-Z0-9_-]*) instance="<instance>" ;; esac
  echo "  Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy/recycle-container.sh --instance ${instance}, or add --leave-selected-registry with no selection to leave it."
}
selected_registry_packet() (
  cd "${SELECTED_REGISTRY_READER_ROOT}" || exit 2
  export RMD_SELECTED_INSTANCE_REGISTRY="${SELECTED_REGISTRY_INPUT}"
  if [ -n "${SELECTED_REGISTRY_DIGEST}" ]; then export RMD_INSTANCE_REGISTRY_DIGEST="${SELECTED_REGISTRY_DIGEST}"; fi
  node --import tsx --input-type=module -e '
    const {pathToFileURL}=await import("node:url");
    try {
      const m=await import(pathToFileURL(process.argv[1]).href);
      await m.withInstanceRegistryRuntime(()=>process.stdout.write(m.trustedInstanceRegistryLaunchPacket()),
        {envPath:process.env.RMD_SELECTED_INSTANCE_REGISTRY,instanceName:process.argv[2],expectedDigest:process.env.RMD_INSTANCE_REGISTRY_DIGEST});
    } catch(error) {
      const reason=error?.details?.reason;
      process.stdout.write(typeof reason==="string" && /^[a-z_]+$/.test(reason) ? reason : "reader_unavailable");
      process.exitCode=2;
    }
  ' "${SELECTED_REGISTRY_READER_ROOT}/src/lib/instance-registry-selection.ts" "${SELECTED_REGISTRY_NAME}" 2>/dev/null
)
selected_registry_recheck() {
  [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ] || return 0
  local current
  if ! current="$(selected_registry_packet)"; then selected_registry_refuse "$current"; return 2; fi
  if [ "$(printf '%s\n' "$current" | sed -n '1,5p')" != "$(printf '%s\n' "${SELECTED_REGISTRY_PACKET}" | sed -n '1,5p')" ]; then
    selected_registry_refuse revision_changed; return 2
  fi
}
selected_registry_init() {
  SELECTED_REGISTRY_READER_ROOT="$1"
  SELECTED_REGISTRY_NAME="$2"
  SELECTED_REGISTRY_CALLER="$3"
  SELECTED_REGISTRY_ACTIVE=0
  SELECTED_REGISTRY_INPUT="${RMD_SELECTED_INSTANCE_REGISTRY-${RMD_INSTANCE_REGISTRY-}}"
  SELECTED_REGISTRY_DIGEST="${RMD_INSTANCE_REGISTRY_DIGEST-}"
  SELECTED_REGISTRY_PACKET=""
  SELECTED_REGISTRY_TEXT=""
  SELECTED_REGISTRY_HOST_FILE=""
  SELECTED_REGISTRY_CONTAINER_FILE="/home/node/.config/remudero/selected-registry.yaml"
  SELECTED_REGISTRY_LAUNCH_ARGS=()
  if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" = x ] || [ "${RMD_INSTANCE_REGISTRY+x}" = x ]; then
    SELECTED_REGISTRY_ACTIVE=1
    [ -n "${SELECTED_REGISTRY_NAME}" ] || { selected_registry_refuse instance_missing; return 2; }
    if [ "${RMD_INSTANCE_REGISTRY_DIGEST+x}" = x ] && { [ "${#SELECTED_REGISTRY_DIGEST}" -ne 64 ] || [[ "${SELECTED_REGISTRY_DIGEST}" == *[!a-f0-9]* ]]; }; then
      selected_registry_refuse invalid_digest; return 2
    fi
    if ! SELECTED_REGISTRY_PACKET="$(selected_registry_packet)"; then selected_registry_refuse "${SELECTED_REGISTRY_PACKET}"; return 2; fi
    if [ "${#SELECTED_REGISTRY_PACKET}" -gt 400000 ] || [ "$(printf '%s\n' "${SELECTED_REGISTRY_PACKET}" | sed -n '1p')" != rmd-private-registry-v1 ]; then
      selected_registry_refuse unsupported_reader; return 2
    fi
    SELECTED_REGISTRY_HOST_FILE="$(printf '%s\n' "${SELECTED_REGISTRY_PACKET}" | sed -n '2p')"
    SELECTED_REGISTRY_DIGEST="$(printf '%s\n' "${SELECTED_REGISTRY_PACKET}" | sed -n '3p')"
    if [ "${RMD_INSTANCE_REGISTRY_LAUNCH_BINDING+x}" = x ] && [ "${RMD_INSTANCE_REGISTRY_LAUNCH_BINDING}" != "$(printf '%s\n' "${SELECTED_REGISTRY_PACKET}" | sed -n '4p')" ]; then
      selected_registry_refuse revision_changed; return 2
    fi
    if ! SELECTED_REGISTRY_TEXT="$(printf '%s\n' "${SELECTED_REGISTRY_PACKET}" | sed -n '6p' | node -e 'process.stdout.write(Buffer.from(require("node:fs").readFileSync(0,"utf8").trim(),"base64"))')"; then
      selected_registry_refuse packet_unreadable; return 2
    fi
    SELECTED_REGISTRY_LAUNCH_ARGS=(--mount "type=bind,src=${SELECTED_REGISTRY_HOST_FILE},dst=${SELECTED_REGISTRY_CONTAINER_FILE},readonly"
      -e "RMD_SELECTED_INSTANCE_REGISTRY=${SELECTED_REGISTRY_CONTAINER_FILE}" -e "RMD_INSTANCE_REGISTRY_DIGEST=${SELECTED_REGISTRY_DIGEST}"
      -e "RMD_INSTANCE_REGISTRY_FILE_BINDING=$(printf '%s\n' "${SELECTED_REGISTRY_PACKET}" | sed -n '5p')"
      -e "RMD_INSTANCE_NAME=${SELECTED_REGISTRY_NAME}")
    if [ "${RMD_SELECTED_INSTANCE_REGISTRY+x}" != x ]; then
      SELECTED_REGISTRY_LAUNCH_ARGS+=(-e "RMD_INSTANCE_REGISTRY=${SELECTED_REGISTRY_CONTAINER_FILE}")
    elif [ -n "${RMD_INSTANCE_REGISTRY-}" ]; then
      SELECTED_REGISTRY_LAUNCH_ARGS+=(-e "RMD_INSTANCE_REGISTRY=${RMD_INSTANCE_REGISTRY}")
    fi
  fi
}
selected_registry_docker_read() {
  printf '%s\0' "$@" | node --input-type=module -e '
    const {execFile}=await import("node:child_process");
    let input=""; for await (const chunk of process.stdin) input+=chunk;
    const args=input.split("\0").slice(0,-1);
    execFile("docker",args,{timeout:10000,killSignal:"SIGKILL",maxBuffer:65536},(error,out)=>{
      if(error) process.exitCode=2; else process.stdout.write(out);
    });
  ' 2>/dev/null
}
selected_registry_mounts() {
  [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ] || return 0
  if ! node --input-type=module -e '
    import {realpath} from "node:fs/promises"; import {dirname,resolve,isAbsolute,relative} from "node:path";
    const [selected,destination,...args]=process.argv.slice(1), timer=setTimeout(()=>process.exit(2),5000);
    const canonical=async p=>{try{return await realpath(p);}catch(error){
      if(error.code!=="ENOENT"||dirname(p)===p) throw error;
      return resolve(await canonical(dirname(p)),relative(dirname(p),p));
    }};
    try {
      if(args.length>1024) throw Error(); const file=await realpath(selected);
      for(let i=0;i<args.length;i++){
        let source,target;
        if(args[i]==="-v"||args[i]==="--volume"){
          const parts=args[++i]?.split(":"); if(!parts||parts.length<2||parts.length>3) throw Error();
          [source,target]=parts;
        } else if(args[i]==="--mount"){
          const fields=Object.fromEntries(args[++i]?.split(",").map(p=>{const j=p.indexOf("=");return j<0?[p,""]:[p.slice(0,j),p.slice(j+1)];})??[]);
          if(fields.type!=="bind") throw Error(); source=fields.src??fields.source; target=fields.dst??fields.destination??fields.target;
          if(source===selected&&target===destination&&Object.hasOwn(fields,"readonly")) continue;
        } else continue;
        if(!source||!target||!isAbsolute(source)) throw Error();
        const root=await canonical(source), rel=relative(root,file);
        if(rel===""||(!rel.startsWith("../")&&rel!==".."&&!isAbsolute(rel))) throw Error();
      }
    } catch {process.exitCode=2;} finally {clearTimeout(timer);}
  ' "${SELECTED_REGISTRY_HOST_FILE}" "${SELECTED_REGISTRY_CONTAINER_FILE}" "$@" 2>/dev/null; then
    selected_registry_refuse mount_alias_unknown; return 2
  fi
}
selected_registry_planned_mounts() {
  [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ] || return 0
  if [ "${SELECTED_REGISTRY_CALLER}" = recycle-container ]; then
    local -a planned
    planned=("${SELECTED_REGISTRY_BROAD_MOUNT_ARGS[@]}")
    if [ -f "${SCRIPT_DIR:-}/codex-sessions-mount.sh" ]; then
      . "${SCRIPT_DIR}/codex-sessions-mount.sh"
      if codex_sessions_plan "${STATE_DIR}"; then planned+=("${CODEX_SESSIONS_ARGS[@]}"); fi
    fi
    if command -v scratch_plan >/dev/null 2>&1 && scratch_plan "${STATE_DIR}" "${CONTAINER_NAME}"; then
      planned+=("${SCRATCH_ARGS[@]}")
    fi
    selected_registry_mounts "${planned[@]}"
  else
    selected_registry_mounts "${SELECTED_REGISTRY_BROAD_MOUNT_ARGS[@]}"
  fi
}
selected_registry_image() {
  [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ] || return 0
  local endpoint probe image="$1"
  selected_registry_recheck || return 2
  selected_registry_planned_mounts || return 2
  if [ "${DOCKER_HOST+x}" = x ]; then
    endpoint="${DOCKER_HOST}"
  elif ! endpoint="$(selected_registry_docker_read context inspect --format '{{.Endpoints.docker.Host}}')"; then
    selected_registry_refuse namespace_unknown; return 2
  fi
  case "$endpoint" in unix:///*) : ;; *) selected_registry_refuse namespace_unknown; return 2 ;; esac
  if ! probe="$(selected_registry_docker_read run --rm --network none --pull never --user 1000:1000 \
    "${SELECTED_REGISTRY_LAUNCH_ARGS[@]}" --entrypoint node -w /app "$image" --import tsx --input-type=module -e '
      try {
        const m=await import("./src/lib/instance-registry-selection.ts");
        if(m.INSTANCE_REGISTRY_FILE_BINDING_VERSION!==1) throw Error();
        await m.withInstanceRegistryRuntime(async()=>{
          const packet=m.trustedInstanceRegistryLaunchPacket(); await m.assertInstanceRegistryRuntimeCurrent();
          process.stdout.write("selected-registry-capability-v2\n"+packet.split("\n")[4]);
        });
      } catch { process.exitCode=2; }
    ')"; then
    selected_registry_refuse image_reader_unknown; return 2
  fi
  [ "$probe" = "$(printf 'selected-registry-capability-v2\n%s' "$(printf '%s\n' "${SELECTED_REGISTRY_PACKET}" | sed -n '5p')")" ] || {
    selected_registry_refuse image_reader_unknown; return 2;
  }
  selected_registry_recheck
}
selected_registry_diagnostic_filter() {
  node --input-type=module -e '
    const caller=process.argv[1], completion=process.argv[2]; let pending="", count=0, completed=false;
    const reasons=new Set(["missing","not_regular","oversized","revision_changed","lstat_failed","open_failed","stat_failed",
      "read_failed","close_failed","cancelled","timeout","invalid_encoding","malformed","digest_mismatch","file_identity_unqualified",
      "invalid_path","invalid_bounds","invalid_digest","invalid_file_binding","unsupported_contract","unsupported_capability","unsupported_field",
      "instance_missing","invalid_instance","target_missing_or_mismatched","unsupported_mount_path","reader_unavailable",
      "unsupported_reader","packet_unreadable","namespace_unknown","image_reader_unknown","mount_alias_unknown"]);
    const emit=line=>{ if(count++<64) process.stdout.write(caller+": "+line+"\n"); };
    const line=text=>{
      const reason=/REFUSING -- selected registry unavailable \(([a-z_]+)\)[.]$/.exec(text)?.[1];
      const remedy=/^\s*Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy\/recycle-container\.sh --instance ([a-zA-Z0-9_-]+|<instance>), or add --leave-selected-registry with no selection to leave it\.$/.exec(text);
      if(remedy && caller==="recycle-container"){
        if(count++<64) process.stdout.write("Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy/recycle-container.sh --instance "+remedy[1]+", or add --leave-selected-registry with no selection to leave it.\n");
      }
      else if(reason && reasons.has(reason)) emit("REFUSING -- selected registry unavailable ("+reason+").");
      else if(text.includes("REFUSING")||text.includes("FAILED")) emit("selected lifecycle reported refusal/failure (private details withheld).");
      else if(text.includes("--dry-run")) emit("selected lifecycle dry-run; image capability and live effects NOT RUN.");
      else if(text.trim()) emit("selected lifecycle diagnostic (private details withheld).");
    };
    for await(const chunk of process.stdin){pending+=chunk.toString("utf8");let end;
      while((end=pending.indexOf("\n"))>=0){const text=pending.slice(0,end);pending=pending.slice(end+1);
        if(text===completion){completed=true;break;} line(text);}
      if(completed) break;
      if(pending.length>8192){pending="";emit("selected lifecycle oversized diagnostic withheld.");}
    }
    if(!completed){if(pending) line(pending);process.exitCode=2;}
  ' "${SELECTED_REGISTRY_CALLER}" "${SELECTED_REGISTRY_DIAGNOSTIC_COMPLETION}" 2>/dev/null
}
selected_registry_cleanup_diagnostics() {
  local status="${1:-$?}" failed=0
  [ "${SELECTED_REGISTRY_ACTIVE:-0}" = 1 ] || return 0
  [ "${BASH_SUBSHELL}" = "${SELECTED_REGISTRY_DIAGNOSTIC_OWNER}" ] || return 0
  if [ "${SELECTED_REGISTRY_CALLER}" = recycle-container ] && declare -F recycle_exit_receipts >/dev/null; then
    if [ "${SELECTED_REGISTRY_DIAGNOSTIC_REDIRECTED:-0}" = 1 ]; then recycle_exit_receipts "$status";
    else recycle_exit_receipts "$status" >/dev/null 2>&1; fi
  fi
  if [ -n "${SELECTED_REGISTRY_DIAGNOSTIC_PID:-}" ]; then
    if [ "${SELECTED_REGISTRY_DIAGNOSTIC_REDIRECTED:-0}" = 1 ]; then
      selected_registry_finish_diagnostics "$status"
    else
      # Only our unreaped filter can exist here; no lifecycle operation has begun.
      kill "${SELECTED_REGISTRY_DIAGNOSTIC_PID}" 2>/dev/null || true
      wait "${SELECTED_REGISTRY_DIAGNOSTIC_PID}" 2>/dev/null || true
      SELECTED_REGISTRY_DIAGNOSTIC_PID=""
    fi
  fi
  if [ "${SELECTED_REGISTRY_DIAGNOSTIC_SAVED_FDS:-0}" = 1 ]; then
    exec 3>&- 4>&-
    SELECTED_REGISTRY_DIAGNOSTIC_SAVED_FDS=0
  fi
  if [ -n "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO:-}" ] && [ -p "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO}" ] &&
     [ ! -L "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO}" ]; then
    rm -f "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO}" 2>/dev/null || failed=1
  fi
  if [ -n "${SELECTED_REGISTRY_DIAGNOSTIC_DIR:-}" ]; then
    # This also owns an allocation returned by mktemp before that command fails.
    if rmdir "${SELECTED_REGISTRY_DIAGNOSTIC_DIR}" 2>/dev/null; then
      SELECTED_REGISTRY_DIAGNOSTIC_DIR=""
      SELECTED_REGISTRY_DIAGNOSTIC_FIFO=""
    else failed=1; fi
  fi
  if [ "$failed" = 1 ]; then
    echo "${SELECTED_REGISTRY_CALLER}: selected lifecycle diagnostic cleanup incomplete; outcome unknown." >&2
    [ "$status" -ne 0 ] || exit 2
  fi
}
selected_registry_diagnostics() {
  [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ] || return 0
  SELECTED_REGISTRY_DIAGNOSTIC_OWNER="${BASH_SUBSHELL}"
  SELECTED_REGISTRY_DIAGNOSTIC_DIR=""
  SELECTED_REGISTRY_DIAGNOSTIC_FIFO=""
  SELECTED_REGISTRY_DIAGNOSTIC_PID=""
  SELECTED_REGISTRY_DIAGNOSTIC_SAVED_FDS=0
  SELECTED_REGISTRY_DIAGNOSTIC_REDIRECTED=0
  trap selected_registry_cleanup_diagnostics EXIT
  exec 3>&1 4>&2
  SELECTED_REGISTRY_DIAGNOSTIC_SAVED_FDS=1
  if ! SELECTED_REGISTRY_DIAGNOSTIC_COMPLETION="$(node -e 'process.stdout.write(require("node:crypto").randomUUID())')" 2>/dev/null; then
    echo "${SELECTED_REGISTRY_CALLER}: selected lifecycle diagnostics unavailable; no operation started." >&4
    selected_registry_cleanup_diagnostics 2
    return 2
  fi
  # Only the public streams are projected. Captured protocol bytes and explicit file redirects remain unchanged.
  if ! SELECTED_REGISTRY_DIAGNOSTIC_DIR="$(umask 077; mktemp -d "${TMPDIR:-/tmp}/rmd-selected-diagnostics.XXXXXX")" 2>/dev/null; then
    echo "${SELECTED_REGISTRY_CALLER}: selected lifecycle diagnostics unavailable; no operation started." >&4
    selected_registry_cleanup_diagnostics 2
    return 2
  fi
  SELECTED_REGISTRY_DIAGNOSTIC_FIFO="${SELECTED_REGISTRY_DIAGNOSTIC_DIR}/stream"
  if ! (umask 077; mkfifo "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO}") 2>/dev/null; then
    echo "${SELECTED_REGISTRY_CALLER}: selected lifecycle diagnostics unavailable; no operation started." >&4
    selected_registry_cleanup_diagnostics 2
    return 2
  fi
  selected_registry_diagnostic_filter < "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO}" >&4 &
  SELECTED_REGISTRY_DIAGNOSTIC_PID=$!
  if ! { exec > "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO}"; } 2>/dev/null; then
    echo "${SELECTED_REGISTRY_CALLER}: selected lifecycle diagnostics unavailable; no operation started." >&4
    selected_registry_cleanup_diagnostics 2
    return 2
  fi
  SELECTED_REGISTRY_DIAGNOSTIC_REDIRECTED=1
  exec 2>&1
}
selected_registry_finish_diagnostics() {
  local status="$1" failed=0
  [ -n "${SELECTED_REGISTRY_DIAGNOSTIC_PID:-}" ] || return 0
  [ "${BASH_SUBSHELL}" = "${SELECTED_REGISTRY_DIAGNOSTIC_OWNER}" ] || return 0
  [ "${SELECTED_REGISTRY_DIAGNOSTIC_REDIRECTED:-0}" = 1 ] || return 0
  # Complete the owned stream explicitly; inherited writer descriptors are not an EOF protocol.
  printf '\n%s\n' "${SELECTED_REGISTRY_DIAGNOSTIC_COMPLETION}" || failed=1
  exec 1>&3 2>&4
  exec 3>&- 4>&-
  SELECTED_REGISTRY_DIAGNOSTIC_SAVED_FDS=0
  SELECTED_REGISTRY_DIAGNOSTIC_REDIRECTED=0
  wait "${SELECTED_REGISTRY_DIAGNOSTIC_PID}" 2>/dev/null || failed=1
  SELECTED_REGISTRY_DIAGNOSTIC_PID=""
  if [ -p "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO}" ]; then
    rm -f "${SELECTED_REGISTRY_DIAGNOSTIC_FIFO}" 2>/dev/null || failed=1
    if rmdir "${SELECTED_REGISTRY_DIAGNOSTIC_DIR}" 2>/dev/null; then
      SELECTED_REGISTRY_DIAGNOSTIC_DIR=""
      SELECTED_REGISTRY_DIAGNOSTIC_FIFO=""
    else failed=1; fi
  else
    failed=1
  fi
  if [ "$failed" = 1 ]; then
    echo "${SELECTED_REGISTRY_CALLER}: selected lifecycle diagnostics unavailable; outcome unknown." >&2
    [ "$status" -ne 0 ] || exit 2
  fi
  printf '%s: selected lifecycle command exited %s; no release or activation permission is implied.\n' "${SELECTED_REGISTRY_CALLER}" "$status"
}
if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

# recycle-container — replace the running remudero-daemon container with a freshly pulled image.
#
# WHY THIS EXISTS. Until now the recycle was seven steps that lived only in chat, and skipping any
# ONE of them took the fleet down TWICE in one day:
#   - A recycle that did not clear `state/drain.lock` left it holding a dead container's pid/host.
#     Every boot of the replacement printed "a drain/daemon is already running", exited 1 (not the
#     freshness code, 75), and spent docker's `--restart=on-failure:5` budget to `count=5 exited`.
#     A human had to read the lock, confirm the container was gone, and delete it by hand.
#   - A SECOND recycle, run without pausing first, found three workers mid-run. Killing them would
#     have lost the work and stranded their `state/inflight/*.lock` files.
#   - A `docker pull` failed with "authentication required" and the recycle SILENTLY relaunched the
#     cached image under the same tag — the operator believed he had the new build and did not.
#
# So THE REFUSALS BELOW ARE THE DELIVERABLE, not the happy path. Four of them, each closing one of
# the failures above:
#   1. NO CREDENTIAL AT ALL -> REFUSE BEFORE TOUCHING ANYTHING. A captured GH_TOKEN exists only in
#      the running container's environment (`-e GH_TOKEN=...`, never written to disk — see
#      deploy/entrypoint.sh) and is unrecoverable afterwards without an operator, so this is the
#      FIRST check in the file, ahead of even the pull. IT IS SATISFIED BY APP AUTH INSTEAD: two
#      ids carried across plus a private-key FILE on this host outlive the container entirely, so
#      when those are present there is nothing to lose and no token is asked for.
#   2. WORKERS STILL RUNNING PAST A BOUNDED WAIT -> REFUSE, AND REMOVE THE PAUSE ON THE WAY OUT. A
#      refusal that leaves the fleet paused forever is a second outage on top of the first.
#   3. `docker pull` NON-ZERO -> REFUSE. NEVER FALL THROUGH TO A START. This is the exact 2026-08-18
#      incident: a failed pull must never be followed by `docker run` on whatever is already cached.
#   4. THE STARTED CONTAINER'S IMAGE ID DOES NOT MATCH THE DIGEST JUST PULLED -> report it as a
#      FAILED RECYCLE, not a successful one. A container that started is not proof it started on the
#      image this run just obtained.
#
# THE ORDER IS LOAD-BEARING, and each constraint has a different reason (see the numbered sections
# below): the token must be captured before `docker rm` because it cannot be recovered after; the
# pause must go on before the wait, or the wait watches a fleet still admitting work; and it must
# come OFF before the start, because the new container reads the SAME bind mount and would
# otherwise come up paused — the marker is a file in shared state, not process state.
#
# NEVER RUN THIS FROM INSIDE THE IMAGE. `deploy/Dockerfile` COPYs the whole repo into `/app`, so
# this file lands inside the container like every other tracked path — that copy is incidental and
# must never be the invocation path. A recycle executed inside the container it removes cannot
# outlive `docker rm`; this file is not baked to a `PATH` location (unlike `deploy/entrypoint.sh`,
# the one script that IS), and section 1 below refuses outright if it ever finds itself running
# inside one.
#
# THE LOCK IS PRINTED, NEVER DECIDED (section 2). Every lock under `state/` that would block a boot
# is displayed in full — holder pid, host, startedAt — and this script does not delete it. That is
# not a temporary gap waiting on more code: `isHolderStale`'s container branch (src/lib/fs-race-safe.ts,
# W1-T978) answers "was this an earlier container of THIS cell" only from INSIDE a container
# (`defaultInContainer` reads `/.dockerenv`, which is absent on the host by construction) — so a
# host-side script can never safely make THAT judgement, on this sha or any future one. `drain.lock`
# still defers to it exactly as before: printed, never judged, left for a human or the daemon's own
# next boot.
#
# `state/inflight/*.lock` IS DIFFERENT (W1-T2556), because a recycle IS the thing that produces the
# next boot: waiting out this script's own bound and refusing on a lock whose container is provably
# gone strands the fleet on the far side of the only remedy that could clear it. So the wait below
# (section 5) makes ONE narrow, positive exception — never a staleness judgement, a fact `docker
# inspect` states outright — and reclaims (moves aside, never deletes) an inflight lock whose `host`
# is BOTH container-id-shaped and reported by docker as absent or not running. W1-T6597 adds one
# more, only under a STALLED verdict: a lock held by the drain.lock holder pid itself, PROVEN frozen
# by the ledger. Every other lock, under any name, is still only ever read and reported.
#
# PLAIN BASH AND DOCKER, deliberately — the same discipline as deploy/verify-image.sh and
# deploy/host-update.sh, this script's siblings. It runs on a host that may have no node, no rmd and
# no checkout, and it must keep working when the thing it is inspecting is broken. An `rmd` verb
# cannot fill this role: every verb runs `checkCliFreshness` (src/lib/self-sync.ts), which
# fast-forwards THIS checkout before doing its own work — the very checkout the daemon bind-mounts
# and the recycle is about to replace.
#
# WHAT THIS SCRIPT DELIBERATELY DOES NOT DO. It does not reclaim disk (`deploy/host-update.sh` owns
# that, unchanged, run separately when disk is tight) and it does not run the full toolchain probe
# (`deploy/verify-image.sh` owns that; run it after a successful recycle for the deeper check). This
# file's only job is replacing the one named container safely, with the four refusals above.
#
# USAGE
#   ./deploy/recycle-container.sh                  # recycle onto :latest
#   ./deploy/recycle-container.sh --tag <sha>       # a specific tag instead of :latest
#   ./deploy/recycle-container.sh --instance site   # derive target container/state/repo from a registry
#   REGISTRY=... IMAGE=... ./deploy/recycle-container.sh     # retarget without editing this file
#   RMD_STATE_DIR=/path ./deploy/recycle-container.sh        # if the bind mount is not ~/rmd-state
#   RMD_RECYCLE_WAIT_S=300 ./deploy/recycle-container.sh      # widen the bounded wait for workers
#   ./deploy/recycle-container.sh --first-boot                # RMD_STATE_DIR is a genuinely fresh
#                                                               # host with no checkout yet (W1-T2555)
#   RMD_GIT_AUTHOR_NAME=... RMD_GIT_AUTHOR_EMAIL=... ./deploy/recycle-container.sh --instance site \
#     --commission-git-author   # W1-T6160: replace that target's Git author explicitly, then verify it
#
#   OVER SSH, RUN IT DETACHED (W1-T5281) — the wait can last up to RMD_RECYCLE_WAIT_S, longer than a
#   session reliably survives, and a dropped session HUPs the script mid-recycle:
#     setsid nohup ./deploy/recycle-container.sh --instance core > ~/recycle-$(date -u +%Y%m%dT%H%MZ).log 2>&1 < /dev/null &
#   A signal before the old container is stopped removes this run's own PAUSE and exits non-zero; one
#   after `docker stop` leaves PAUSE engaged, because no replacement is running yet.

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

# ── BASH 3.2 PORTABILITY (W1-T3595) ─────────────────────────────────────────────────────────────
# The macOS worker host's `/bin/bash` is 3.2 (Apple has shipped nothing newer since the GPLv3
# relicense), which rejects `readarray`/`mapfile` outright ("command not found") and rejects
# `declare -A` outright ("invalid option") — both are Bash-4-only. A shebang change is not a fix:
# this file already uses `#!/usr/bin/env bash`, and that resolves to the same Bash 3.2 on that
# host. So every line array this script built with `readarray -t NAME < <(cmd)` below is now filled
# by an equivalent `while IFS= read -r line || [ -n "${line}" ]; do NAME+=("${line}"); done <
# <(cmd)` loop instead — the trailing `|| [ -n "${line}" ]` keeps a final, unterminated line (one
# with no trailing newline) exactly as `readarray -t` would have kept it. And the two name/value
# maps this script used to hold in `declare -A` (CAPTURED, CAPTURED_SOURCE) are emulated below with
# per-key indirect variables instead — see `CAPTURED_set`/`CAPTURED_get` where CAPTURED used to be
# declared. Both replacements use only ordinary indexed arrays, `printf -v` (Bash 3.1+) and `${!var}`
# indirection (Bash 2+), all portable to Bash 3.2, and neither changes an empty-value or
# duplicate-key outcome: a value that was empty before is still stored (and read back) as empty, and
# setting the same key twice still overwrites rather than appending, exactly like an associative
# array would.

# ── THE DECLARED RUNTIME VARIABLE NAMES — ONE LIST, READ HERE AND BY host-update.sh (W1-T1069) ──
# `deploy/runtime-env-vars.sh` is the single source of truth for which environment variable NAMES
# the daemon container carries at runtime; see that file's header for the full rationale. Sourced,
# not retyped: before it existed, this script's `docker run` and host-update.sh's
# `--print-daemon-run` each named the runtime variables by hand and drifted apart — a recycle would
# have silently dropped four of the six the day GH_APP_* was added. The inline fallback array below
# fires ONLY when this script has been copied away from its sibling (a test fixture does this on
# purpose, to drive a single script in isolation); test/recycle-container.test.ts asserts this
# fallback, host-update.sh's own fallback, and deploy/runtime-env-vars.sh's real array never
# disagree, so the fallback cannot silently go stale either.
RMD_DAEMON_RUNTIME_ENV_VARS=(GH_TOKEN RMD_RESTART_THROTTLE_S RMD_FRESHNESS_RESTART_MAX GH_APP_ID GH_APP_INSTALLATION_ID GH_APP_PRIVATE_KEY_PATH RMD_GIT_AUTHOR_NAME RMD_GIT_AUTHOR_EMAIL NODE_OPTIONS RMD_OPENWEIGHT_API_KEY RMD_CASH_EASTUS_API_KEY RMD_FOUNDRY_CLAUDE_ENDPOINT RMD_FOUNDRY_CLAUDE_API_KEY RMD_INSTANCE_REGISTRY RMD_INSTANCE_REGISTRY_DIGEST RMD_INSTANCE_REGISTRY_FILE_BINDING RMD_SPAWN_HELPER)
RMD_DERIVED_RUNTIME_ENV_VARS=(RMD_READ_MODEL_DB_DIR RMD_WORKER_HOME_DIR RMD_TEST_SLOT_DIR)
RUNTIME_ENV_VARS_FILE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)/runtime-env-vars.sh" || true
if [ -n "${RUNTIME_ENV_VARS_FILE:-}" ] && [ -f "${RUNTIME_ENV_VARS_FILE}" ]; then
  # shellcheck source=./runtime-env-vars.sh
  source "${RUNTIME_ENV_VARS_FILE}"
fi
# The isolated-script fixtures intentionally have no sibling runtime-env-vars.sh. Keep
# their host-only key path deterministic without making it a container runtime name.
: "${RMD_OPENWEIGHT_API_KEY_PATH:=${HOME:-/root}/.local/share/remudero/secrets/openweight-api-key}"
: "${RMD_CASH_EASTUS_API_KEY_PATH:=${HOME:-/root}/.local/share/remudero/secrets/cash-eastus-api-key}"

REGISTRY="${REGISTRY:-synthwatcholey0620}"
IMAGE="${IMAGE:-remudero}"
TAG="${TAG:-latest}"
CONTAINER_NAME="${RMD_DAEMON_CONTAINER:-remudero-daemon}"
# W1-T16747: Serve publishes no port and is reached by container name over its own Docker network
# (deploy/serve-container.sh reads the same two names). The replacement joins that network after it
# starts and carries Serve's address, so the daemon's own service client stops posting to localhost.
SERVE_DOCKER_NETWORK="${RMD_SERVE_DOCKER_NETWORK:-rmd-net}"
SERVE_API_URL="http://${RMD_SERVE_CONTAINER:-remudero-serve}:4317"
INSTANCE_NAME=""
INSTANCE_FLAG_COUNT=0
for ((i = 1; i <= $#; i++)); do
  if [ "${!i}" = "--instance" ]; then
    INSTANCE_FLAG_COUNT=$((INSTANCE_FLAG_COUNT + 1))
    j=$((i + 1))
    [ -n "${INSTANCE_NAME}" ] || INSTANCE_NAME="${!j:-}"
  elif [ "${!i}" = "--container" ]; then
    j=$((i + 1))
    CONTAINER_NAME="${!j:-$CONTAINER_NAME}"
  fi
done

# W1-T9515: process facts match gatherActorEvidence; session ids remain claims.
recycle_json_escape() {
  local value="$1" code char escaped
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  for ((code=1; code<32; code++)); do
    printf -v escaped '\\u%04x' "$code"
    printf -v char '\\%03o' "$code"
    printf -v char '%b' "$char"
    value=${value//"$char"/$escaped}
  done
  printf '%s' "$value"
}
recycle_json_string() { printf '"%s"' "$(recycle_json_escape "$1")"; }
recycle_actor_evidence() {
  local markers="" name session client pty=false input="$RECYCLE_STDIN_TTY" output="$RECYCLE_STDOUT_TTY" container="" cgroup="" kind=human class
  local parents="" parent="$PPID" depth comm stat rest next
  [ "$input" = false ] && [ -z "${SSH_TTY:-}" ] || pty=true
  while IFS= read -r name; do
    case "$name" in
      CLAUDECODE|REMUDERO_RUN_ID|REMUDERO_WORKER_SCOPE|AI_AGENT|CLAUDE_CODE_*)
        [ -z "${!name:-}" ] || markers="${markers:+${markers},}$(recycle_json_string "$name")" ;;
    esac
  done < <(compgen -e | LC_ALL=C sort)
  if [ -r /proc/self/cgroup ]; then cgroup="$(cat /proc/self/cgroup)"; fi
  container="$(printf '%s' "$cgroup" | grep -aoE '[0-9a-f]{64}' | head -n 1 | cut -c1-12 || true)"
  if [ -z "$container" ] && { [ -f /.dockerenv ] || printf '%s' "$cgroup" | grep -qE 'docker|kubepods|containerd'; }; then
    container="$(hostname)"
  fi
  session="${CLAUDE_CODE_SESSION_ID:-${REMUDERO_RUN_ID:-}}"
  client="$(printf '%s' "${SSH_CONNECTION:-${SSH_CLIENT:-}}" | awk '{print $1; exit}')"
  if [ -n "$markers" ]; then class="agent session"
  elif [ -n "$client" ] && [ "$pty" = false ]; then class="remote non-interactive"
  elif [ -n "$container" ]; then class="agent session"
  elif [ "$pty" = true ]; then class="human at a terminal"
  else class="host automation"; fi
  [ -z "$markers" ] && [ -z "$container" ] || kind=agent
  for ((depth=0; depth<8 && parent>1; depth++)); do
    [ -r "/proc/$parent/stat" ] || break
    stat="$(cat "/proc/$parent/stat" 2>/dev/null)" || break
    case "$stat" in *'('*')'*) : ;; *) break ;; esac
    comm="${stat#*(}"; comm="${comm%)*}"
    parents="${parents:+${parents},}$(recycle_json_string "$comm")"
    rest="${stat##*) }"; rest="${rest#* }"; next="${rest%% *}"
    case "$next" in ''|*[!0-9]*) break ;; esac
    parent="$next"
  done
  printf '{"kind":"%s","os_user":%s,"host":%s,"agent_markers":[%s],"tty":{"stdin":%s,"stdout":%s},"parents":[%s],"caller_class":%s' \
    "$kind" "$(recycle_json_string "$(id -un)")" "$(recycle_json_string "$(hostname)")" "$markers" "$input" "$output" "$parents" "$(recycle_json_string "$class")"
  [ -z "$container" ] || printf ',"container_id":%s' "$(recycle_json_string "$container")"
  [ -z "$session" ] || printf ',"session":%s' "$(recycle_json_string "$session")"
  [ -z "$client" ] || printf ',"ssh":{"client_address":%s,"pty":%s}' "$(recycle_json_string "$client")" "$pty"
  session="$(printf '%s' "${REMUDERO_SESSION_ID:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  [ -z "$session" ] || printf ',"claimed_session_id":%s' "$(recycle_json_string "$session")"
  printf '}'
}
RECYCLE_CALLER="${RMD_RECYCLE_CALLER:-unattributed}"
RECYCLE_STDIN_TTY=false
RECYCLE_STDOUT_TTY=false
[ ! -t 0 ] || RECYCLE_STDIN_TTY=true
[ ! -t 1 ] || RECYCLE_STDOUT_TTY=true
RECYCLE_ACTOR_EVIDENCE="$(recycle_actor_evidence)"
RECYCLE_WRITER_START="$(LC_ALL=C TZ=UTC ps -o lstart= -p $$ 2>/dev/null | tr -s ' \t' '  ' | sed 's/^ *//; s/ *$//' | tr -d '"\\' || true)"
RECYCLE_INVOCATION_RECORDED=0
RECYCLE_LEDGER_FILE=""
record_recycle_invocation() {
  [ "$RECYCLE_INVOCATION_RECORDED" = 0 ] || return 0
  local ledger="${RMD_STATE_DIR:-${HOME:-/root}/rmd-state}/state/ledger.ndjson"
  # Do not manufacture a checkout marker before the state-directory safety check.
  [ -d "$(dirname "$ledger")" ] || [ -n "${1:-}" ] || return 0
  mkdir -p "$(dirname "$ledger")" || { echo "recycle-container: cannot record invocation in $ledger" >&2; return 0; }
  if printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.invoked","lane":"deploy","caller":%s,"actor_evidence":%s,"pid":%s,"writer_start":%s,"container":%s,"instance":%s,"verdict":%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "$(recycle_json_string "$RECYCLE_CALLER")" "$RECYCLE_ACTOR_EVIDENCE" "$$" \
    "$(recycle_json_string "$RECYCLE_WRITER_START")" "$(recycle_json_string "$CONTAINER_NAME")" \
    "$(recycle_json_string "$INSTANCE_NAME")" "$(recycle_json_string "${RMD_RECYCLE_VERDICT:-}")" >> "$ledger"; then
    RECYCLE_INVOCATION_RECORDED=1
    RECYCLE_LEDGER_FILE="$ledger"
  else
    echo "recycle-container: could not record invocation in $ledger" >&2
  fi
}

# W1-T11322: preserve the exit decision before cleanup prints its own diagnostics.
RECYCLE_ENDED_RECORDED=0
RECYCLE_OUTCOME=aborted
RECYCLE_FINAL_REASON=""
RECYCLE_BLOCKERS_JSON=""
RECYCLE_WAITED_S=0
RECYCLE_IN_FLIGHT_JSON=""
RECYCLE_HOST_LOCK_WAIT_JSON=""
RECYCLE_IMAGE_HOLD_ID=""
recycle_reason() {
  RECYCLE_FINAL_REASON="$1"
  case "$1" in
    'recycle-container: REFUSING'*|'  REFUSING'*|'recycle-container: unknown argument '*) RECYCLE_OUTCOME=refused ;;
    'recycle-container: ABORTED '*|'recycle-container: FAILED '*) RECYCLE_OUTCOME=aborted ;;
    'recycle-container: OK '*) RECYCLE_OUTCOME=replaced ;;
  esac
  echo "$@"
}
record_recycle_ended() {
  local status="$1" ledger wait_s wait_source reason blockers="" smoke_at smoke_s
  [ "$RECYCLE_INVOCATION_RECORDED" = 1 ] && [ "$RECYCLE_ENDED_RECORDED" = 0 ] || return 0
  RECYCLE_ENDED_RECORDED=1
  ledger="${LEDGER_FILE:-$RECYCLE_LEDGER_FILE}"
  wait_s="${WAIT_SECONDS:-${RMD_RECYCLE_WAIT_S:-3000}}"
  wait_source="${WAIT_SOURCE:-no-history fallback (nothing supplied RMD_RECYCLE_WAIT_S)}"
  if [ -z "${WAIT_SOURCE:-}" ] && [ -n "${RMD_RECYCLE_WAIT_S:-}" ]; then
    wait_source="caller-supplied RMD_RECYCLE_WAIT_S"
  fi
  # Keep malformed caller input from making the best-effort receipt invalid JSON.
  case "$wait_s" in
    ''|*[!0-9]*) wait_s=null ;;
    *) wait_s="${wait_s#"${wait_s%%[!0]*}"}"; wait_s="${wait_s:-0}" ;;
  esac
  reason="${RECYCLE_FINAL_REASON:-recycle-container: exited with status $status}"
  # W1-T12243: whether the host recycle lock was released for the wait, and why not.
  blockers="${RECYCLE_HOST_LOCK_WAIT_JSON:+,${RECYCLE_HOST_LOCK_WAIT_JSON}}"
  # A post-start action can fail after the OK line; only a zero exit is replaced.
  if [ "$status" -ne 0 ] && [ "$RECYCLE_OUTCOME" = replaced ]; then
    RECYCLE_OUTCOME=aborted
    reason="recycle-container: exited with status $status after starting the replacement"
  fi
  # W1-T18505: what the wait's last poll still counted, so a recycle ended by a signal names it as well.
  [ "$RECYCLE_OUTCOME" = replaced ] || blockers="${blockers}${RECYCLE_IN_FLIGHT_JSON:+,${RECYCLE_IN_FLIGHT_JSON}}"
  if [ "$RECYCLE_OUTCOME" = refused ] && [ -n "$RECYCLE_BLOCKERS_JSON" ]; then
    blockers="${blockers},\"blockers\":$RECYCLE_BLOCKERS_JSON"
  fi
  # W1-T12242: where the last smoke ran (before_pause, after_wait) and its seconds; null if none ran.
  smoke_at=null smoke_s=null
  case "${SMOKE_AT:-}" in before_pause|after_wait) smoke_at="\"${SMOKE_AT}\"" ;; esac
  case "${SMOKE_S:-}" in ''|*[!0-9]*) ;; *) smoke_s="${SMOKE_S}" ;; esac
  printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.ended","lane":"deploy","outcome":"%s","rc":%s,"reason":%s,"wait_s":%s,"wait_source":%s,"waited_s":%s,"phase":%s,"smoke_at":%s,"smoke_s":%s%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "$RECYCLE_OUTCOME" "$status" \
    "$(recycle_json_string "$reason")" "$wait_s" "$(recycle_json_string "$wait_source")" "$RECYCLE_WAITED_S" \
    "$(recycle_json_string "$RECYCLE_PHASE")" "$smoke_at" "$smoke_s" "$blockers" \
    >> "$ledger" 2>/dev/null || true
}
recycle_exit_receipts() {
  local status="$1"
  record_recycle_invocation exit
  record_recycle_ended "$status"
  commission_on_exit
}
# W1-T12244: one recycle.phase row as each phase ends. A failed write never stops the recycle.
RECYCLE_PHASE=preflight
RECYCLE_PHASE_AT_S=0
record_recycle_phase() {
  local ledger="${LEDGER_FILE:-$RECYCLE_LEDGER_FILE}"
  [ -n "$ledger" ] || return 0
  printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.phase","lane":"deploy","container":%s,"phase":"%s","seconds":%s%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "$(recycle_json_string "$CONTAINER_NAME")" "$1" "$2" "${3:+,$3}" \
    >> "$ledger" 2>/dev/null || true
}
# Ends the phase in progress with its row ($2: more JSON fields for that row) and starts phase $1.
recycle_phase() {
  [ "$RECYCLE_PHASE" = preflight ] || record_recycle_phase "$RECYCLE_PHASE" "$((SECONDS - RECYCLE_PHASE_AT_S))" "${2:-}"
  RECYCLE_PHASE="$1"
  RECYCLE_PHASE_AT_S="$SECONDS"
}

# ── W1-T6160: EXPLICIT GIT AUTHOR COMMISSIONING — ONE NAMED TARGET, VERIFIED, WITH A RECEIPT ──────
# An ordinary recycle keeps a non-empty outgoing RMD_GIT_AUTHOR_* over a shell export (W1-T3454), so
# only this explicit mode may replace it: the pair comes from THIS shell (never argv), is preflighted
# before any lifecycle step, rides the graceful replacement, and is verified as the effective author.
# Every exit prints one receipt (target, operation, outcome, phase) — never an author value.
COMMISSION_GIT_AUTHOR=0
for arg in "$@"; do
  case "${arg}" in --commission-git-author) COMMISSION_GIT_AUTHOR=1 ;; esac
done
COMMISSION_PHASE="preflight"
COMMISSION_TARGET=""
COMMISSION_CONTAINER=""
COMMISSION_RECOVERY=""
COMMISSION_RECEIPT_DONE=0
COMMISSION_PROBE_FILE=""
commission_receipt() {
  local outcome="$1" stream=2 ledger_dir
  [ "${COMMISSION_GIT_AUTHOR}" = "1" ] && [ "${COMMISSION_RECEIPT_DONE}" = "0" ] || return 0
  COMMISSION_RECEIPT_DONE=1
  [ "${outcome}" = "verified" ] && stream=1
  printf 'recycle-container: GIT AUTHOR COMMISSION RECEIPT target=%s container=%s operation=commission-git-author outcome=%s phase=%s\n' \
    "${COMMISSION_TARGET:-<unresolved>}" "${COMMISSION_CONTAINER:-<unresolved>}" "${outcome}" "${COMMISSION_PHASE}" >&"${stream}"
  [ -z "${COMMISSION_RECOVERY}" ] || printf '  recovery: %s\n' "${COMMISSION_RECOVERY}" >&"${stream}"
  ledger_dir="$(dirname "${LEDGER_FILE:-/nonexistent/x}")"
  if [ -n "${LEDGER_FILE:-}" ] && [ -d "${ledger_dir}" ]; then
    printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.git_author_commission","lane":"deploy","instance":"%s","container":"%s","outcome":"%s","phase":"%s"}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "${COMMISSION_TARGET}" "${COMMISSION_CONTAINER}" "${outcome}" "${COMMISSION_PHASE}" >> "${LEDGER_FILE}" 2>/dev/null || true
  fi
}
commission_on_exit() {
  [ "${COMMISSION_GIT_AUTHOR}" = "1" ] && [ "${COMMISSION_RECEIPT_DONE}" = "0" ] || return 0
  if [ -z "${COMMISSION_RECOVERY}" ]; then
    case "${COMMISSION_PHASE}" in
      preflight|capture) COMMISSION_RECOVERY="nothing was touched; correct the refused input named above and re-run the same command" ;;
      pull|drain|smoke) COMMISSION_RECOVERY="the outgoing container is untouched and still running; resolve the refusal above, then re-run the same commissioning command" ;;
      *) COMMISSION_RECOVERY="the outgoing container may already be stopped and PAUSE may remain; resolve the failure above, then re-run the same commissioning command to finish" ;;
    esac
  fi
  case "${COMMISSION_PHASE}" in
    preflight|capture) commission_receipt refused ;;
    *) commission_receipt failed ;;
  esac
}
trap 'recycle_exit_receipts "$?"' EXIT
recycle_early_signal() {
  trap - HUP INT TERM
  recycle_reason "recycle-container: ABORTED by SIG$1 before the drain — no replacement was started." >&2
  exit "$2"
}
trap 'recycle_early_signal HUP 129' HUP
trap 'recycle_early_signal INT 130' INT
trap 'recycle_early_signal TERM 143' TERM

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)"
DEFAULT_INSTANCE_REGISTRY="${SCRIPT_DIR%/deploy}/.remudero/daemon-instances.yaml"
selected_registry_init "${SCRIPT_DIR%/deploy}" "${INSTANCE_NAME}" recycle-container
selected_registry_diagnostics

validate_instance_name() {
  case "$1" in
    ""|*[!a-zA-Z0-9_-]*)
      recycle_reason "recycle-container: REFUSING -- invalid instance name '$1'." >&2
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

# W1-T3596: the DECLARED instance names, for the no-instance refusal below. Same grammar as
# `read_instance_registry` above — a name is a 2-space-indented key — so the two cannot disagree
# about what counts as an instance.
list_instance_names() {
  awk '
    { sub(/[[:space:]]+#.*/, "") }
    /^[[:space:]]*$/ { next }
    $0 ~ /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { name=$1; sub(/:$/, "", name); print name }
  ' "$1"
}

if [ -n "$INSTANCE_NAME" ]; then
  validate_instance_name "$INSTANCE_NAME"
  COMMISSION_TARGET="$INSTANCE_NAME"
  INSTANCE_REGISTRY="${RMD_SELECTED_INSTANCE_REGISTRY-${RMD_INSTANCE_REGISTRY-$DEFAULT_INSTANCE_REGISTRY}}"
  if [ ! -r "$INSTANCE_REGISTRY" ]; then
    recycle_reason "recycle-container: REFUSING -- instance registry '${INSTANCE_REGISTRY}' is not readable." >&2
    exit 2
  fi
  if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then
    record="$(read_instance_registry /dev/stdin "$INSTANCE_NAME" <<< "${SELECTED_REGISTRY_TEXT}")"
  else
    record="$(read_instance_registry "$INSTANCE_REGISTRY" "$INSTANCE_NAME")"
  fi
  if [ -z "$record" ]; then
    recycle_reason "recycle-container: REFUSING -- instance '${INSTANCE_NAME}' is not declared in ${INSTANCE_REGISTRY}." >&2
    exit 2
  fi
  repo=""; github_repo=""; state_dir=""; container_name=""; image_ref=""; claude_dir=""; codex_dir=""; container_config_dir=""
  max_old_space_mb=""; gh_app_id=""; gh_app_installation_id=""; gh_app_private_key_path=""
  instance_mode_seen=0
  while IFS='=' read -r key value; do
    # The shell shadow names its target by owner/name, the identity the selected binding matches.
    [ "$key" = github_repo ] && github_repo="$value"
    case "$key" in
      mode)
        [ "$instance_mode_seen" = 0 ] || { recycle_reason "recycle-container: REFUSING -- instance '${INSTANCE_NAME}' declares duplicate mode." >&2; exit 2; }
        instance_mode_seen=1
        [ "$value" = shadow ] || [ "$value" = live ] || [ "$value" = '"shadow"' ] || [ "$value" = '"live"' ] || { recycle_reason "recycle-container: REFUSING -- instance '${INSTANCE_NAME}' mode must be shadow or live." >&2; exit 2; }
        ;;
      repo) repo="$value" ;;
      state_dir) state_dir="$value" ;;
      container_name) container_name="$value" ;;
      image) image_ref="$value" ;;
      claude_dir) claude_dir="$value" ;;
      codex_dir) codex_dir="$value" ;;
      container_config_dir) container_config_dir="$value" ;;
      # W1-T4198: these four are applied to the container's environment after the capture below.
      max_old_space_mb) max_old_space_mb="$value" ;;
      gh_app_id) gh_app_id="$value" ;;
      gh_app_installation_id) gh_app_installation_id="$value" ;;
      gh_app_private_key_path) gh_app_private_key_path="$value" ;;
      gh_app_private_key_host_path) RMD_GH_APP_PRIVATE_KEY_HOST_PATH="$value" ;;
      service_user|service_name|watchdog_service_name|watchdog_timer_name|launcher_path|revival_log) : ;;
      # W1-T4227: the fleet registry's project layer, read by `rmd serve`'s GET /v1/registry.
      project|github_repo|retired|primary) : ;;
      # W1-T18239: where the instance's daemon files its escalations (src/lib/plan-destination.ts); no host step reads it.
      escalation_repository) : ;;
      *) recycle_reason "recycle-container: REFUSING -- unknown field '${key}' in instance '${INSTANCE_NAME}'." >&2; exit 2 ;;
    esac
  done <<EOF
$record
EOF
  for pair in "repo:$repo" "state_dir:$state_dir" "container_name:$container_name" "image:$image_ref" "claude_dir:$claude_dir" "codex_dir:$codex_dir" "container_config_dir:$container_config_dir"; do
    name="${pair%%:*}"; val="${pair#*:}"
    [ -n "$val" ] || { recycle_reason "recycle-container: REFUSING -- instance '${INSTANCE_NAME}' missing required field '${name}'." >&2; exit 2; }
  done
  case "$max_old_space_mb" in
    "") : ;;
    *[!0-9]*|0*) recycle_reason "recycle-container: REFUSING -- instance '${INSTANCE_NAME}' has a malformed max_old_space_mb '${max_old_space_mb}'." >&2; exit 2 ;;
  esac
  case "$container_name" in *[!a-zA-Z0-9_.-]*|"") recycle_reason "recycle-container: REFUSING -- malformed container_name '${container_name}'." >&2; exit 2 ;; esac
  case "$image_ref" in */*:*) : ;; *) recycle_reason "recycle-container: REFUSING -- image must be a registry/name:tag reference for instance '${INSTANCE_NAME}'." >&2; exit 2 ;; esac
  case "$state_dir" in /*) : ;; *) recycle_reason "recycle-container: REFUSING -- state_dir must be absolute for instance '${INSTANCE_NAME}'." >&2; exit 2 ;; esac
  case "$claude_dir" in /*) : ;; *) recycle_reason "recycle-container: REFUSING -- claude_dir must be absolute for instance '${INSTANCE_NAME}'." >&2; exit 2 ;; esac
  case "$codex_dir" in /*) : ;; *) recycle_reason "recycle-container: REFUSING -- codex_dir must be absolute for instance '${INSTANCE_NAME}'." >&2; exit 2 ;; esac
  case "$container_config_dir" in /*) : ;; *) recycle_reason "recycle-container: REFUSING -- container_config_dir must be absolute for instance '${INSTANCE_NAME}'." >&2; exit 2 ;; esac
  image_without_tag="${image_ref%:*}"
  image_tag="${image_ref##*:}"
  registry_host="${image_without_tag%%/*}"
  image_name="${image_without_tag#*/}"
  REGISTRY="${registry_host%.azurecr.io}"
  IMAGE="$image_name"
  TAG="$image_tag"
  CONTAINER_NAME="$container_name"
  COMMISSION_CONTAINER="$container_name"
  RMD_STATE_DIR="$state_dir"
  RMD_CLAUDE_DIR="$claude_dir"
  RMD_CODEX_DIR="$codex_dir"
  RMD_CONTAINER_CONFIG_DIR="$container_config_dir"
  RMD_DAEMON_REPO="$repo"
else
  # W1-T3596: WITH A REGISTRY PRESENT, AN UNSCOPED RECYCLE IS A WRONG-TARGET HAZARD, NOT A DEFAULT.
  # The legacy path below resolves CONTAINER_NAME `remudero-daemon`, STATE_DIR `${HOME}/rmd-state`
  # and DAEMON_REPO `remudero`. With site and console daemons live, an operator meaning either of
  # them would have recycled CORE — and against `rmd-state`, which is not even core's own state dir
  # (it runs on `rmd-state2`). So once instances are declared, name one.
  #
  # DELIBERATELY SCOPED TO "REGISTRY PRESENT AND NON-EMPTY": an absent or instance-less registry
  # leaves the legacy default byte-for-byte, so an older checkout and the pre-registry host are
  # both unaffected. This refuses a choice the operator did not make; it does not remove a path.
  # AND ONLY WHEN THE TARGET WOULD COME FROM THE BARE DEFAULT. An explicit RMD_STATE_DIR is itself
  # a named target — the operator HAS said which state directory to act on, just not via a registry
  # name — and refusing it would break every caller that scopes by environment instead of by flag
  # (test/a-lock-whose-container-is-gone-is-reclaimed-not-waited-on.test.ts is five such calls).
  # The hazard this refuses is the UNNAMED default, not the absence of a flag.
  _unscoped_registry="${RMD_INSTANCE_REGISTRY:-$DEFAULT_INSTANCE_REGISTRY}"
  if [ -r "$_unscoped_registry" ] && [ -z "${RMD_STATE_DIR:-}" ]; then
    _declared="$(list_instance_names "$_unscoped_registry" | tr '\n' ' ')"
    if [ -n "${_declared// /}" ]; then
      recycle_reason "recycle-container: REFUSING -- no --instance given while ${_unscoped_registry} declares instances." >&2
      echo "  Declared: ${_declared}" >&2
      echo "  Pass one explicitly, e.g. --instance core (the unscoped default would target" >&2
      echo "  container 'remudero-daemon' with STATE_DIR '${HOME:-/root}/rmd-state')." >&2
      exit 2
    fi
  fi
fi

record_recycle_invocation

# The HOST side of the state bind mount — same derivation and same default as deploy/host-update.sh,
# so the two scripts agree on where the fleet's locks and control flags actually live.
STATE_DIR="${RMD_STATE_DIR:-${HOME:-/root}/rmd-state}"
# W1-T2555: HOW STATE_DIR WAS RESOLVED, NAMED — every refusal below that mentions STATE_DIR says
# both the resolved path AND whether it came from an explicit RMD_STATE_DIR or the bare default, so
# an operator reading the refusal never has to re-derive it by hand.
if [ -n "${RMD_STATE_DIR:-}" ]; then
  STATE_DIR_RESOLUTION="RMD_STATE_DIR=${RMD_STATE_DIR}"
else
  STATE_DIR_RESOLUTION="the default \${HOME:-/root}/rmd-state (HOME=${HOME:-<unset>})"
fi
STATE_MOUNT_DEST="/home/node/Remudero"
CLAUDE_DIRECTORY_FILE="${SCRIPT_DIR}/claude-directory.sh"
# Keep copied-script fixtures on the same resolver as an ordinary checkout.
if [ ! -r "${CLAUDE_DIRECTORY_FILE}" ]; then
  CLAUDE_DIRECTORY_FILE="${PWD}/deploy/claude-directory.sh"
fi
source "${CLAUDE_DIRECTORY_FILE}"
CRED_DIR="$(claude_host_directory)"
CRED_MOUNT_DEST="/home/node/.claude"
# W1-T12293: the CLI replaces ~/.claude.json by rename, so the host file goes read-only to a side
# path and deploy/entrypoint.sh copies it in when the container's own file is missing or thin.
CLAUDE_ACCOUNT_FILE="$(claude_host_account_file)"
CLAUDE_ACCOUNT_MOUNT_DEST="/home/node/.rmd-claude-account.json"
CLAUDE_ACCOUNT_MOUNT_ARGS=()
if [ -f "${CLAUDE_ACCOUNT_FILE}" ]; then
  CLAUDE_ACCOUNT_MOUNT_ARGS=(-v "${CLAUDE_ACCOUNT_FILE}:${CLAUDE_ACCOUNT_MOUNT_DEST}:ro")
else
  echo "recycle-container: NOTE — no Claude account file at ${CLAUDE_ACCOUNT_FILE}; recycling without an account file mount"
fi
CODEX_DIR="${RMD_CODEX_DIR:-${HOME:-/root}/.codex}"
CODEX_MOUNT_DEST="/home/node/.codex"
CODEX_MOUNT_ARGS=()
if [ -d "${CODEX_DIR}" ]; then
  CODEX_MOUNT_ARGS=(-v "${CODEX_DIR}:${CODEX_MOUNT_DEST}")
else
  echo "recycle-container: NOTE — no Codex home at ${CODEX_DIR}; recycling without a Codex mount"
fi
# Provider policy and container-valid executable paths belong to the container, not to the host
# CLI's ordinary ~/.config/remudero/config.json. Keep this source separate and conditional: asking
# Docker to bind a missing source would create an empty root-owned directory on the host and turn a
# backwards-compatible Claude-only recycle into a partially commissioned dual-provider one.
CONTAINER_CONFIG_DIR="${RMD_CONTAINER_CONFIG_DIR:-${HOME:-/root}/.config/remudero-container}"
CONTAINER_CONFIG_MOUNT_DEST="/home/node/.config/remudero"
CONTAINER_CONFIG_MOUNT_ARGS=()
if [ -d "${CONTAINER_CONFIG_DIR}" ]; then
  CONTAINER_CONFIG_MOUNT_ARGS=(-v "${CONTAINER_CONFIG_DIR}:${CONTAINER_CONFIG_MOUNT_DEST}")
else
  echo "recycle-container: NOTE — no container config directory at ${CONTAINER_CONFIG_DIR}; recycling without a Remudero config mount" >&2
fi
SELECTED_REGISTRY_BROAD_MOUNT_ARGS=(-v "${STATE_DIR}:${STATE_MOUNT_DEST}" -v "${CRED_DIR}:${CRED_MOUNT_DEST}"
  "${CODEX_MOUNT_ARGS[@]+"${CODEX_MOUNT_ARGS[@]}"}" "${CONTAINER_CONFIG_MOUNT_ARGS[@]+"${CONTAINER_CONFIG_MOUNT_ARGS[@]}"}")
# Design constraint 3: the shadow refuses a private session inside any directory this launch mounts.
{ ! declare -F registry_shadow_mount_root >/dev/null 2>&1 || registry_shadow_mount_root "${STATE_DIR}" "${CRED_DIR}" "${CODEX_DIR}" "${CONTAINER_CONFIG_DIR}"; }

# Resolve the reusable provider-runtime verifier before any lifecycle action. The PWD fallback is
# load-bearing for a copied script (the mutation fixtures exercise that supported test shape); an
# ordinary checkout always resolves the sibling first.
RUNTIME_CONTRACT_FILE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)/container-runtime-contract.sh" || true
if [ ! -x "${RUNTIME_CONTRACT_FILE:-}" ] && [ -x "${PWD}/deploy/container-runtime-contract.sh" ]; then
  RUNTIME_CONTRACT_FILE="${PWD}/deploy/container-runtime-contract.sh"
fi
if [ ! -x "${RUNTIME_CONTRACT_FILE:-}" ]; then
  recycle_reason "recycle-container: REFUSING — provider-runtime verifier is missing or not executable." >&2
  echo "  Expected deploy/container-runtime-contract.sh beside this script or under the current checkout." >&2
  exit 1
fi

# The expectations are derived from the SAME pre-launch decisions that populate docker run. State
# and Claude are unconditional. Codex and provider config are included only when their host source
# existed and the corresponding mount argument was selected above.
RUNTIME_CONTRACT_EXPECT_ARGS=(
  --expect "${STATE_DIR}" "${STATE_MOUNT_DEST}" rw
  --expect "${CRED_DIR}" "${CRED_MOUNT_DEST}" rw
)
if [ "${#CODEX_MOUNT_ARGS[@]}" -gt 0 ]; then
  RUNTIME_CONTRACT_EXPECT_ARGS+=(--expect "${CODEX_DIR}" "${CODEX_MOUNT_DEST}" rw)
fi
if [ "${#CONTAINER_CONFIG_MOUNT_ARGS[@]}" -gt 0 ]; then
  RUNTIME_CONTRACT_EXPECT_ARGS+=(--expect "${CONTAINER_CONFIG_DIR}" "${CONTAINER_CONFIG_MOUNT_DEST}" rw)
fi
if [ "${#CLAUDE_ACCOUNT_MOUNT_ARGS[@]}" -gt 0 ]; then
  RUNTIME_CONTRACT_EXPECT_ARGS+=(--expect "${CLAUDE_ACCOUNT_FILE}" "${CLAUDE_ACCOUNT_MOUNT_DEST}" ro)
fi
if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then
  RUNTIME_CONTRACT_EXPECT_ARGS+=(--expect "${SELECTED_REGISTRY_HOST_FILE}" "${SELECTED_REGISTRY_CONTAINER_FILE}" ro)
fi
DAEMON_REPO="${RMD_DAEMON_REPO:-remudero}"

DRAIN_LOCK="${STATE_DIR}/state/drain.lock"
INFLIGHT_DIR="${STATE_DIR}/state/inflight"
PAUSE_FILE="${STATE_DIR}/state/PAUSE"
# W1-T4197: the recycle only ever removes a PAUSE it wrote itself. RECYCLE_PAUSE_BODY is the exact text
# this run wrote (empty until it writes one), so ownership is "the file still holds that text" — an
# operator hold that pre-dated the recycle, or replaced ours mid-run, never matches and is left alone.
RECYCLE_PAUSE_REASON="container recycle (deploy/recycle-container.sh)"
RECYCLE_PAUSE_BODY=""

# How long to wait for in-flight workers before refusing, and how often to re-check while waiting.
# Bounded deliberately: an unbounded wait is a hang with no visible cause, and the whole point of a
# BOUNDED wait is that it can time out and refuse rather than block a recycle forever.
#
# W1-T2598: DERIVED FROM THE SAME OBSERVED DISTRIBUTION AS `HUNG_WORKER_AGE_S` BELOW, NOT PICKED
# SEPARATELY — the file already carried the correction for this constant, twenty lines below,
# applied to a different one. Over the identical 115 `implement.done` rows carrying
# `worker_duration_ms` (see HUNG_WORKER_AGE_S's own comment for the full provenance), a legitimate
# implement runs 19.3 min median (1158s), 36.0 p90 (2160s), 46.7 p95 (2802s) and 98.5 max (5910s).
# The PRIOR literal, 120, sat under even the fastest quartile of that population, so this wait
# refused on HEALTHY, still-running implement work BY CONSTRUCTION — not because anything had
# actually hung. MEASURED 2026-09-01, BOTH DIRECTIONS: at the 120 default the recycle refused on a
# lane-holding worker that was healthy throughout; re-run with RMD_RECYCLE_WAIT_S=3000 it printed
# "1 lane-holding + 0 lane-less worker(s) still in flight, waited 440s/3000s — polling" and then
# converged on its own. 3000s clears p95 (2802s) with margin, stays short of the observed max
# (5910s), and remains a full 2.4x under HUNG_WORKER_AGE_S (7200s) — so this widens ONLY how long a
# HEALTHY run is waited for before refusing; it does not move what this script treats as hung, and
# `RMD_RECYCLE_WAIT_S` still overrides it exactly as before.
#
# W1-T8138: THE SCRIPT NO LONGER OWNS A SIZED WAIT. The deploy supervisor (src/lib/deployer.ts,
# deriveDrainWait) computes the wait from the lanes actually in flight — each lane's remaining time read
# from the observed `implement.done` worker_duration_ms distribution, conditioned on that lane's age — and
# passes it here as RMD_RECYCLE_WAIT_S, ledgering `deploy.recycle_wait_derived`. The 3000s below is what
# remains when NO caller supplies one (an operator's hand run, or a supervisor with no run history to read):
# it is the NO-HISTORY FALLBACK, sized once from the 115-row population above, and every message that
# prints the wait says which of the two it is.
if [ -n "${RMD_RECYCLE_WAIT_S:-}" ]; then
  WAIT_SECONDS="${RMD_RECYCLE_WAIT_S}"
  WAIT_SOURCE="caller-supplied RMD_RECYCLE_WAIT_S"
else
  WAIT_SECONDS=3000
  WAIT_SOURCE="no-history fallback (nothing supplied RMD_RECYCLE_WAIT_S)"
fi
POLL_INTERVAL_S="${RMD_RECYCLE_POLL_S:-5}"
# W1-T18505: THE TICK'S END IS A SECOND LIMIT ON THE WAIT. OBSERVED 2026-12-23: a core recycle was still waiting when
# systemd ended the watchdog unit at 75 min. An hour of draining was lost, and builds could start before the next one.
# A caller whose own time is limited passes the epoch second it ends at in RMD_RECYCLE_ENDS_AT, and the wait
# stops early enough to stop and replace the container before it. The reserve is the time a recycle needs outside its
# wait, the same number as RECYCLE_REST_FALLBACK_S in src/lib/deployer.ts.
RECYCLE_REST_S=760
fit_wait_to_caller() {
  local left
  case "${RMD_RECYCLE_ENDS_AT:-}" in ''|*[!0-9]*) return 0 ;; esac
  left=$((RMD_RECYCLE_ENDS_AT - $(date -u +%s) - RECYCLE_REST_S))
  [ "${left}" -gt 0 ] || left=0
  [ "${WAIT_SECONDS}" -gt "${left}" ] 2>/dev/null || return 0
  WAIT_SOURCE="${WAIT_SOURCE}; ${WAIT_SECONDS}s cut to the ${left}s its caller has left"
  WAIT_SECONDS="${left}"
}

# The distribution above, in the exact words a refusal below reuses — an operator reading a timeout
# refusal sees the population the bound was sized against, not just a bare "waited Ns" they have to
# take on faith.
RECYCLE_WAIT_DISTRIBUTION_NOTE="115 implement.done rows carrying worker_duration_ms: 19.3 min median (1158s), 36.0 p90 (2160s), 46.7 p95 (2802s), 98.5 max (5910s)"

# THE AGE ABOVE WHICH A LANE-LESS WORKER IS TREATED AS HUNG RATHER THAN BUSY (W1-T1046).
#
# DERIVED FROM THE OBSERVED DISTRIBUTION, NOT PICKED. Over 115 `implement.done` rows carrying
# `worker_duration_ms`, a legitimate implement runs 19.3 min median, 36.0 p90, 46.7 p95 and 98.5 max.
# 7200s is 22% clear of the LARGEST run ever observed and roughly 3.3x p90, so ZERO of those 115
# would have tripped it — checked directly, not inferred from the percentiles. The hang this closes
# ran 149 minutes, comfortably past it. A number that would have killed a legitimate worker is a
# worse bug than the deadlock it fixes, so the margin is deliberately lopsided: raise this rather
# than lower it, and re-derive from `implement.done` before you do.
HUNG_WORKER_AGE_S="${RMD_RECYCLE_HUNG_AGE_S:-7200}"

# W1-T6597: THE VERDICT THAT TRIGGERED THIS RECYCLE, as the launcher's progress watchdog forwards it
# ("STALLED progressAgeMs=<n>"). Empty for a deploy or a manual run, which behave exactly as before.
# The stall bound mirrors STALL_RECYCLE_AFTER_MS (src/lib/progress-watchdog.ts, 30 min): a daemon pid
# with no ledger row of any step inside it is frozen. See reclaim_frozen_daemon_holdings below.
RECYCLE_VERDICT="${RMD_RECYCLE_VERDICT:-}"
RECYCLE_VERDICT_STATE="${RECYCLE_VERDICT%% *}"
STALL_BOUND_S="${RMD_RECYCLE_STALL_BOUND_S:-1800}"
STALL_LEDGER_TAIL_LINES="${RMD_RECYCLE_STALL_LEDGER_LINES:-200000}"

# Where the "what this recycle actually did" record goes. The ledger is append-only NDJSON that the
# daemon already owns and every other post-hoc reconstruction reads, and it survives the container
# this script is about to remove because it lives on the bind mount. One line, appended, never
# rewritten — this script does not read it back and does not depend on it existing.
LEDGER_FILE="${STATE_DIR}/state/ledger.ndjson"

# Docker control calls are outside the worker wait bound and can otherwise leave the fleet paused
# forever after the old container is already dead. Keep the safe default conservative, but make the
# bound explicit and operator-tunable for a host whose runtime needs longer; on timeout this helper
# leaves PAUSE engaged because no replacement has started yet.
DOCKER_CONTROL_TIMEOUT_S="${RMD_RECYCLE_DOCKER_TIMEOUT_S:-120}"
case "${DOCKER_CONTROL_TIMEOUT_S}" in
  ''|*[!0-9]*)
    recycle_reason "recycle-container: REFUSING — RMD_RECYCLE_DOCKER_TIMEOUT_S must be a non-negative integer." >&2
    exit 2
    ;;
esac

run_docker_control() {
  local operation="$1"
  shift
  local child_pid waited=0 child_status=0

  "$@" >/dev/null &
  child_pid=$!
  while kill -0 "${child_pid}" 2>/dev/null; do
    if [ "${waited}" -ge "${DOCKER_CONTROL_TIMEOUT_S}" ]; then
      kill "${child_pid}" 2>/dev/null || true
      wait "${child_pid}" 2>/dev/null || true
      if [ -d "$(dirname "${LEDGER_FILE}")" ]; then
        printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.control_timeout","lane":"deploy","operation":"%s","timeout_s":%s,"container":"%s","pause":"retained — no replacement started"}\n' \
          "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "${operation}" "${DOCKER_CONTROL_TIMEOUT_S}" "${CONTAINER_NAME}" >> "${LEDGER_FILE}" || true
      fi
      recycle_reason "recycle-container: REFUSING — docker ${operation} did not finish within ${DOCKER_CONTROL_TIMEOUT_S}s." >&2
      echo "  ${CONTAINER_NAME} may be stopped but is not confirmed removed; PAUSE remains engaged and no replacement was started." >&2
      exit 1
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "${child_pid}" || child_status=$?
  return "${child_status}"
}

# W1-T2555: THE OPERATOR'S OWN WORD THAT THIS IS A FRESH HOST, NEVER INFERRED. Defaults from the
# env var so a fleet-automation caller can pass it without editing an argv list; --first-boot is the
# same opt-in for an interactive operator. Either form is read identically below — see section 1.5.
FIRST_BOOT="${RMD_RECYCLE_FIRST_BOOT:-0}"

# W1-T11454: an inherited selection re-runs this script with the same arguments, before anything is touched.
RECYCLE_ORIGINAL_ARGS=("$@")
# W1-T18400: a rollback starts an image that is already here. `:latest` is the image that just failed, so nothing is pulled.
LOCAL_IMAGE_ID=""
LEAVE_SELECTED_REGISTRY=0
SELECTED_REGISTRY_LEAVING=0
CLI_RETARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tag)         TAG="${2:?--tag needs a value}"; shift 2 ;;
    --registry)    REGISTRY="${2:?--registry needs a value}"; CLI_RETARGET="${CLI_RETARGET} --registry"; shift 2 ;;
    --image)       IMAGE="${2:?--image needs a value}"; CLI_RETARGET="${CLI_RETARGET} --image"; shift 2 ;;
    --container)   CONTAINER_NAME="${2:?--container needs a value}"; CLI_RETARGET="${CLI_RETARGET} --container"; shift 2 ;;
    --instance)    shift 2 ;;
    --local-image) LOCAL_IMAGE_ID="${2:?--local-image needs an image id}"; shift 2 ;;
    --first-boot)  FIRST_BOOT=1; shift ;;
    --leave-selected-registry) LEAVE_SELECTED_REGISTRY=1; shift ;;
    --commission-git-author) shift ;;
    -h|--help)     COMMISSION_GIT_AUTHOR=0; sed -n '1,72p' "$0"; exit 0 ;;
    *) recycle_reason "recycle-container: unknown argument '$1' (try --help)" >&2; exit 2 ;;
  esac
done

if [ "${LEAVE_SELECTED_REGISTRY}" = 1 ] && [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then
  recycle_reason "recycle-container: REFUSING -- --leave-selected-registry contradicts an explicit registry selection; NOTHING has been touched." >&2
  exit 2
fi

REF="${REGISTRY}.azurecr.io/${IMAGE}:${TAG}"
echo "recycle-container: container ${CONTAINER_NAME}, target image ${REF}"

# ── 1. NEVER RUN FROM INSIDE THE IMAGE ───────────────────────────────────────────────────────────
# A recycle executed inside the container it is about to remove cannot outlive `docker rm` — this is
# the same host-vs-image boundary deploy/verify-image.sh and deploy/host-update.sh both stand on.
# The marker path is overridable (RMD_RECYCLE_DOCKERENV_PATH) for exactly one reason: this script's
# own test suite may itself run inside a container (a sandboxed CI runner, for instance), where the
# real /.dockerenv would trip this guard for a reason that has nothing to do with the script under
# test. Unset, this is byte-for-byte the real check.
DOCKERENV_PATH="${RMD_RECYCLE_DOCKERENV_PATH:-/.dockerenv}"
if [ -f "${DOCKERENV_PATH}" ]; then
  recycle_reason "recycle-container: REFUSING — this is running INSIDE a container." >&2
  echo "  This script recycles the container it runs from a HOST shell; running it from inside the" >&2
  echo "  image it is about to remove cannot outlive the 'docker rm' it would issue on itself." >&2
  exit 1
fi
# A test may override the marker while running inside a container. That override must resolve
# `docker` to a temporary fixture stub. A missing stub once let a recycle fixture reach the live
# Docker socket and replace the core daemon with the fixture's short-lived checkout.
if [ -f /.dockerenv ] && [ "${DOCKERENV_PATH}" != "/.dockerenv" ]; then
  DOCKER_BIN="$(command -v docker 2>/dev/null || true)"
  case "${DOCKER_BIN}" in
    /tmp/*|/private/tmp/*|/mnt/rmd/tmp/*) : ;;
    *) recycle_reason "recycle-container: REFUSING — an in-container marker override requires a temporary Docker fixture stub." >&2; exit 1 ;;
  esac
fi

# ── 1.5. STATE_DIR MUST ALREADY BE A CHECKOUT — OR THE OPERATOR MUST SAY THIS IS A FIRST BOOT ───
# W1-T2555: MEASURED 2026-09-01. STATE_DIR was never tested for existence, and `find` over a
# directory that is not there correctly returns nothing — so the "no blocking locks" line below
# printed the exact wording an idle fleet produces over a path that had never been opened, and
# `docker run -v "${STATE_DIR}:${STATE_MOUNT_DEST}"` would then have had DOCKER ITSELF create that
# empty directory and boot a daemon with no repo, no plan and no ledger. Only an unrelated
# `docker rm` race stopped that mount from happening on the fleet that measured this.
#
# THE PREDICATE IS "is this a checkout", never "is this the path an operator meant" — a typo'd or
# inherited-default STATE_DIR has neither of the two markers below; a genuine one always has both:
#   - STATE_DIR/state/          — the directory every lock, pause file and ledger line in this
#                                  script already reads and writes under STATE_DIR.
#   - STATE_DIR/remudero/.git   — the checkout deploy/entrypoint.sh clones into
#                                  ($CONFIG_ROOT/remudero, CONFIG_ROOT == this same STATE_DIR
#                                  mounted at ${STATE_MOUNT_DEST}), literal and hardcoded there too.
#
# THE FIRST-RUN CASE IS REAL: a genuinely fresh host has no state directory at all, and
# entrypoint.sh's own clone is what creates the checkout inside it — so a blanket refusal would make
# a first deploy impossible. FIRST_BOOT (RMD_RECYCLE_FIRST_BOOT=1 or --first-boot, above) is the
# operator's explicit word that this run IS that first boot. It is NEVER inferred from the directory
# being empty or absent — only this flag turns the refusal off.
#
# W1-T9617 — A RECORDED SCRATCH CHECKOUT IS A RE-CLONE, NOT AN EMPTY STATE DIR. With the hot
# checkouts on scratch (deploy/scratch-mounts.sh), the checkout this launch binds is DAEMON_CHECKOUT,
# and a deallocate empties it; entrypoint.sh re-clones into the empty bind. So the repo marker also
# holds when DAEMON_CHECKOUT has a .git, or is a scratch dir an earlier launch recorded in
# <state-dir>/.scratch-mounts. The state/ marker is required exactly as before.
DAEMON_CHECKOUT="${STATE_DIR}/remudero"
RECYCLE_OUTGOING_READS=""
if [ -f "${SCRIPT_DIR:-}/scratch-mounts.sh" ]; then
  . "${SCRIPT_DIR}/scratch-mounts.sh"
  DAEMON_CHECKOUT="$(scratch_daemon_checkout "${STATE_DIR}" "${CONTAINER_NAME}")" || DAEMON_CHECKOUT="${STATE_DIR}/remudero"
fi
STATE_DIR_CHECKOUT_MARKER="${STATE_DIR}/state"
STATE_DIR_REPO_MARKER="${STATE_DIR}/remudero/.git"
if [ ! -e "${STATE_DIR_REPO_MARKER}" ] && [ "${DAEMON_CHECKOUT}" != "${STATE_DIR}/remudero" ] &&
   { [ -e "${DAEMON_CHECKOUT}/.git" ] || grep -qxF -- "${DAEMON_CHECKOUT}" "${STATE_DIR}/.scratch-mounts" 2>/dev/null; }; then
  STATE_DIR_REPO_MARKER="${DAEMON_CHECKOUT}/.git"
  if [ ! -e "${STATE_DIR_REPO_MARKER}" ]; then
    STATE_DIR_REPO_MARKER="${STATE_DIR}/.scratch-mounts"
    echo "recycle-container: ${DAEMON_CHECKOUT} is a recorded scratch checkout with no .git — the boot re-clones it"
  fi
fi
if [ "${FIRST_BOOT}" != "1" ]; then
  if [ ! -d "${STATE_DIR}" ] || [ ! -d "${STATE_DIR_CHECKOUT_MARKER}" ] || [ ! -e "${STATE_DIR_REPO_MARKER}" ]; then
    recycle_reason "recycle-container: REFUSING — STATE_DIR resolved to ${STATE_DIR} (${STATE_DIR_RESOLUTION})," >&2
    echo "  and this does not look like a real checkout:" >&2
    if [ -d "${STATE_DIR}" ]; then
      echo "    - the directory exists" >&2
    else
      echo "    - the directory does NOT exist" >&2
    fi
    if [ -d "${STATE_DIR_CHECKOUT_MARKER}" ]; then
      echo "    - ${STATE_DIR_CHECKOUT_MARKER} is present" >&2
    else
      echo "    - ${STATE_DIR_CHECKOUT_MARKER} is MISSING" >&2
    fi
    if [ -e "${STATE_DIR_REPO_MARKER}" ]; then
      echo "    - ${STATE_DIR_REPO_MARKER} is present" >&2
    else
      echo "    - ${STATE_DIR_REPO_MARKER} is MISSING" >&2
    fi
    echo "  Mounting this path would hand the daemon an EMPTY checkout — docker itself creates" >&2
    echo "  whatever directory this script does not refuse first (W1-T2555). NOTHING has been" >&2
    echo "  touched: no lock was read, no container was stopped or removed." >&2
    echo "  If this genuinely IS a first-ever boot on a fresh host, say so explicitly — this is" >&2
    echo "  never inferred from the directory being empty or absent:" >&2
    echo "    RMD_RECYCLE_FIRST_BOOT=1 $0 ...   (or: $0 --first-boot ...)" >&2
    echo "  Otherwise fix RMD_STATE_DIR to point at the real state directory and re-run." >&2
    exit 1
  fi
fi

record_recycle_invocation ready

# ── 1.55. GIT AUTHOR COMMISSIONING PREFLIGHT (W1-T6160) — READ-ONLY, BEFORE ANYTHING IS TOUCHED ──
# Everything below can pause, pull, stop, remove or start, so a wrong target (missing, repeated,
# ambiguous in the registry, or disagreeing with the live container's mounts) or an unsound pair is
# refused HERE. The refusal names WHICH input failed, never its value.
commission_refuse() {
  recycle_reason "recycle-container: REFUSING git author commissioning — $1" >&2
  echo "  NOTHING has been touched: no pause, pull, stop, removal or identity write." >&2
  COMMISSION_RECOVERY="$2"
  exit 2
}
commission_value_problem() {
  # Prints why $2 (an RMD_GIT_AUTHOR_* value of kind $1) is unusable, or nothing when it is sound.
  local kind="$1" v="$2" email_re='^[^[:space:]<>@]+@[^[:space:]<>@.]+(\.[^[:space:]<>@.]+)+$'
  case "${v}" in
    "") echo "is not set (both RMD_GIT_AUTHOR_NAME and RMD_GIT_AUTHOR_EMAIL are required)"; return ;;
    *[![:space:]]*) : ;;
    *) echo "is whitespace-only"; return ;;
  esac
  case "${v}" in *[[:cntrl:]]*) echo "contains a control character"; return ;; esac
  [ "${#v}" -le 256 ] || { echo "is longer than 256 characters"; return; }
  # git trims these from an ident's ends, so verification could never match: refuse up front.
  case "${v}" in [[:space:].,:\;\<\>\"\\\']*|*[[:space:].,:\;\<\>\"\\\']) echo "begins or ends with a character git strips from an identity"; return ;; esac
  if [ "${kind}" = "name" ]; then
    case "${v}" in *[\<\>]*) echo "contains '<' or '>'"; return ;; esac
  elif ! [[ "${v}" =~ ${email_re} ]]; then
    echo "is not a single address of the form local@domain.tld"
  fi
}
if [ "${COMMISSION_GIT_AUTHOR}" = "1" ]; then
  COMMISSION_CONTAINER="${CONTAINER_NAME}"
  if [ "${INSTANCE_FLAG_COUNT}" -eq 0 ] || [ -z "${INSTANCE_NAME}" ]; then
    commission_refuse "--commission-git-author needs exactly one explicit --instance <name>." \
      "re-run with --instance naming the one declared target to commission"
  fi
  if [ "${INSTANCE_FLAG_COUNT}" -gt 1 ]; then
    commission_refuse "ambiguous target: --instance was given ${INSTANCE_FLAG_COUNT} times." \
      "re-run with exactly one --instance"
  fi
  if [ -n "${CLI_RETARGET}" ]; then
    commission_refuse "mismatched target:${CLI_RETARGET} would override the registry's declaration of '${INSTANCE_NAME}'." \
      "drop${CLI_RETARGET} and let the registry name the target, or correct the registry first"
  fi
  declared_count="$(list_instance_names "${INSTANCE_REGISTRY}" | grep -cxF -- "${INSTANCE_NAME}" || true)"
  if [ "${declared_count}" != "1" ]; then
    commission_refuse "ambiguous target: '${INSTANCE_NAME}' is declared ${declared_count} times in ${INSTANCE_REGISTRY}." \
      "leave exactly one '${INSTANCE_NAME}' record in the registry, then re-run"
  fi
  while IFS= read -r other; do
    [ -n "${other}" ] && [ "${other}" != "${INSTANCE_NAME}" ] || continue
    other_record="$(read_instance_registry "${INSTANCE_REGISTRY}" "${other}")"
    case $'\n'"${other_record}"$'\n' in
      *$'\n'"container_name=${CONTAINER_NAME}"$'\n'*|*$'\n'"state_dir=${STATE_DIR}"$'\n'*)
        commission_refuse "ambiguous target: instance '${other}' declares the same container_name or state_dir as '${INSTANCE_NAME}'." \
          "give each instance its own container_name and state_dir in the registry, then re-run" ;;
    esac
  done < <(list_instance_names "${INSTANCE_REGISTRY}")
  COMMISSION_AUTHOR_NAME="${RMD_GIT_AUTHOR_NAME-}"
  COMMISSION_AUTHOR_EMAIL="${RMD_GIT_AUTHOR_EMAIL-}"
  name_problem="$(commission_value_problem name "${COMMISSION_AUTHOR_NAME}")"
  email_problem="$(commission_value_problem email "${COMMISSION_AUTHOR_EMAIL}")"
  if [ -n "${name_problem}" ] || [ -n "${email_problem}" ]; then
    commission_refuse "invalid author pair:${name_problem:+ RMD_GIT_AUTHOR_NAME ${name_problem};}${email_problem:+ RMD_GIT_AUTHOR_EMAIL ${email_problem};} (values not printed)" \
      "export a complete, well-formed RMD_GIT_AUTHOR_NAME and RMD_GIT_AUTHOR_EMAIL in this shell, then re-run"
  fi
  if [ -e "${STATE_DIR}/repos/${DAEMON_REPO}" ] && [ ! -e "${STATE_DIR}/repos/${DAEMON_REPO}/.git" ]; then
    commission_refuse "mismatched target checkout: ${STATE_DIR}/repos/${DAEMON_REPO} exists but is not a git checkout." \
      "repair or remove that directory so the daemon can re-clone it, then re-run"
  fi
  if docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1; then
    live_mounts="$(docker inspect --format '{{range .Mounts}}{{printf "%s\t%s\t%t\n" .Source .Destination .RW}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null)" \
      || commission_refuse "could not read ${CONTAINER_NAME}'s mounts to confirm it is this instance's container." \
        "confirm docker inspect ${CONTAINER_NAME} works from this shell, then re-run"
    case $'\n'"${live_mounts}"$'\n' in
      *$'\n'"${STATE_DIR}"$'\t'"${STATE_MOUNT_DEST}"$'\t'*) : ;;
      *) commission_refuse "mismatched target: ${CONTAINER_NAME} does not mount ${STATE_DIR} at ${STATE_MOUNT_DEST}, so it is not the container '${INSTANCE_NAME}' declares." \
           "correct the registry's state_dir or container_name for '${INSTANCE_NAME}' to match the live container, then re-run" ;;
    esac
  fi
  echo "recycle-container: git author commissioning preflight passed for instance '${INSTANCE_NAME}' (${CONTAINER_NAME}); pair read from this shell, values not printed"
  COMMISSION_PHASE="capture"
fi

# ── 1.6. THE SHARED CHECKOUT deploy/entrypoint.sh WILL CHECK OUT MUST NOT BLOCK THAT CHECKOUT
#        (W1-T2588) ─────────────────────────────────────────────────────────────────────────────
# MEASURED 2026-09-01: this script itself never merges or checks out anything — it only STARTS a
# container — but the container it starts immediately runs `deploy/entrypoint.sh`, whose
# `checkout_target` does `git checkout --detach origin/main` against THIS SAME bind-mounted
# checkout (`${STATE_DIR}/remudero`, the marker section 1.5 above already requires). That checkout
# is shared with whatever else writes to it between recycles, so it is routinely dirty with real,
# in-progress edits — not a mistake, just the normal state of a directory something else is using.
# When a locally-modified TRACKED path also differs on origin/main, that in-container checkout
# refuses with git's own "Your local changes to the following files would be overwritten by
# merge" (git's checkout-vs-merge wording is the same collision, same remedy) and dies — but by
# then THIS script has already pulled a new image, paused the fleet, waited out in-flight workers,
# and stopped and removed the OLD container. The operator is left with the old container GONE and
# the new one crash-looping on a checkout it can never complete, which is strictly worse than
# refusing at the door.
#
# DESIGN (b) FROM THE TASK RECORD, NOT (a): "read the target ref directly" does not fit here — the
# working tree that would be overwritten belongs to `checkout_target`, which runs INSIDE the
# container this script is about to start, not to any git operation this script performs itself.
# So this refuses early and loudly instead, naming the blocking paths and the exact reversible
# command that clears them, before the pull/pause/stop/rm below ever run.
#
# SCOPED, NOT "any dirty path" — the same discipline W1-T446 established for
# `checkCliFreshness`/`treeFfSafe` (src/lib/self-sync.ts, src/lib/deployer.ts): a locally dirty
# path the incoming checkout would never touch is not a hazard, and refusing on it would block a
# routine recycle for no reason. A dirty path only blocks here when it ALSO appears in
# `git diff --name-only HEAD..origin/main` — the exact set `checkout_target`'s own checkout is
# about to write.
#
# READ-ONLY, ALWAYS. One `fetch` (moves only remote-tracking refs, exactly like every other fetch
# in this codebase — never the working tree or a local branch), one `diff --name-only HEAD` (dirty
# tracked paths), one `diff --name-only HEAD..origin/main` (the incoming set). Nothing here writes,
# stashes, or deletes a single byte of whatever another lane left in this checkout.
#
# DEGRADES OPEN ON A FETCH FAILURE, deliberately, the same posture `checkCliFreshness` itself takes
# (its own module doc: "a best-effort ... check ... degrades ... rather than refusing"): a host
# with no network to origin right now is not proof the checkout is safe, but this script cannot
# tell the difference between that and a git that is simply absent, and refusing on undecidable
# input would turn a network hiccup into a self-inflicted outage this guard exists to prevent.
# W1-T9617: the checkout the replacement binds — on scratch when the hot checkouts moved it.
DAEMON_TREE="${DAEMON_CHECKOUT}"
DIRTY_TRACKED_PATHS=()
INCOMING_PATHS=()
BLOCKING_PATHS=()
if [ -e "${DAEMON_TREE}/.git" ]; then
  if git -C "${DAEMON_TREE}" fetch --quiet origin >/dev/null 2>&1; then
    while IFS= read -r line || [ -n "${line}" ]; do
      DIRTY_TRACKED_PATHS+=("${line}")
    done < <(git -C "${DAEMON_TREE}" diff --name-only HEAD 2>/dev/null | sed '/^$/d')
    if [ "${#DIRTY_TRACKED_PATHS[@]}" -gt 0 ]; then
      while IFS= read -r line || [ -n "${line}" ]; do
        INCOMING_PATHS+=("${line}")
      done < <(git -C "${DAEMON_TREE}" diff --name-only HEAD..origin/main 2>/dev/null | sed '/^$/d')
      for dirty_path in "${DIRTY_TRACKED_PATHS[@]}"; do
        if [ "${#INCOMING_PATHS[@]}" -gt 0 ]; then
          for incoming_path in "${INCOMING_PATHS[@]}"; do
            if [ "${dirty_path}" = "${incoming_path}" ]; then
              BLOCKING_PATHS+=("${dirty_path}")
              break
            fi
          done
        fi
      done
      if [ "${#BLOCKING_PATHS[@]}" -gt 0 ]; then
        recycle_reason "recycle-container: REFUSING — ${DAEMON_TREE} has local changes that origin/main's own" >&2
        echo "  checkout (deploy/entrypoint.sh, inside the container this run is about to start)" >&2
        echo "  would be overwritten by:" >&2
        for blocking_path in "${BLOCKING_PATHS[@]}"; do
          echo "    ${blocking_path}" >&2
        done
        echo "  NOTHING has been touched — no image pulled, no pause set, no container stopped or" >&2
        echo "  removed. This is reversible and this script never discards it itself: stash it" >&2
        echo "  yourself, then re-run:" >&2
        printf '    git -C %s stash push --' "${DAEMON_TREE}" >&2
        for blocking_path in "${BLOCKING_PATHS[@]}"; do
          printf ' %s' "${blocking_path}" >&2
        done
        printf '\n' >&2
        exit 1
      fi
    fi
  else
    echo "recycle-container: NOTE — could not fetch origin in ${DAEMON_TREE}; the shared-checkout guard (W1-T2588) is skipped this run." >&2
  fi
fi

# ── 2. EVERY BLOCKING LOCK IS PRINTED IN FULL — NEVER DELETED, NEVER JUDGED ─────────────────────
# `state/drain.lock` and `state/inflight/*.lock` are read-only from here, always, regardless of what
# happens later in this run. A host-side process cannot decide whether a lock naming a now-gone
# container is stale (see the header note on isHolderStale/W1-T978), so the only honest thing this
# script can do is show the operator exactly what is recorded and let a human, or the daemon's own
# next boot, decide.
print_blocking_locks() {
  local any=0
  if [ -f "${DRAIN_LOCK}" ]; then
    any=1
    echo "recycle-container: ${DRAIN_LOCK} is PRESENT — printed in full, never deleted by this script:"
    sed 's/^/    /' "${DRAIN_LOCK}" 2>/dev/null || echo "    (unreadable)"
    echo "    A host-side script cannot tell whether the holder above names a container that is gone;"
    echo "    the daemon reclaims a foreign container-shaped holder on its OWN next boot (W1-T978)."
    echo "    This script does not act on that — read it, or let the next boot decide."
  fi
  if [ -d "${INFLIGHT_DIR}" ]; then
    for f in "${INFLIGHT_DIR}"/*.lock; do
      [ -e "${f}" ] || continue
      any=1
      echo "recycle-container: ${f} is PRESENT — printed, never deleted:"
      sed 's/^/    /' "${f}" 2>/dev/null || echo "    (unreadable)"
    done
  fi
  if [ "${any}" -eq 0 ]; then
    echo "recycle-container: no blocking locks under ${STATE_DIR}/state"
  fi
}
print_blocking_locks

# ── 3. CAPTURE EVERY DECLARED RUNTIME VARIABLE — BEFORE TOUCHING ANYTHING, NOT MERELY BEFORE
#      docker rm — AND REFUSE IF THE CONTAINER CARRIES ONE THIS RECYCLE DOES NOT DECLARE ─────────
# `deploy/entrypoint.sh` reads GH_TOKEN from the ENVIRONMENT at call time and writes it nowhere on
# disk, by design — so once the container that carries it is gone, an operator is the only way to
# get it back. That applies to every name in RMD_DAEMON_RUNTIME_ENV_VARS, not GH_TOKEN alone (it
# only ever named GH_TOKEN because GH_TOKEN was the only one that existed the day it was written —
# see deploy/runtime-env-vars.sh). This is the FIRST check that can refuse, ahead of even the pull,
# because a pull is reversible (re-run it) and a removed container's only copy of a runtime
# variable is not.
CONTAINER_EXISTS=0
# W1-T3595: `declare -A CAPTURED=()` / `declare -A CAPTURED_SOURCE=()` were Bash-4-only — see the
# BASH 3.2 PORTABILITY note near the top of this file. Every key ever stored here is one of the
# fixed, already-validated identifiers in RMD_DAEMON_RUNTIME_ENV_VARS, so a per-key indirect
# variable is exactly equivalent to an associative-array lookup by that key.
CAPTURED_set() { printf -v "CAPTURED__$1" '%s' "$2"; }
CAPTURED_get() { local ref="CAPTURED__$1"; printf '%s' "${!ref-}"; }
# W1-T2553: which source each captured value actually came from — "container", "shell" or
# "neither". Exists so the refusal below can NAME what it consulted rather than assert it; the old
# message claimed the shell had nothing without ever having read it.
CAPTURED_SOURCE_set() { printf -v "CAPTURED_SOURCE__$1" '%s' "$2"; }
CAPTURED_SOURCE_get() { local ref="CAPTURED_SOURCE__$1"; printf '%s' "${!ref-}"; }

# W1-T9500: RMD_INSTANCE_NAME is THIS script's own derived name, set from --instance at the
# replacement `docker run` below and never captured: a container carrying it is one a recycle
# named, not drift. It is not in deploy/runtime-env-vars.sh, whose lists are pass-through and
# scratch-derived names. GLIBC_TUNABLES is the same kind (operator ruling 2026-10-19): the resource
# policy's build args set it at every launch, so it is never captured and carrying it is not drift.
# RMD_SERVE_API_URL is the same kind (W1-T16747): every replacement launch sets it from SERVE_API_URL.
is_declared_runtime_var() {
  local needle="$1" candidate
  if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ] || [ "${SELECTED_REGISTRY_LEAVING}" = 1 ]; then
    case "$needle" in RMD_INSTANCE_REGISTRY|RMD_INSTANCE_REGISTRY_DIGEST|RMD_INSTANCE_REGISTRY_FILE_BINDING|RMD_SELECTED_INSTANCE_REGISTRY) return 0 ;; esac
  fi
  # The selected path's presence is classified by the bounded mount/state reader below. Do not
  # turn it into unrelated runtime drift before that reader can issue its selection-specific refusal.
  if [ "${SELECTED_REGISTRY_ENV_PRESENT:-0}" = 1 ] && [ "${needle}" = RMD_SELECTED_INSTANCE_REGISTRY ]; then
    return 0
  fi
  for candidate in "${RMD_DAEMON_RUNTIME_ENV_VARS[@]}" "${RMD_DERIVED_RUNTIME_ENV_VARS[@]-}" RMD_INSTANCE_NAME GLIBC_TUNABLES RMD_SERVE_API_URL; do
    [ "${candidate}" = "${needle}" ] && return 0
  done
  return 1
}

if docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1; then
  CONTAINER_EXISTS=1

  # The container's full runtime env, one NAME=VALUE per line. The `{{println}}` form emits a
  # trailing empty element (a real blind spot, named rather than assumed away — deploy/runtime-env-vars.sh
  # and W1-T1069's rationale), dropped here by the blank-line filter.
  CONTAINER_ENV_RAW="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
  CONTAINER_ENV_LINES=()
  # Record only presence here; the selection path is consumed later only by the explicit leave path.
  SELECTED_REGISTRY_ENV_PRESENT=0
  while IFS= read -r line || [ -n "${line}" ]; do
    CONTAINER_ENV_LINES+=("${line}")
    case "${line}" in RMD_SELECTED_INSTANCE_REGISTRY=*) SELECTED_REGISTRY_ENV_PRESENT=1 ;; esac
  done < <(printf '%s\n' "${CONTAINER_ENV_RAW}" | sed '/^$/d')

  # The container's OWN image env — subtracted below to find what is genuinely runtime-set. Read via
  # `.Image`, the id this container was created from. `.Config.Image` is a tag that any instance's
  # pull re-points: after a Node base bump the first instance recycled, and every later one read
  # the NEW image's NODE_VERSION against its own and refused (2026-10-07).
  IMAGE_ENV_LINES=()
  IMAGE_ENV_KNOWN=0
  CONTAINER_IMAGE_REF="$(docker inspect --format '{{.Image}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
  if [ -n "${CONTAINER_IMAGE_REF}" ]; then
    if IMAGE_ENV_RAW="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "${CONTAINER_IMAGE_REF}" 2>/dev/null)"; then
      IMAGE_ENV_KNOWN=1
      while IFS= read -r line || [ -n "${line}" ]; do
        IMAGE_ENV_LINES+=("${line}")
      done < <(printf '%s\n' "${IMAGE_ENV_RAW}" | sed '/^$/d')
    fi
  fi

  # ── THE DRIFT CHECK: a runtime NAME this recycle does not declare REFUSES, and names it ────────
  # Run this before selection-specific refusal paths so unrelated undeclared runtime state keeps its existing remedy.
  # A variable is RUNTIME-SET when its NAME is absent from the image env, OR its VALUE differs from
  # the image's own — a runtime value that SHADOWS an image name (e.g. `-e HOME=/other`) is still
  # runtime-set even though the name matches, and a name-only diff would miss it. Comparing values
  # never prints one. Skipped, not assumed clean, when the image env itself could not be read.
  UNDECLARED_RUNTIME_VARS=""
  if [ "${IMAGE_ENV_KNOWN}" -eq 1 ]; then
    # Bash 3.2 treats even `array=()` as unbound under `set -u`; keep a legitimately empty
    # runtime-env list as zero iterations rather than turning the safety check into an abort.
    for line in "${CONTAINER_ENV_LINES[@]-}"; do
      name="${line%%=*}"
      [ -n "${name}" ] || continue
      image_has_name=0
      image_value=""
      # The image may deliberately declare no environment at all. The same Bash-3.2 nounset
      # behavior applies here, so an empty image env must mean "no matching name", not abort.
      for iline in "${IMAGE_ENV_LINES[@]-}"; do
        case "${iline}" in
          "${name}="*) image_has_name=1; image_value="${iline#*=}" ;;
        esac
      done
      # Declared names cannot trigger this refusal; do not read their values in the drift scan.
      if is_declared_runtime_var "${name}"; then continue; fi
      value="${line#*=}"
      if [ "${image_has_name}" -eq 0 ] || [ "${value}" != "${image_value}" ]; then
        if ! is_declared_runtime_var "${name}"; then
          UNDECLARED_RUNTIME_VARS="${UNDECLARED_RUNTIME_VARS}${UNDECLARED_RUNTIME_VARS:+, }${name}"
        fi
      fi
    done
  else
    echo "recycle-container: NOTE — could not read ${CONTAINER_NAME}'s own image env; the undeclared-runtime-variable check is skipped this run." >&2
  fi

  if [ -n "${UNDECLARED_RUNTIME_VARS}" ]; then
    recycle_reason "recycle-container: REFUSING — ${CONTAINER_NAME} carries a runtime variable this recycle does not declare: ${UNDECLARED_RUNTIME_VARS}" >&2
    echo "  Add it to RMD_DAEMON_RUNTIME_ENV_VARS in deploy/runtime-env-vars.sh, or the recycle would" >&2
    echo "  silently drop it on the next replacement — the exact defect W1-T1069 closes. NOTHING has" >&2
    echo "  been touched." >&2
    exit 1
  fi

  # W1-T11431: a carried selection name without its mount points the daemon at a file that is gone, and only a named
  # selection re-creates that mount. W1-T11454: a bare recycle therefore reads ONLY the Mounts subsection, never a path
  # from the environment, requires one read-only bind at the registry destination, and re-runs once with that source as
  # its selection, so every reader and launch check still applies. All of this precedes the lock and PAUSE. Prints no source.
  if [ "${SELECTED_REGISTRY_ACTIVE}" != 1 ]; then
    selection_file="${SELECTED_REGISTRY_CONTAINER_FILE:-/home/node/.config/remudero/selected-registry.yaml}"
    selection_remedy="Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy/recycle-container.sh --instance ${INSTANCE_NAME:-<instance>}, or add --leave-selected-registry with no selection to leave it."
    if ! live_registry_mounts="$(selected_registry_docker_read inspect --format '{{range .Mounts}}{{printf "%s\t%s\t%t\t%s\n" .Source .Destination .RW .Type}}{{end}}' "${CONTAINER_NAME}")"; then
      recycle_reason "recycle-container: REFUSING -- selected registry mounts of ${CONTAINER_NAME} are unreadable; NOTHING has been touched." >&2
      echo "  ${selection_remedy}" >&2
      exit 1
    fi
    selection_rows="$(printf '%s\n' "${live_registry_mounts}" | awk -F'\t' -v dst="${selection_file}" '$2 == dst')"
    selection_count="$(printf '%s' "${selection_rows}" | grep -c . || true)"
    selection_source="$(printf '%s\n' "${selection_rows}" | cut -f1)"
    selection_state=""
    catalog_state=""
    if [ "${LEAVE_SELECTED_REGISTRY}" = 1 ]; then
      selected_env=""
      selected_env_count=0
      digest_env=""
      digest_env_count=0
      binding_env=""
      binding_env_count=0
    fi
    for line in "${CONTAINER_ENV_LINES[@]-}"; do
      case "${line}" in
        RMD_SELECTED_INSTANCE_REGISTRY=*)
          selection_state=1
          if [ "${LEAVE_SELECTED_REGISTRY}" = 1 ]; then selected_env="${line#*=}"; selected_env_count=$((selected_env_count + 1)); fi
          ;;
        RMD_INSTANCE_REGISTRY_DIGEST=*)
          selection_state=1
          if [ "${LEAVE_SELECTED_REGISTRY}" = 1 ]; then digest_env="${line#*=}"; digest_env_count=$((digest_env_count + 1)); fi
          ;;
        RMD_INSTANCE_REGISTRY_FILE_BINDING=*)
          selection_state=1
          if [ "${LEAVE_SELECTED_REGISTRY}" = 1 ]; then binding_env="${line#*=}"; binding_env_count=$((binding_env_count + 1)); fi
          ;;
        RMD_INSTANCE_REGISTRY=*) catalog_state=1 ;;
      esac
    done
    if [ "${LEAVE_SELECTED_REGISTRY}" = 1 ]; then
      if [ -n "${catalog_state}" ]; then
        recycle_reason "recycle-container: REFUSING -- leaving this selected registry would retain RMD_INSTANCE_REGISTRY and reactivate its selected-reader fallback (catalog_fallback); NOTHING has been touched." >&2
        echo "  Remedy: keep the qualified selection active; this catalog combination has no safe leave command under the current compatibility contract." >&2
        exit 1
      fi
      if [ "${selection_count}" -gt 0 ] || [ -n "${selection_state}" ]; then
        if [ "${selection_count}" -ne 1 ] || [ "$(printf '%s\n' "${selection_rows}" | cut -f3,4)" != "false"$'\t'"bind" ] \
          || [ "${selection_source#/}" = "${selection_source}" ] \
          || [ "${selected_env_count}" -ne 1 ] || [ "${selected_env}" != "${selection_file}" ] \
          || [ "${digest_env_count}" -ne 1 ] || [ "${#digest_env}" -ne 64 ] || [[ "${digest_env}" == *[!a-f0-9]* ]] \
          || [ "${binding_env_count}" -ne 1 ] || [ "${#binding_env}" -ne 64 ] || [[ "${binding_env}" == *[!a-f0-9]* ]]; then
          recycle_reason "recycle-container: REFUSING -- selected registry state is not one qualified packet that can be left safely (leave_unqualified); NOTHING has been touched." >&2
          echo "  ${selection_remedy}" >&2
          exit 1
        fi
        if ! leave_packet="$(SELECTED_REGISTRY_READER_ROOT="${SCRIPT_DIR%/deploy}" SELECTED_REGISTRY_NAME="${INSTANCE_NAME}" \
          SELECTED_REGISTRY_INPUT="${selection_source}" SELECTED_REGISTRY_DIGEST="${digest_env}" selected_registry_packet)" \
          || [ "$(printf '%s\n' "${leave_packet}" | sed -n '3p')" != "${digest_env}" ] \
          || [ "$(printf '%s\n' "${leave_packet}" | sed -n '5p')" != "${binding_env}" ]; then
          recycle_reason "recycle-container: REFUSING -- selected registry packet does not match its mounted file and runtime binding (leave_unqualified); NOTHING has been touched." >&2
          echo "  ${selection_remedy}" >&2
          exit 1
        fi
        SELECTED_REGISTRY_LEAVING=1
      fi
    elif [ "${selection_count}" -eq 0 ]; then
      if [ -n "${selection_state}" ]; then
        recycle_reason "recycle-container: REFUSING -- ${CONTAINER_NAME} carries selected registry state with no qualifying mount; NOTHING has been touched." >&2
        echo "  ${selection_remedy}" >&2
        exit 1
      fi
    else
      if [ "${selection_count}" -ne 1 ] || [ "$(printf '%s\n' "${selection_rows}" | cut -f3,4)" != "false"$'\t'"bind" ] \
        || [ "${selection_source#/}" = "${selection_source}" ] || [ -n "${RMD_RECYCLE_SELECTION_INHERITED:-}" ]; then
        recycle_reason "recycle-container: REFUSING -- selected registry mount of ${CONTAINER_NAME} is not one read-only bind this recycle can inherit; NOTHING has been touched." >&2
        echo "  ${selection_remedy}" >&2
        exit 1
      fi
      echo "recycle-container: inheriting ${CONTAINER_NAME}'s selected registry mount (source withheld)"
      RMD_RECYCLE_SELECTION_INHERITED=1 RMD_SELECTED_INSTANCE_REGISTRY="${selection_source}" exec bash "${BASH_SOURCE[0]:-$0}" \
        ${RECYCLE_ORIGINAL_ARGS[@]+"${RECYCLE_ORIGINAL_ARGS[@]}"} ${registry_shadow_session:+--selected-registry-shadow "${registry_shadow_session}"} \
        ${registry_shadow_pin:+--selected-registry-pin "${registry_shadow_pin}"}
    fi
  fi

  # W1-T2553: FALL BACK TO THE SHELL WHEN THE CONTAINER'S VALUE IS EMPTY. This loop used to read
  # ONLY the container, and the shell fallback lived in the `else` branch below — reachable solely
  # when NO container exists. That was fine while containers were started carrying a token, and
  # became a permanent deadlock the moment W1-T2311 began creating them with `-e GH_TOKEN=` EMPTY
  # on purpose: `val` is then "" forever, the refusal below fires on every recycle after the first,
  # and exporting GH_TOKEN in the shell — the one remedy the refusal itself recommends — cannot
  # help, because nothing in this branch ever looks there. The same shape applies to every declared
  # runtime variable, GH_APP_* included, which is why the fallback is per-NAME rather than special
  # -cased to the token.
  #
  # PRECEDENCE IS DELIBERATE AND UNCHANGED IN THE ONLY CASE THAT MATTERED BEFORE: a NON-EMPTY
  # container value still wins, so a live container's own runtime value is never silently replaced
  # by a stale shell export. The shell is consulted only where the container offers nothing.
  # CAPTURED_SOURCE records which source each name actually came from, so the refusal below can
  # name what it consulted instead of asserting it.
  for name in "${RMD_DAEMON_RUNTIME_ENV_VARS[@]}"; do
    if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ]; then
      case "${name}" in
        RMD_INSTANCE_REGISTRY_DIGEST|RMD_INSTANCE_REGISTRY_FILE_BINDING)
          CAPTURED_set "${name}" ""
          CAPTURED_SOURCE_set "${name}" "registry"
          continue
          ;;
      esac
    fi
    val=""
    for line in "${CONTAINER_ENV_LINES[@]-}"; do
      case "${line}" in
        "${name}="*) val="${line#*=}" ;;
      esac
    done
    if [ -n "${val}" ]; then
      CAPTURED_SOURCE_set "${name}" "container"
    else
      val="${!name-}"
      if [ -n "${val}" ]; then
        CAPTURED_SOURCE_set "${name}" "shell"
      else
        CAPTURED_SOURCE_set "${name}" "neither"
      fi
    fi
    CAPTURED_set "${name}" "${val}"
  done
else
  # No container by this name yet (first-ever run on a fresh host) — the only place a declared
  # runtime variable can come from is this shell's own environment.
  for name in "${RMD_DAEMON_RUNTIME_ENV_VARS[@]}"; do
    CAPTURED_set "${name}" "${!name-}"
    CAPTURED_SOURCE_set "${name}" "$([ -n "${!name-}" ] && echo shell || echo neither)"
  done
fi

# W1-T4198: THE REGISTRY'S APP IDENTITY AND HEAP SIZE ARE THE INSTANCE'S DECLARED CONFIGURATION, SO
# THEY WIN OVER A CAPTURED VALUE. They were validated at parse time and then dropped, so a fresh
# instance booted with no GitHub App identity and no heap ceiling until an operator typed them in.
# Applied here, after the capture and before the App-auth probe below, so that probe and the
# `docker run` both read the registry's value. A field the registry does not declare changes
# nothing: the captured value (container, else shell) is carried exactly as before. NODE_OPTIONS
# keeps every other flag the container carried and replaces only the heap flag.
if [ -n "${INSTANCE_NAME}" ]; then
  if [ -n "${gh_app_id}" ]; then CAPTURED_set GH_APP_ID "${gh_app_id}"; CAPTURED_SOURCE_set GH_APP_ID registry; fi
  if [ -n "${gh_app_installation_id}" ]; then CAPTURED_set GH_APP_INSTALLATION_ID "${gh_app_installation_id}"; CAPTURED_SOURCE_set GH_APP_INSTALLATION_ID registry; fi
  if [ -n "${gh_app_private_key_path}" ]; then CAPTURED_set GH_APP_PRIVATE_KEY_PATH "${gh_app_private_key_path}"; CAPTURED_SOURCE_set GH_APP_PRIVATE_KEY_PATH registry; fi
  if [ -n "${max_old_space_mb}" ]; then
    node_options_merged=""
    read -r -a node_options_words <<<"$(CAPTURED_get NODE_OPTIONS)"
    for word in "${node_options_words[@]-}"; do
      case "${word}" in
        ""|--max-old-space-size=*|--max_old_space_size=*) : ;;
        *) node_options_merged="${node_options_merged:+${node_options_merged} }${word}" ;;
      esac
    done
    CAPTURED_set NODE_OPTIONS "${node_options_merged:+${node_options_merged} }--max-old-space-size=${max_old_space_mb}"
    CAPTURED_SOURCE_set NODE_OPTIONS registry
  fi
fi

# OPERATOR RULING 2026-10-19: the daemons' memory flags. A recycle CARRIES the outgoing container's
# NODE_OPTIONS, so without this merge the flags would reach only a container the launcher creates.
# deploy/resource-policy.sh replaces any earlier semi-space flag and keeps every other word, the heap
# ceiling included. Absent (an isolated fixture copy), NODE_OPTIONS is carried exactly as before.
if [ -f "${SCRIPT_DIR:-}/resource-policy.sh" ]; then
  # shellcheck source=./resource-policy.sh
  . "${SCRIPT_DIR}/resource-policy.sh"
  CAPTURED_set NODE_OPTIONS "$(resource_policy_node_options "$(CAPTURED_get NODE_OPTIONS)")"
fi

# W1-T6160: THE ONE PLACE A SHELL AUTHOR SUPERSEDES THE OUTGOING CONTAINER'S. Only the explicit,
# preflighted commissioning mode reaches this; without it the capture above keeps W1-T3454's
# container-first precedence untouched. The pair rides the declared RMD_GIT_AUTHOR_* names, so the
# replacement's own environment is what a later ordinary recycle captures and preserves.
if [ "${COMMISSION_GIT_AUTHOR}" = "1" ]; then
  CAPTURED_set RMD_GIT_AUTHOR_NAME "${COMMISSION_AUTHOR_NAME}"
  CAPTURED_SOURCE_set RMD_GIT_AUTHOR_NAME commission
  CAPTURED_set RMD_GIT_AUTHOR_EMAIL "${COMMISSION_AUTHOR_EMAIL}"
  CAPTURED_SOURCE_set RMD_GIT_AUTHOR_EMAIL commission
  echo "recycle-container: git author commissioning — RMD_GIT_AUTHOR_NAME/RMD_GIT_AUTHOR_EMAIL from this shell supersede the outgoing container's (values not printed)"
fi

CAPTURED_TOKEN="$(CAPTURED_get GH_TOKEN)"

# ── 3.5. THE CASH CREDENTIAL MUST HAVE A DURABLE, SAFE HOST HOME ──────────────────────────────
# W1-T3728: an outgoing container is not a credential store. The cash adapter needs a key after a
# replacement, so take it from a host-only file rather than trusting a possibly absent (or stale)
# container value. The requirement is conditional on the configuration which actually enables the
# blocked-auction cash fallback: old Claude-only installations deliberately have no provider config
# mount, and manufacturing a secret requirement for them would turn a backwards-compatible recycle
# into an unrelated outage. A configured cash fallback, by contrast, always refuses before even an
# image pull. The value never appears in output or a path mounted into the replacement container.
CASH_KEY_REQUIRED=0
CASH_CONFIG_PATH="${CONTAINER_CONFIG_DIR}/config.json"
if [ -f "${CASH_CONFIG_PATH}" ]; then
  if CASH_KEY_CONFIG_STATE="$(node -e '
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const workers = config.workerProviders ?? {};
const enabled = Array.isArray(workers.enabled) ? workers.enabled : [];
const cashEnabled = enabled.includes("cash") || enabled.includes("openweight");
process.stdout.write(workers.cashFallbackWhenBlocked === true && cashEnabled ? "required" : "not-required");
' "${CASH_CONFIG_PATH}" 2>/dev/null)"; then :
  else
    recycle_reason "recycle-container: REFUSING — could not read the mounted provider configuration." >&2
    echo "  ${CASH_CONFIG_PATH} is present but not parseable; ${CONTAINER_NAME} is untouched." >&2
    exit 1
  fi
  if [ "${CASH_KEY_CONFIG_STATE}" = "required" ]; then
    CASH_KEY_REQUIRED=1
  fi
fi

if [ "${CASH_KEY_REQUIRED}" -eq 1 ]; then
  CASH_KEY_PATH="${RMD_OPENWEIGHT_API_KEY_PATH}"
  CASH_KEY_MODE=""
  if [ -L "${CASH_KEY_PATH}" ] || [ ! -f "${CASH_KEY_PATH}" ] || [ ! -r "${CASH_KEY_PATH}" ]; then
    recycle_reason "recycle-container: REFUSING — the durable Azure cash key is absent or unsafe." >&2
    echo "  Expected one readable, regular, mode-0600 line at ${CASH_KEY_PATH}; ${CONTAINER_NAME} is untouched." >&2
    exit 1
  fi
  if CASH_KEY_MODE="$(stat -c '%a' "${CASH_KEY_PATH}" 2>/dev/null)"; then :
  elif CASH_KEY_MODE="$(stat -f '%Lp' "${CASH_KEY_PATH}" 2>/dev/null)"; then :
  else
    CASH_KEY_MODE=""
  fi
  if [ "${CASH_KEY_MODE}" != "600" ]; then
    recycle_reason "recycle-container: REFUSING — the durable Azure cash key is absent or unsafe." >&2
    echo "  Expected one readable, regular, mode-0600 line at ${CASH_KEY_PATH}; ${CONTAINER_NAME} is untouched." >&2
    exit 1
  fi
  CASH_KEY_LINES="$(awk 'NF { count++; last=$0 } END { if (count == 1) print last; else exit 1 }' "${CASH_KEY_PATH}" 2>/dev/null || true)"
  if [ -z "${CASH_KEY_LINES}" ]; then
    recycle_reason "recycle-container: REFUSING — the durable Azure cash key is absent or unsafe." >&2
    echo "  Expected one readable, regular, mode-0600 line at ${CASH_KEY_PATH}; ${CONTAINER_NAME} is untouched." >&2
    exit 1
  fi
  # CRLF is an on-disk representation detail; the container receives the key without its record
  # delimiter. Do not trim any other byte -- API keys are opaque values.
  CASH_KEY_LINES="${CASH_KEY_LINES%$'\r'}"
  CAPTURED_set RMD_OPENWEIGHT_API_KEY "${CASH_KEY_LINES}"
  CAPTURED_SOURCE_set RMD_OPENWEIGHT_API_KEY "durable-host-secret"
fi

# The second account is optional. Keep a captured value; otherwise recover its host-only key
# through the same regular-file, mode-0600 and one-nonempty-line checks used at boot.
read_eastus_cash_secret() {
  local path="$1" mode value
  [ -f "$path" ] && [ ! -L "$path" ] && [ -r "$path" ] || return 1
  if mode="$(stat -c '%a' "$path" 2>/dev/null)"; then :
  elif mode="$(stat -f '%Lp' "$path" 2>/dev/null)"; then :
  else mode=""; fi
  [ "$mode" = 600 ] || return 1
  value="$(awk 'NF { count++; last=$0 } END { if (count == 1) print last; else exit 1 }' "$path" 2>/dev/null)" || return 1
  value="${value%$'\r'}"
  [ -n "$value" ] || return 1
  printf '%s' "$value"
}
if [ -z "$(CAPTURED_get RMD_CASH_EASTUS_API_KEY)" ]; then
  if EASTUS_CASH_KEY="$(read_eastus_cash_secret "$RMD_CASH_EASTUS_API_KEY_PATH")"; then
    CAPTURED_set RMD_CASH_EASTUS_API_KEY "$EASTUS_CASH_KEY"
    CAPTURED_SOURCE_set RMD_CASH_EASTUS_API_KEY durable-host-secret
  else
    echo "recycle-container: RMD_CASH_EASTUS_API_KEY: eastus cash key unavailable; that deployment stays unavailable" >&2
  fi
fi
echo "recycle-container: RMD_CASH_EASTUS_API_KEY captured from $(CAPTURED_SOURCE_get RMD_CASH_EASTUS_API_KEY) (name only)"

# ── APP AUTH IS A DURABLE CREDENTIAL, SO THE GH_TOKEN REFUSAL DOES NOT APPLY TO IT ──────────────
# The refusal below exists for exactly ONE reason, stated in its own text: GH_TOKEN lives only in
# the outgoing container's environment and is never written to disk, so removing that container
# without having captured it DESTROYS THE ONLY COPY. THAT PREMISE IS FALSE UNDER APP AUTH. There
# the credential the daemon actually uses is MINTED, per boot, by `refreshInstallationToken`
# (src/lib/github-app.ts) from three inputs that all OUTLIVE the container: two ids carried across
# by the capture loop above, and a private key that is a FILE on the operator's host, bind-mounted
# in below. Nothing is lost by removing the container, so the refusal has nothing left to protect.
#
# LEFT UNFIXED IT DEMANDS A CREDENTIAL THE FLEET NO LONGER USES, AND THEN THROWS IT AWAY. W1-T2311
# made the incoming container's GH_TOKEN deliberately EMPTY (`-e GH_TOKEN=`, see the RUN_ENV_ARGS
# loop below), so every recycle after it captured empty from the container and refused — and the
# value an operator typed to get past the refusal was DISCARDED by that same loop a hundred lines
# later, never reaching the daemon. MEASURED 2026-09-01: the operator was pasting a live personal
# token into a shell, repeatedly, for a variable whose only remaining use was satisfying this test.
# That is the whole harm — a gate cannot be "merely redundant" when getting past it is what puts a
# standing credential on a terminal.
#
# THE PROBE IS THE KEY FILE ITSELF, NOT THE VARIABLE THAT NAMES IT. `GH_APP_PRIVATE_KEY_PATH` is a
# CONTAINER path; from this shell the file is reachable only through the bind mount, so the path is
# translated back to its host side before being tested. Testing the variable alone would accept a
# path pointing at nothing and hand the next daemon an unmintable config — the silent
# `{ armed: false }` return in `startInstallationTokenRefresh` — which is precisely the failure this
# script exists to catch BEFORE the container is removed. A path under NEITHER bind mount cannot be
# verified from here at all and is NOT accepted: fail closed, and name which of the three inputs was
# missing rather than reporting a bare "no".
app_auth_host_path() {
  # Translate a container-side path to its host side via the two bind mounts created below. Prints
  # NOTHING when the path lies under neither, which the caller treats as unverifiable.
  case "$1" in
    "${CRED_MOUNT_DEST}"/*) printf '%s/%s\n' "${CRED_DIR}" "${1#"${CRED_MOUNT_DEST}"/}" ;;
    "${STATE_MOUNT_DEST}"/*) printf '%s/%s\n' "${STATE_DIR}" "${1#"${STATE_MOUNT_DEST}"/}" ;;
    *) : ;;
  esac
}

APP_AUTH_MISSING=""
APP_KEY_HOST=""
APP_PRIVATE_KEY_ARGS=()
app_auth_note() { APP_AUTH_MISSING="${APP_AUTH_MISSING}${APP_AUTH_MISSING:+; }$1"; }
[ -n "$(CAPTURED_get GH_APP_ID)" ] || app_auth_note "GH_APP_ID is not set"
[ -n "$(CAPTURED_get GH_APP_INSTALLATION_ID)" ] || app_auth_note "GH_APP_INSTALLATION_ID is not set"
CAPTURED_APP_KEY_PATH="$(CAPTURED_get GH_APP_PRIVATE_KEY_PATH)"
if [ -n "${RMD_GH_APP_PRIVATE_KEY_HOST_PATH:-}" ]; then
  if [ ! -r "${SCRIPT_DIR}/app-private-key-mount.sh" ]; then
    recycle_reason "recycle-container: REFUSING -- explicit App key mount helper is unavailable." >&2
    exit 1
  fi
  . "${SCRIPT_DIR}/app-private-key-mount.sh"
  app_private_key_mount_args "$RMD_GH_APP_PRIVATE_KEY_HOST_PATH" "$CAPTURED_APP_KEY_PATH" || exit 1
  APP_KEY_HOST="$RMD_GH_APP_PRIVATE_KEY_HOST_PATH"
  RUNTIME_CONTRACT_EXPECT_ARGS+=(--expect "$APP_KEY_HOST" "$CAPTURED_APP_KEY_PATH" ro)
fi
if [ -z "${CAPTURED_APP_KEY_PATH}" ]; then
  app_auth_note "GH_APP_PRIVATE_KEY_PATH is not set"
else
  [ -n "$APP_KEY_HOST" ] || APP_KEY_HOST="$(app_auth_host_path "${CAPTURED_APP_KEY_PATH}")"
  if [ -z "${APP_KEY_HOST}" ]; then
    app_auth_note "GH_APP_PRIVATE_KEY_PATH (${CAPTURED_APP_KEY_PATH}) is under neither bind mount, so this shell cannot verify the key exists"
  elif [ ! -s "${APP_KEY_HOST}" ]; then
    app_auth_note "the App private key is missing or empty on this host at ${APP_KEY_HOST}"
  fi
fi

if [ -n "${CAPTURED_TOKEN}" ]; then
  GH_TOKEN_SOURCE="$(CAPTURED_SOURCE_get GH_TOKEN)"
  echo "recycle-container: GH_TOKEN captured from ${GH_TOKEN_SOURCE:-unknown}"
elif [ -z "${APP_AUTH_MISSING}" ]; then
  echo "recycle-container: no GH_TOKEN captured, and NONE IS NEEDED — App auth is fully configured."
  echo "recycle-container:   GH_APP_ID and GH_APP_INSTALLATION_ID carried across; private key readable at ${APP_KEY_HOST}."
  echo "recycle-container:   The daemon mints its own installation token at boot (src/lib/github-app.ts)."
else
  # W1-T2553: NAME THE SOURCES ACTUALLY CONSULTED. The old wording asserted "and this shell has none
  # either" from the container branch, which had never read the shell at all — an unfalsifiable
  # claim in a refusal, and the reason an operator who DID export GH_TOKEN was told the export had
  # not worked. Both sources are now genuinely read above, and this names each one's own result.
  recycle_reason "recycle-container: REFUSING — no GH_TOKEN could be captured, and App auth is not usable either." >&2
  if [ "${CONTAINER_EXISTS}" -eq 1 ]; then
    echo "  Consulted ${CONTAINER_NAME}'s own environment: no GH_TOKEN (or empty)." >&2
    echo "  Consulted this shell: $([ -n "${GH_TOKEN-}" ] && echo "GH_TOKEN is set but empty" || echo "GH_TOKEN is not set")." >&2
    echo "  NOTHING has been touched — removing the container now would discard the only copy of a" >&2
    echo "  credential that is never written to disk (deploy/entrypoint.sh)." >&2
  else
    echo "  Consulted this shell (${CONTAINER_NAME} does not exist yet): $([ -n "${GH_TOKEN-}" ] && echo "GH_TOKEN is set but empty" || echo "GH_TOKEN is not set")." >&2
  fi
  echo "  App auth was checked as the durable alternative and is unusable: ${APP_AUTH_MISSING}." >&2
  echo "  FIX THE APP INPUTS — that is the path that needs no token in this shell, ever again." >&2
  echo "  Or, as a one-off, export GH_TOKEN in this shell and re-run." >&2
  exit 1
fi

# ── W1-T2311: THE CAPTURE ABOVE IS READ, NEVER RE-BOOTED AS THE DAEMON'S OWN DEFAULT ────────────
# MEASURED 2026-08-26: `docker inspect` (above) reports only the STATIC config a container was
# started with — it never sees `refreshInstallationToken` (src/lib/github-app.ts) mutating
# `process.env.GH_TOKEN` inside the running daemon. So no matter how many times a daemon
# successfully refreshed onto an App-minted token, this capture always read back the ORIGINAL
# boot-time personal token, and every past recycle re-booted the NEXT container on that same
# standing PAT forever — the container's boot env carried the operator's own token as its
# DEFAULT credential, not as a fallback. The capture and its refusal above are UNCHANGED: an
# operator never silently loses the only copy of a token that is never written to disk. What
# changes is what happens to it below — it is no longer forwarded into the new container's own
# environment (see the RUN_ENV_ARGS loop), so the new daemon's default credential is no longer a
# personal token (remedy (a); see src/lib/github-app.ts's own W1-T2311 decision record for why
# remedy (b) — refusing rather than degrading — was not taken instead).
#
# THE OPERATOR READ PATH THIS DISPLACES, NAMED RATHER THAN LEFT IMPLICIT. An operator who needs a
# working `gh`/`git` inside the recycled container no longer gets one baked into its boot
# environment. Supply your OWN token per invocation instead — the fleet never holds it for you:
#   docker exec -e GH_TOKEN=<your own token> ${CONTAINER_NAME} gh ...
# `docker exec -e` sets the variable for that one exec'd process only; it never touches the
# container's own configured environment, so nothing is left standing for the next recycle to
# re-capture and re-propagate. This is the operator read path for interactive debugging.

# Names only, never values (same discipline as the line above) — the rest of the declared list that
# actually had something to carry across this recycle.
OTHER_CAPTURED_NAMES=""
for name in "${RMD_DAEMON_RUNTIME_ENV_VARS[@]}"; do
  [ "${name}" = "GH_TOKEN" ] && continue
  [ -n "$(CAPTURED_get "${name}")" ] || continue
  OTHER_CAPTURED_NAMES="${OTHER_CAPTURED_NAMES}${OTHER_CAPTURED_NAMES:+, }${name}"
done
if [ -n "${OTHER_CAPTURED_NAMES}" ]; then
  echo "recycle-container: also carrying: ${OTHER_CAPTURED_NAMES} (names only — see deploy/runtime-env-vars.sh)"
else
  echo "recycle-container: no other declared runtime variable had a value to carry"
fi

# The full docker-run `-e` argument list, built from the declared names rather than retyped —
# EVERY declared name is passed (even when its captured value is empty), matching the shape
# RMD_RESTART_THROTTLE_S already had before this change and never re-passing anything the image
# itself already supplies (PATH, NODE_VERSION, ... are never in RMD_DAEMON_RUNTIME_ENV_VARS).
#
# GH_TOKEN IS THE ONE DECLARED NAME DELIBERATELY FORWARDED EMPTY (W1-T2311, see the note above).
# The NAME stays declared — a future runtime value would still be caught by the drift check above
# — but the VALUE just captured off the outgoing container is never handed to the incoming one, so
# the new daemon's default credential is no longer a personal token.
RUN_ENV_ARGS=()
for name in "${RMD_DAEMON_RUNTIME_ENV_VARS[@]}"; do
  if [ "${name}" = "GH_TOKEN" ]; then
    RUN_ENV_ARGS+=(-e "GH_TOKEN=")
  elif [ "${name}" = "RMD_CASH_EASTUS_API_KEY" ]; then
    export RMD_CASH_EASTUS_API_KEY="$(CAPTURED_get "${name}")"
    RUN_ENV_ARGS+=(-e "${name}")
  elif [ "${name}" = "RMD_INSTANCE_REGISTRY" ] || [ "${name}" = "RMD_INSTANCE_REGISTRY_DIGEST" ] || [ "${name}" = "RMD_INSTANCE_REGISTRY_FILE_BINDING" ]; then
    # W1-T11431: an empty value here reads as an invalid selection, so these three are never passed empty, and an
    # active selection is their one source (SELECTED_REGISTRY_LAUNCH_ARGS, shared with serve).
    if [ "${SELECTED_REGISTRY_LEAVING}" = 1 ] && { [ "${name}" != "RMD_INSTANCE_REGISTRY" ] \
      || [ "$(CAPTURED_get "${name}")" = "${SELECTED_REGISTRY_CONTAINER_FILE:-/home/node/.config/remudero/selected-registry.yaml}" ]; }; then
      continue # W1-T11454: qualified leave has no legacy catalog fallback to preserve.
    fi
    if [ "${SELECTED_REGISTRY_ACTIVE}" != 1 ] && [ -n "$(CAPTURED_get "${name}")" ]; then
      RUN_ENV_ARGS+=(-e "${name}=$(CAPTURED_get "${name}")")
    fi
  else
    RUN_ENV_ARGS+=(-e "${name}=$(CAPTURED_get "${name}")")
  fi
done

COMMISSION_PHASE="pull"

# ── 4. AUTHENTICATE, THEN PULL — A FAILURE HERE REFUSES AND NEVER STARTS ANYTHING ────────────────
# THE 2026-08-18 INCIDENT THIS SECTION EXISTS TO CLOSE: a pull failed with "authentication required"
# and the recycle went on to `docker run` anyway, silently relaunching whatever was already cached
# under this tag. The operator believed he had the new build and did not. So a pull failure is fatal
# here, full stop — nothing below this section may ever run after it.
# 4.0. ONE IMAGE RECYCLE PER HOST AT A TIME — PULL THROUGH RECLAIM HOLDS A HOST-WIDE LOCK, TAKEN BEFORE
# THE LOGIN AND THE PULL BELOW.
# MEASURED 2026-10-10: core pulled `:latest` (23a2f27e) at 04:27:07Z and drained for 17 minutes. In
# that window the site instance recycled twice (04:28, 04:38), and each site run's section-8
# `docker image prune -af` removed core's freshly pulled image — no container referenced it yet. Core's
# smoke then failed `No such image` at 04:44:42Z, and its PAUSE had held dispatch for nothing. The
# instances share one host, one docker store and one tag, so the window from `docker pull` to the
# reclaim is one critical section across ALL of them.
#
# SO A SCOPED RECYCLE (`--instance`, the supervised path every declared instance takes) holds a
# host-wide lock from before the pull until it exits. A second instance WAITS for it — before it pulls
# and before it pauses anything, so waiting never holds dispatch — and refuses past a bounded wait,
# naming the holder. Because the lock spans pull → smoke → swap → reclaim, no instance's prune can
# ever run while another instance holds a pulled-but-unswapped image.
#
# `mkdir`, NOT flock: atomic everywhere (bash 3.2, no util-linux needed), and the holder writes its
# pid so a lock whose holder died is PROVABLY stale (`kill -0` on the same host, same user) and is
# reclaimed with a printed line, never judged by age. Unscoped runs (first boot, manual one-offs)
# take no lock, as before. RMD_RECYCLE_HOST_LOCK names the lock; setting it also opts an unscoped run in.
HOST_RECYCLE_LOCK=""
if [ -n "${INSTANCE_NAME}" ] || [ -n "${RMD_RECYCLE_HOST_LOCK:-}" ]; then
  HOST_RECYCLE_LOCK="${RMD_RECYCLE_HOST_LOCK:-${HOME}/.local/state/remudero/recycle-container.lock}"
fi
HOST_RECYCLE_LOCK_HELD=0
HOST_RECYCLE_LOCK_WAIT_S="${RMD_RECYCLE_LOCK_WAIT_S:-2400}"
HOST_RECYCLE_LOCK_POLL_S="${RMD_RECYCLE_LOCK_POLL_S:-5}"
release_host_recycle_lock() {
  if [ "${HOST_RECYCLE_LOCK_HELD}" = "1" ]; then
    rm -f "${HOST_RECYCLE_LOCK}/holder" 2>/dev/null
    rmdir "${HOST_RECYCLE_LOCK}" 2>/dev/null
    HOST_RECYCLE_LOCK_HELD=0
  fi
  return 0
}
RECYCLE_TMPDIR="${TMPDIR:-/tmp}"
PULL_LOG=""
recycle_cleanup_tmp() {
  local exit_status=$?
  set +e
  trap '' PIPE
  # W1-T9409: an ERROR exit while nothing has been stopped takes this run's own PAUSE with it, as a
  # signal already does (W1-T5281). On 2026-10-14 a `set -e` abort (rc=2) in the wait left the PAUSE
  # holding core dispatch for ~2h45m. A no-op unless the file still holds the exact body this run wrote.
  if [ "${exit_status}" -ne 0 ] && [ "${RECYCLE_SIGNAL_PHASE:-}" = "waiting" ] && [ -n "${RECYCLE_PAUSE_BODY:-}" ] &&
     [ "$(cat "${PAUSE_FILE}" 2>/dev/null)" = "${RECYCLE_PAUSE_BODY}" ]; then
    # A caller that ignores SIGPIPE, as systemd makes its services do, turns a lost reader into this exit.
    hand_over_own_pause >&2 ||
      clear_own_pause "recycle-container: pause removed — the recycle exited ${exit_status} before stopping ${CONTAINER_NAME}, which is untouched and still running" >&2
  fi
  record_recycle_ended "${exit_status}"
  [ -n "${PULL_LOG}" ] && rm -f "${PULL_LOG}"
  [ -n "${COMMISSION_PROBE_FILE}" ] && rm -f "${COMMISSION_PROBE_FILE}"
  # W1-T12243: the stopped container that held the pulled image for the wait goes on every exit.
  [ -z "${RECYCLE_IMAGE_HOLD_ID}" ] || docker container rm "${RECYCLE_IMAGE_HOLD_ID}" >/dev/null 2>&1 ||
    echo "recycle-container: could not remove the image hold container ${RECYCLE_IMAGE_HOLD_ID}" >&2
  release_host_recycle_lock
  recycle_exit_receipts "${exit_status}"
  selected_registry_cleanup_diagnostics "${exit_status}"
  return 0
}
# W1-T6160: the cleanup also emits the commissioning receipt (a no-op unless --commission-git-author).
trap recycle_cleanup_tmp EXIT
recycle_phase lock_wait
if [ -n "${HOST_RECYCLE_LOCK}" ]; then
  mkdir -p "$(dirname "${HOST_RECYCLE_LOCK}")"
  lock_waited_s=0
  while :; do
    if mkdir "${HOST_RECYCLE_LOCK}" 2>/dev/null; then
      HOST_RECYCLE_LOCK_HELD=1
      printf '%s %s\n' "$$" "${INSTANCE_NAME:-unscoped}" > "${HOST_RECYCLE_LOCK}/holder"
      echo "recycle-container: host recycle lock taken (${HOST_RECYCLE_LOCK})"
      break
    fi
    holder_line="$(cat "${HOST_RECYCLE_LOCK}/holder" 2>/dev/null || true)"
    holder_pid="${holder_line%% *}"
    holder_instance="${holder_line#* }"
    case "${holder_pid}" in
      ''|*[!0-9]*) holder_pid="" ;;
    esac
    if [ -n "${holder_pid}" ] && ! kill -0 "${holder_pid}" 2>/dev/null; then
      echo "recycle-container: host recycle lock held by DEAD pid ${holder_pid} (${holder_instance}) — reclaiming it"
      rm -f "${HOST_RECYCLE_LOCK}/holder" 2>/dev/null
      rmdir "${HOST_RECYCLE_LOCK}" 2>/dev/null || true
      continue
    fi
    if [ "${lock_waited_s}" -ge "${HOST_RECYCLE_LOCK_WAIT_S}" ]; then
      recycle_reason "recycle-container: REFUSING — another image recycle (${holder_instance:-unknown}, pid ${holder_pid:-unknown}) still holds the host recycle lock after ${lock_waited_s}s." >&2
      echo "  ${CONTAINER_NAME} is untouched and nothing was pulled or paused; a later tick retries." >&2
      exit 1
    fi
    echo "recycle-container: deploy.recycle_waiting — ${holder_instance:-another instance} (pid ${holder_pid:-unknown}) holds the host recycle lock; waited ${lock_waited_s}s"
    sleep "${HOST_RECYCLE_LOCK_POLL_S}"
    lock_waited_s=$((lock_waited_s + HOST_RECYCLE_LOCK_POLL_S))
  done
fi
recycle_phase registry_login

if [ -n "${LOCAL_IMAGE_ID}" ]; then
  echo "recycle-container: no registry login and no pull — starting the local image ${LOCAL_IMAGE_ID}"
elif command -v az >/dev/null 2>&1; then
  echo "recycle-container: az acr login -n ${REGISTRY}"
  source "${SCRIPT_DIR}/acr-login.sh"
  if ! rmd_acr_login "${REGISTRY}"; then
    recycle_reason "recycle-container: REFUSING — FAILED to authenticate to ${REGISTRY}." >&2
    echo "  ${CONTAINER_NAME} is untouched. Run 'az login' if this is a fresh shell, then re-run." >&2
    exit 1
  fi
else
  echo "recycle-container: the Azure CLI is NOT installed on this host." >&2
  echo "  Authenticate docker by hand and re-run: docker login ${REGISTRY}.azurecr.io" >&2
  recycle_reason "  REFUSING — an unauthenticated pull would leave the OLD image in place and this script" >&2
  echo "  would go on to interrogate that one instead." >&2
  exit 1
fi
recycle_phase pull
RECYCLE_IMAGE_BEFORE="$(docker image inspect --format '{{.Id}}' "${REF}" 2>/dev/null || true)"

# ── THE PULL LOG IS PER-INVOCATION, FOR THE SAME REASON deploy/host-update.sh's IS ──────────────
# This script wrote a FIXED path, `/tmp/recycle-container-pull.log`, and then GREPPED THAT SAME
# PATH for `authentication required|unauthorized|denied` to decide whether the pull failed on
# credentials. `/tmp` on this host is sticky and world-writable with two real accounts, so the name
# is attacker- and accident-reachable in three distinct ways: a pre-existing file owned by another
# uid makes the `tee` fail outright (host-update.sh measured exactly that, `Permission denied`, on
# 2026-09-04); a symlink at that name makes `tee` write THROUGH it; and a pre-seeded file merely
# CONTAINING the word `denied` flips this script's verdict — the read side is the sharper half,
# because it turns a scratch path into an input the script trusts.
#
# `mktemp`, NOT A PID SUFFIX — a pid is reusable and defends against nothing someone pre-created;
# mktemp creates the file ATOMICALLY and fails if it cannot, which is the property the fixed name
# lacked. THE `rmd-` PREFIX IS LOAD-BEARING: src/lib/tmp.ts's sweepStaleTempDirs reaps only names
# starting with it (W1-T2773), so a per-invocation name without it would trade a collision for a
# fresh permanent leak. The trap is the primary cleanup; the prefix catches the run that dies
# before it fires, and it is INSTALLED BEFORE the mktemp so a failed allocation still cleans up.
if ! PULL_LOG="$(mktemp "${RECYCLE_TMPDIR%/}/rmd-recycle-container-pull-log.XXXXXX" 2>/dev/null)"; then
  recycle_reason "recycle-container: REFUSING — could not create a scratch pull log under ${RECYCLE_TMPDIR}." >&2
  echo "  Without it the credential-failure check below cannot run, and a pull that failed on auth" >&2
  echo "  would read as a success. ${CONTAINER_NAME} is untouched." >&2
  exit 1
fi

if [ -z "${LOCAL_IMAGE_ID}" ]; then
echo "recycle-container: docker pull ${REF}"
# ${PIPESTATUS[0]}, NOT the pipeline's own status — the same trap deploy/host-update.sh guards
# against: `docker pull | tee | sed` would report tee/sed's status, which is always 0, and a failed
# pull would read as a success. `set +e` around the pipeline is required because `set -o pipefail`
# would otherwise abort the script here, before PULL_RC is ever assigned.
set +e
docker pull "${REF}" 2>&1 | tee "${PULL_LOG}" | sed 's/^/  /'
PULL_RC="${PIPESTATUS[0]}"
set -e
if [ "${PULL_RC}" -ne 0 ] || grep -qiE 'authentication required|unauthorized|denied' "${PULL_LOG}" 2>/dev/null; then
  recycle_reason "recycle-container: REFUSING — the pull FAILED (exit ${PULL_RC})." >&2
  echo "  ${CONTAINER_NAME} is untouched and STILL RUNNING on its current image." >&2
  echo "  NOT starting anything — a fresh image was requested and not obtained, and the last known" >&2
  echo "  failure of this exact kind silently relaunched the STALE cached image instead." >&2
  exit 1
fi
fi
PULLED_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "${LOCAL_IMAGE_ID:-${REF}}" 2>/dev/null || true)"
if [ -z "${PULLED_IMAGE_ID}" ] && [ -n "${LOCAL_IMAGE_ID}" ]; then
  recycle_reason "recycle-container: REFUSING — the local image ${LOCAL_IMAGE_ID} is not on this host." >&2
  echo "  ${CONTAINER_NAME} is untouched." >&2
  exit 1
fi
if [ -z "${PULLED_IMAGE_ID}" ]; then
  recycle_reason "recycle-container: REFUSING — pulled ${REF} but could not read an image id back." >&2
  echo "  ${CONTAINER_NAME} is untouched." >&2
  exit 1
fi
echo "recycle-container: $([ -n "${LOCAL_IMAGE_ID}" ] && echo local || echo pulled) image id ${PULLED_IMAGE_ID}"
selected_registry_image "${PULLED_IMAGE_ID}"

COMMISSION_PHASE="smoke"

# ── 4.5. SMOKE A REAL WORKER ON THE PULLED IMAGE BEFORE ACCEPTING IT (W1-T5017) ─────────────────
# CI fakes the worker query seam and verify-image.sh compares binary VERSIONS, so an SDK/CLI change
# can pass both and still die at the first task dispatch. This starts ONE throwaway container on the
# pulled image, runs ONE real worker query with a trivial prompt (src/lib/containment.ts
# workerSmokeMain: a containment verdict plus clean termination, bounded in turns and spend, result
# ledgered) and accepts the image only on exit 0.
#
# IT RUNS HERE — AFTER THE PULL AND BEFORE THE PAUSE (W1-T12242) — SO THE ROLLBACK IS THE REFUSAL ITSELF.
# The running container has not been touched and no pause exists yet: a failed smoke exits 1 and
# leaves the fleet unpaused, on the image it was serving. Read 2026-11-10: the smoke ran 11 s after a
# wait of 2,970 s, all of it under the pause. A smoke after section 6 would have to rebuild the old
# container from a tag the pull just moved. The host recycle lock is held here, as in the wait.
#
# `docker container run`, not `docker run`: the same command, spelled so this probe is never mistaken
# for the daemon's own launch below. The verdict is the EXIT CODE (workerSmokeMain exits 0 only on
# PASS); the printed `WORKER-SMOKE <PASS|FAIL> <reason>` line is the explanation. A hang is a failure.
SMOKE_NAME="${CONTAINER_NAME}-worker-smoke"
cleanup_leftover_smoke() {
  local phase="$1" smoke_id smoke_names smoke_state
  local stale_smoke_rows
  stale_smoke_rows="$(docker ps -a --filter "name=${SMOKE_NAME}" --format '{{.ID}} {{.Names}} {{.State}}' 2>/dev/null || true)"
  while read -r smoke_id smoke_names smoke_state; do
    [ -n "${smoke_id}" ] && [ "${smoke_names}" = "${SMOKE_NAME}" ] || continue
    if [ -z "${smoke_state}" ] || [ "${smoke_state}" = "running" ]; then
      if [ "${phase}" = "before the smoke" ]; then
        recycle_reason "recycle-container: REFUSING — leftover ${SMOKE_NAME} (${smoke_state:-unknown}) blocks the smoke; it was not removed." >&2
        echo "  Wait for that smoke to finish, then remove the leftover with docker rm ${SMOKE_NAME} and re-run." >&2
        return 1
      fi
      continue
    fi
    if docker container rm "${smoke_id}" >/dev/null 2>&1; then
      echo "recycle-container: removed leftover ${SMOKE_NAME} (${smoke_state}) ${phase}"
    elif [ "${phase}" = "before the smoke" ]; then
      recycle_reason "recycle-container: REFUSING — could not remove leftover ${SMOKE_NAME} (${smoke_state}) before the smoke." >&2
      echo "  Resolve the removal failure with docker rm ${SMOKE_NAME} and re-run." >&2
      return 1
    else
      echo "recycle-container: could not remove leftover ${SMOKE_NAME} (${smoke_state}) — its image stays pinned" >&2
    fi
  done <<EOF_SMOKE
${stale_smoke_rows}
EOF_SMOKE
  return 0
}

# W1-T4102: a build daemon's share of the host — a low CPU weight, a memory ceiling that leaves the
# console backend's reserve free, and THIS container's memory.high (a soft ceiling sized from one host
# budget by weight, never below its working set). The same policy file
# serve-container.sh reads. Absent (an isolated fixture copy), the daemon launches exactly as before
# and the log says so. Evaluated BEFORE the smoke so the smoke container carries the same arguments:
# a runtime that refuses one (the memory.high annotation) refuses the recycle while the running
# container is still untouched, not after it was removed.
RESOURCE_POLICY_BUILD_ARGS=()
RESOURCE_POLICY_HIGH_MIB=""
if [ -f "${SCRIPT_DIR:-}/resource-policy.sh" ]; then
  # shellcheck source=./resource-policy.sh
  . "${SCRIPT_DIR}/resource-policy.sh"
  resource_policy_build_args "${CONTAINER_NAME}"
  RESOURCE_POLICY_HIGH_MIB="${RP_HIGH:-}"
  echo "recycle-container: resource policy — ${RESOURCE_POLICY_NOTE}"
else
  echo "recycle-container: resource policy NOT applied — ${SCRIPT_DIR:-<unknown>}/resource-policy.sh is absent"
fi
SMOKE_TIMEOUT_S="${RMD_RECYCLE_SMOKE_TIMEOUT_S:-300}"
SMOKE_ARGS=(
  --rm --name "${SMOKE_NAME}"
  "${RESOURCE_POLICY_BUILD_ARGS[@]+"${RESOURCE_POLICY_BUILD_ARGS[@]}"}"
  --cap-drop ALL
  --security-opt seccomp=unconfined
  --security-opt apparmor=unconfined
  --security-opt systempaths=unconfined
  --user 1000:1000
  -e RMD_SKIP_BOOTSTRAP=1
  "${RUN_ENV_ARGS[@]}"
  -v "${STATE_DIR}:${STATE_MOUNT_DEST}"
  -v "${CRED_DIR}:${CRED_MOUNT_DEST}"
)
if [ "${#CODEX_MOUNT_ARGS[@]}" -gt 0 ]; then
  SMOKE_ARGS+=("${CODEX_MOUNT_ARGS[@]}")
fi
if [ "${#CONTAINER_CONFIG_MOUNT_ARGS[@]}" -gt 0 ]; then
  SMOKE_ARGS+=("${CONTAINER_CONFIG_MOUNT_ARGS[@]}")
fi
if [ "${#APP_PRIVATE_KEY_ARGS[@]}" -gt 0 ]; then
  SMOKE_ARGS+=("${APP_PRIVATE_KEY_ARGS[@]}")
fi
SMOKE_ENTRY='import("./src/lib/containment.ts").then((m) => m.workerSmokeMain()).then((c) => process.exit(c))'
SMOKE_TIMEOUT_CMD=()
if command -v timeout >/dev/null 2>&1; then
  SMOKE_TIMEOUT_CMD=(timeout "${SMOKE_TIMEOUT_S}")
fi
SMOKE_AT=""
SMOKE_S=""
# One smoke on image $2. $1 is where it runs (before_pause, after_wait) for recycle.ended. Returns 1
# after it prints the named refusal; the caller decides what the refusal must undo.
run_worker_smoke() {
  local at="$1" image="$2" smoke_started="${SECONDS}"
  echo "recycle-container: worker smoke — one real worker query on ${image} (bounded ${SMOKE_TIMEOUT_S}s)"
  set +e
  SMOKE_OUTPUT="$("${SMOKE_TIMEOUT_CMD[@]+"${SMOKE_TIMEOUT_CMD[@]}"}" docker container run "${SMOKE_ARGS[@]}" \
    -w /app "${image}" node --import tsx -e "${SMOKE_ENTRY}" 2>&1)"
  SMOKE_RC=$?
  set -e
  SMOKE_AT="${at}"
  SMOKE_S=$((SECONDS - smoke_started))
  SMOKE_LINE="$(printf '%s\n' "${SMOKE_OUTPUT}" | grep -E '^WORKER-SMOKE ' | tail -1 || true)"
  if [ "${SMOKE_RC}" -ne 0 ]; then
    docker container rm -f "${SMOKE_NAME}" >/dev/null 2>&1 || true
    recycle_reason "recycle-container: REFUSING — the real worker smoke FAILED (exit ${SMOKE_RC}) on ${image}." >&2
    echo "  ${SMOKE_LINE:-no WORKER-SMOKE verdict line was printed (hang, crash or timeout)}" >&2
    if [ -z "${SMOKE_OUTPUT}" ]; then
      echo "  smoke-output| (the smoke printed nothing)" >&2
    else
      # W1-T6171: keep Docker's cause, bounded by lines and 8 KiB including an oversized last line.
      printf '%s\n' "${SMOKE_OUTPUT}" | LC_ALL=C awk -v lines="${RMD_RECYCLE_SMOKE_TAIL_LINES:-20}" '
        BEGIN {
          if (lines !~ /^[0-9]+$/ || lines + 0 < 1) lines = 20
          first = 1
          cap = 8192
        }
        {
          tail[NR] = $0
          bytes += length($0) + 1
          while (NR - first + 1 > lines || (bytes > cap && first < NR)) {
            bytes -= length(tail[first]) + 1
            delete tail[first]
            delete clipped[first]
            first++
          }
          if (bytes > cap) {
            clipped[NR] = bytes - cap
            tail[NR] = substr(tail[NR], clipped[NR] + 1)
            bytes = cap
          }
        }
        END {
          if (first > 1) printf "  smoke-output| (%d earlier lines omitted)\n", first - 1
          if (clipped[first]) printf "  smoke-output| (%d earlier bytes omitted)\n", clipped[first]
          for (i = first; i <= NR; i++) print "  smoke-output| " tail[i]
        }
      ' >&2
    fi
    echo "  ${CONTAINER_NAME} is untouched and STILL RUNNING on its current image — the replacement was NOT accepted." >&2
    return 1
  fi
  echo "recycle-container: worker smoke PASSED — ${SMOKE_LINE:-exit 0}"
}
# W1-T17898: can this image read the repository this instance serves? Five offline contracts
# (src/lib/instance-repo-smoke.ts), run after a passing worker smoke in a container with the same
# arguments. The daemon serves core from its boot tree and any other repository from repos/<name>
# (src/cli/commands/daemon.ts). A first boot, or a scratch disk emptied by
# a deallocate, has no checkout yet, so there is nothing to check: said, not refused.
INSTANCE_REPO_BIND="repos" INSTANCE_REPO_SUB="/${DAEMON_REPO}"
if [ "${DAEMON_REPO}" = "remudero" ]; then INSTANCE_REPO_BIND="remudero" INSTANCE_REPO_SUB=""; fi
# Outside the state mount: docker would create a missing mount point under it on the host, owned by root.
INSTANCE_REPO_DEST="/rmd-instance-repo"
INSTANCE_REPO_ENTRY='import("./src/lib/instance-repo-smoke.ts").then((m) => process.exit(m.instanceRepoSmokeMain(...process.argv.slice(1))))'
# Prints the checkout's host path. The scratch plan binds repos/ (and, by its own switch, the boot tree) from
# another disk over the state mount, so <state dir>/repos/<name> can be absent while the daemon serves a full
# checkout. What the running container binds wins, then the planned binds, then the state dir.
instance_repo_host_dir() {
  local want="${STATE_MOUNT_DEST}/${INSTANCE_REPO_BIND}" binds src dest found=""
  binds="$(docker inspect --format '{{range .Mounts}}{{printf "%s\t%s\n" .Source .Destination}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null)" ||
    binds="$(if declare -F scratch_plan >/dev/null && scratch_plan "${STATE_DIR}" "${CONTAINER_NAME}"; then printf '%s\n' "${SCRATCH_BINDS}"; fi)" 2>/dev/null || binds=""
  while IFS=$'\t' read -r src dest _; do
    if [ "${dest}" = "${want}" ] && [ -n "${src}" ]; then found="${src%/}"; fi
  done <<INSTANCE_REPO_BINDS
${binds}
INSTANCE_REPO_BINDS
  printf '%s%s\n' "${found:-${STATE_DIR%/}/${INSTANCE_REPO_BIND}}" "${INSTANCE_REPO_SUB}"
}
run_instance_repo_smoke() {
  local image="$1" out rc failed dir
  dir="$(instance_repo_host_dir)"
  if [ ! -e "${dir}/.git" ]; then
    echo "recycle-container: instance repository smoke SKIPPED — ${dir} is not a git checkout yet"
    return 0
  fi
  set +e
  out="$("${SMOKE_TIMEOUT_CMD[@]+"${SMOKE_TIMEOUT_CMD[@]}"}" docker container run "${SMOKE_ARGS[@]}" \
    -v "${dir}:${INSTANCE_REPO_DEST}:ro" -w /app "${image}" node --import tsx -e "${INSTANCE_REPO_ENTRY}" "${INSTANCE_REPO_DEST}" "${DAEMON_REPO}" 2>&1)"
  rc=$?
  set -e
  if [ "${rc}" -ne 0 ]; then
    docker container rm -f "${SMOKE_NAME}" >/dev/null 2>&1 || true
    failed="$(printf '%s\n' "${out}" | sed -n 's/^INSTANCE-REPO-SMOKE FAIL \([a-z-]*\):.*/\1/p' | paste -sd, -)"
    recycle_reason "recycle-container: REFUSING — ${image} FAILED the instance repository smoke (exit ${rc}) on ${DAEMON_REPO}: ${failed:-no contract named, so a hang, crash or timeout}." >&2
    printf '%s\n' "${out}" | tail -n 20 | cut -c1-400 | sed 's/^/  smoke-output| /' >&2
    echo "  ${CONTAINER_NAME} is untouched and STILL RUNNING on its current image — the replacement was NOT accepted." >&2
    return 1
  fi
  echo "recycle-container: instance repository smoke PASSED on ${DAEMON_REPO} at ${dir}"
}
# W1-T12359: the smoke row holds the leftover clean-up and this smoke; the pause row starts after it.
recycle_phase smoke "\"image_changed\":$([ "${RECYCLE_IMAGE_BEFORE}" = "${PULLED_IMAGE_ID}" ] && echo false || echo true)"
if ! cleanup_leftover_smoke "before the smoke"; then
  record_recycle_phase smoke "$((SECONDS - RECYCLE_PHASE_AT_S))" '"smoke_at":"before_pause"'
  echo "  The fleet was not paused." >&2
  exit 1
fi
if ! run_worker_smoke before_pause "${PULLED_IMAGE_ID}" || ! run_instance_repo_smoke "${PULLED_IMAGE_ID}"; then
  record_recycle_phase smoke "$((SECONDS - RECYCLE_PHASE_AT_S))" '"smoke_at":"before_pause"'
  echo "  The fleet was not paused." >&2
  exit 1
fi
recycle_phase pause '"smoke_at":"before_pause"'

COMMISSION_PHASE="drain"

# ── 5. PAUSE, THEN WAIT (BOUNDED) FOR IN-FLIGHT WORKERS ─────────────────────────────────────────
# THE PAUSE MUST GO ON BEFORE THE WAIT, or the wait watches a fleet still admitting new work and can
# never converge on zero. THE OTHER 2026-08-18 INCIDENT THIS CLOSES: a recycle run without pausing
# first found three workers mid-run; killing them would have lost the work and stranded their
# `state/inflight/*.lock` files. If the wait times out, THE PAUSE COMES OFF ON THE WAY OUT — a
# refusal that leaves the fleet paused forever is a second outage stacked on the first.
# W1-T4197: A PAUSE ALREADY ON DISK THAT THIS SCRIPT DID NOT WRITE IS THE OPERATOR'S HOLD, and it is left
# exactly as found — never overwritten here and never removed below. Only a PAUSE naming this script (a
# crashed earlier recycle's leftover) is superseded, as before. The recycle's own pause is one JSON
# line whose `reason` names deploy/recycle-container.sh: that is what marks it as the recycle's, and what
# the drain's pause-reason reader (W1-T5127) keys on, so the reason text must not change.
# Remove the PAUSE only if it is still the exact one this run wrote. $1 is the log line for a removal.
clear_own_pause() {
  if [ -n "${RECYCLE_PAUSE_BODY}" ] && [ -f "${PAUSE_FILE}" ] && [ "$(cat "${PAUSE_FILE}" 2>/dev/null)" = "${RECYCLE_PAUSE_BODY}" ]; then
    rm -f "${PAUSE_FILE}"
    echo "$1"
  else
    echo "recycle-container: PAUSE not removed — this recycle did not write the one on disk" >&2
  fi
}

# W1-T18505: A WAIT THAT RAN OUT, OR THAT A SIGNAL ENDED, HANDS ITS PAUSE TO THE NEXT TICK'S RECYCLE, ONCE. Taking it off
# lets new work start, and the next recycle waits for that from the beginning: on 2026-12-23 five reviews began in the two
# minutes between one recycle's end and the next one's PAUSE. So under a caller that will run again
# (RMD_RECYCLE_HANDOVER=1) the PAUSE stays on in phase "handover", with the second until which it holds. The next
# tick goes on from it (recycle_continue_handover in deploy/install-host-units.sh). If none does,
# deploy/release-orphan-recycle-pause.sh releases it after that second. A recycle that already goes on from a
# handover takes the PAUSE off as before, so work that never ends cannot hold the fleet for good.
RECYCLE_HANDOVER_HOLD_S=900
RECYCLE_FROM_HANDOVER=0
hand_over_own_pause() {
  local body
  [ "${RMD_RECYCLE_HANDOVER:-}" = 1 ] && [ "${RECYCLE_FROM_HANDOVER}" = 0 ] || return 1
  [ -n "${RECYCLE_PAUSE_BODY}" ] && [ "$(cat "${PAUSE_FILE}" 2>/dev/null)" = "${RECYCLE_PAUSE_BODY}" ] || return 1
  body="${RECYCLE_PAUSE_BODY%\"phase\":\"waiting\"\}}"
  [ "${body}" != "${RECYCLE_PAUSE_BODY}" ] || return 1
  body="${body}\"phase\":\"handover\",\"handoverUntil\":$(($(date -u +%s) + RECYCLE_HANDOVER_HOLD_S))}"
  printf '%s\n' "${body}" > "${PAUSE_FILE}.handover.$$" && mv -f "${PAUSE_FILE}.handover.$$" "${PAUSE_FILE}" || return 1
  RECYCLE_IN_FLIGHT_JSON="${RECYCLE_IN_FLIGHT_JSON:+${RECYCLE_IN_FLIGHT_JSON},}\"pause\":\"handed_over\""
  echo "recycle-container: pause kept for the next tick's recycle, for at most ${RECYCLE_HANDOVER_HOLD_S}s"
}

# W1-T5281: A RECYCLE THAT DIES BEFORE IT STOPS THE CONTAINER TAKES ITS PAUSE WITH IT. MEASURED
# 2026-10-02: the 14:00Z core recycle, started over SSH, wrote this PAUSE at 14:00:56Z and was still in
# the wait below when the session dropped at 14:26:55Z. The HUP killed it; the only trap was the EXIT
# temp-file cleanup, so the PAUSE stayed and held every sweep — no review, no dispatch — until an
# operator re-ran the recycle detached at 14:29Z. A refusal already takes the pause off on the way out
# (section 5's timeout, the smoke's failure); a signal is one more way out of the same phase.
#
# SO WHILE NOTHING HAS BEEN STOPPED, HUP/INT/TERM REMOVE THE PAUSE through clear_own_pause — the
# W1-T4197 guard, so only the exact body this run wrote ever goes, never an operator's hold — and exit
# non-zero with a line naming the signal. ONCE `docker stop` HAS BEEN ISSUED (section 6 flips the phase
# just before it), a signal leaves PAUSE engaged: the old container may already be down and no
# replacement is running, the same reason a failed or timed-out stop leaves it (run_docker_control).
# These are SEPARATE traps from the EXIT one, and the handler leaves through `exit`, so
# recycle_cleanup_tmp still runs exactly as before. Installed BEFORE the PAUSE is written, so no
# signal can land between the write and the guard; clear_own_pause is a no-op until a body exists.
# `set +e` first: over a dropped SSH session the terminal is gone and an `echo` can fail, which must
# never abort the handler before the removal or the exit status.
RECYCLE_SIGNAL_PHASE="waiting"
recycle_on_signal() {
  local sig="$1" status="$2"
  set +e
  trap '' PIPE # W1-T18505: the caller that reads this output may be gone, and the pause and the row still have to be written.
  trap - HUP INT TERM
  if [ "${RECYCLE_SIGNAL_PHASE}" = "waiting" ]; then
    hand_over_own_pause || clear_own_pause "recycle-container: pause removed — a recycle that dies before stopping ${CONTAINER_NAME} must not leave the fleet paused"
    recycle_reason "recycle-container: ABORTED by SIG${sig} before ${CONTAINER_NAME} was stopped — it is untouched and still running. Re-run detached (nohup/setsid) if this was an SSH session." >&2
  else
    recycle_reason "recycle-container: ABORTED by SIG${sig} after docker stop ${CONTAINER_NAME} — PAUSE (if still on disk) is left engaged because no replacement is confirmed running; re-run the recycle to finish." >&2
  fi
  exit "${status}"
}
trap 'recycle_on_signal HUP 129' HUP
trap 'recycle_on_signal INT 130' INT
trap 'recycle_on_signal TERM 143' TERM
trap 'recycle_on_signal PIPE 141' PIPE

mkdir -p "$(dirname "${PAUSE_FILE}")"
# A human reason may mention this script while investigating it. Only the exact reason field
# emitted by a prior recycle identifies a stale recycle PAUSE; an unreadable or differently
# formatted file is conservatively left to its owner.
if [ -e "${PAUSE_FILE}" ] && ! grep -qF -- "\"reason\":\"${RECYCLE_PAUSE_REASON}\"" "${PAUSE_FILE}" 2>/dev/null; then
  echo "recycle-container: PAUSE already engaged by someone else — left in place, and never removed by this recycle"
else
  # W1-T11318: a live writer still owns its PAUSE; use the orphan release check's identity helpers.
  if [ -f "${PAUSE_FILE}" ]; then
    . "${SCRIPT_DIR}/release-orphan-recycle-pause.sh"
    EXISTING_RECYCLE_PAUSE="$(cat "${PAUSE_FILE}" 2>/dev/null || true)"
    EXISTING_RECYCLE_PID="$(printf '%s\n' "${EXISTING_RECYCLE_PAUSE}" | sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' | head -n 1)"
    EXISTING_RECYCLE_HOST="$(orp_str_field "${EXISTING_RECYCLE_PAUSE}" host)"
    EXISTING_RECYCLE_START="$(orp_str_field "${EXISTING_RECYCLE_PAUSE}" writerStart)"
    if [ "$(orp_str_field "${EXISTING_RECYCLE_PAUSE}" reason)" = "${RECYCLE_PAUSE_REASON}" ] &&
       [ -n "${EXISTING_RECYCLE_PID}" ] && [ -n "${EXISTING_RECYCLE_HOST}" ] &&
       [ "${EXISTING_RECYCLE_HOST}" = "$(hostname 2>/dev/null || true)" ] &&
       [ -n "${EXISTING_RECYCLE_START}" ] &&
       [ "$(orp_lstart "${EXISTING_RECYCLE_PID}" || true)" = "${EXISTING_RECYCLE_START}" ]; then
      echo "recycle-container: REFUSING — recycle pid ${EXISTING_RECYCLE_PID} (started ${EXISTING_RECYCLE_START}) is still running and owns PAUSE" >&2
      printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.refused","lane":"deploy","reason":"live-recycle-owns-pause","writer_pid":%s,"writer_start":%s,"host":%s}\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "${EXISTING_RECYCLE_PID}" \
        "$(recycle_json_string "${EXISTING_RECYCLE_START}")" "$(recycle_json_string "${EXISTING_RECYCLE_HOST}")" >> "${LEDGER_FILE}" ||
        echo "recycle-container: could not record live-writer refusal in ${LEDGER_FILE}" >&2
      exit 1
    fi
    [ "$(orp_str_field "${EXISTING_RECYCLE_PAUSE}" phase)" != handover ] || RECYCLE_FROM_HANDOVER=1
  fi
  # W1-T9409: the body also names the container this run would stop, the writer's own start time and
  # its phase, so the watchdog tick (deploy/release-orphan-recycle-pause.sh) can PROVE a dead writer
  # stopped nothing — the one case no trap covers (SIGKILL). `reason` is unchanged: W1-T5127 and
  # W1-T5804 key on it. The start time is C-locale UTC, the exact form the release check re-reads.
  RECYCLE_PAUSE_CONTAINER_ID="$(docker inspect --format '{{.Id}}' "${CONTAINER_NAME}" 2>/dev/null | head -n 1 | tr -d '"\\' || true)"
  RECYCLE_PAUSE_BODY="{\"reason\":\"${RECYCLE_PAUSE_REASON}\",\"requestedAt\":\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\",\"pid\":$$,\"host\":\"$(hostname)\",\"container\":\"${RECYCLE_PAUSE_CONTAINER_ID}\",\"containerName\":\"${CONTAINER_NAME}\",\"writerStart\":\"${RECYCLE_WRITER_START}\",\"caller\":$(recycle_json_string "$RECYCLE_CALLER"),\"actor_evidence\":${RECYCLE_ACTOR_EVIDENCE},\"phase\":\"waiting\"}"
  registry_shadow_observe recycle "$INSTANCE_NAME" "${github_repo:-}" host "$STATE_DIR|$CONTAINER_NAME"
  printf '%s\n' "${RECYCLE_PAUSE_BODY}" > "${PAUSE_FILE}"
  echo "recycle-container: PAUSE engaged — new dispatch halts, in-flight work is allowed to finish"
fi
recycle_phase wait_for_workers

# THE LOCK COUNT ALONE IS BLIND TO A WHOLE LANE, IN BOTH DIRECTIONS (W1-T1046).
#
# `state/inflight/*.lock` is taken by the DISPATCH lane only. The FIX RUNG runs inside the daemon's
# own sweep, consumes no lane and takes no lock: its worker is spawned with a settings file at
# `tmp/sweep-fix-settings-<task>-<epoch>.json` into a worktree named `sweep-<task>-<epoch>` (both
# `src/run-task.ts`), and the ledger shows the same split — every `worker.state` row carries a
# dispatch-lane run_id and none carries a sweep-shaped one, so a fix-rung worker is invisible to the
# ledger too. A lock-only wait therefore reads ZERO while such a worker is mid-run and proceeds to
# `docker rm` it, losing spend that was never recorded (a killed worker writes no `implement.done`).
# The same blindness cannot EXPLAIN a hang either, which is how a hand-rolled variant of this script
# that counted PROCESSES instead deadlocked for 1,420s against a worker that would never exit.
#
# SO BOTH SIGNALS ARE READ, AND THEY DECIDE DIFFERENT THINGS. Locks decide "a lane is occupied,
# never proceed"; processes decide "something is running that holds no lane, is it busy or hung".
# THE ASYMMETRY SETS THE DEFAULT: killing a live worker loses unrecorded spend, so anything this
# cannot positively classify as hung is waited for and then REFUSED, exactly as before.
worker_lines() {
  # Keep the outermost matching ancestor, including across non-worker intermediaries. Its age
  # covers the whole invocation; the codex native child is part of its node wrapper's worker.
  # Only multiple matches need ancestry. Missing parent links leave workers independent and busy.
  local wpid wage wargs cwd lane parents processes
  processes="$(docker exec "${CONTAINER_NAME}" ps -eo pid,etimes,args --no-headers 2>/dev/null \
    | grep -E -- 'claude --output-format|codex exec|node .*run-task[.]ts[[:space:]]+retro([[:space:]]|$)' || true)"
  parents=""
  case "${processes}" in
    *$'\n'*) parents="$(docker exec "${CONTAINER_NAME}" ps -eo pid,ppid --no-headers 2>/dev/null || true)" ;;
  esac
  while read -r wpid wage wargs; do
    [ -n "${wpid:-}" ] || continue
    cwd="$(docker exec "${CONTAINER_NAME}" readlink "/proc/${wpid}/cwd" 2>/dev/null || true)"
    lane="$(worker_lane "${cwd}")"
    printf '%s %s %s %s\n' "${wpid}" "${wage}" "${lane:-lane-less}" "${wargs}"
  done <<WORKER_ROOTS
$(printf '%s\n%s\n%s\n' "${parents}" WORKER_ROWS "${processes}" | awk '
    $0 == "WORKER_ROWS" { rows = 1; next }
    !rows { parent[$1] = $2; next }
    rows && NF {
      worker[$1] = 1
      pid = $1; age = $2; $1 = $2 = ""
      sub(/^[[:space:]]+/, "")
      row[pid] = pid " " age " " $0
    }
    END {
      for (pid in worker) {
        ancestor = parent[pid]; duplicate = 0
        for (seen in visited) delete visited[seen]
        while (ancestor != "" && !visited[ancestor]++) {
          if (ancestor in worker) { duplicate = 1; break }
          ancestor = parent[ancestor]
        }
        if (!duplicate) print row[pid]
      }
    }' || true)
WORKER_ROOTS
}

# ── W1-T2556: A LOCK NAMING A CONTAINER THAT NO LONGER EXISTS IS RECLAIMED, NOT WAITED ON ────────
#
# THIS SCRIPT IS THE THING THAT PRODUCES THE NEXT BOOT. The header above (section 2) says a
# host-side script cannot judge a lock's staleness and defers to "the daemon's own next boot" —
# true for `isHolderStale`'s container branch (src/lib/fs-race-safe.ts, W1-T978), which can only
# run FROM INSIDE a container. But that deferral is unsound HERE: this recycle is what produces
# the next boot, so a lock naming a container that is provably gone waits out the full bound,
# refuses, and the fleet never reaches the boot that was supposed to clear it. MEASURED 2026-09-01:
# `state/inflight/W1-T2525.lock` named `{"pid":57,"host":"8c8fc20029e2"}`; `docker ps -a` showed
# `8c8fc20029e2` exited; the recycle refused twice and stayed down until an operator moved the file
# by hand after reading the same id this script already had.
#
# THE ASYMMETRY THIS PRESERVES: killing a LIVE worker loses unrecorded spend, so anything this
# cannot POSITIVELY classify as dead is still waited for and then refused, exactly as before. What
# changes is narrow and one-directional — a lock's `host` moves out of the blocking set ONLY when
# BOTH of these hold:
#   1. `host` is SHAPED like a docker container id — `looksLikeContainerId`'s own shape
#      (src/lib/fs-race-safe.ts): 12 or 64 lowercase hex characters. A `host` that is not
#      container-id-shaped at all (a hand-named box, a pre-containerisation fixture, a free-form
#      string) is something docker was never going to recognise, so asking it proves nothing —
#      that lock's host CANNOT BE RESOLVED and is left exactly as conservative as today.
#   2. `docker inspect --format '{{.State.Running}}' "${host}"` gives a DEFINITIVE dead answer:
#      either the command itself FAILS (docker has no such container — ABSENT), or it succeeds
#      and prints exactly `false` (the container exists but is NOT RUNNING — the measured
#      incident's exact shape, `docker ps -a` reporting `exited`). Anything else — the command
#      succeeds and prints `true` (RUNNING), or prints something this script cannot parse as
#      `true`/`false` — is read as "still alive or unknown" and left alone. A `docker` that is
#      simply unavailable behaves the same as any other inspect failure on a container-shaped
#      host: read as ABSENT (rare and no worse than today, since an unavailable `docker` would
#      already fail every OTHER docker call this script makes).
#
# PRINT BEFORE CLEARING, AND NEVER DELETE — the same standing discipline section 2 already applies
# to every lock this script reads. A reclaimed lock is MOVED, never unlinked, into
# `${INFLIGHT_DIR}/reclaimed/`, alongside a sibling `.reason` file recording exactly what docker
# said and when — so a wrong judgement is recoverable and the evidence a lost run needs survives.
INFLIGHT_CONTAINER_ID_RE='^[0-9a-f]{12}$|^[0-9a-f]{64}$'

lock_host_field() {
  # Same discipline as deploy/host-update.sh's `expiresAt` extraction: grep/cut, not jq — this
  # script runs on a host that may have no node, no rmd and no jq. Empty output means unreadable,
  # malformed, or simply carries no `host` key; every caller below treats that as "cannot resolve".
  # `|| true` on the pipeline itself: under `set -o pipefail` a malformed lock with NO `host` key
  # makes `grep` exit 1 (no match), which — unguarded — would abort the WHOLE SCRIPT via `set -e`
  # the moment `host="$(lock_host_field ...)"` assigns a failed substitution, taking the conservative
  # "leave it alone" path down with it. Guarded, a malformed lock reaches the empty-output check
  # below exactly as intended, instead of killing the recycle outright.
  grep -ao '"host"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | head -1 \
    | sed -E 's/.*"([^"]*)"[[:space:]]*$/\1/' || true
}

lock_started_at_field() {
  # Same discipline as lock_host_field just above, for the same reason: grep/cut, not jq, and the
  # pipeline is guarded with `|| true` so a lock with no `startedAt` key does not abort the whole
  # script under `set -e` the moment its (failed) result is assigned.
  grep -ao '"startedAt"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | head -1 \
    | sed -E 's/.*"([^"]*)"[[:space:]]*$/\1/' || true
}

lock_pid_field() {
  # Same discipline as lock_host_field and lock_started_at_field above: grep/cut, not jq. Unlike
  # those two, `pid` is a bare JSON NUMBER (`{"pid":57,"host":"..."}`), never a quoted string, so
  # there is no closing quote to anchor on — the match simply ends at the first non-digit.
  grep -ao '"pid"[[:space:]]*:[[:space:]]*[0-9]*' "$1" 2>/dev/null \
    | head -1 \
    | sed -E 's/.*:[[:space:]]*([0-9]*)$/\1/' || true
}

# ── W1-T3611: THE SECOND PROVABLE CASE — A DEAD PID INSIDE THE STILL-RUNNING TARGET CONTAINER ────
#
# W1-T2556 (just above) covers "the container this lock names is gone". It does not cover the
# daemon PROCESS restarting IN PLACE while its SAME container keeps running — `docker inspect` on
# `host` then answers `true`, so that branch never fires and an orphaned lock blocks every recycle
# forever. Incident measured and detailed in this task's own plan record (W1-T3611).
#
# BOTH of the following must hold — either alone is a staleness HEURISTIC, not a fact, and this
# task's own falsifier catches it: host-match alone sweeps aside a live worker's lock; pid-absence
# alone reclaims a FOREIGN container's lock on a collision that means nothing about the container
# this recycle owns.
#   1. `host` is the RUNNING TARGET container's OWN id — resolved via `docker inspect --format
#      '{{.Id}}' "${CONTAINER_NAME}"`. A `host` naming any OTHER running container stays exactly as
#      unresolved as before this task.
#   2. `docker exec "${host}" sh -c '[ -e /proc/<pid> ]'` gives a DEFINITIVE dead answer — printed
#      `ABSENT`, from the container's OWN kernel, for the pid the LOCK ITSELF names. Anything else
#      (pid present, or the probe cannot run at all) is read as "still alive or unknown" and left
#      alone — the same fail-closed direction W1-T2556 already takes on an unparsable inspect.
# ── W1-T12316: A LOCK THAT A PROCESS ON THIS SAME HOST WROTE ──────────────────────────────────────
#
# A host-level `rmd run-task` writes the host's own name as `host`, not a container id, so the
# branch above skipped it. This script runs on that host and CAN test the pid. The verdict is
# "dead" (no such process) or "used again" (alive, but started more than 2 s after the lock's
# `startedAt`). Any other answer (alive with the lock's start time, no readable pid, a probe that
# fails) leaves the lock in place, whatever its age. deploy/rmd-host-cleanup.sh carries the same
# probe: it is installed as a copy and cannot source this file.
inflight_host_identity() {
  local id
  id="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  id="${id%.}"
  printf '%s' "${id%.local}"
}

# Same rule as `sameHost` (src/lib/host-identity.ts): equal identities, or a bare label that is
# the first label of the other side's FQDN. A container id matches only itself.
inflight_same_host() {
  local a b bare qualified
  a="$(inflight_host_identity "$1")"
  b="$(inflight_host_identity "$2")"
  [ -n "${a}" ] && [ -n "${b}" ] || return 1
  [ "${a}" = "${b}" ] && return 0
  case "${a}" in *.*) qualified="${a}"; bare="${b}" ;; *) qualified="${b}"; bare="${a}" ;; esac
  case "${bare}" in *.*) return 1 ;; esac
  case "${qualified}" in *.*) ;; *) return 1 ;; esac
  printf '%s' "${bare}" | grep -Eq "${INFLIGHT_CONTAINER_ID_RE}" && return 1
  [ "${qualified%%.*}" = "${bare}" ]
}

# Epoch seconds a live pid started: /proc/<pid>/stat field 22 plus the boot time, else `ps -o lstart=`.
# Empty when neither answers.
inflight_pid_start_epoch() {
  local pid="$1" btime rest ticks hz lstart
  if [ -r "/proc/${pid}/stat" ] && btime="$(awk '$1 == "btime" { print $2 }' /proc/stat 2>/dev/null)"; then
    rest="$(sed -E 's/^.*\) //' "/proc/${pid}/stat" 2>/dev/null || true)"
    ticks="$(printf '%s\n' "${rest}" | awk '{ print $20 }')"
    hz="$(getconf CLK_TCK 2>/dev/null || true)"
    if printf '%s' "${btime}:${ticks}:${hz}" | grep -Eq '^[0-9]+:[0-9]+:[1-9][0-9]*$'; then
      printf '%s' "$((btime + ticks / hz))"
      return 0
    fi
  fi
  lstart="$(ps -o lstart= -p "${pid}" 2>/dev/null || true)"
  [ -n "${lstart}" ] || return 0
  date -d "${lstart}" +%s 2>/dev/null || date -j -f '%a %b %e %T %Y' "${lstart}" +%s 2>/dev/null || true
}

# Sets SAME_HOST_VERDICT (empty: leave the lock) and SAME_HOST_EVIDENCE for a lock this host wrote.
same_host_inflight_verdict() {
  local f="$1" pid started lock_epoch start_epoch pids listed_pid pid_seen=0 table_read=0
  SAME_HOST_VERDICT=""
  SAME_HOST_EVIDENCE=""
  pid="$(lock_pid_field "${f}")"
  printf '%s' "${pid}" | grep -Eq '^[1-9][0-9]*$' || return 0
  if [ -d /proc/self ]; then
    if [ ! -e "/proc/${pid}" ]; then
      SAME_HOST_VERDICT="pid-dead"
      SAME_HOST_EVIDENCE="pid ${pid} is dead: no /proc/${pid} on this host"
      return 0
    fi
  else
    # `ps -p` returns nonzero both for an absent pid and for a failed probe. Only a successful
    # process-table read can prove absence when /proc is unavailable.
    pids="$(ps -e -o pid= 2>/dev/null)" || return 0
    for listed_pid in ${pids}; do
      case "${listed_pid}" in *[!0-9]*|'') return 0 ;; esac
      table_read=1
      [ "${listed_pid}" = "${pid}" ] && pid_seen=1
    done
    [ "${table_read}" = 1 ] || return 0
    if [ "${pid_seen}" = 0 ]; then
      SAME_HOST_VERDICT="pid-dead"
      SAME_HOST_EVIDENCE="pid ${pid} is dead: a successful ps process-table read finds no such process on this host"
      return 0
    fi
  fi
  started="$(lock_started_at_field "${f}")"
  lock_epoch="$(epoch_of_started_at "${started}")"
  start_epoch="$(inflight_pid_start_epoch "${pid}")"
  printf '%s' "${lock_epoch}:${start_epoch}" | grep -Eq '^[0-9]+:[0-9]+$' || return 0
  if [ "$((start_epoch - lock_epoch))" -gt 2 ]; then
    SAME_HOST_VERDICT="pid-reused"
    SAME_HOST_EVIDENCE="pid ${pid} was used again: the process started at epoch ${start_epoch}, the lock at ${started} (epoch ${lock_epoch})"
  fi
}

lock_run_id_field() {
  grep -ao '"run_id"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | head -1 \
    | sed -E 's/.*"([^"]*)"[[:space:]]*$/\1/' || true
}

# Device, inode and bytes of the exact lock judged by the host pid probe. An acquirer may replace
# a dead lock while that probe runs; a new file at the same pathname must never inherit its verdict.
inflight_lock_identity() {
  local file="$1" inode bytes
  if inode="$(stat -c '%d:%i' -- "${file}" 2>/dev/null)"; then :
  else inode="$(stat -f '%d:%i' -- "${file}" 2>/dev/null)" || return 1; fi
  bytes="$(cksum < "${file}" 2>/dev/null)" || return 1
  [ -n "${inode}" ] && [ -n "${bytes}" ] || return 1
  printf '%s %s' "${inode}" "${bytes}"
}

# Prints, moves aside (never deletes) and records one lock. $3 is the verdict, $4 extra reason lines.
move_inflight_lock_aside() {
  local f="$1" host="$2" verdict="$3" extra="${4:-}" expected="${5:-}" current reclaimed_dir reclaimed_path
  echo "recycle-container: ${f} names host ${host}, which ${verdict}." >&2
  echo "  RECLAIMING — printed in full below before anything acts on it, never deleted:" >&2
  sed 's/^/    /' "${f}" >&2 2>/dev/null || echo "    (unreadable)" >&2

  reclaimed_dir="${INFLIGHT_DIR}/reclaimed"
  mkdir -p "${reclaimed_dir}"
  reclaimed_path="${reclaimed_dir}/$(basename "${f}").recycle-$$"
  if [ -n "${expected}" ]; then
    current="$(inflight_lock_identity "${f}")" || current=""
    if [ "${current}" != "${expected}" ]; then
      echo "  KEEP ${f}: lock changed during the host pid probe; the replacement still blocks" >&2
      return 1
    fi
  fi
  mv "${f}" "${reclaimed_path}"
  printf 'reclaimed by recycle-container.sh (W1-T2556/W1-T3611/W1-T12316/W1-T14947) pid %s at %s\nhost: %s\nverdict: %s\n%s' \
    "$$" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "${host}" "${verdict}" "${extra}" > "${reclaimed_path}.reason"
  echo "  moved aside to ${reclaimed_path} (reason recorded alongside it) — recycle proceeds" >&2
}

reclaim_same_host_inflight_lock() {
  local f="$1" host="$2" expected="$3" slot run_id pid started start_epoch
  slot="$(basename "${f}" .lock)"
  run_id="$(lock_run_id_field "${f}")"
  pid="$(lock_pid_field "${f}")"
  started="$(lock_started_at_field "${f}")"
  start_epoch="$(inflight_pid_start_epoch "${pid}")"
  echo "recycle-container: slot ${slot} run ${run_id:-unknown}: ${SAME_HOST_EVIDENCE}" >&2
  move_inflight_lock_aside "${f}" "${host}" "is this host; ${SAME_HOST_VERDICT}: ${SAME_HOST_EVIDENCE}" \
    "$(printf 'pid: %s\nlock startedAt: %s\nprocess start epoch: %s\nevidence: %s\n' "${pid}" "${started}" "${start_epoch:-none, no live process}" "${SAME_HOST_EVIDENCE}")" \
    "${expected}" || return 0
  if [ -d "$(dirname "${LEDGER_FILE}")" ]; then
    printf '{"ts":"%s","run_id":%s,"task_id":%s,"step":"recycle.inflight_reclaimed","lane":"deploy","pid":%s,"host":%s,"verdict":%s,"evidence":%s,"lock_started_at":%s,"recycle_pid":%s}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(recycle_json_string "${run_id:-RECYCLE-$$}")" "$(recycle_json_string "${slot}")" "${pid}" \
      "$(recycle_json_string "${host}")" "$(recycle_json_string "${SAME_HOST_VERDICT}")" "$(recycle_json_string "${SAME_HOST_EVIDENCE}")" \
      "$(recycle_json_string "${started}")" "$$" >> "${LEDGER_FILE}" || true
  fi
}

reclaim_dead_inflight_locks() {
  [ -d "${INFLIGHT_DIR}" ] || return 0
  local f host verdict running pid probe target_id self_host identity
  self_host="$(hostname 2>/dev/null || true)"
  # Resolved ONCE per sweep, not per lock — the RUNNING target container's own id never changes
  # mid-sweep. Empty when `${CONTAINER_NAME}` cannot be resolved at all (e.g. no container yet on a
  # first-ever run), which the branch below treats as "cannot judge" and leaves every lock alone.
  target_id="$(docker inspect --format '{{.Id}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
  for f in "${INFLIGHT_DIR}"/*.lock; do
    [ -e "${f}" ] || continue
    identity="$(inflight_lock_identity "${f}")" || continue
    host="$(lock_host_field "${f}")"
    [ -n "${host}" ] || continue # unreadable or malformed — leave alone, still blocks
    if inflight_same_host "${host}" "${self_host}"; then
      same_host_inflight_verdict "${f}"
      [ -z "${SAME_HOST_VERDICT}" ] || reclaim_same_host_inflight_lock "${f}" "${host}" "${identity}"
      continue # alive with its start time, or unprobeable — leave alone, still blocks
    fi
    printf '%s' "${host}" | grep -Eq "${INFLIGHT_CONTAINER_ID_RE}" || continue # host cannot be resolved — leave alone

    verdict=""
    if running="$(docker inspect --format '{{.State.Running}}' "${host}" 2>/dev/null)"; then
      if [ "${running}" = "false" ]; then
        verdict="NOT RUNNING (docker inspect: State.Running=false)"
      elif [ "${running}" = "true" ] && [ -n "${target_id}" ]; then
        # `host` names a container that IS running — the W1-T978 deferral applies UNLESS this is
        # the recycle's own target and its own procfs disowns the pid (W1-T3611, see above).
        case "${target_id}" in
          "${host}"*)
            pid="$(lock_pid_field "${f}")"
            if printf '%s' "${pid}" | grep -Eq '^[0-9]+$'; then
              probe="$(docker exec "${host}" sh -c "[ -e /proc/${pid} ] && echo PRESENT || echo ABSENT" 2>/dev/null || true)"
              [ "${probe}" = "ABSENT" ] && verdict="LIVE TARGET CONTAINER, DEAD PID (docker exec ${host}: /proc/${pid} ABSENT)"
            fi
            ;;
        esac
      fi
    else
      verdict="ABSENT (docker inspect: no such container)"
    fi
    [ -n "${verdict}" ] || continue # running elsewhere, unprobeable, or pid still alive — leave alone

    move_inflight_lock_aside "${f}" "${host}" "docker reports ${verdict}"
  done
}

# ── W1-T6597: A STALLED RECYCLE RECLAIMS ONLY WHAT A FROZEN DAEMON HOLDS ─────────────────────────
#
# OBSERVED 2026-10-08: the core daemon (pid 110) wedged in a compute loop; the watchdog named it
# STALLED and this script refused twice, after 3000s each, on "1 lane-holding and 1 lane-less" — the
# lock was pid 110's own fix claim and the lane-less worker its own idle CI-JUDGE child. Both
# reclaims above need a DEAD holder; pid 110 was alive and spinning, so only an operator got out.
#
# UNDER A STALLED VERDICT ONLY, AND ONLY ON PROOF — never on a lock's or a worker's age:
#   (a) the lock's pid and host equal drain.lock's holder (the daemon process itself), and that
#       host is this recycle's running target container;
#   (b) that pid wrote no ledger row of any step, daemon.pulse included (W1-T5651), inside the
#       last STALL_BOUND_S — read from a ledger tail that provably reaches back past the bound.
# With both, the daemon's own inflight locks MOVE to inflight/reclaimed with a reason naming the
# verdict and the holder's worktree, and its direct lane-less children stop counting as busy.
# Worktrees, worker homes and logs are never touched. A failed clause is named and the wait below
# runs exactly as without a verdict — but the proof is RE-EVALUATED on the drain wait's polls (see
# evaluate_frozen_daemon_proof below); a lock naming any other pid is never touched.
FROZEN_DAEMON_CHILDREN=" "
STALL_PROOF_FAILED=""
STALL_PROOF_ROW_TS=""

epoch_to_iso() {
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%S 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%S 2>/dev/null || true
}

# Prints `frozen`, `row <ts>` (the pid wrote inside the bound), or `uncovered <first ts>` (the tail
# read does not reach back past the bound, so the absence of a row proves nothing).
pid_ledger_activity() {
  local pid="$1" cutoff="$2"
  [ -f "${LEDGER_FILE}" ] || { echo "uncovered (no ledger at ${LEDGER_FILE})"; return 0; }
  tail -n "${STALL_LEDGER_TAIL_LINES}" "${LEDGER_FILE}" 2>/dev/null | awk -v pid="${pid}" -v cutoff="${cutoff}" '
    !match($0, /"ts":"[^"]*"/) { next }
    { ts = substr($0, RSTART + 6, RLENGTH - 7) }
    first == "" { first = ts }
    ts >= cutoff && $0 ~ ("\"actor_pid\":" pid "[,}]") { hit = ts }
    END {
      if (hit != "") print "row " hit
      else if (first == "" || first >= cutoff) print "uncovered " (first == "" ? "(no timestamped row)" : first)
      else print "frozen"
    }' || true
}

# Resolve before the drain reads holders, without preparing the next container's mounts.
# The running bind wins over switch changes; unreadable binds/plans retain the state-dir fallback.
resolve_holder_worktrees_dir() {
  local mounts src dest rest
  HOLDER_WORKTREES_DIR="${STATE_DIR}/worktrees"
  HOLDER_WORKTREES_DEST="${STATE_MOUNT_DEST}/worktrees"
  mounts="$(docker inspect --format '{{range .Mounts}}{{printf "%s\t%s\t%t\n" .Source .Destination .RW}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null)" || mounts=""
  while IFS=$'\t' read -r src dest rest; do
    if [ "${dest}" = "${HOLDER_WORKTREES_DEST}" ] && [ -d "${src}" ] && [ -r "${src}" ] && [ -x "${src}" ]; then
      HOLDER_WORKTREES_DIR="${src%/}"
      HOLDER_WORKTREES_DEST="${dest}"
      return 0
    fi
  done <<LIVE_WORKTREE_MOUNTS
${mounts}
LIVE_WORKTREE_MOUNTS
  # Command substitution isolates scratch_plan's globals from the replacement launch.
  mounts="$(if declare -F scratch_plan >/dev/null && scratch_plan "${STATE_DIR}" "${CONTAINER_NAME}"; then
    printf '%s\n' "${SCRATCH_BINDS}"
  fi)" 2>/dev/null || mounts=""
  while IFS=$'\t' read -r src dest; do
    if [ "${dest}" = "${HOLDER_WORKTREES_DEST}" ] && [ -d "${src}" ] && [ -r "${src}" ] && [ -x "${src}" ]; then
      HOLDER_WORKTREES_DIR="${src%/}"
      HOLDER_WORKTREES_DEST="${dest}"
      return 0
    fi
  done <<PLANNED_WORKTREE_MOUNTS
${mounts}
PLANNED_WORKTREE_MOUNTS
  return 0
}
resolve_holder_worktrees_dir
HOLDER_WORKTREES_NOTE=""
[ "${HOLDER_WORKTREES_DIR}" = "${STATE_DIR}/worktrees" ] || HOLDER_WORKTREES_NOTE="  worktrees: ${HOLDER_WORKTREES_DIR}"

# The worktree(s) a lock's holder was using: checked out at the claimed branch for a
# `fix-branch--<owner>--<repo>--<branch>` claim, or named `run-|sweep-<taskId>-*` for a task lock.
#
# W1-T9410: EVERY READ HERE IS BEST-EFFORT, as in lock_host_field. OBSERVED 2026-10-14: all six
# worktree dirs on the host named a git admin dir that had been pruned, so `sed` on "${gitdir}/HEAD"
# exited 2 (GNU; BSD exits 1), the unguarded assignment tripped `set -e`, and the STALLED recycle died
# mid-reclaim with its lock unmoved and its PAUSE on disk. An unreadable `.git` file, or a gitdir with
# no HEAD, now gives an empty ref: the worktree cannot match a fix-branch claim and is skipped there,
# while a task lock still matches by the worktree's NAME, which needs no admin dir.
holder_worktrees() {
  local key d gitdir ref found=""
  key="$(basename "$1" .lock)"
  for d in "${HOLDER_WORKTREES_DIR}"/*; do
    [ -f "${d}/.git" ] || continue
    gitdir="$(sed -n 's/^gitdir: //p' "${d}/.git" 2>/dev/null | head -1 || true)"
    case "${gitdir}" in
      "${HOLDER_WORKTREES_DEST}"/*) gitdir="${HOLDER_WORKTREES_DIR}${gitdir#"${HOLDER_WORKTREES_DEST}"}" ;;
      "${STATE_MOUNT_DEST}"/*) gitdir="${STATE_DIR}${gitdir#"${STATE_MOUNT_DEST}"}" ;;
    esac
    ref=""
    if [ -n "${gitdir}" ] && [ -f "${gitdir}/HEAD" ]; then
      ref="$(sed -n 's#^ref: refs/heads/##p' "${gitdir}/HEAD" 2>/dev/null | head -1 | sed 's#[/\\]#__#g' || true)"
    fi
    case "${key}" in
      fix-branch--*) [ -n "${ref}" ] && [ "${key%"--${ref}"}" != "${key}" ] || continue ;;
      *) case "$(basename "${d}")" in "run-${key}-"*|"sweep-${key}-"*) : ;; *) continue ;; esac ;;
    esac
    found="${found}worktree: ${d}"$'\n'
  done
  [ -n "${found}" ] || found="worktree: none found under ${HOLDER_WORKTREES_DIR} for ${key}"$'\n'
  printf '%s' "${found}"
}

# Attribute only by cwd in a counted lock's worktree, never by the lock's pid: it may be the
# daemon, whose other children (reviews included) still need to block independently.
# W1-T14947: a review holds state/inflight/reviews/<id>.lock from its claim to its result, between and
# after its reviewer worker attempts too. Print each such lock that a live review in the TARGET container
# holds, one path per line. A lock written by another container (one an earlier recycle replaced, whose
# pid number the new container may have reused), one whose pid is gone, and one the frozen-daemon proof
# reclaimed print nothing and so never block the drain.
# W1-T14947: the start time, in epoch seconds, of `pid` inside the target container, read from the container's own
# /proc (its pids are not this host's). Prints nothing when it cannot be read.
container_pid_start_epoch() {
  docker exec "${CONTAINER_NAME}" sh -c '
    b=$(awk "\$1 == \"btime\" { print \$2 }" /proc/stat 2>/dev/null)
    t=$(sed -E "s/^.*\) //" "/proc/$1/stat" 2>/dev/null | awk "{ print \$20 }")
    h=$(getconf CLK_TCK 2>/dev/null)
    case "$b:$t:$h" in *[!0-9:]*|:*|*::*|*:) exit 0 ;; esac
    [ "$h" -gt 0 ] && echo $((b + t / h))' sh "$1" 2>/dev/null | head -n 1 || true
}

live_review_locks() {
  local f pid host target_host lock_epoch start_epoch
  [ -d "${INFLIGHT_DIR}/reviews" ] || return 0
  # Each poll's count first moves aside the review locks the target container proves dead or reused, so a
  # refused blocker the supervisor waits on disappears; it runs here, not as its own loop step, so the loop's
  # top-level reclaim stays the one step W1-T2556's falsifier removes.
  reclaim_dead_review_locks
  target_host="$(docker inspect --format '{{.Config.Hostname}}' "${CONTAINER_NAME}" 2>/dev/null | head -n 1 || true)"
  for f in "${INFLIGHT_DIR}/reviews"/*.lock; do
    [ -e "${f}" ] || continue
    pid="$(lock_pid_field "${f}")"
    host="$(lock_host_field "${f}")"
    printf '%s' "${pid}" | grep -Eq '^[0-9]+$' || continue
    # No readable target hostname or lock host means this run cannot tie the lock to the target: not counted.
    [ -n "${target_host}" ] && [ -n "${host}" ] && [ "${host}" = "${target_host}" ] || continue
    docker exec "${CONTAINER_NAME}" kill -0 "${pid}" >/dev/null 2>&1 || continue
    # A process that started after the lock was written holds a reused pid, not this review (an in-place restart
    # killed the review and left its lock): not counted. An unreadable start time keeps the lock counted, and the
    # drain's own wait still bounds it.
    lock_epoch="$(epoch_of_started_at "$(lock_started_at_field "${f}")")"
    start_epoch="$(container_pid_start_epoch "${pid}")"
    if printf '%s' "${lock_epoch}:${start_epoch}" | grep -Eq '^[0-9]+:[0-9]+$' && [ "$((start_epoch - lock_epoch))" -gt 2 ]; then
      continue
    fi
    printf '%s\n' "${f}"
  done
  return 0
}

# A review can die after a previous drain refusal named its lock. Merely omitting that lock from
# the next in-flight count is not enough: the supervisor also waits for the refused blocker file
# to disappear. Move aside only when the target container itself proves the pid absent (or proves
# it is a reused pid), and retain the original lock and reason for forensics.
reclaim_dead_review_locks() {
  local f pid host target_host probe lock_epoch start_epoch identity
  [ -d "${INFLIGHT_DIR}/reviews" ] || return 0
  target_host="$(docker inspect --format '{{.Config.Hostname}}' "${CONTAINER_NAME}" 2>/dev/null | head -n 1 || true)"
  [ -n "${target_host}" ] || return 0
  for f in "${INFLIGHT_DIR}/reviews"/*.lock; do
    [ -e "${f}" ] || continue
    identity="$(inflight_lock_identity "${f}")" || continue
    pid="$(lock_pid_field "${f}")"
    host="$(lock_host_field "${f}")"
    printf '%s' "${pid}" | grep -Eq '^[1-9][0-9]*$' || continue
    [ "${host}" = "${target_host}" ] || continue
    probe="$(docker exec "${CONTAINER_NAME}" sh -c '[ -e "/proc/$1" ] && echo PRESENT || echo ABSENT' sh "${pid}" 2>/dev/null | head -n 1 || true)"
    if [ "${probe}" = ABSENT ]; then
      move_inflight_lock_aside "${f}" "${host}" "review owner pid ${pid} is absent in the target container (W1-T14947)" \
        "pid: ${pid}\nreview lock owner is absent from the target container\n" "${identity}" || true
      continue
    fi
    [ "${probe}" = PRESENT ] || continue
    lock_epoch="$(epoch_of_started_at "$(lock_started_at_field "${f}")")"
    start_epoch="$(container_pid_start_epoch "${pid}")"
    if printf '%s' "${lock_epoch}:${start_epoch}" | grep -Eq '^[0-9]+:[0-9]+$' && [ "$((start_epoch - lock_epoch))" -gt 2 ]; then
      move_inflight_lock_aside "${f}" "${host}" "review owner pid ${pid} was reused after the lock (W1-T14947)" \
        "pid: ${pid}\nlock epoch: ${lock_epoch}\nprocess start epoch: ${start_epoch}\n" "${identity}" || true
    fi
  done
}

worker_lane() {
  local cwd="$1" f tree
  [ -n "${cwd}" ] || return 0
  while IFS= read -r f; do
    [ -n "${f}" ] || continue
    [ -e "${f}" ] || continue
    while IFS= read -r tree; do
      tree="${tree#worktree: }"
      case "${tree}" in "${HOLDER_WORKTREES_DIR}/"*) : ;; *) continue ;; esac
      tree="${HOLDER_WORKTREES_DEST}${tree#"${HOLDER_WORKTREES_DIR}"}"
      case "${cwd}" in
        "${tree}"|"${tree}"/*) basename "${f}" .lock; return 0 ;;
      esac
    done <<HOLDER_TREES
$(holder_worktrees "${f}")
HOLDER_TREES
  done <<COUNTED_LOCKS
${counted_locks}
COUNTED_LOCKS
}

reclaim_frozen_daemon_holdings() {
  local dpid dhost target_id cutoff activity f reclaimed_dir reclaimed_path cpid cppid
  dpid="$(lock_pid_field "${DRAIN_LOCK}")"
  dhost="$(lock_host_field "${DRAIN_LOCK}")"
  target_id="$(docker inspect --format '{{.Id}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
  if ! printf '%s' "${dpid}" | grep -Eq '^[0-9]+$' || ! printf '%s' "${dhost}" | grep -Eq "${INFLIGHT_CONTAINER_ID_RE}"; then
    STALL_PROOF_FAILED="clause (a): no readable container-shaped drain.lock holder at ${DRAIN_LOCK}"
  elif [ "${target_id#"${dhost}"}" = "${target_id}" ]; then
    STALL_PROOF_FAILED="clause (a): drain.lock host ${dhost} is not the target ${CONTAINER_NAME} (${target_id:-unresolved})"
  elif [ "$(docker inspect --format '{{.State.Running}}' "${dhost}" 2>/dev/null || true)" != "true" ]; then
    STALL_PROOF_FAILED="clause (a): drain.lock host ${dhost} is not running"
  else
    cutoff="$(epoch_to_iso "$(($(date -u +%s) - STALL_BOUND_S))")"
    activity="uncovered (this host's date cannot compute the cutoff)"
    [ -z "${cutoff}" ] || activity="$(pid_ledger_activity "${dpid}" "${cutoff}")"
    case "${activity}" in
      frozen) : ;;
      "row "*)
        STALL_PROOF_ROW_TS="${activity#row }"
        STALL_PROOF_FAILED="clause (b): pid ${dpid} wrote a ledger row at ${activity#row }, inside the ${STALL_BOUND_S}s stall bound" ;;
      *) STALL_PROOF_FAILED="clause (b): the ledger read does not reach back ${STALL_BOUND_S}s (${activity}), so no row from pid ${dpid} proves nothing" ;;
    esac
  fi
  if [ -n "${STALL_PROOF_FAILED}" ]; then
    echo "recycle-container: STALLED verdict (${RECYCLE_VERDICT}) — frozen-daemon ownership NOT proven, ${STALL_PROOF_FAILED}." >&2
    echo "  Its holdings are waited for as healthy work, exactly as without a verdict (W1-T6597)." >&2
    return 0
  fi

  echo "recycle-container: STALLED verdict (${RECYCLE_VERDICT}) — drain.lock holder pid ${dpid} on ${dhost} is the target daemon and wrote no ledger row in ${STALL_BOUND_S}s: FROZEN (W1-T6597)." >&2
  # W1-T14947: an in-process review's lock is the frozen daemon's own too, so it is reclaimed the same way.
  for f in "${INFLIGHT_DIR}"/*.lock "${INFLIGHT_DIR}"/reviews/*.lock; do
    [ -e "${f}" ] || continue
    [ "$(lock_pid_field "${f}")" = "${dpid}" ] && [ "$(lock_host_field "${f}")" = "${dhost}" ] || continue
    echo "  RECLAIMING ${f} — the frozen daemon's own; printed in full before it is moved, never deleted:" >&2
    sed 's/^/    /' "${f}" >&2 2>/dev/null || true
    echo >&2
    reclaimed_dir="${INFLIGHT_DIR}/reclaimed"
    mkdir -p "${reclaimed_dir}"
    reclaimed_path="${reclaimed_dir}/$(basename "${f}").recycle-$$"
    # W1-T9410: the reason is written to a `.partial` name and renamed only AFTER the lock has moved,
    # so a write that dies part-way can never leave a `.reason` beside a lock that was never moved.
    {
      printf 'reclaimed by recycle-container.sh (W1-T6597) pid %s at %s\n' "$$" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
      printf 'verdict: %s\nholder: pid %s host %s — the drain.lock holder, no ledger row in %ss\n' \
        "${RECYCLE_VERDICT}" "${dpid}" "${dhost}" "${STALL_BOUND_S}"
      holder_worktrees "${f}"
      printf 'kept: worktrees, worker homes and logs are untouched — recover the work from the worktree above\n'
    } > "${reclaimed_path}.reason.partial"
    mv "${f}" "${reclaimed_path}"
    mv "${reclaimed_path}.reason.partial" "${reclaimed_path}.reason"
    sed 's/^/    /' "${reclaimed_path}.reason" >&2 2>/dev/null || true
  done
  while read -r cpid cppid; do
    [ "${cppid:-}" = "${dpid}" ] || continue
    FROZEN_DAEMON_CHILDREN="${FROZEN_DAEMON_CHILDREN}${cpid} "
    echo "  lane-less child ${cpid} of frozen daemon pid ${dpid} no longer counts as busy" >&2
  done <<CHILDREN
$(docker exec "${CONTAINER_NAME}" ps -eo pid,ppid --no-headers 2>/dev/null || true)
CHILDREN
}

# ── W1-T2598: THE OLDEST IN-FLIGHT WORK THIS RUN ACTUALLY OBSERVED, NAMED IN A TIMEOUT REFUSAL ────
# A refusal that says only "waited 3000s" makes the operator take the bound's sizing on faith. This
# reads every blocking lock's own `startedAt` and every lane-less worker's own age (`ps -eo etimes`,
# already read by worker_lines above) and returns the single oldest age observed, in seconds — the
# wait that would have been JUST enough to cover the oldest thing this run actually saw, a fact
# about THIS run rather than a property of the distribution above. Best-effort throughout: a lock
# this shell cannot parse a `startedAt` out of, or a date implementation that cannot parse it, is
# skipped rather than aborting the refusal it feeds. The fleet's Mac host has BSD date while the
# Linux container host has GNU date, so try both dialects and never turn an unparseable timestamp
# into a healthy-looking zero.
epoch_of_started_at() {
  local iso="$1" out trimmed
  [ -n "${iso}" ] || return 0
  if out="$(date -u -d "${iso}" +%s 2>/dev/null)"; then
    printf '%s' "${out}"
    return 0
  fi
  trimmed="${iso%Z}"
  trimmed="${trimmed%.*}"
  if out="$(date -u -j -f "%Y-%m-%dT%H:%M:%S" "${trimmed}" +%s 2>/dev/null)"; then
    printf '%s' "${out}"
    return 0
  fi
  return 0
}

oldest_inflight_age_s() {
  local max=0 f started_at started_epoch age now_epoch wpid wage wlane wargs
  now_epoch="$(date -u +%s 2>/dev/null || true)"
  [ -n "${now_epoch}" ] || return 0
  if [ -d "${INFLIGHT_DIR}" ]; then
    for f in "${INFLIGHT_DIR}"/*.lock; do
      [ -e "${f}" ] || continue
      started_at="$(lock_started_at_field "${f}")"
      [ -n "${started_at}" ] || continue
      started_epoch="$(epoch_of_started_at "${started_at}")"
      [ -n "${started_epoch}" ] || continue
      age=$((now_epoch - started_epoch))
      if [ "${age}" -gt "${max}" ] 2>/dev/null; then max="${age}"; fi
    done
  fi
  while read -r wpid wage wlane wargs; do
    [ -n "${wpid:-}" ] || continue
    if [ "${wage}" -gt "${max}" ] 2>/dev/null; then max="${wage}"; fi
  done <<WORKERS
${worker_snapshot}
WORKERS
  printf '%s' "${max}"
}

# W1-T8138: THE REFUSAL NAMES ITS BLOCKERS, machine-readably. One `recycle-blockers-json:` line on stderr,
# a JSON array: each lock as {"kind":"lock","task_id","run_id","age_s"} and each busy lane-less worker as
# {"kind":"worker","pid","age_s","worker_kind"} (review | retro | fix-rung | unknown). The supervisor
# parses it (parseDrainBlockers) and retries when every one has settled, instead of on a timer.
json_escape() {
  printf '%s' "$1" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g'
}

worker_kind_of() {
  case "$1" in
    *sweep-fix-settings-*) printf 'fix-rung' ;;
    *run-task.ts*retro*) printf 'retro' ;;
    *review*) printf 'review' ;;
    *) printf 'unknown' ;;
  esac
}

lock_run_id_field() {
  grep -ao '"run_id"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | head -1 \
    | sed -E 's/.*"([^"]*)"[[:space:]]*$/\1/' || true
}

drain_blockers_json() {
  local out="" f started_at started_epoch now_epoch age task_id wpid wage wlane wargs
  now_epoch="$(date -u +%s 2>/dev/null || true)"
  if [ -d "${INFLIGHT_DIR}" ]; then
    for f in "${INFLIGHT_DIR}"/*.lock; do
      [ -e "${f}" ] || continue
      task_id="$(basename "${f}" .lock)"
      age=0
      started_at="$(lock_started_at_field "${f}")"
      if [ -n "${started_at}" ] && [ -n "${now_epoch}" ]; then
        started_epoch="$(epoch_of_started_at "${started_at}")"
        [ -z "${started_epoch}" ] || age=$((now_epoch - started_epoch))
      fi
      out="${out:+${out},}{\"kind\":\"lock\",\"task_id\":\"$(json_escape "${task_id}")\",\"run_id\":\"$(json_escape "$(lock_run_id_field "${f}")")\",\"age_s\":${age}}"
    done
  fi
  # W1-T14947: a live review lock is a blocker too. Its task_id is its path under state/inflight, so the supervisor's
  # settlement read (readLockHolder on <inflight>/<task_id>.lock) sees it go when the review ends.
  while IFS= read -r f; do
    [ -n "${f}" ] || continue
    task_id="reviews/$(basename "${f}" .lock)"
    age=0
    started_at="$(lock_started_at_field "${f}")"
    if [ -n "${started_at}" ] && [ -n "${now_epoch}" ]; then
      started_epoch="$(epoch_of_started_at "${started_at}")"
      [ -z "${started_epoch}" ] || age=$((now_epoch - started_epoch))
    fi
    out="${out:+${out},}{\"kind\":\"lock\",\"task_id\":\"$(json_escape "${task_id}")\",\"run_id\":\"$(json_escape "$(lock_run_id_field "${f}")")\",\"age_s\":${age}}"
  done <<REVIEW_BLOCKERS
${review_locks:-}
REVIEW_BLOCKERS
  while read -r wpid wage wlane wargs; do
    [ -n "${wpid:-}" ] || continue
    [ "${wlane}" = "lane-less" ] || continue
    case "${FROZEN_DAEMON_CHILDREN}" in *" ${wpid} "*) continue ;; esac
    case "${wargs}" in
      *sweep-fix-settings-*) [ "${wage}" -lt "${HUNG_WORKER_AGE_S}" ] 2>/dev/null || continue ;;
    esac
    out="${out:+${out},}{\"kind\":\"worker\",\"pid\":${wpid//[!0-9]/},\"age_s\":${wage//[!0-9]/},\"worker_kind\":\"$(worker_kind_of "${wargs}")\"}"
  done <<WORKERS
${worker_snapshot}
WORKERS
  printf '[%s]' "${out}"
}

# ── THE FROZEN-DAEMON PROOF IS RE-EVALUATED ON THE DRAIN WAIT'S POLLS, NOT ONCE AT ITS START ──────
#
# OBSERVED 2026-10-10: the core daemon froze at 08:22:50Z with its main thread blocked in sync git.
# The watchdog's STALLED recycle ran this proof ONCE, at 08:25:14Z — the daemon's newest row was then
# 2.4 min old, so clause (b) failed, its own codex workers and claude-sdk child counted as busy, and
# the script sat in the WAIT_SECONDS drain without asking again. While that oneshot is activating the
# watchdog timer does not fire, so nothing else could notice the daemon stayed frozen.
#
# Each poll may now re-run the SAME proof, reclaim_frozen_daemon_holdings above, so a daemon that is
# frozen at the start, freezes during the wait, or stays frozen is recognised once it has been silent
# past STALL_BOUND_S. The cadence is ADAPTIVE, read from the evidence, never a new fixed cap:
#   - clause (b) named the daemon's newest row: the answer cannot change until that row ages past the
#     bound, so the next re-check is scheduled for exactly then (one tail read per bound, not per poll);
#   - any other failed clause (no readable holder, a ledger tail that does not reach back): re-checked
#     on a back-off that doubles from POLL_INTERVAL_S, so an unchanging answer costs ever less I/O.
# Once proven, the holdings are reclaimed exactly once and the proof is not re-run.
STALL_PROOF_HELD=""
STALL_RECHECK_AT_S=0
STALL_RECHECK_BACKOFF_S=0

evaluate_frozen_daemon_proof() {
  local now row_epoch
  [ "${RECYCLE_VERDICT_STATE}" = "STALLED" ] || return 0
  [ -z "${STALL_PROOF_HELD}" ] || return 0
  now="$(date -u +%s)"
  [ "${now}" -ge "${STALL_RECHECK_AT_S}" ] 2>/dev/null || return 0
  STALL_PROOF_FAILED=""
  STALL_PROOF_ROW_TS=""
  reclaim_frozen_daemon_holdings
  if [ -z "${STALL_PROOF_FAILED}" ]; then
    STALL_PROOF_HELD=1
    return 0
  fi
  row_epoch=""
  [ -z "${STALL_PROOF_ROW_TS}" ] || row_epoch="$(epoch_of_started_at "${STALL_PROOF_ROW_TS}")"
  if [ -n "${row_epoch}" ]; then
    STALL_RECHECK_BACKOFF_S=0
    STALL_RECHECK_AT_S=$((row_epoch + STALL_BOUND_S + 1))
  else
    STALL_RECHECK_BACKOFF_S=$((STALL_RECHECK_BACKOFF_S > 0 ? STALL_RECHECK_BACKOFF_S * 2 : POLL_INTERVAL_S))
    STALL_RECHECK_AT_S=$((now + STALL_RECHECK_BACKOFF_S))
  fi
  echo "  the frozen-daemon proof is re-checked on the drain wait's polls — next at or after epoch ${STALL_RECHECK_AT_S}" >&2
}

# ── W1-T12243: THE WAIT DOES NOT HOLD THE HOST RECYCLE LOCK ─────────────────────────────────────
# Read 2026-11-10: a core recycle held the lock for 3,150 s, nearly all of it in this wait, and the
# other instances could not start a recycle in that time. `docker image prune -a` keeps an image that
# any container uses, a stopped one too. So a stopped container made from the pulled image keeps it
# through another recycle's prune or host-update's, and the lock is released for the wait. It is
# taken again after the wait, before anything is stopped. If the container cannot be made, the lock
# is held for the whole wait, as before, and recycle.ended says why.
RECYCLE_TARGET_ID=""
if [ "${HOST_RECYCLE_LOCK_HELD}" = "1" ]; then
  lock_hold_note=""
  RECYCLE_TARGET_ID="$(docker inspect --format '{{.Id}}' "${CONTAINER_NAME}" 2>/dev/null | head -n 1 || true)"
  if [ ! -f "${SCRIPT_DIR}/host-recycle-lock.sh" ]; then
    lock_hold_note="${SCRIPT_DIR}/host-recycle-lock.sh is absent"
  elif [ -z "${RECYCLE_TARGET_ID}" ]; then
    lock_hold_note="the id of ${CONTAINER_NAME} could not be read"
  elif ! lock_hold_out="$(docker create --name "${CONTAINER_NAME}-image-hold" "${PULLED_IMAGE_ID}" true 2>&1)"; then
    lock_hold_note="docker create ${CONTAINER_NAME}-image-hold failed: $(printf '%s\n' "${lock_hold_out}" | head -n 1)"
  else
    RECYCLE_IMAGE_HOLD_ID="$(printf '%s\n' "${lock_hold_out}" | tail -n 1)"
    # shellcheck source=./host-recycle-lock.sh
    . "${SCRIPT_DIR}/host-recycle-lock.sh"
    if rmd_release_host_recycle_lock_for_wait "${HOST_RECYCLE_LOCK}" "${RECYCLE_IMAGE_HOLD_ID}" "${PULLED_IMAGE_ID}"; then
      HOST_RECYCLE_LOCK_HELD=0
    else
      lock_hold_note="the image hold container ${RECYCLE_IMAGE_HOLD_ID:-<no id>} does not use ${PULLED_IMAGE_ID}"
    fi
  fi
  if [ "${HOST_RECYCLE_LOCK_HELD}" = "0" ]; then
    RECYCLE_HOST_LOCK_WAIT_JSON='"host_lock_in_wait":"released"'
    echo "recycle-container: host recycle lock released for the wait — ${CONTAINER_NAME}-image-hold keeps ${PULLED_IMAGE_ID}"
  else
    RECYCLE_HOST_LOCK_WAIT_JSON="\"host_lock_in_wait\":\"held\",\"host_lock_note\":$(recycle_json_string "${lock_hold_note}")"
    echo "recycle-container: host recycle lock HELD for the whole wait — ${lock_hold_note}" >&2
  fi
fi

evaluate_frozen_daemon_proof
# W1-T18505: THE WAIT IS MEASURED BY THE CLOCK. Adding POLL_INTERVAL_S per poll left out the poll's own docker calls: on
# 2026-12-23 a wait of over an hour counted 1,550s, so its 3000s limit lay beyond the end of the tick.
fit_wait_to_caller
wait_started_s="$(date -u +%s)"
waited=0
while :; do
  reclaim_dead_inflight_locks
  n=0
  counted_locks=""
  for f in "${INFLIGHT_DIR}"/*.lock; do
    [ -e "${f}" ] || [ -L "${f}" ] || continue
    n=$((n + 1))
    counted_locks="${counted_locks}${f}"$'\n'
  done
  # W1-T14947: a live review is in flight like a lane, so the same bounded wait covers it.
  review_locks="$(live_review_locks)"
  while IFS= read -r f; do
    [ -n "${f}" ] || continue
    n=$((n + 1))
    counted_locks="${counted_locks}${f}"$'\n'
  done <<REVIEW_LOCKS
${review_locks}
REVIEW_LOCKS

  # Lane-less workers, split by age. `busy` blocks the recycle exactly like a lock does; `hung` does
  # not, because it never will.
  lane_less_busy=0
  lane_less_hung=""
  worker_snapshot="$(worker_lines)"
  busy_worker_lines=""
  while read -r wpid wage wlane wargs; do
    [ -n "${wpid:-}" ] || continue
    if [ "${wlane}" != "lane-less" ]; then
      busy_worker_lines="${busy_worker_lines}  pid ${wpid}  age ${wage}s  lane ${wlane}  ${wargs}${HOLDER_WORKTREES_NOTE}"$'\n'
      continue
    fi
    case "${FROZEN_DAEMON_CHILDREN}" in *" ${wpid} "*) continue ;; esac
    case "${wargs}" in
      *sweep-fix-settings-*) : ;;
      *)
        lane_less_busy=$((lane_less_busy + 1))
        busy_worker_lines="${busy_worker_lines}  pid ${wpid}  age ${wage}s  lane-less  ${wargs}${HOLDER_WORKTREES_NOTE}"$'\n'
        continue ;;
    esac
    if [ "${wage}" -ge "${HUNG_WORKER_AGE_S}" ] 2>/dev/null; then
      lane_less_hung="${lane_less_hung}${wpid} ${wage}"$'\n'
    else
      lane_less_busy=$((lane_less_busy + 1))
      busy_worker_lines="${busy_worker_lines}  pid ${wpid}  age ${wage}s  lane-less  ${wargs}${HOLDER_WORKTREES_NOTE}"$'\n'
    fi
  done <<WORKERS
${worker_snapshot}
WORKERS

  if [ "${n}" -eq 0 ] && [ "${lane_less_busy}" -eq 0 ]; then
    # PRINT BEFORE CLEARING, ALWAYS — the standing rule, and the only reason the forensics that
    # produced this predicate were possible at all. A hung worker is reported in full BEFORE the
    # container carrying it is removed, because afterwards its `/proc` is gone for good.
    if [ -n "${lane_less_hung}" ]; then
      echo "recycle-container: proceeding PAST lane-less worker(s) judged hung (>= ${HUNG_WORKER_AGE_S}s, no inflight lock):" >&2
      printf '%s' "${lane_less_hung}" | while read -r hpid hage; do
        [ -n "${hpid:-}" ] || continue
        echo "  pid ${hpid}  age ${hage}s  predicate: fix-rung shape (sweep-fix-settings) AND age >= ${HUNG_WORKER_AGE_S}s AND zero inflight locks" >&2
        docker exec "${CONTAINER_NAME}" sh -c "tr '\\0' ' ' < /proc/${hpid}/cmdline 2>/dev/null; echo; readlink /proc/${hpid}/cwd 2>/dev/null" 2>/dev/null \
          | sed 's/^/    /' >&2 || true
        # ONE LINE PER WORKER, appended. Nothing is cleaned here: the processes die with the
        # container, and every mount-side leftover already has a daemon-side owner that fires on the
        # next boot — `reapStaleWorktrees` (src/lib/worker.ts) for the `sweep-*` worktree,
        # `sweepTmp` for `tmp/`, the worker-home sweep for `worker-home-*`. Duplicating them here
        # would put a second, host-side deleter on paths a live container may still be using.
        # `.git/config.lock` is W1-T1036's subject and is deliberately not touched.
        if [ -d "$(dirname "${LEDGER_FILE}")" ]; then
          printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.hung_worker_passed","lane":"deploy","pid":%s,"age_s":%s,"age_bound_s":%s,"predicate":"fix-rung shape and over age bound and zero inflight locks","cleaned":"none — worktree/tmp/worker-home have daemon-side owners","host":"%s"}\n' \
            "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "${hpid}" "${hage}" "${HUNG_WORKER_AGE_S}" "$(hostname)" >> "${LEDGER_FILE}" || true
        fi
      done
    fi
    echo "recycle-container: no in-flight workers — safe to proceed"
    break
  fi
  RECYCLE_IN_FLIGHT_JSON="\"lane_holding\":${n},\"lane_less\":${lane_less_busy}"
  if [ "${waited}" -ge "${WAIT_SECONDS}" ]; then
    OLDEST_AGE_S="$(oldest_inflight_age_s)"
    recycle_reason "recycle-container: REFUSING — ${n} lane-holding and ${lane_less_busy} lane-less worker(s) still in flight after ${WAIT_SECONDS}s." >&2
    echo "  WAIT_SECONDS=${WAIT_SECONDS} — source: ${WAIT_SOURCE}." >&2
    case "${WAIT_SOURCE}" in
      no-history*) echo "  the no-history fallback was sized against ${RECYCLE_WAIT_DISTRIBUTION_NOTE}." >&2 ;;
    esac
    RECYCLE_BLOCKERS_JSON="$(drain_blockers_json)"
    echo "  recycle-blockers-json: ${RECYCLE_BLOCKERS_JSON}" >&2
    [ -z "${STALL_PROOF_FAILED}" ] || echo "  STALLED verdict, but frozen-daemon ownership was not proven — ${STALL_PROOF_FAILED} (W1-T6597)." >&2
    if [ -n "${OLDEST_AGE_S}" ] && [ "${OLDEST_AGE_S}" -gt 0 ] 2>/dev/null; then
      echo "  the oldest in-flight work this run observed was ${OLDEST_AGE_S}s old — a wait of at" >&2
      echo "  least ${OLDEST_AGE_S}s (RMD_RECYCLE_WAIT_S=${OLDEST_AGE_S}) would have covered it." >&2
    fi
    if [ -d "${INFLIGHT_DIR}" ]; then
      for f in "${INFLIGHT_DIR}"/*.lock; do
        [ -e "${f}" ] || continue
        echo "  $(basename "${f}"):" >&2
        sed 's/^/    /' "${f}" 2>/dev/null >&2 || true
      done
    fi
    while IFS= read -r f; do
      [ -n "${f}" ] || continue
      echo "  reviews/$(basename "${f}") (a live review, W1-T14947):" >&2
      sed 's/^/    /' "${f}" 2>/dev/null >&2 || true
    done <<REVIEW_LOCKS
${review_locks}
REVIEW_LOCKS
    if [ -n "${busy_worker_lines}" ]; then
      echo "  in-flight worker trees — busy, not hung (lane workers are included in their lock count):" >&2
      printf '%s' "${busy_worker_lines}" >&2
    fi
    echo "  ${CONTAINER_NAME} is untouched — killing it now would lose this work and strand these" >&2
    echo "  locks. Widen the wait with RMD_RECYCLE_WAIT_S, or re-run once these finish." >&2
    hand_over_own_pause >&2 || clear_own_pause "recycle-container: pause removed — the refusal above must not leave the fleet paused" >&2
    exit 1
  fi
  echo "recycle-container: ${n} lane-holding + ${lane_less_busy} lane-less worker(s) still in flight, waited ${waited}s/${WAIT_SECONDS}s — polling"
  sleep "${POLL_INTERVAL_S}"
  waited=$(($(date -u +%s) - wait_started_s))
  RECYCLE_WAITED_S="$waited"
  evaluate_frozen_daemon_proof
done
# W1-T12243: take the host recycle lock again, with the same wait limit, before anything below can
# stop, start or prune, and hold it to the end. Another recycle may have run in the wait, so the
# PAUSE that held dispatch and the target container must still be the ones this run waited on.
if [ -n "${RECYCLE_TARGET_ID}" ] && [ "${HOST_RECYCLE_LOCK_HELD}" = "0" ]; then
  if ! rmd_take_host_recycle_lock "${HOST_RECYCLE_LOCK}" "${INSTANCE_NAME:-unscoped}" "${HOST_RECYCLE_LOCK_WAIT_S}" "${HOST_RECYCLE_LOCK_POLL_S}"; then
    recycle_reason "recycle-container: REFUSING — another image recycle (${RMD_HOST_RECYCLE_LOCK_HOLDER}) still holds the host recycle lock after the wait." >&2
    echo "  ${CONTAINER_NAME} is untouched and still running; a later tick retries." >&2
    clear_own_pause "recycle-container: pause removed — the refusal above must not leave the fleet paused" >&2
    exit 1
  fi
  HOST_RECYCLE_LOCK_HELD=1
  echo "recycle-container: host recycle lock taken again after the wait"
  lock_recheck=""
  if [ -n "${RECYCLE_PAUSE_BODY}" ]; then
    [ "$(cat "${PAUSE_FILE}" 2>/dev/null || true)" = "${RECYCLE_PAUSE_BODY}" ] || lock_recheck="the PAUSE this recycle wrote is no longer on disk"
  elif [ ! -e "${PAUSE_FILE}" ]; then
    lock_recheck="the PAUSE that held dispatch for the wait is gone"
  fi
  lock_target_now="$(docker inspect --format '{{.Id}}' "${CONTAINER_NAME}" 2>/dev/null | head -n 1 || true)"
  if [ "${lock_target_now}" != "${RECYCLE_TARGET_ID}" ]; then
    lock_recheck="${lock_recheck:+${lock_recheck}; }${CONTAINER_NAME} is now ${lock_target_now:-gone}, not ${RECYCLE_TARGET_ID}"
  fi
  if [ -n "${lock_recheck}" ]; then
    recycle_reason "recycle-container: REFUSING — after the wait, ${lock_recheck}." >&2
    echo "  Another recycle or an operator changed it in the wait. Nothing was stopped; a later tick retries." >&2
    clear_own_pause "recycle-container: pause removed — the refusal above must not leave the fleet paused" >&2
    exit 1
  fi
fi

# ── 5.5. THE SMOKED IMAGE MUST STILL EXIST AFTER THE WAIT ───────────────────────────────────────
# READ 2026-10-10 04:27–04:44Z: core pulled, then drained 17 min for a worker; meanwhile the site
# instance recycled twice, moved the shared tag and ran section 8's `docker image prune -af`, which
# removes EVERY image no container references. Core's pulled, now untagged image was reclaimed and
# its smoke failed with docker's bare "No such image". So the smoked id is proven to still exist
# after the wait: an image gone during the drain gets ONE re-pull of the same ref (whatever it now
# resolves to) and a second smoke on that id before `docker stop`, or a refusal that names the cause.
if ! docker image inspect "${PULLED_IMAGE_ID}" >/dev/null 2>&1; then
  echo "recycle-container: pulled image ${PULLED_IMAGE_ID} is gone after the wait; re-pulling ${REF} once" >&2
  REPULLED_IMAGE_ID=""
  if [ -z "${LOCAL_IMAGE_ID}" ] && docker pull "${REF}" >/dev/null 2>&1; then
    REPULLED_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "${REF}" 2>/dev/null || true)"
  fi
  if [ -z "${REPULLED_IMAGE_ID}" ]; then
    recycle_reason "recycle-container: REFUSING — the pulled image ${PULLED_IMAGE_ID} was removed during the drain" >&2
    echo "  (another instance's image reclaim, or an operator prune) and the re-pull of ${REF} failed." >&2
    echo "  ${CONTAINER_NAME} is untouched and STILL RUNNING on its current image." >&2
    clear_own_pause "recycle-container: pause removed — the refusal above must not leave the fleet paused" >&2
    exit 1
  fi
  PULLED_IMAGE_ID="${REPULLED_IMAGE_ID}"
  echo "recycle-container: re-pulled image id ${PULLED_IMAGE_ID}"
  COMMISSION_PHASE="smoke"
  recycle_phase smoke
  if ! cleanup_leftover_smoke "before the smoke" || ! run_worker_smoke after_wait "${PULLED_IMAGE_ID}" ||
    ! run_instance_repo_smoke "${PULLED_IMAGE_ID}"; then
    record_recycle_phase smoke "$((SECONDS - RECYCLE_PHASE_AT_S))" '"smoke_at":"after_wait"'
    clear_own_pause "recycle-container: pause removed — the refusal above must not leave the fleet paused" >&2
    exit 1
  fi
  AFTER_WAIT_SMOKE_FIELDS='"smoke_at":"after_wait"'
fi

COMMISSION_PHASE="replace"
recycle_phase stop "${AFTER_WAIT_SMOKE_FIELDS:-}"

record_recycled_cadence_child() {
  local state run_id pid attempt status at
  [ -r "${STATE_DIR}/state/measurement-cadence-child.json" ] || return 0
  state="$(tr '\n' ' ' < "${STATE_DIR}/state/measurement-cadence-child.json" 2>/dev/null)" || return 0
  run_id="$(printf '%s\n' "${state}" | sed -n 's/.*"runId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  pid="$(printf '%s\n' "${state}" | sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*[,}].*/\1/p')"
  attempt="$(printf '%s\n' "${state}" | sed -n 's/.*"attempt"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*[,}].*/\1/p')"
  status="$(printf '%s\n' "${state}" | sed -n 's/.*"status"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  [ "${status}" = running ] || return 0
  case "${run_id}" in ''|*[!a-zA-Z0-9_-]*) return 0 ;; esac
  case "${pid}:${attempt}" in *[!0-9:]*|:*|*:) return 0 ;; esac
  [ "${pid}" -gt 0 ] && [ "${attempt}" -gt 0 ] || return 0
  docker exec "${CONTAINER_NAME}" ps -eo pid,etimes,args --no-headers 2>/dev/null \
    | awk -v pid="${pid}" -v run="${run_id}" '
        $1 == pid { for (i = 3; i <= NF - 2; i++)
          if ($i == "--measurement-cadence-child" && $(i + 2) == run) found = 1 }
        END { exit !found }
      ' || return 0
  at="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" || return 0
  printf '{"runId":"%s","pid":%s,"container":"%s","at":"%s","by":"deploy/recycle-container.sh"}\n' \
    "${run_id}" "${pid}" "${CONTAINER_NAME}" "${at}" \
    > "${STATE_DIR}/state/measurement-cadence-child.recycled.json" 2>/dev/null || true
  printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.cadence_child_killed","lane":"deploy","cadence_run_id":"%s","cadence_pid":%s,"attempt":%s,"container":"%s"}\n' \
    "${at}" "$$" "${run_id}" "${pid}" "${attempt}" "${CONTAINER_NAME}" \
    >> "${LEDGER_FILE}" 2>/dev/null || true
}

# ── 6. STOP + REMOVE THE OLD CONTAINER, CLEAR THE PAUSE, START THE NEW ONE ──────────────────────
# `docker stop` (not `-f`/`kill`) sends SIGTERM first, giving the daemon's own signal handler a
# chance to release the drain lock cleanly before this script ever removes the container — the
# graceful half of the fix for the 2026-08-18 drain-lock incident; section 2 above is the honest
# backstop for whatever that handler cannot reach.
#
# THE PAUSE MUST COME OFF BEFORE THE START, never after: the new container reads the SAME bind
# mount, so a pause left in place would make it come up paused with no dispatch — this marker is a
# file in shared state, not process state, and the new container has no memory of who set it.
selected_registry_image "${PULLED_IMAGE_ID}"
if [ "${CONTAINER_EXISTS}" -eq 1 ]; then
  # W1-T5281: from here a signal leaves PAUSE engaged — the stop may land even if this script does not.
  RECYCLE_SIGNAL_PHASE="stopping"
  # W1-T9409: and the PAUSE says so BEFORE the stop, so the tick's release check never frees a PAUSE
  # whose old container may already be down. Only our own body is rewritten, and RECYCLE_PAUSE_BODY
  # follows it so clear_own_pause below still recognises its own.
  if [ -n "${RECYCLE_PAUSE_BODY}" ] && [ "$(cat "${PAUSE_FILE}" 2>/dev/null)" = "${RECYCLE_PAUSE_BODY}" ] &&
     [ "${RECYCLE_PAUSE_BODY%\"phase\":\"waiting\"\}}" != "${RECYCLE_PAUSE_BODY}" ]; then
    RECYCLE_PAUSE_STOPPING="${RECYCLE_PAUSE_BODY%\"phase\":\"waiting\"\}}\"phase\":\"stopping\"}"
    printf '%s\n' "${RECYCLE_PAUSE_STOPPING}" > "${PAUSE_FILE}.stopping.$$"
    mv -f "${PAUSE_FILE}.stopping.$$" "${PAUSE_FILE}"
    RECYCLE_PAUSE_BODY="${RECYCLE_PAUSE_STOPPING}"
  fi
  # W1-T9617: what the outgoing container read from each disk over its life, read before it stops.
  if command -v scratch_outgoing_reads >/dev/null 2>&1; then
    RECYCLE_OUTGOING_READS="$(scratch_outgoing_reads "${CONTAINER_NAME}" 2>/dev/null || true)"
  fi
  echo "recycle-container: docker stop ${CONTAINER_NAME}"
  registry_shadow_observe recycle "$INSTANCE_NAME" "${github_repo:-}" host "$STATE_DIR|$CONTAINER_NAME"
  record_recycled_cadence_child
  run_docker_control stop docker stop "${CONTAINER_NAME}"
  # Exit code 137 is SIGKILL: the container did not stop in its time limit, so Docker killed it.
  case "$(docker inspect --format '{{.State.ExitCode}}' "${CONTAINER_NAME}" 2>/dev/null || true)" in
    137) recycle_phase remove '"killed":true' ;;
    ''|*[!0-9]*) recycle_phase remove '"killed":null' ;;
    *) recycle_phase remove '"killed":false' ;;
  esac
  echo "recycle-container: docker rm ${CONTAINER_NAME}"
  run_docker_control rm docker rm "${CONTAINER_NAME}"
else
  echo "recycle-container: no existing ${CONTAINER_NAME} to stop or remove"
fi
recycle_phase start

clear_own_pause "recycle-container: pause cleared — the new container must not come up paused"

# ── 6.5. THE STOPPED WINDOW: THIS INSTANCE'S PENDING RECYCLE ACTIONS (W1-T9071) ─────────────────
# No container of this instance runs here, so a reviewed one-shot action may change what it binds;
# one never fails the recycle (deploy/recycle-actions.sh). The Codex sessions plan reads what the
# actions left, so a move that finished just now is bound by this very launch.
if [ -f "${SCRIPT_DIR:-}/recycle-actions.sh" ]; then
  . "${SCRIPT_DIR}/recycle-actions.sh"
  recycle_actions_run stopped "${STATE_DIR}"
fi
# W1-T14397: the one caller that deletes Codex thread rows, and only here, after `docker rm`. It acts
# only when no container mounts the Codex home and no database is held; it never fails the recycle.
if [ "${#CODEX_MOUNT_ARGS[@]}" -gt 0 ] && [ -f "${SCRIPT_DIR:-}/codex-history-bound.sh" ]; then
  . "${SCRIPT_DIR}/codex-history-bound.sh"
  codex_history_bound "${CODEX_DIR}" "${STATE_DIR}" || true
fi
CODEX_SESSIONS_ARGS=()
if [ "${#CODEX_MOUNT_ARGS[@]}" -gt 0 ] && [ -f "${SCRIPT_DIR:-}/codex-sessions-mount.sh" ]; then
  . "${SCRIPT_DIR}/codex-sessions-mount.sh"
  if codex_sessions_plan "${STATE_DIR}"; then
    RUNTIME_CONTRACT_EXPECT_ARGS+=(--expect "${CODEX_SESSIONS_SRC}" "${CODEX_SESSIONS_DEST}" rw)
  fi
  echo "recycle-container: codex sessions ${CODEX_SESSIONS_NOTE}"
fi

echo "recycle-container: docker run -d --name ${CONTAINER_NAME} ${REF}"
# Bash 3.2 treats an empty array as unset under `set -u`, even when it was initialized with `=()`.
# Build one non-empty argv instead: the mandatory daemon/runtime arguments keep its expansion safe,
# while optional mounts are appended only when their host directories actually exist.
SCRATCH_ARGS=() # deploy/scratch-mounts.sh: rebuildable I/O on the local NVMe; dark until switched on
LAUNCH_CHECKOUT="${STATE_DIR}/remudero" # W1-T9617: the checkout this launch binds, for its placement row
if [ -f "${SCRIPT_DIR:-}/scratch-mounts.sh" ]; then
  . "${SCRIPT_DIR}/scratch-mounts.sh"
  if scratch_plan "${STATE_DIR}" "${CONTAINER_NAME}" && scratch_prepare; then
    scratch_fresh_tmp
    [ -z "${SCRATCH_CODE_DIR:-}" ] || LAUNCH_CHECKOUT="${SCRATCH_CODE_DIR}"
    while IFS='	' read -r scratch_src scratch_dest; do
      RUNTIME_CONTRACT_EXPECT_ARGS+=(--expect "${scratch_src}" "${scratch_dest}" rw)
    done <<EOF
${SCRATCH_BINDS}
EOF
  fi
  echo "recycle-container: scratch mounts ${SCRATCH_NOTE}"
fi
LAUNCH_CHECKOUT_COLD=false
[ -e "${LAUNCH_CHECKOUT}/.git" ] || LAUNCH_CHECKOUT_COLD=true
DOCKER_RUN_ARGS=(
  -d --name "${CONTAINER_NAME}"
  --restart=on-failure:5
  "${RESOURCE_POLICY_BUILD_ARGS[@]+"${RESOURCE_POLICY_BUILD_ARGS[@]}"}"
  --cap-drop ALL
  --security-opt seccomp=unconfined
  --security-opt apparmor=unconfined
  --security-opt systempaths=unconfined
  --user 1000:1000
  "${RUN_ENV_ARGS[@]}"
  "${SELECTED_REGISTRY_LAUNCH_ARGS[@]+"${SELECTED_REGISTRY_LAUNCH_ARGS[@]}"}"
  -v "${STATE_DIR}:${STATE_MOUNT_DEST}"
  -v "${CRED_DIR}:${CRED_MOUNT_DEST}"
)
if [ "${#CLAUDE_ACCOUNT_MOUNT_ARGS[@]}" -gt 0 ]; then
  DOCKER_RUN_ARGS+=("${CLAUDE_ACCOUNT_MOUNT_ARGS[@]}")
fi
if [ "${#CODEX_MOUNT_ARGS[@]}" -gt 0 ]; then
  DOCKER_RUN_ARGS+=("${CODEX_MOUNT_ARGS[@]}")
fi
if [ "${#CODEX_SESSIONS_ARGS[@]}" -gt 0 ]; then
  DOCKER_RUN_ARGS+=("${CODEX_SESSIONS_ARGS[@]}")
fi
if [ "${#CONTAINER_CONFIG_MOUNT_ARGS[@]}" -gt 0 ]; then
  DOCKER_RUN_ARGS+=("${CONTAINER_CONFIG_MOUNT_ARGS[@]}")
fi
if [ "${#SCRATCH_ARGS[@]}" -gt 0 ]; then
  DOCKER_RUN_ARGS+=("${SCRATCH_ARGS[@]}")
fi
if [ "${#APP_PRIVATE_KEY_ARGS[@]}" -gt 0 ]; then
  DOCKER_RUN_ARGS+=("${APP_PRIVATE_KEY_ARGS[@]}")
fi
# W1-T9500 — THE CREATOR NAMES THE INSTANCE. Inside the container the state root is
# /home/node/Remudero, which matches no registry state_dir (those are host paths), so the daemon
# could not tell which instance it was and the SRE lane never started on core. A recycle run with
# --instance holds the name; the legacy no-instance path names the one row matching container and state dir.
if [ -f "${SCRIPT_DIR:-}/launch-instance-name.sh" ]; then
  . "${SCRIPT_DIR}/launch-instance-name.sh"
fi
if [ -n "${INSTANCE_NAME}" ] && [ "${SELECTED_REGISTRY_ACTIVE}" != 1 ]; then
  DOCKER_RUN_ARGS+=(-e "RMD_INSTANCE_NAME=${INSTANCE_NAME}")
elif [ "${SELECTED_REGISTRY_ACTIVE}" != 1 ] && declare -F rmd_launch_instance_name >/dev/null 2>&1; then
  # Only the env var: INSTANCE_NAME stays empty, so no --instance branch decision changes.
  LAUNCH_INSTANCE_NAME="$(rmd_launch_instance_name --registry "${RMD_INSTANCE_REGISTRY-$DEFAULT_INSTANCE_REGISTRY}" --container "${CONTAINER_NAME}" --state-dir "${STATE_DIR}")"
  if [ -n "${LAUNCH_INSTANCE_NAME}" ]; then
    echo "recycle-container: naming the container's instance '${LAUNCH_INSTANCE_NAME}' from the registry row for ${CONTAINER_NAME}"
    DOCKER_RUN_ARGS+=(-e "RMD_INSTANCE_NAME=${LAUNCH_INSTANCE_NAME}")
  fi
fi
DOCKER_RUN_ARGS+=(-e "RMD_SERVE_API_URL=${SERVE_API_URL}")
LAUNCH_IMAGE="${REF}"
if [ "${SELECTED_REGISTRY_ACTIVE}" = 1 ] || [ -n "${LOCAL_IMAGE_ID}" ]; then LAUNCH_IMAGE="${PULLED_IMAGE_ID}"; fi
DOCKER_RUN_ARGS+=("${LAUNCH_IMAGE}" ./bin/rmd daemon --repo "${DAEMON_REPO}" --allow-self-target)
selected_registry_recheck
selected_registry_mounts "${DOCKER_RUN_ARGS[@]}"
{ ! declare -F registry_shadow_mount_args >/dev/null 2>&1 || registry_shadow_mount_args "${DOCKER_RUN_ARGS[@]}"; }
registry_shadow_observe recycle "$INSTANCE_NAME" "${github_repo:-}" host "$STATE_DIR|$CONTAINER_NAME"
docker run "${DOCKER_RUN_ARGS[@]}" >/dev/null
recycle_phase after_start
# W1-T16747: join Serve's network AFTER the start (a user-defined network beside the default bridge, so
# egress is unchanged and nothing is published). A host without that network keeps a working daemon: one
# named line, and the recycle goes on exactly as it would have.
if SERVE_NETWORK_ERROR="$(docker network connect "${SERVE_DOCKER_NETWORK}" "${CONTAINER_NAME}" 2>&1 >/dev/null)"; then
  echo "recycle-container: ${CONTAINER_NAME} joined Serve's network ${SERVE_DOCKER_NETWORK}; it reaches Serve at ${SERVE_API_URL}"
else
  echo "recycle-container: NOTE — ${CONTAINER_NAME} did not join Serve's network ${SERVE_DOCKER_NETWORK} ($(printf '%s' "${SERVE_NETWORK_ERROR:-no reason given}" | tr '\n' ' ')); the recycle continues" >&2
fi

# ── 7. PROVE IT — THE STARTED CONTAINER'S IMAGE MUST BE THE DIGEST JUST PULLED ──────────────────
# `docker inspect --format '{{.Image}}'` against the id captured in section 4 is the only proof this
# recycle actually took: a container that STARTED is not evidence it started on the image this run
# just obtained. This is deploy/verify-image.sh's own rule applied to the running container rather
# than a probe container: never report a verdict on an image you have not confirmed you just got.
STARTED_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
if [ -z "${STARTED_IMAGE_ID}" ] || [ "${STARTED_IMAGE_ID}" != "${PULLED_IMAGE_ID}" ]; then
  recycle_reason "recycle-container: FAILED RECYCLE — ${CONTAINER_NAME} is running image ${STARTED_IMAGE_ID:-<none>}," >&2
  echo "  which does NOT match the digest this run pulled (${PULLED_IMAGE_ID})." >&2
  echo "  A container came up, but not on the image this run obtained — investigate before trusting it." >&2
  exit 1
fi
# W1-T9617: where this generation's checkout landed, and what the one it replaced read per disk —
# recorded whenever the scratch plan is in use, so rows exist on both sides of the checkouts switch.
if [ "${#SCRATCH_ARGS[@]}" -gt 0 ] && command -v scratch_placement_row >/dev/null 2>&1; then
  scratch_placement_row "${LEDGER_FILE}" "${CONTAINER_NAME}" "${LAUNCH_CHECKOUT}" "${LAUNCH_CHECKOUT_COLD}" "${RECYCLE_OUTGOING_READS}"
fi
# The memory.high annotation is the one policy argument Docker accepts without proving it reached
# the cgroup — read the kernel's own value back and name a miss in the log (never fatal).
if [ -n "${RESOURCE_POLICY_HIGH_MIB}" ] && command -v resource_policy_probe_memory_high >/dev/null 2>&1; then
  resource_policy_probe_memory_high "${CONTAINER_NAME}" "${RESOURCE_POLICY_HIGH_MIB}" || true
fi

# ── 7.5. PROVE THE PROVIDER RUNTIME MOUNTS SELECTED BEFORE LAUNCH ──
# Image identity is not runtime eligibility. Compare the running container with the exact state,
# Claude and optional provider mounts selected above. The verifier prints no host source and reads
# no credential or config content. A failure happens AFTER docker run by construction, so keep the
# replacement alive for diagnosis; stopping or retrying here would destroy the evidence.
if RUNTIME_CONTRACT_VERDICT="$("${RUNTIME_CONTRACT_FILE}" --container "${CONTAINER_NAME}" "${RUNTIME_CONTRACT_EXPECT_ARGS[@]}")"; then
  echo "recycle-container: runtime contract healthy — ${RUNTIME_CONTRACT_VERDICT}"
else
  RUNTIME_CONTRACT_STATUS=$?
  recycle_reason "recycle-container: FAILED RUNTIME CONTRACT — ${RUNTIME_CONTRACT_VERDICT}" >&2
  echo "  The new container remains running for investigation; no stop, remove, retry or rollback was attempted." >&2
  exit "${RUNTIME_CONTRACT_STATUS}"
fi

# ── 7.6. VERIFY THE COMMISSIONED AUTHOR IS THE ONE GIT WILL USE (W1-T6160) ───────────────────────
# Both required: the replacement's own env carries the pair (what later recycles capture), and
# `git var GIT_AUTHOR_IDENT` as the worker user in the target checkout resolves to it — a global match
# proves nothing under a local or GIT_AUTHOR_* mask. Bounded and polled; any miss is a FAILURE.
commission_fail() {
  recycle_reason "recycle-container: FAILED git author commissioning ($1) — $2" >&2
  echo "  The replacement ${CONTAINER_NAME} remains running for diagnosis; no rollback was attempted." >&2
  COMMISSION_PHASE="$1"
  COMMISSION_RECOVERY="$3"
  exit 1
}
COMMISSION_PROBE_OUT=""
commission_bounded() {
  # Run "$@" for at most $1 seconds; its stdout lands in COMMISSION_PROBE_OUT. 124 on timeout.
  local limit="$1" pid waited=0 rc=0
  shift
  COMMISSION_PROBE_OUT=""
  # Removed here, and by recycle_cleanup_tmp (trapped on EXIT) if this run dies mid-probe.
  COMMISSION_PROBE_FILE="$(mktemp "${RECYCLE_TMPDIR%/}/rmd-recycle-author-probe.XXXXXX" 2>/dev/null)" || return 125
  "$@" >"${COMMISSION_PROBE_FILE}" 2>/dev/null </dev/null &
  pid=$!
  while kill -0 "${pid}" 2>/dev/null; do
    if [ "${waited}" -ge "${limit}" ]; then
      kill "${pid}" 2>/dev/null || true
      wait "${pid}" 2>/dev/null || true
      rm -f "${COMMISSION_PROBE_FILE}"
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "${pid}" || rc=$?
  COMMISSION_PROBE_OUT="$(cat "${COMMISSION_PROBE_FILE}" 2>/dev/null || true)"
  rm -f "${COMMISSION_PROBE_FILE}"
  return "${rc}"
}
if [ "${COMMISSION_GIT_AUTHOR}" = "1" ]; then
  COMMISSION_PHASE="verify-env"
  if ! REPLACEMENT_ENV_RAW="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null)"; then
    commission_fail verify-env "could not read the replacement's environment." \
      "run docker inspect ${CONTAINER_NAME} from this shell; once it works, re-run the same commissioning command"
  fi
  got_name="" got_email=""
  while IFS= read -r line || [ -n "${line}" ]; do
    case "${line}" in
      RMD_GIT_AUTHOR_NAME=*) got_name="${line#*=}" ;;
      RMD_GIT_AUTHOR_EMAIL=*) got_email="${line#*=}" ;;
    esac
  done <<EOF_REPLACEMENT_ENV
${REPLACEMENT_ENV_RAW}
EOF_REPLACEMENT_ENV
  if [ "${got_name}" != "${COMMISSION_AUTHOR_NAME}" ] || [ "${got_email}" != "${COMMISSION_AUTHOR_EMAIL}" ]; then
    commission_fail verify-env "the replacement's RMD_GIT_AUTHOR_NAME/RMD_GIT_AUTHOR_EMAIL do not carry the requested pair." \
      "re-run the same commissioning command with both RMD_GIT_AUTHOR_* exported in this shell"
  fi

  COMMISSION_PHASE="verify-identity"
  if [ -e "${STATE_DIR}/repos/${DAEMON_REPO}/.git" ]; then
    PROBE_DIR="${STATE_MOUNT_DEST}/repos/${DAEMON_REPO}"
  else
    PROBE_DIR="${STATE_MOUNT_DEST}/remudero"
  fi
  PROBE_TIMEOUT_S="${RMD_RECYCLE_AUTHOR_PROBE_TIMEOUT_S:-120}"
  PROBE_POLL_S="${RMD_RECYCLE_AUTHOR_PROBE_POLL_S:-2}"
  case "${PROBE_TIMEOUT_S}${PROBE_POLL_S}" in *[!0-9]*) PROBE_TIMEOUT_S=120; PROBE_POLL_S=2 ;; esac
  expected_ident="${COMMISSION_AUTHOR_NAME} <${COMMISSION_AUTHOR_EMAIL}>"
  probe_started="$(date +%s)"
  probe_last="never ran"
  identity_verified=0
  while :; do
    remaining=$((PROBE_TIMEOUT_S - ($(date +%s) - probe_started)))
    [ "${remaining}" -gt 0 ] || break
    if commission_bounded "${remaining}" docker exec --user 1000:1000 -w "${PROBE_DIR}" "${CONTAINER_NAME}" git var GIT_AUTHOR_IDENT; then
      observed_ident="${COMMISSION_PROBE_OUT% * *}"
      if [ "${observed_ident}" = "${expected_ident}" ]; then
        identity_verified=1
        break
      fi
      probe_last="mismatch"
    else
      probe_rc=$?
      if [ "${probe_rc}" -eq 124 ]; then probe_last="timed out"; else probe_last="failed (exit ${probe_rc})"; fi
    fi
    sleep "${PROBE_POLL_S}"
  done
  if [ "${identity_verified}" -ne 1 ]; then
    if [ "${probe_last}" != "mismatch" ]; then
      commission_fail verify-identity "the effective-author probe from ${PROBE_DIR} ${probe_last} within ${PROBE_TIMEOUT_S}s." \
        "read docker logs ${CONTAINER_NAME} (a boot that cannot write or read its identity stops with 'git identity: FAILED'), fix that cause, then re-run the same commissioning command"
    fi
    if commission_bounded 30 docker exec --user 1000:1000 -w "${PROBE_DIR}" "${CONTAINER_NAME}" git config --local --get-regexp '^user\.(name|email)$' \
      && [ -n "${COMMISSION_PROBE_OUT}" ]; then
      commission_fail verify-identity "a repository-local user.name/user.email in ${PROBE_DIR} masks the commissioned author." \
        "docker exec --user 1000:1000 ${CONTAINER_NAME} git -C ${PROBE_DIR} config --local --unset-all user.name; repeat for user.email; then re-run the same commissioning command"
    fi
    if commission_bounded 30 docker exec --user 1000:1000 "${CONTAINER_NAME}" sh -c 'for n in GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_CONFIG_GLOBAL; do eval "v=\${$n-}"; [ -z "$v" ] || echo "$n"; done' \
      && [ -n "${COMMISSION_PROBE_OUT}" ]; then
      commission_fail verify-identity "the container environment sets $(printf '%s' "${COMMISSION_PROBE_OUT}" | paste -sd, - | sed 's/,/, /g'), which masks the commissioned author." \
        "remove those variables from the image or launch environment, then re-run the same commissioning command"
    fi
    commission_fail verify-identity "git resolves a different author from ${PROBE_DIR} than the one commissioned." \
      "read docker logs ${CONTAINER_NAME} for the 'git identity:' line, correct the global config in the container's HOME, then re-run the same commissioning command"
  fi
  COMMISSION_PHASE="verified"
  echo "recycle-container: git author commissioning VERIFIED — ${CONTAINER_NAME}'s environment and the effective author from ${PROBE_DIR} match the requested pair (values not printed)"
  COMMISSION_RECOVERY=""
  commission_receipt verified
fi

recycle_reason "recycle-container: OK — ${CONTAINER_NAME} recycled onto ${PULLED_IMAGE_ID}"
# W1-T11454: written only here, after the replacement succeeded, and it names no path or value.
if [ "${SELECTED_REGISTRY_LEAVING}" = 1 ]; then
  printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.selection_left","lane":"deploy","container":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "${CONTAINER_NAME}" >> "${LEDGER_FILE}" 2>/dev/null || true
fi

# W1-T9071: the post-start actions run once the replacement has proved itself above.
if command -v recycle_actions_run >/dev/null 2>&1; then
  recycle_actions_run post-start "${STATE_DIR}"
fi

# ── 8. RECLAIM THE IMAGE THIS RECYCLE REPLACED (W1-T2585) ───────────────────────────────────────
# EVERY RECYCLE PULLED ~6GB AND REMOVED NOTHING. MEASURED 2026-09-01: docker images held 22.92G of
# a 29G disk at 100% full; a manual prune reclaimed 4.549GB. The failure did not surface as a disk
# alarm — the daemon exited 1, workers failed checkout, and deploy/verify-image.sh emitted three
# confident and WRONG product diagnoses (W1-T2571 owns that misreporting). Nothing in the fleet
# said "the disk is full".
#
# deploy/host-update.sh has reclaimed since 2026-08-08, and that is NOT this path: host-update is
# the operator's full update run, while the recycle is the ordinary action after any merge to a
# baked path. Its `--reclaim-only` mode exists so a reclaim can run on a schedule, but MEASURED
# 2026-09-04 that flag is named by no workflow and no npm script — only by a COMMENT in
# scripts/fleet-heartbeat.sh — so nothing reclaims between operator-initiated host-updates.
#
# ── WHY HERE, AND NOWHERE EARLIER IN THIS FILE ─────────────────────────────────────────────────
# The one hard constraint is NEVER REMOVE AN IMAGE THAT IS IN USE: taking the running container's
# image, or the digest this run just pulled, makes the host unrecoverable rather than merely full.
# This position makes that safe BY CONSTRUCTION rather than by care. Section 7 above has just
# proven the new container is running ON `PULLED_IMAGE_ID`, so that digest is referenced and cannot
# be pruned; the image this recycle replaced is, by the same fact, referenced by nothing. Anywhere
# earlier — in particular the window between `docker rm` and `docker run` — NO container references
# the new image either, and a prune there would delete the image the recycle is about to start.
#
# ── THE GUARD IS EXPLICIT, NOT `prune`'s DEFAULTS ──────────────────────────────────────────────
# The rationale requires proving the protection rather than trusting `docker image prune -a`'s own
# "unreferenced" rule. So the protected set is computed first, from the containers themselves, and
# re-inspected afterwards: if any protected id is gone after the prune, that is reported as a
# FAILED reclaim. A prune whose defaults ever changed would be caught by that check rather than by
# an unrecoverable host.
#
# ── AND A ZERO IS STATED, NEVER IMPLIED ────────────────────────────────────────────────────────
# A prune that matches nothing exits 0 and prints "Total reclaimed space: 0B", which reads exactly
# like one that worked. The reclaimed figure is echoed on its own line either way, and the zero
# case says so in words.
#
# Volumes are never pruned — same rule host-update.sh states, and there is no flag here to enable
# it. `docker container prune` is NOT run either: it removes STOPPED containers, and an ad-hoc
# worker that has exited is indistinguishable from junk from here (the W1-T2725 reasoning).
#
# ── EXCEPT THIS RECYCLE'S OWN LEFTOVER SMOKE (W1-T5706) ────────────────────────────────────────
# READ 2026-10-04: two Created `*-worker-smoke` containers held 4.0 GB images each, and the reclaim
# read 0B every time. Section 5.5's smoke runs with `--rm` and is removed only on its failure path,
# so one left in Created state outlives the run and pins its image through the protected set. That
# ONE name is ours by construction, so a non-running container named EXACTLY `${SMOKE_NAME}` is
# removed before the protected set is read. `--filter name=` is a substring match, hence the exact
# re-check; `rm` has no `-f`, so docker itself refuses a running one. No other name is ever removed.
# And when the prune still frees nothing, every image held ONLY by stopped containers is named with
# its unique bytes and its pinning containers — for the operator to judge, never removed from here.
if [ "${RMD_RECYCLE_SKIP_RECLAIM:-0}" = "1" ]; then
  echo "recycle-container: reclaim SKIPPED (RMD_RECYCLE_SKIP_RECLAIM=1)"
else
  cleanup_leftover_smoke "before the reclaim"

  # Every image id any container — running or stopped — is built on, plus the digest just pulled.
  PROTECTED_IMAGE_IDS="$(docker ps -aq 2>/dev/null | xargs -r docker inspect --format '{{.Image}}' 2>/dev/null || true)"
  PROTECTED_IMAGE_IDS="$(printf '%s\n%s\n' "${PROTECTED_IMAGE_IDS}" "${PULLED_IMAGE_ID}" | sed '/^$/d' | sort -u)"
  echo "recycle-container: reclaiming unreferenced images ($(printf '%s\n' "${PROTECTED_IMAGE_IDS}" | sed '/^$/d' | wc -l | tr -d ' ') protected)"

  # `|| true`: a prune failure is NON-FATAL, exactly as in host-update.sh. The recycle has already
  # succeeded by this point, and failing it now over a housekeeping step would report a good
  # recycle as a bad one. The error text still prints.
  RECLAIM_OUTPUT="$(docker image prune -af 2>&1 || true)"
  RECLAIMED="$(printf '%s\n' "${RECLAIM_OUTPUT}" | sed -n 's/^Total reclaimed space: //p' | tail -1)"

  # THE FALSIFIER THE RATIONALE ASKS FOR: every protected id must still resolve. This is the check
  # that would catch a prune which reached further than its documented scope.
  RECLAIM_TOOK_A_PROTECTED_IMAGE=""
  while IFS= read -r protected_id; do
    [ -n "${protected_id}" ] || continue
    if ! docker image inspect "${protected_id}" >/dev/null 2>&1; then
      RECLAIM_TOOK_A_PROTECTED_IMAGE="${protected_id}"
      break
    fi
  done <<EOF_PROTECTED
${PROTECTED_IMAGE_IDS}
EOF_PROTECTED

  if [ -n "${RECLAIM_TOOK_A_PROTECTED_IMAGE}" ]; then
    recycle_reason "recycle-container: FAILED RECLAIM — the prune removed ${RECLAIM_TOOK_A_PROTECTED_IMAGE}," >&2
    echo "  which a container references (or is the digest this run just pulled). The recycle itself" >&2
    echo "  SUCCEEDED and ${CONTAINER_NAME} is running; do not re-run the reclaim until this is understood." >&2
    exit 1
  fi

  if [ -z "${RECLAIMED}" ] || [ "${RECLAIMED}" = "0B" ]; then
    echo "recycle-container: reclaimed 0B — nothing was unreferenced. Not an error, and not a success either."
    # One `<image> <name> <running>` row per container; an image is a STOPPED PIN when no row on
    # it is running. Rows of any other shape are ignored rather than guessed at.
    PIN_ROWS="$(docker ps -aq 2>/dev/null | xargs -r docker inspect --format '{{.Image}} {{.Name}} {{.State.Running}}' 2>/dev/null || true)"
    STOPPED_PINS="$(printf '%s\n' "${PIN_ROWS}" | awk '
      $3 == "true" { running[$1] = 1; next }
      $3 == "false" { n = $2; sub(/^\//, "", n); pins[$1] = (($1 in pins) ? pins[$1] "," : "") n }
      END { for (img in pins) if (!(img in running)) print img, pins[img] }' | sort)"
    if [ -z "${STOPPED_PINS}" ]; then
      echo "recycle-container: no image is held only by stopped containers"
    else
      DF_VERBOSE="$(docker system df -v 2>/dev/null || true)"
      echo "recycle-container: images held ONLY by stopped containers (listed, never removed from here):"
      while read -r pin_image pin_names; do
        [ -n "${pin_image}" ] || continue
        pin_short="${pin_image#sha256:}"
        pin_short="${pin_short:0:12}"
        pin_unique="$(printf '%s\n' "${DF_VERBOSE}" | awk -v id="${pin_short}" '
          /space usage:/ { images = ($0 ~ /^Images/); next }
          images && $3 == id { print $(NF-1); exit }')"
        echo "recycle-container:   PINNED ${pin_image} unique=${pin_unique:-unknown} by ${pin_names}"
      done <<EOF_PINS
${STOPPED_PINS}
EOF_PINS
    fi
  else
    echo "recycle-container: reclaimed ${RECLAIMED}"
  fi
fi

echo "  Next: ./deploy/verify-image.sh --expect ${PULLED_IMAGE_ID}   # the full toolchain probe"
