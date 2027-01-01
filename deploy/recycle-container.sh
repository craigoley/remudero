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
      const smoke=/^\s*(?:smoke-output\| )?WORKER-SMOKE (PASS|FAIL) ([A-Z][A-Z0-9_]{1,39})(?=[: ]|$)/.exec(text);
      if(remedy && caller==="recycle-container"){
        if(count++<64) process.stdout.write("Remedy: RMD_SELECTED_INSTANCE_REGISTRY=<host registry path> deploy/recycle-container.sh --instance "+remedy[1]+", or add --leave-selected-registry with no selection to leave it.\n");
      }
      else if(reason && reasons.has(reason)) emit("REFUSING -- selected registry unavailable ("+reason+").");
      else if(smoke) emit("worker smoke verdict: "+smoke[1]+" "+smoke[2]);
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
# The refusals are the deliverable. Each closes an outage caused by doing these steps by hand:
#   1. No credential at all -> refuse before touching anything. GH_TOKEN exists only in the running
#      container's environment and is never written to disk (see deploy/entrypoint.sh), so only an
#      operator could restore it. App auth also satisfies this check: its two ids are carried across
#      and its private key is a file on this host, so both outlive the container.
#   2. Workers still running past a bounded wait -> refuse, and remove the pause on the way out. A
#      refusal that leaves the fleet paused is a second outage. Killing the workers would lose their
#      work and strand their `state/inflight/*.lock` files.
#   3. `docker pull` non-zero -> refuse, and never fall through to a start. On 2026-08-18 a pull failed
#      with "authentication required" and the recycle silently relaunched the cached image.
#   4. The started container's image id does not match the digest just pulled -> report a failed recycle.
#      A container that started is not proof that it started on this image.
#
# The order is load-bearing. The token is captured before `docker rm`, because it cannot be recovered
# after. The pause goes on before the wait, or the wait watches a fleet still admitting work. The pause
# comes off before the start: it is a file on the shared bind mount, so the new container would obey it.
#
# Never run this from inside the image. `deploy/Dockerfile` copies the whole repo into `/app`, so this
# file is there incidentally, but a recycle cannot outlive the `docker rm` of its own container. Section 1
# refuses that case.
#
# `drain.lock` is printed, never judged or deleted (section 2). TRAP: left behind by a removed container,
# it made every boot of the replacement exit 1 until docker's restart budget read `count=5 exited`.
# Only `isHolderStale`'s container branch (src/lib/fs-race-safe.ts, W1-T978) can judge that lock, and it
# answers only inside a container, so a host script leaves it to a human or to the daemon's next boot.
#
# `state/inflight/*.lock` is different (W1-T2556), because this recycle is what produces the next boot.
# The wait in section 5 moves such a lock aside, never deletes it, when docker states that the container
# named by its `host` is absent or not running. W1-T6597 adds one case under a STALLED verdict: a lock held
# by the drain.lock holder pid itself, proven frozen by the ledger. The later cases are stated beside their
# code. Every other lock is only read and reported.
#
# This is plain bash and docker, like deploy/verify-image.sh and deploy/host-update.sh. The host may have no
# node, no rmd and no checkout. An `rmd` verb cannot fill this role: every verb runs `checkCliFreshness`
# (src/lib/self-sync.ts), which fast-forwards the very checkout that the daemon bind-mounts.
#
# Out of scope: a full disk clean-up (deploy/host-update.sh) and the full toolchain probe
# (deploy/verify-image.sh, to run after a successful recycle).
#
# USAGE
#   ./deploy/recycle-container.sh                  # recycle onto :latest
#   ./deploy/recycle-container.sh --tag <sha>       # a specific tag instead of :latest
#   ./deploy/recycle-container.sh --instance site   # derive target container/state/repo from a registry
#   REGISTRY=... IMAGE=... ./deploy/recycle-container.sh     # retarget without editing this file
#   RMD_STATE_DIR=/path ./deploy/recycle-container.sh        # if the bind mount is not ~/rmd-state
#   RMD_RECYCLE_WAIT_S=300 ./deploy/recycle-container.sh      # set the bounded wait for workers
#   ./deploy/recycle-container.sh --first-boot                # RMD_STATE_DIR is a genuinely fresh
#                                                               # host with no checkout yet (W1-T2555)
#   RMD_GIT_AUTHOR_NAME=... RMD_GIT_AUTHOR_EMAIL=... ./deploy/recycle-container.sh --instance site \
#     --commission-git-author   # W1-T6160: replace that target's Git author explicitly, then verify it
#
#   Over SSH, run it detached (W1-T5281): the wait can outlast the session, and a dropped session HUPs the
#   script mid-recycle:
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
# The macOS worker host's bash is 3.2, which has no `readarray`, `mapfile` or `declare -A`. This file's
# `#!/usr/bin/env bash` resolves to that same bash, so a shebang change is not a fix.
#   - Line arrays are filled by `while IFS= read -r line || [ -n "${line}" ]` loops. The `||` arm keeps a
#     final line that has no trailing newline, as `readarray -t` would.
#   - The CAPTURED and CAPTURED_SOURCE maps are per-key indirect variables, set through `CAPTURED_set` and
#     read through `CAPTURED_get`. An empty value stays empty, and a repeated key overwrites.

# ── THE DECLARED RUNTIME VARIABLE NAMES — ONE LIST, READ HERE AND BY host-update.sh (W1-T1069) ──
# `deploy/runtime-env-vars.sh` is the one source for the variable names the daemon container carries.
# TRAP: this script and host-update.sh's `--print-daemon-run` once named them by hand and drifted, and a
# recycle would have dropped four of the six. The inline array below is used only when this script is
# copied away from its sibling, as test fixtures do. FALSIFIER: test/recycle-container.test.ts asserts
# that both fallbacks and the real array agree.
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
RECYCLE_BUILDS_KEPT_S=0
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
  printf '{"ts":"%s","run_id":"RECYCLE-%s","task_id":"RECYCLE","step":"recycle.ended","lane":"deploy","outcome":"%s","rc":%s,"reason":%s,"wait_s":%s,"wait_source":%s,"waited_s":%s,"builds_kept_s":%s,"phase":%s,"smoke_at":%s,"smoke_s":%s%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$$" "$RECYCLE_OUTCOME" "$status" \
    "$(recycle_json_string "$reason")" "$wait_s" "$(recycle_json_string "$wait_source")" "$RECYCLE_WAITED_S" "$RECYCLE_BUILDS_KEPT_S" \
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
# W1-T19161: adds container id $1 to this instance's list of removed containers. The daemon reads the list
# (REMOVED_CONTAINERS_FILE in src/lib/object-reaper.ts) and stops counting that container's start receipt. Call it only
# after `docker rm` succeeded. An id that could not be read is not recorded, and a failed write never stops the recycle.
record_removed_container() {
  local list="${STATE_DIR}/state/removed-containers"
  [[ "$1" =~ ^[0-9a-f]{64}$ ]] || return 0
  # A receipt counts for two days, so the newest 200 ids are far more than any that still matter.
  { [ ! -d "$list" ] && { tail -n 199 "$list" 2>/dev/null || true; printf '%s\n' "$1"; } > "${list}.$$" && mv -f "${list}.$$" "$list"; } 2>/dev/null ||
    { rm -f "${list}.$$" 2>/dev/null || true; echo "recycle-container: could not record the removed container in ${list}"; }
}
# Ends the phase in progress with its row ($2: more JSON fields for that row) and starts phase $1.
recycle_phase() {
  [ "$RECYCLE_PHASE" = preflight ] || record_recycle_phase "$RECYCLE_PHASE" "$((SECONDS - RECYCLE_PHASE_AT_S))" "${2:-}"
  RECYCLE_PHASE="$1"
  RECYCLE_PHASE_AT_S="$SECONDS"
}

# ── W1-T6160: EXPLICIT GIT AUTHOR COMMISSIONING — ONE NAMED TARGET, VERIFIED, WITH A RECEIPT ──────
# An ordinary recycle keeps a non-empty outgoing RMD_GIT_AUTHOR_* over a shell export (W1-T3454). Only
# this explicit mode may replace it, with a pair from this shell's environment, never argv. Every exit
# prints one receipt (target, operation, outcome, phase) and never an author value.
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

# W1-T3596: the declared instance names, for the no-instance refusal below. It uses the same grammar as
# `read_instance_registry` above, a 2-space-indented key, so the two agree on what an instance is.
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
  max_old_space_mb=""; malloc_arena_max=""; gh_app_id=""; gh_app_installation_id=""; gh_app_private_key_path=""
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
      malloc_arena_max) malloc_arena_max="$value" ;;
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
  case "$malloc_arena_max" in
    "") : ;;
    *[!0-9]*|0*) recycle_reason "recycle-container: REFUSING -- instance '${INSTANCE_NAME}' has a malformed malloc_arena_max '${malloc_arena_max}'." >&2; exit 2 ;;
  esac
  case "$container_name" in *[!a-zA-Z0-9_.-]*|"") recycle_reason "recycle-container: REFUSING -- malformed container_name '${container_name}'." >&2; exit 2 ;; esac
  case "$image_ref" in */*:*) : ;; *) recycle_reason "recycle-container: REFUSING -- image must be a registry/name:tag reference for instance '${INSTANCE_NAME}'." >&2; exit 2 ;; esac
  case "$state_dir" in /*) : ;; *) recycle_reason "recycle-container: REFUSING -- state_dir must be absolute for instance '${INSTANCE_NAME}'." >&2; exit 2 ;; esac
  case "$claude_dir" in /*) : ;; *) recycle_reason "recycle-container: REFUSING -- claude_dir must be absolute for instance '${INSTANCE_NAME}'." >&2; exit 2 ;; esac
  # W1-T16420: the claude mount is unconditional, so an absent claude_dir would be created by Docker as root. Refuse
  # here, ahead of every pull, pause, drain, stop and rm, so a refused recycle leaves the running daemon untouched.
  [ -d "$claude_dir" ] || { recycle_reason "recycle-container: REFUSING -- claude_dir ${claude_dir} for instance '${INSTANCE_NAME}' is not an existing directory; run install-host-units.sh --install --instance ${INSTANCE_NAME} to create it. Nothing was stopped, paused or removed." >&2; exit 2; }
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
  # W1-T3596: with a registry present, an unscoped recycle is refused. The bare defaults resolve to
  # `remudero-daemon` and `${HOME}/rmd-state`, so an operator who meant the site or console daemon would
  # recycle core, and against a state directory that is not even core's.
  # An absent or empty registry keeps the legacy default. An explicit RMD_STATE_DIR also passes, because
  # it already names a target (test/a-lock-whose-container-is-gone-is-reclaimed-not-waited-on.test.ts).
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
# W1-T2555: how STATE_DIR was resolved. Every refusal that mentions STATE_DIR also says whether it came
# from an explicit RMD_STATE_DIR or from the bare default.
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
# Provider policy and container-valid executable paths belong to the container, not to the host CLI's
# own ~/.config/remudero/config.json. The mount is conditional: docker would create a missing source as
# an empty root-owned directory, and half-commission a Claude-only host as a dual-provider one.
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

# Resolve the provider-runtime verifier before any lifecycle action. The PWD fallback is load-bearing for
# a copied script, which the mutation fixtures use; an ordinary checkout resolves the sibling first.
RUNTIME_CONTRACT_FILE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)/container-runtime-contract.sh" || true
if [ ! -x "${RUNTIME_CONTRACT_FILE:-}" ] && [ -x "${PWD}/deploy/container-runtime-contract.sh" ]; then
  RUNTIME_CONTRACT_FILE="${PWD}/deploy/container-runtime-contract.sh"
fi
if [ ! -x "${RUNTIME_CONTRACT_FILE:-}" ]; then
  recycle_reason "recycle-container: REFUSING — provider-runtime verifier is missing or not executable." >&2
  echo "  Expected deploy/container-runtime-contract.sh beside this script or under the current checkout." >&2
  exit 1
fi

# The expectations come from the same pre-launch decisions that populate docker run. State and Claude are
# unconditional; Codex and provider config are included only when their mount was selected above.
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
# W1-T4197: the recycle only removes a PAUSE it wrote itself. RECYCLE_PAUSE_BODY is the exact text this run
# wrote, and is empty until it writes one. An operator hold never matches that text and is left alone.
RECYCLE_PAUSE_REASON="container recycle (deploy/recycle-container.sh)"
RECYCLE_PAUSE_BODY=""

# A build that steps aside while this run still waits for a fix round or a live review only leaves its lane empty. So
# until then this file beside the PAUSE lets builds keep working (recycleStepAsideDetail in src/lib/recycle-yield.ts).
# It names this run's PAUSE by requestedAt and pid, and ends by itself at the epoch second `until`, so a killed recycle
# holds no build back. It is taken away once, for good: builds that were called in are not sent back to work.
BUILDS_STAY_FILE="${STATE_DIR}/state/recycle-builds-stay.json"
RECYCLE_PAUSE_REQUESTED_AT=""
BUILDS_STAY_SINCE_S=""
BUILDS_STAY_RENEWED_S=0
BUILDS_STAY_UNTIL_S=0
# Writes the file, to end in $1 seconds or when it did before, whichever is later. A failed write never stops the recycle.
let_builds_stay() {
  local now
  now="$(date -u +%s)"
  BUILDS_STAY_SINCE_S="${BUILDS_STAY_SINCE_S:-${now}}"
  BUILDS_STAY_RENEWED_S="${now}"
  [ "$((now + $1))" -le "${BUILDS_STAY_UNTIL_S}" ] || BUILDS_STAY_UNTIL_S=$((now + $1))
  { printf '{"requestedAt":"%s","pid":%s,"until":%s}\n' "${RECYCLE_PAUSE_REQUESTED_AT}" "$$" "${BUILDS_STAY_UNTIL_S}" > "${BUILDS_STAY_FILE}.$$" &&
    mv -f "${BUILDS_STAY_FILE}.$$" "${BUILDS_STAY_FILE}"; } 2>/dev/null || rm -f "${BUILDS_STAY_FILE}.$$" 2>/dev/null || true
}
# The next poll may be slower than the last one, so the file outlives two turns as long as the last, plus their sleeps.
renew_builds_stay() {
  local poll_s="${POLL_INTERVAL_S%%[!0-9]*}"
  let_builds_stay $((2 * ($(date -u +%s) - BUILDS_STAY_RENEWED_S + 10#${poll_s:-0})))
}
call_builds_in() {
  [ -n "${BUILDS_STAY_SINCE_S}" ] || return 0
  RECYCLE_BUILDS_KEPT_S=$(($(date -u +%s) - BUILDS_STAY_SINCE_S))
  BUILDS_STAY_SINCE_S=""
  rm -f "${BUILDS_STAY_FILE}" "${BUILDS_STAY_FILE}.$$" 2>/dev/null || true
}

# How long to wait for in-flight workers before refusing, and how often to re-check while waiting. The
# wait is bounded, so that it can refuse rather than hang a recycle with no visible cause.
#
# W1-T8138: the deploy supervisor (deriveDrainWait in src/lib/deployer.ts) computes the wait from the lanes
# in flight, passes it as RMD_RECYCLE_WAIT_S and ledgers `deploy.recycle_wait_derived`. The 3000s below is
# the no-history fallback for a hand run, or for a supervisor with no run history. Every message that prints
# the wait says which of the two it is.
#
# W1-T2598: the fallback is derived from the same population as `HUNG_WORKER_AGE_S` below. Over
# 115 `implement.done` rows carrying `worker_duration_ms`, a legitimate implement runs
# 19.3 min median (1158s), 36.0 p90 (2160s), 46.7 p95 (2802s) and 98.5 max (5910s). 3000s clears p95 and stays
# well under HUNG_WORKER_AGE_S (7200s). TRAP: the earlier 120 sat under even the fastest quartile, so the
# recycle refused by construction while nothing had hung.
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

# The distribution above, in the words a timeout refusal prints, so an operator sees the population that
# the bound was sized against.
RECYCLE_WAIT_DISTRIBUTION_NOTE="115 implement.done rows carrying worker_duration_ms: 19.3 min median (1158s), 36.0 p90 (2160s), 46.7 p95 (2802s), 98.5 max (5910s)"

# The age above which a lane-less worker is treated as hung rather than busy (W1-T1046).
#
# It is derived from the same 115 `implement.done` rows: 7200s is 22% clear of the longest run observed, so
# none of them would have tripped it. The hang this closes ran 149 minutes. A number that kills a legitimate
# worker is a worse bug than the deadlock it fixes, so raise this rather than lower it, and re-derive it from
# `implement.done` first.
HUNG_WORKER_AGE_S="${RMD_RECYCLE_HUNG_AGE_S:-7200}"

# W1-T6597: THE VERDICT THAT TRIGGERED THIS RECYCLE, as the launcher's progress watchdog forwards it
# ("STALLED progressAgeMs=<n>"). Empty for a deploy or a manual run, which behave exactly as before.
# The stall bound mirrors STALL_RECYCLE_AFTER_MS (src/lib/progress-watchdog.ts, 30 min): a daemon pid
# with no ledger row of any step inside it is frozen. See reclaim_frozen_daemon_holdings below.
RECYCLE_VERDICT="${RMD_RECYCLE_VERDICT:-}"
RECYCLE_VERDICT_STATE="${RECYCLE_VERDICT%% *}"
STALL_BOUND_S="${RMD_RECYCLE_STALL_BOUND_S:-1800}"
STALL_LEDGER_TAIL_LINES="${RMD_RECYCLE_STALL_LEDGER_LINES:-200000}"

# Where this recycle records what it did: one appended line in the daemon's own append-only ledger. It is on
# the bind mount, so it survives the container. This script does not depend on the file existing.
LEDGER_FILE="${STATE_DIR}/state/ledger.ndjson"

# Docker control calls are outside the worker wait bound, and an unbounded one can leave the fleet paused
# forever. A slow host can raise this limit. On timeout the helper leaves PAUSE engaged, because no
# replacement has started yet.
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

# W1-T2555: the operator's own word that this is a fresh host, never inferred. The env var and --first-boot
# are the same opt-in. See section 1.5.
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
# A recycle executed inside the container it is about to remove cannot outlive `docker rm`. The marker path
# is overridable only because this script's own tests may run inside a container, where the real
# /.dockerenv would trip the guard.
DOCKERENV_PATH="${RMD_RECYCLE_DOCKERENV_PATH:-/.dockerenv}"
if [ -f "${DOCKERENV_PATH}" ]; then
  recycle_reason "recycle-container: REFUSING — this is running INSIDE a container." >&2
  echo "  This script recycles the container it runs from a HOST shell; running it from inside the" >&2
  echo "  image it is about to remove cannot outlive the 'docker rm' it would issue on itself." >&2
  exit 1
fi
# A test that overrides the marker inside a container must also resolve `docker` to a fixture stub. A missing
# stub once let a fixture reach the live Docker socket and replace the core daemon.
if [ -f /.dockerenv ] && [ "${DOCKERENV_PATH}" != "/.dockerenv" ]; then
  DOCKER_BIN="$(command -v docker 2>/dev/null || true)"
  case "${DOCKER_BIN}" in
    /tmp/*|/private/tmp/*|/mnt/rmd/tmp/*) : ;;
    *) recycle_reason "recycle-container: REFUSING — an in-container marker override requires a temporary Docker fixture stub." >&2; exit 1 ;;
  esac
fi

# ── 1.5. STATE_DIR MUST ALREADY BE A CHECKOUT — OR THE OPERATOR MUST SAY THIS IS A FIRST BOOT ───
# W1-T2555 (2026-09-01): TRAP: over a STATE_DIR that does not exist, `find` returns nothing, so the lock
# report reads like an idle fleet. `docker run -v` would then create the empty directory and boot a daemon
# with no repo, no plan and no ledger.
#
# The predicate is "is this a checkout". A genuine state directory has both of these markers:
#   - STATE_DIR/state/          — holds every lock, pause file and ledger line this script uses.
#   - STATE_DIR/remudero/.git   — the checkout deploy/entrypoint.sh clones into ($CONFIG_ROOT/remudero, where
#                                  CONFIG_ROOT is this same STATE_DIR mounted at ${STATE_MOUNT_DEST}).
#
# A genuinely fresh host has neither, because entrypoint.sh's clone creates the checkout. FIRST_BOOT
# (RMD_RECYCLE_FIRST_BOOT=1 or --first-boot) is the only thing that turns the refusal off. It is never
# inferred from an empty or absent directory.
#
# W1-T9617: a recorded scratch checkout is a re-clone, not an empty state dir. With the hot checkouts on
# scratch (deploy/scratch-mounts.sh) this launch binds DAEMON_CHECKOUT, and a deallocate empties it. So the
# repo marker also holds when DAEMON_CHECKOUT has a .git, or is a scratch dir an earlier launch recorded in
# <state-dir>/.scratch-mounts. The state/ marker is still required.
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
# A wrong target (missing, repeated, ambiguous in the registry, or disagreeing with the live container's
# mounts) or an unsound author pair is refused here. The refusal names which input failed, never its value.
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
# The container started below runs `checkout_target` in deploy/entrypoint.sh, which does
# `git checkout --detach origin/main` in this same bind-mounted checkout. Other processes write to that
# checkout, so it is routinely dirty. TRAP: when a dirty tracked path also differs on origin/main, git refuses
# ("Your local changes to the following files would be overwritten"), and by then the old container is gone and
# the new one crash-loops. So this refuses before the pull, and names the blocking paths and the reversible
# command that clears them.
#
# It is scoped, like `checkCliFreshness`/`treeFfSafe` (W1-T446; src/lib/self-sync.ts, src/lib/deployer.ts): a
# dirty path blocks only when it is also in `git diff --name-only HEAD..origin/main`, the set the checkout is
# about to write.
#
# It is read-only: one `fetch`, which moves only remote-tracking refs, and two `diff --name-only` calls.
#
# A failed fetch lets the recycle go on, as `checkCliFreshness` does. Refusing on input it cannot decide would
# turn a network hiccup into the outage this guard exists to prevent.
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
# This section only reads `state/drain.lock` and `state/inflight/*.lock`. A host-side process cannot decide
# whether a lock naming a now-gone container is stale (see the header on isHolderStale, W1-T978), so it shows
# the operator exactly what is recorded.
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
# `deploy/entrypoint.sh` reads GH_TOKEN from the environment and writes it nowhere on disk, so once its
# container is gone only an operator can supply it again. The same holds for every name in
# RMD_DAEMON_RUNTIME_ENV_VARS (deploy/runtime-env-vars.sh). This runs ahead of even the pull, because a pull
# can be repeated and a removed container's only copy of a variable cannot.
CONTAINER_EXISTS=0
# W1-T3595: per-key indirect variables stand in for `declare -A` (see BASH 3.2 PORTABILITY above). Every key
# is one of the fixed, validated names in RMD_DAEMON_RUNTIME_ENV_VARS, so the two are equivalent.
CAPTURED_set() { printf -v "CAPTURED__$1" '%s' "$2"; }
CAPTURED_get() { local ref="CAPTURED__$1"; printf '%s' "${!ref-}"; }
# W1-T2553: which source each captured value came from — "container", "shell" or "neither" — so the refusal
# below can name what it consulted.
CAPTURED_SOURCE_set() { printf -v "CAPTURED_SOURCE__$1" '%s' "$2"; }
CAPTURED_SOURCE_get() { local ref="CAPTURED_SOURCE__$1"; printf '%s' "${!ref-}"; }

# W1-T9500: three names are set by this script at every launch, so they are never captured and a container that
# carries one has not drifted: RMD_INSTANCE_NAME (from --instance), GLIBC_TUNABLES (from the resource policy's
# build args, operator ruling 2026-10-19) and RMD_SERVE_API_URL (W1-T16747, from SERVE_API_URL). None of them is
# in deploy/runtime-env-vars.sh, which lists pass-through and scratch-derived names.
# MALLOC_ARENA_MAX (W1-T9404) comes from the instance's registry row alone. It is never captured, so removing
# the row's key ends it at the next recycle.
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
  for candidate in "${RMD_DAEMON_RUNTIME_ENV_VARS[@]}" "${RMD_DERIVED_RUNTIME_ENV_VARS[@]-}" RMD_INSTANCE_NAME GLIBC_TUNABLES MALLOC_ARENA_MAX RMD_SERVE_API_URL; do
    [ "${candidate}" = "${needle}" ] && return 0
  done
  return 1
}

if docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1; then
  CONTAINER_EXISTS=1

  # The container's full runtime env, one NAME=VALUE per line. The `{{println}}` form emits a trailing empty
  # element (W1-T1069), which the blank-line filter drops.
  CONTAINER_ENV_RAW="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
  CONTAINER_ENV_LINES=()
  # Record only presence here; the selection path is consumed later only by the explicit leave path.
  SELECTED_REGISTRY_ENV_PRESENT=0
  while IFS= read -r line || [ -n "${line}" ]; do
    CONTAINER_ENV_LINES+=("${line}")
    case "${line}" in RMD_SELECTED_INSTANCE_REGISTRY=*) SELECTED_REGISTRY_ENV_PRESENT=1 ;; esac
  done < <(printf '%s\n' "${CONTAINER_ENV_RAW}" | sed '/^$/d')

  # The container's own image env, subtracted below to find what is genuinely runtime-set. TRAP: read it via
  # `.Image`, the id this container was created from. `.Config.Image` is a tag that any instance's pull
  # re-points, so after a Node base bump later recycles compared against the new image and refused (2026-10-07).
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
  # It runs before the selection-specific refusals, so undeclared runtime state keeps its own remedy.
  # A variable is runtime-set when its name is absent from the image env, or when its value differs from the
  # image's own (for example `-e HOME=/other`). Comparing values never prints one. When the image env could not
  # be read the check is skipped, not assumed clean.
  UNDECLARED_RUNTIME_VARS=""
  if [ "${IMAGE_ENV_KNOWN}" -eq 1 ]; then
    # Bash 3.2 treats even `array=()` as unbound under `set -u`; keep a legitimately empty
    # runtime-env list as zero iterations rather than turning the safety check into an abort.
    for line in "${CONTAINER_ENV_LINES[@]-}"; do
      name="${line%%=*}"
      [ -n "${name}" ] || continue
      image_has_name=0
      image_value=""
      # The image may declare no environment at all. Under the same Bash 3.2 rule, keep that "no matching name", not an abort.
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

  # W1-T2553: FALL BACK TO THE SHELL WHEN THE CONTAINER'S VALUE IS EMPTY. TRAP: W1-T2311 creates containers
  # with `-e GH_TOKEN=` empty on purpose. When this loop read only the container, every later recycle refused,
  # and exporting GH_TOKEN, the remedy the refusal itself names, could not help. The fallback is per name,
  # because the same applies to every declared variable.
  #
  # A non-empty container value still wins, so a stale shell export never replaces a live container's value.
  # CAPTURED_SOURCE records which source each name came from.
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
  # No container by this name yet (a fresh host), so this shell's environment is the only source.
  for name in "${RMD_DAEMON_RUNTIME_ENV_VARS[@]}"; do
    CAPTURED_set "${name}" "${!name-}"
    CAPTURED_SOURCE_set "${name}" "$([ -n "${!name-}" ] && echo shell || echo neither)"
  done
fi

# W1-T4198: the registry's App identity and heap size are the instance's declared configuration, so they win
# over a captured value. TRAP: they were once validated and then dropped, so a fresh instance booted with no
# App identity and no heap ceiling. They are applied before the App-auth probe, so that probe and `docker run`
# read the same values. A field the registry does not declare changes nothing, and NODE_OPTIONS keeps every
# flag except the heap flag.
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

# W1-T6160: the one place a shell author supersedes the outgoing container's. Without the commissioning mode,
# W1-T3454's container-first precedence stands. The pair uses the declared RMD_GIT_AUTHOR_* names, so a later
# ordinary recycle captures and preserves it.
if [ "${COMMISSION_GIT_AUTHOR}" = "1" ]; then
  CAPTURED_set RMD_GIT_AUTHOR_NAME "${COMMISSION_AUTHOR_NAME}"
  CAPTURED_SOURCE_set RMD_GIT_AUTHOR_NAME commission
  CAPTURED_set RMD_GIT_AUTHOR_EMAIL "${COMMISSION_AUTHOR_EMAIL}"
  CAPTURED_SOURCE_set RMD_GIT_AUTHOR_EMAIL commission
  echo "recycle-container: git author commissioning — RMD_GIT_AUTHOR_NAME/RMD_GIT_AUTHOR_EMAIL from this shell supersede the outgoing container's (values not printed)"
fi

CAPTURED_TOKEN="$(CAPTURED_get GH_TOKEN)"

# ── 3.5. THE CASH CREDENTIAL MUST HAVE A DURABLE, SAFE HOST HOME ──────────────────────────────
# W1-T3728: the cash adapter's key is read from a host-only file, because the outgoing container's value may be
# absent or stale. It is required only when the configuration enables the blocked-auction cash fallback, so a
# Claude-only installation never needs it. With the fallback configured, a missing key refuses before the image
# pull. The value never appears in output or in a path mounted into the replacement.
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
# The refusal below protects the only copy of GH_TOKEN, which lives in the outgoing container's environment.
# Under App auth the daemon mints its credential per boot (`refreshInstallationToken`, src/lib/github-app.ts)
# from three inputs that outlive the container: two ids from the capture above, and a private key file on the
# host. Removing the container then loses nothing.
#
# TRAP: W1-T2311 forwards GH_TOKEN empty, so without this exemption every later recycle refused, and the token
# an operator pasted to get past the refusal was then discarded. The refusal itself was what put a standing
# credential on a terminal.
#
# The probe is the key file itself, not the variable that names it. `GH_APP_PRIVATE_KEY_PATH` is a container
# path, so it is translated to its host side and tested. The variable alone could point at nothing, and the next
# daemon would silently return `{ armed: false }` from `startInstallationTokenRefresh`. A path under neither bind
# mount cannot be verified, so it is not accepted, and the refusal names which of the three inputs was missing.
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
  # W1-T2553: name the sources actually consulted, with each one's own result. The old wording claimed that the
  # shell had no token without reading the shell.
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
# TRAP: `docker inspect` reports only the config a container was started with. It never sees
# `refreshInstallationToken` (src/lib/github-app.ts) change `process.env.GH_TOKEN` inside the daemon. So the
# capture always read the original personal token, and each recycle booted the next container on it. The capture
# and its refusal stay, but the value is no longer forwarded (see the RUN_ENV_ARGS loop). The decision record in
# src/lib/github-app.ts says why refusing rather than degrading was not chosen.
#
# The operator read path this displaces: supply your own token per invocation, because the fleet never holds it:
#   docker exec -e GH_TOKEN=<your own token> ${CONTAINER_NAME} gh ...
# That sets the variable for the one exec'd process, so nothing is left for the next recycle to capture.

# Names only, never values: the rest of the declared list that had something to carry across this recycle.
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

# The full docker-run `-e` list, built from the declared names. Every declared name is passed, even when its
# captured value is empty. Names the image supplies itself (PATH, NODE_VERSION, ...) are never in the list.
#
# GH_TOKEN IS THE ONE DECLARED NAME DELIBERATELY FORWARDED EMPTY (W1-T2311, see the note above). It stays
# declared, so the drift check accepts a container that carries it.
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
# A pull failure is fatal: nothing below this section may run after it. On 2026-08-18 a failed pull was followed
# by a `docker run` of the cached image, and the operator believed he had the new build.
#
# 4.0. One image recycle per host at a time. A host-wide lock is taken before the login and the pull.
# TRAP (2026-10-10): the instances share one docker store and one tag. While core drained, the site instance
# recycled twice, and its section-8 `docker image prune -af` removed core's pulled image, which no container
# referenced yet. Core's smoke then failed with `No such image`, and its PAUSE had held dispatch for nothing.
#
# So a scoped recycle (`--instance`) takes the lock before the pull and keeps it until it exits, except during
# the wait (section 5, W1-T12243). A second instance waits for the lock before it pulls or pauses anything, and
# refuses past a bounded wait, naming the holder.
#
# The lock is a `mkdir`, not flock: it is atomic everywhere and works on bash 3.2 without util-linux. The holder
# writes its pid, so a dead holder's lock is provably stale (`kill -0` on the same host) and is reclaimed with a
# printed line, never by age. Unscoped runs take no lock unless RMD_RECYCLE_HOST_LOCK, which names it, is set.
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
  call_builds_in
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
# The verdict on a failed pull is read back from this log. TRAP: with a fixed name in the world-writable `/tmp`,
# another user's file makes `tee` fail, a symlink makes `tee` write through it, and a file that already contains
# `denied` changes the verdict.
#
# `mktemp` creates the file atomically or fails; a pid suffix is reusable and guards nothing. The `rmd-` prefix
# is load-bearing: `sweepStaleTempDirs` (src/lib/tmp.ts, W1-T2773) reaps only names that start with it. The trap
# is the primary clean-up, installed before the mktemp; the prefix covers a run that dies before it fires.
if ! PULL_LOG="$(mktemp "${RECYCLE_TMPDIR%/}/rmd-recycle-container-pull-log.XXXXXX" 2>/dev/null)"; then
  recycle_reason "recycle-container: REFUSING — could not create a scratch pull log under ${RECYCLE_TMPDIR}." >&2
  echo "  Without it the credential-failure check below cannot run, and a pull that failed on auth" >&2
  echo "  would read as a success. ${CONTAINER_NAME} is untouched." >&2
  exit 1
fi

if [ -z "${LOCAL_IMAGE_ID}" ]; then
echo "recycle-container: docker pull ${REF}"
# Read ${PIPESTATUS[0]}, not the pipeline's own status. The pipeline reports the last command's status, so a
# failed pull would read as a success. `set +e` is required because `set -o pipefail` would abort the script
# before PULL_RC is assigned.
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
# CI fakes the worker query and verify-image.sh compares binary versions, so an SDK or CLI change can pass both
# and die at the first dispatch. This starts one throwaway container on the pulled image and runs one real
# worker query (workerSmokeMain in src/lib/containment.ts: a containment verdict plus clean termination, bounded
# in turns and spend, with its result ledgered).
#
# It runs after the pull and before the pause (W1-T12242), so the refusal is the rollback: a failed smoke exits
# 1 with the fleet unpaused, on the image it was serving. A smoke after section 6 would have to rebuild the old
# container from a tag the pull has already moved. The host recycle lock is held here.
#
# It is spelled `docker container run` so the probe is never mistaken for the daemon's own launch below. The
# verdict is the exit code, and the printed `WORKER-SMOKE <PASS|FAIL> <reason>` line explains it. A hang is a
# failure.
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

# W1-T4102: a build daemon's share of the host: a low CPU weight, a memory ceiling that leaves the console
# backend's reserve free, and this container's memory.high, a soft ceiling that is never below its working set.
# serve-container.sh reads the same policy file. When it is absent (an isolated fixture copy), the daemon
# launches without it and the log says so. This is evaluated before the smoke, so a runtime that refuses an
# argument refuses the recycle while the running container is still untouched.
RESOURCE_POLICY_BUILD_ARGS=()
RESOURCE_POLICY_HIGH_MIB=""
if [ -f "${SCRIPT_DIR:-}/resource-policy.sh" ]; then
  # shellcheck source=./resource-policy.sh
  . "${SCRIPT_DIR}/resource-policy.sh"
  # W1-T9404: the policy's tunables already name an arena count, so the instance's value replaces that term too.
  if [ -n "${INSTANCE_NAME}" ] && [ -n "${malloc_arena_max}" ]; then
    RESOURCE_POLICY_GLIBC_TUNABLES="$(printf '%s' "${RESOURCE_POLICY_GLIBC_TUNABLES}" | sed "s/glibc\.malloc\.arena_max=[0-9]*/glibc.malloc.arena_max=${malloc_arena_max}/")"
  fi
  resource_policy_build_args "${CONTAINER_NAME}"
  RESOURCE_POLICY_HIGH_MIB="${RP_HIGH:-}"
  echo "recycle-container: resource policy — ${RESOURCE_POLICY_NOTE}"
else
  echo "recycle-container: resource policy NOT applied — ${SCRIPT_DIR:-<unknown>}/resource-policy.sh is absent"
fi
# W1-T9404: added to RUN_ENV_ARGS so the smoke and the daemon run the same allocator setting.
if [ -n "${INSTANCE_NAME}" ] && [ -n "${malloc_arena_max}" ]; then
  RUN_ENV_ARGS+=(-e "MALLOC_ARENA_MAX=${malloc_arena_max}")
  echo "recycle-container: MALLOC_ARENA_MAX=${malloc_arena_max} (source: registry)"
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
# (src/lib/instance-repo-smoke.ts) run after a passing worker smoke, in a container with the same arguments. The
# daemon serves core from its boot tree and any other repository from repos/<name> (src/cli/commands/daemon.ts).
# A first boot, or a scratch disk emptied by a deallocate, has no checkout yet, so that is said, not refused.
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
# The pause goes on before the wait, or the wait watches a fleet still admitting work and never converges. If
# the wait times out the pause comes off on the way out, because a refusal that leaves the fleet paused is a
# second outage.
# W1-T4197: a PAUSE on disk that this script did not write is the operator's hold. It is never overwritten here
# and never removed below. Only a PAUSE that names this script (a crashed recycle's leftover) is superseded. The
# recycle's own pause is one JSON line whose `reason` names deploy/recycle-container.sh. The drain's pause-reason
# reader (W1-T5127) keys on that text, so it must not change.
# Remove the PAUSE only if it is still the exact one this run wrote. $1 is the log line for a removal.
clear_own_pause() {
  if [ -n "${RECYCLE_PAUSE_BODY}" ] && [ -f "${PAUSE_FILE}" ] && [ "$(cat "${PAUSE_FILE}" 2>/dev/null)" = "${RECYCLE_PAUSE_BODY}" ]; then
    rm -f "${PAUSE_FILE}"
    echo "$1"
  else
    echo "recycle-container: PAUSE not removed — this recycle did not write the one on disk" >&2
  fi
}

# W1-T18505: a wait that ran out, or that a signal ended, hands its pause to the next tick's recycle, once.
# Taking it off lets new work start, and the next recycle would wait for that from the beginning. So under a
# caller that will run again (RMD_RECYCLE_HANDOVER=1) the PAUSE stays on in phase "handover", with the second
# until which it holds. The next tick goes on from it (recycle_continue_handover in deploy/install-host-units.sh);
# otherwise deploy/release-orphan-recycle-pause.sh releases it after that second. A recycle that already goes on
# from a handover takes the PAUSE off, so work that never ends cannot hold the fleet for good.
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

# W1-T5281: a recycle that dies before it stops the container takes its pause with it. TRAP (2026-10-02): an SSH
# session dropped during the wait and the HUP killed the recycle. Its PAUSE stayed and held every review and
# dispatch until an operator re-ran it.
#
# While nothing has been stopped, HUP/INT/TERM remove the PAUSE through clear_own_pause, so an operator's hold is
# never touched (W1-T4197), and exit non-zero with a line naming the signal. Section 6 flips the phase just
# before `docker stop`. From then on a signal leaves PAUSE engaged, because the old container may be down with no
# replacement running, as with a failed stop (run_docker_control).
#
# These traps are separate from the EXIT one, and the handler leaves through `exit`, so recycle_cleanup_tmp still
# runs. They are installed before the PAUSE is written, so no signal can land between the write and the guard.
# `set +e` comes first because an `echo` to a dropped terminal can fail, which must not abort the handler.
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
# Only the exact reason field written by a prior recycle identifies a stale recycle PAUSE, because a human
# reason may mention this script. An unreadable or differently formatted file is left to its owner.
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
  RECYCLE_PAUSE_REQUESTED_AT="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  RECYCLE_PAUSE_BODY="{\"reason\":\"${RECYCLE_PAUSE_REASON}\",\"requestedAt\":\"${RECYCLE_PAUSE_REQUESTED_AT}\",\"pid\":$$,\"host\":\"$(hostname)\",\"container\":\"${RECYCLE_PAUSE_CONTAINER_ID}\",\"containerName\":\"${CONTAINER_NAME}\",\"writerStart\":\"${RECYCLE_WRITER_START}\",\"caller\":$(recycle_json_string "$RECYCLE_CALLER"),\"actor_evidence\":${RECYCLE_ACTOR_EVIDENCE},\"phase\":\"waiting\"}"
  registry_shadow_observe recycle "$INSTANCE_NAME" "${github_repo:-}" host "$STATE_DIR|$CONTAINER_NAME"
  # Before the PAUSE: a build that read the PAUSE alone would step aside before the first poll has counted anything.
  let_builds_stay "$((10#${DOCKER_CONTROL_TIMEOUT_S}))"
  printf '%s\n' "${RECYCLE_PAUSE_BODY}" > "${PAUSE_FILE}"
  echo "recycle-container: PAUSE engaged — new dispatch halts, in-flight work is allowed to finish"
fi
recycle_phase wait_for_workers

# The lock count alone misses a whole lane (W1-T1046).
#
# Only the dispatch lane takes `state/inflight/*.lock`. The fix rung runs inside the daemon's own sweep and takes
# no lock: its worker uses `tmp/sweep-fix-settings-<task>-<epoch>.json` and a worktree named
# `sweep-<task>-<epoch>` (src/run-task.ts), and no `worker.state` row names it. TRAP: a lock-only wait reads zero
# while such a worker runs, and `docker rm` then loses spend that was never recorded. A process-only count fails
# the other way: it once waited 1,420s for a worker that would never exit.
#
# So both signals are read. A lock says that a lane is occupied, so never proceed. A process says that something
# holds no lane and is either busy or hung. Anything not positively classified as hung is waited for and then
# refused, because killing a live worker loses unrecorded spend.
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
# Section 2 leaves a lock's staleness to the daemon's next boot (`isHolderStale`, src/lib/fs-race-safe.ts,
# W1-T978). That is unsound for the wait, because this recycle is what produces the next boot. TRAP (2026-09-01):
# `state/inflight/W1-T2525.lock` named an exited container, so the recycle refused twice and the fleet stayed down
# until an operator moved the file by hand.
#
# A lock leaves the blocking set only when both of these hold:
#   1. `host` has the shape of a docker container id, as in `looksLikeContainerId` (src/lib/fs-race-safe.ts): 12
#      or 64 lowercase hex characters. Asking docker about any other host proves nothing, so that lock stays.
#   2. `docker inspect --format '{{.State.Running}}' "${host}"` is definitively dead: it fails (the container is
#      absent) or prints exactly `false` (it is not running). `true`, or any other output, reads as alive or
#      unknown, and the lock stays. An unavailable `docker` also reads as absent, but it would already fail every
#      other docker call here.
#
# Print before clearing, and never delete. A reclaimed lock is moved into `${INFLIGHT_DIR}/reclaimed/` beside a
# `.reason` file that records what docker said and when, so a wrong judgement is recoverable.
INFLIGHT_CONTAINER_ID_RE='^[0-9a-f]{12}$|^[0-9a-f]{64}$'

lock_host_field() {
  # grep/cut, not jq, as in deploy/host-update.sh's `expiresAt` extraction: the host may have no node and no jq.
  # Empty output means unreadable, malformed or no `host` key, and every caller treats it as "cannot resolve".
  # `|| true` is load-bearing: without it, under `set -e` and `set -o pipefail`, a lock with no `host` key would
  # abort the whole script at the assignment instead of being left alone.
  grep -ao '"host"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | head -1 \
    | sed -E 's/.*"([^"]*)"[[:space:]]*$/\1/' || true
}

lock_started_at_field() {
  # As in lock_host_field: grep/cut, and `|| true` so a lock with no `startedAt` key does not abort the script.
  grep -ao '"startedAt"[[:space:]]*:[[:space:]]*"[^"]*"' "$1" 2>/dev/null \
    | head -1 \
    | sed -E 's/.*"([^"]*)"[[:space:]]*$/\1/' || true
}

lock_pid_field() {
  # As in lock_host_field, except that `pid` is a bare JSON number (`{"pid":57,"host":"..."}`), so the match ends
  # at the first non-digit rather than at a closing quote.
  grep -ao '"pid"[[:space:]]*:[[:space:]]*[0-9]*' "$1" 2>/dev/null \
    | head -1 \
    | sed -E 's/.*:[[:space:]]*([0-9]*)$/\1/' || true
}

# ── W1-T3611: THE SECOND PROVABLE CASE — A DEAD PID INSIDE THE STILL-RUNNING TARGET CONTAINER ────
#
# The daemon process can restart in place while its container keeps running. `docker inspect` then answers `true`,
# so W1-T2556 never fires and the orphaned lock blocks every recycle.
#
# Both of these must hold. Host-match alone would move a live worker's lock, and pid-absence alone would reclaim
# another container's lock on a pid collision.
#   1. `host` is the running target container's own id, from `docker inspect --format '{{.Id}}'
#      "${CONTAINER_NAME}"`. A `host` naming any other running container stays unresolved.
#   2. `docker exec "${host}" sh -c '[ -e /proc/<pid> ]'` gives a definitive `ABSENT` for the pid the lock names.
#      A present pid, or a probe that cannot run, reads as alive or unknown, and the lock stays.
# ── W1-T12316: A LOCK THAT A PROCESS ON THIS SAME HOST WROTE ──────────────────────────────────────
#
# A host-level `rmd run-task` writes the host's own name as `host`, not a container id. This script runs on that
# host and can test the pid. The verdict is "dead" (no such process) or "used again" (alive, but started more than
# 2 s after the lock's `startedAt`). Any other answer leaves the lock in place, whatever its age.
# deploy/rmd-host-cleanup.sh carries the same probe: it is installed as a copy and cannot source this file.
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
  # Resolved once per sweep, because the running target's id does not change mid-sweep. When it is empty the
  # branch below cannot judge, and leaves every lock alone.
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
# TRAP (2026-10-08): the core daemon wedged in a compute loop. The STALLED recycle refused twice, on the daemon's
# own fix claim and its own idle child. The reclaims above need a dead holder, and this one was alive.
#
# This applies only under a STALLED verdict and only on proof, never on a lock's or a worker's age:
#   (a) the lock's pid and host equal drain.lock's holder (the daemon process itself), and that host is this
#       recycle's running target container;
#   (b) that pid wrote no ledger row of any step, daemon.pulse included (W1-T5651), inside the last STALL_BOUND_S,
#       read from a ledger tail that provably reaches back past the bound.
# With both, the daemon's own inflight locks move to inflight/reclaimed with a reason naming the verdict and the
# holder's worktree, and its direct lane-less children stop counting as busy. Worktrees, worker homes and logs are
# never touched. A failed clause is named and the wait runs as usual, and the proof is re-evaluated on its polls
# (see evaluate_frozen_daemon_proof below).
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
# W1-T9410: every read here is best-effort, as in lock_host_field. TRAP (2026-10-14): the worktrees named a git
# admin dir that had been pruned, so an unguarded `sed` on "${gitdir}/HEAD" tripped `set -e`, and the recycle died
# mid-reclaim with its PAUSE on disk. An unreadable `.git` file or a missing HEAD now gives an empty ref. Such a
# worktree cannot match a fix-branch claim, but a task lock still matches it by name.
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

# Attribute only by cwd in a counted lock's worktree, never by the lock's pid: it may be the daemon, whose other
# children (reviews included) still need to block independently.
# W1-T14947: a review holds state/inflight/reviews/<id>.lock from its claim to its result, between and after its
# reviewer attempts too. Print the path of each lock that a live review in the target container holds. A lock
# written by another container, one whose pid is gone, and one the frozen-daemon proof reclaimed print nothing.
# W1-T14947: the start time, in epoch seconds, of `pid` inside the target container, from the container's own
# /proc, because its pids are not this host's. It prints nothing when that cannot be read.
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
    # A process that started after the lock was written holds a reused pid, not this review, so it is not counted.
    # An unreadable start time keeps the lock counted, and the drain's own wait still bounds it.
    lock_epoch="$(epoch_of_started_at "$(lock_started_at_field "${f}")")"
    start_epoch="$(container_pid_start_epoch "${pid}")"
    if printf '%s' "${lock_epoch}:${start_epoch}" | grep -Eq '^[0-9]+:[0-9]+$' && [ "$((start_epoch - lock_epoch))" -gt 2 ]; then
      continue
    fi
    printf '%s\n' "${f}"
  done
  return 0
}

# A review can die after a drain refusal named its lock, and the supervisor waits for that file to disappear, so
# leaving it out of the count is not enough. Move it aside only when the target container itself proves the pid
# absent or reused, and keep the original lock and a reason.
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
# From every blocking lock's `startedAt` and every lane-less worker's age, return the oldest age in seconds: the
# wait that would have covered everything this run saw. It is best-effort, so a lock or date it cannot parse is
# skipped, never turned into a healthy-looking zero. The Mac host has BSD date and the Linux host has GNU date,
# so both dialects are tried.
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
# TRAP (2026-10-10): a STALLED recycle ran this proof once, while the frozen daemon's newest row was still inside
# the bound, and then sat in the wait without asking again. The watchdog timer does not fire during that wait, so
# nothing else could notice.
#
# Each poll may re-run reclaim_frozen_daemon_holdings, at a cadence read from the evidence:
#   - clause (b) named the daemon's newest row: the answer cannot change until that row ages past STALL_BOUND_S, so
#     the next check is scheduled for exactly then;
#   - any other failed clause: checked on a back-off that doubles from POLL_INTERVAL_S.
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
# Held through the wait, the lock kept the other instances from recycling for 3,150 s (read 2026-11-10).
# `docker image prune -a` keeps an image that any container uses, a stopped one too. So a stopped container made
# from the pulled image protects it, and the lock is released for the wait and taken again before anything is
# stopped. If that container cannot be made, the lock is held for the whole wait and recycle.ended says why.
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
  fix_rounds=0
  for f in "${INFLIGHT_DIR}"/*.lock; do
    [ -e "${f}" ] || [ -L "${f}" ] || continue
    n=$((n + 1))
    counted_locks="${counted_locks}${f}"$'\n'
    # By run id (FIX_CLAIM_RUN_ID in src/lib/deployer.ts), not by file name: a build that repairs its own PR takes the same file.
    case "$(lock_run_id_field "${f}")" in *:fix-claim:[0-9]*:[0-9]*) fix_rounds=$((fix_rounds + 1)) ;; esac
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
  # Lane-less workers do not count here: a build may have started one, and the two would then wait for each other.
  if [ -n "${BUILDS_STAY_SINCE_S}" ] && { [ "${fix_rounds}" -gt 0 ] || [ -n "${review_locks}" ]; }; then
    renew_builds_stay
  else
    call_builds_in
  fi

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
    # Print before clearing, always. A hung worker is reported in full before its container is removed, because
    # afterwards its `/proc` is gone for good.
    if [ -n "${lane_less_hung}" ]; then
      echo "recycle-container: proceeding PAST lane-less worker(s) judged hung (>= ${HUNG_WORKER_AGE_S}s, no inflight lock):" >&2
      printf '%s' "${lane_less_hung}" | while read -r hpid hage; do
        [ -n "${hpid:-}" ] || continue
        echo "  pid ${hpid}  age ${hage}s  predicate: fix-rung shape (sweep-fix-settings) AND age >= ${HUNG_WORKER_AGE_S}s AND zero inflight locks" >&2
        docker exec "${CONTAINER_NAME}" sh -c "tr '\\0' ' ' < /proc/${hpid}/cmdline 2>/dev/null; echo; readlink /proc/${hpid}/cwd 2>/dev/null" 2>/dev/null \
          | sed 's/^/    /' >&2 || true
        # One line per worker, appended. Nothing is cleaned here: the processes die with the container, and the
        # daemon's next boot owns every mount-side leftover (`reapStaleWorktrees` in src/lib/worker.ts for
        # `sweep-*` worktrees, `sweepTmp` for `tmp/`, the worker-home sweep for `worker-home-*`). A second deleter
        # here could remove paths a live container still uses. `.git/config.lock` belongs to W1-T1036.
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
# W1-T12243: take the host recycle lock again, with the same wait limit, and hold it to the end. Another recycle
# may have run in the wait, so the PAUSE and the target container must still be the ones this run waited on.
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
# TRAP (2026-10-10): during core's drain another instance's `docker image prune -af` removed core's pulled image,
# which no container referenced, and the smoke failed with a bare "No such image". So an image that is gone after
# the wait gets one re-pull of the same ref and a second smoke on the new id before `docker stop`, or a refusal
# that names the cause.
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
  local fields run_id pid attempt at
  [ -r "${STATE_DIR}/state/measurement-cadence-child.json" ] || return 0
  # W1-T19251: the state also holds the ids of older runs, nested, so only a JSON parser can tell the live run's own.
  fields="$(node -e '
const state = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const count = (value) => Number.isSafeInteger(value) && value > 0;
if (state?.status === "running" && typeof state.runId === "string" && /^[\w-]+$/.test(state.runId) && count(state.pid) && count(state.attempt)) {
  process.stdout.write([state.runId, state.pid, state.attempt].join(" "));
}
' "${STATE_DIR}/state/measurement-cadence-child.json" 2>/dev/null)" || return 0
  read -r run_id pid attempt <<< "${fields}" || return 0
  [ -n "${attempt}" ] || return 0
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
# `docker stop` (not `-f`/`kill`) sends SIGTERM first, so the daemon's own handler can release the drain lock.
# Section 2 is the backstop for what that handler cannot reach.
#
# The pause comes off before the start, never after: it is a file on the shared bind mount, so the new container
# would come up paused with no dispatch.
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
  RECYCLE_REMOVED_ID="$(docker inspect --format '{{.Id}}' "${CONTAINER_NAME}" 2>/dev/null | head -n 1 || true)"
  run_docker_control stop docker stop "${CONTAINER_NAME}"
  # Exit code 137 is SIGKILL: the container did not stop in its time limit, so Docker killed it.
  case "$(docker inspect --format '{{.State.ExitCode}}' "${CONTAINER_NAME}" 2>/dev/null || true)" in
    137) recycle_phase remove '"killed":true' ;;
    ''|*[!0-9]*) recycle_phase remove '"killed":null' ;;
    *) recycle_phase remove '"killed":false' ;;
  esac
  echo "recycle-container: docker rm ${CONTAINER_NAME}"
  run_docker_control rm docker rm "${CONTAINER_NAME}"
  record_removed_container "${RECYCLE_REMOVED_ID}"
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

echo "recycle-container: docker run -d --name ${CONTAINER_NAME} ${PULLED_IMAGE_ID} (${REF})"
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
# W1-T19456: keeps a copy of the scripts this launch takes its settings from and prints its id, which the container carries as
# a label. deploy-run compares the copy with the install checkout's scripts, so a setting main has changed since is found
# (readLaunchDrift in src/lib/deployer.ts; its LAUNCH_SETTING_FILES names the same files). A script that is absent is kept as
# an empty file. Without a full copy there is no label.
record_launch_settings() {
  local record="${STATE_DIR}/state/launch-settings/${CONTAINER_NAME}" file id
  [ -f "${SCRIPT_DIR:-}/recycle-container.sh" ] || return 1
  { mkdir -p "${record}" && : > "${record}/id"; } 2>/dev/null || return 1
  for file in recycle-container.sh app-private-key-mount.sh claude-directory.sh codex-sessions-mount.sh launch-instance-name.sh runtime-env-vars.sh; do
    { : > "${record}/${file}"; } 2>/dev/null || return 1
    [ ! -f "${SCRIPT_DIR}/${file}" ] || cat "${SCRIPT_DIR}/${file}" > "${record}/${file}" || return 1
  done
  id="$(cat "${record}"/*.sh | cksum | tr ' ' '-')" || return 1
  printf '%s\n' "${id}" > "${record}/id" || return 1
  printf '%s\n' "${id}"
}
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
if LAUNCH_RECORD_ID="$(record_launch_settings)"; then DOCKER_RUN_ARGS+=(--label "rmd.launch=${LAUNCH_RECORD_ID}"); fi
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
# TRAP (2026-12-30): launch the id this run pulled and smoked, never ${REF}. The host lock is released for the
# wait, so another recycle's pull can move the tag; section 7 then failed a container that was running well.
DOCKER_RUN_ARGS+=("${PULLED_IMAGE_ID}" ./bin/rmd daemon --repo "${DAEMON_REPO}" --allow-self-target)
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
# `docker inspect --format '{{.Image}}'` against the id captured in section 4 is the only proof this recycle took.
# A started container is not evidence of which image it started on. deploy/verify-image.sh applies the same rule.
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
# Compare the running container with the exact state, Claude and optional provider mounts selected above. The
# verifier prints no host source and reads no credential or config content. A failure leaves the replacement
# running for diagnosis, because stopping or retrying it would destroy the evidence.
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
# Every recycle pulls about 6GB. TRAP (2026-09-01): with nothing removed, images filled the disk. The daemon exited
# 1, workers failed checkout and deploy/verify-image.sh printed wrong diagnoses (W1-T2571), but nothing said that
# the disk was full. deploy/host-update.sh also reclaims, in a full update and on its nightly `--reclaim-only` run,
# but the recycle is the ordinary action after a merge, so it reclaims what it replaced itself.
#
# This must run here and nowhere earlier. Section 7 has just proven that the new container runs on
# `PULLED_IMAGE_ID`, so that digest is referenced and the replaced image is not. Between `docker rm` and the new
# start no container references the new image, and a prune there would delete it.
#
# The guard is explicit rather than trusting `docker image prune -a`'s own "unreferenced" rule. The protected set
# is computed first, from the containers themselves, and inspected again afterwards. A protected id that is gone
# is reported as a failed reclaim.
#
# A prune that matches nothing exits 0 and prints "Total reclaimed space: 0B", which reads like one that worked, so
# the zero case is stated in words.
#
# Volumes are never pruned, as in host-update.sh. `docker container prune` is not run either, because an exited
# ad-hoc worker cannot be told from junk here (W1-T2725).
#
# The one exception is this recycle's own leftover smoke (W1-T5706). A smoke container left in the Created state
# outlives its run and pins its image through the protected set, and the reclaim then reads 0B every time. So a
# non-running container named exactly `${SMOKE_NAME}` is removed first. `--filter name=` is a substring match, hence
# the exact re-check, and `rm` has no `-f`, so docker refuses a running one. No other name is ever removed. When the
# prune still frees nothing, each image held only by stopped containers is named with its unique bytes and those
# containers, for the operator to judge.
if [ "${RMD_RECYCLE_SKIP_RECLAIM:-0}" = "1" ]; then
  echo "recycle-container: reclaim SKIPPED (RMD_RECYCLE_SKIP_RECLAIM=1)"
else
  cleanup_leftover_smoke "before the reclaim"

  # Every image id any container — running or stopped — is built on, plus the digest just pulled.
  PROTECTED_IMAGE_IDS="$(docker ps -aq 2>/dev/null | xargs -r docker inspect --format '{{.Image}}' 2>/dev/null || true)"
  PROTECTED_IMAGE_IDS="$(printf '%s\n%s\n' "${PROTECTED_IMAGE_IDS}" "${PULLED_IMAGE_ID}" | sed '/^$/d' | sort -u)"
  echo "recycle-container: reclaiming unreferenced images ($(printf '%s\n' "${PROTECTED_IMAGE_IDS}" | sed '/^$/d' | wc -l | tr -d ' ') protected)"

  # `|| true`: a prune failure is not fatal, as in host-update.sh. The recycle has already succeeded, and the error
  # text still prints.
  RECLAIM_OUTPUT="$(docker image prune -af 2>&1 || true)"
  RECLAIMED="$(printf '%s\n' "${RECLAIM_OUTPUT}" | sed -n 's/^Total reclaimed space: //p' | tail -1)"

  # Every protected id must still resolve. This catches a prune that reached further than its documented scope.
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
