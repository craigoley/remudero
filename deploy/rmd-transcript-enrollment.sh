#!/usr/bin/env bash
# W1-T15451: verify the live permission fence of ONE physical Claude transcript store before the
# janitor may archive it, and publish the archive's short-lived, boot-bound enrollment receipt.
#
#   rmd-transcript-enrollment.sh report TARGET...   read-only: verify, print the scope, change nothing
#   rmd-transcript-enrollment.sh enroll TARGET...   root only: re-verify under the store's exclusive
#                                                   claim, then write the receipt atomically
#   rmd-transcript-enrollment.sh verify TARGET...   check an existing receipt against the live store
#
# TARGET:  --store DIR (physical store, absolute)      --label NAME (archive label, e.g. active|older)
#          --archive-root DIR (enroll, verify)         --group NAME (dedicated writer group)
#          --writer-uid N (guarded writer uid)         --alias PATH (repeat: a mount alias of the store)
#          --container NAME (repeat: a current writer container)
#          --container-store PATH (the store inside those containers)
#          --host-launch PATH / --container-launch PATH (the approved launch paths)
#          --cgroup PATH (repeat: a cgroup owning the writers and their descendants)
#          --rollback PATH (the rollout's rollback command; it must pass `verify STORE`)
#          --runtime HASH (enroll: the RUNTIME line an earlier report printed)
#          --ttl SECONDS (enroll: receipt lifetime, at most 3600)   --proc DIR   --boot-id-file FILE
#
# Every fact is read through the real command named in this file (stat, getfacl, getent, setpriv,
# docker, flock, readlink); a command that is missing or answers unexpectedly leaves the store
# INELIGIBLE, never eligible. Nothing here changes a group, a mode or an ACL: that is the operator's
# approved rollout, first for the older store and then for the active one.
set -u
export LC_ALL=C

SCRIPT_DIR="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd -P)" || exit 2
LOCK_NAME=.rmd-transcript-writers.lock
PIN_NAME=.rmd-transcript-writers.lock-id
SENTINEL_NAME=.rmd-enrollment-sentinel
RECEIPT_NAME=enrollment-receipt
MAX_TTL=3600
RAW_USER=65534:65534
OPEN_PROBE=': 1<>"$1" && echo RMD-SENTINEL-OPENED'

usage() {
  echo 'Usage: rmd-transcript-enrollment.sh report|enroll|verify --store DIR [--label NAME] [options]' >&2
  exit 64
}

mode="${1:-}"
case "$mode" in report|enroll|verify) shift ;; *) usage ;; esac
store="" label="" archive_root="" group=rmd-transcripts writer_uid=1000 container_store="" proc=/proc
host_launch="" container_launch="" rollback="" runtime_expect="" ttl=900 boot_file=/proc/sys/kernel/random/boot_id
want_mode=2770 claim_held=0 PROBE_TIMEOUT="${RMD_ENROLLMENT_PROBE_TIMEOUT:-30}"
aliases=() containers=() cgroups=()
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage
  case "$1" in
    --store) store="$2" ;;
    --label) label="$2" ;;
    --archive-root) archive_root="$2" ;;
    --group) group="$2" ;;
    --writer-uid) writer_uid="$2" ;;
    --alias) aliases+=("$2") ;;
    --container) containers+=("$2") ;;
    --container-store) container_store="$2" ;;
    --host-launch) host_launch="$2" ;;
    --container-launch) container_launch="$2" ;;
    --cgroup) cgroups+=("$2") ;;
    --rollback) rollback="$2" ;;
    --runtime) runtime_expect="$2" ;;
    --ttl) ttl="$2" ;;
    --proc) proc="$2" ;;
    --boot-id-file) boot_file="$2" ;;
    --mode) want_mode="$2" ;;
    *) usage ;;
  esac
  shift 2
done
[[ "$store" == /?* ]] || usage
[[ "$ttl" =~ ^[0-9]+$ ]] && [ "$ttl" -ge 1 ] && [ "$ttl" -le "$MAX_TTL" ] || usage
[[ "$writer_uid" =~ ^[0-9]+$ ]] || usage
[[ "$PROBE_TIMEOUT" =~ ^[0-9]+$ ]] && [ "$PROBE_TIMEOUT" -ge 1 ] || usage
[[ "$want_mode" =~ ^[0-7]{4}$ ]] || usage
if [ "$mode" != report ]; then
  [[ "$label" =~ ^[A-Za-z0-9._-]+$ ]] && [[ "$archive_root" == /?* ]] || usage
fi

FAILS=0
check() { # check NAME ok|fail DETAIL
  printf 'CHECK %s %s %s\n' "$1" "$2" "$3"
  [ "$2" = ok ] || FAILS=$((FAILS + 1))
}
identity() { stat -Lc '%d:%i' -- "$1" 2>/dev/null; }
# A mode's group or other write bit makes a path something other than the operator's own to approve.
root_owned_fixed() { # root_owned_fixed PATH -> 0 when a root-owned regular file nobody else can write
  local meta
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  meta="$(stat -c '%u:%a' -- "$1" 2>/dev/null)" || return 1
  [[ "$meta" =~ ^0:([0-7]{3,4})$ ]] || return 1
  [ $(( 8#${BASH_REMATCH[1]} & 8#022 )) -eq 0 ]
}
lock_stable() {
  local attrs
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%u:%a' -- "$1" 2>/dev/null)" = 0:444 ] || return 1
  attrs="$(lsattr -d -- "$1" 2>/dev/null)" || return 1
  [[ "${attrs%% *}" == *i* ]]
}
# The provisioned pin names the store's and the lock's identity (W1-T15446).
enrollment_ids() { # prints "<store id> <lock id>" only for an intact provisioned enrollment
  local ids
  lock_stable "$store/$LOCK_NAME" && lock_stable "$store/$PIN_NAME" || return 1
  ids="$(cat -- "$store/$PIN_NAME" 2>/dev/null)" || return 1
  [[ "$ids" =~ ^[0-9]+:[0-9]+\ [0-9]+:[0-9]+$ ]] || return 1
  [ "$(identity "$store")" = "${ids%% *}" ] && [ "$(identity "$store/$LOCK_NAME")" = "${ids#* }" ] || return 1
  printf '%s\n' "$ids"
}

# --- scope: the source and every mount alias are one physical store ----------------------------
real=""; store_id=""
check_scope() {
  local a aid
  if [ -L "$store" ] || [ ! -d "$store" ]; then check scope fail "store $store is not a real directory"; return; fi
  real="$(cd -P -- "$store" 2>/dev/null && pwd -P)" || { check scope fail "store path unreadable"; return; }
  store_id="$(identity "$store")"
  if [ -z "$store_id" ]; then check scope fail "store identity unreadable"; return; fi
  for a in ${aliases[@]+"${aliases[@]}"}; do
    aid="$(identity "$a")"
    if [ "$aid" != "$store_id" ]; then check scope fail "alias $a is not this store (${aid:-unreadable} vs $store_id)"; return; fi
  done
  check scope ok "store $real id $store_id aliases ${#aliases[@]}"
}
# --- protected directory mode and ACLs ---------------------------------------------------------
gid=""
check_group() {
  local entry
  entry="$(getent group "$group" 2>/dev/null)" || { check group fail "writer group $group is not defined"; return; }
  IFS=: read -r _ _ gid _ <<<"$entry"
  if [[ "$gid" =~ ^[0-9]+$ ]]; then check group ok "$group gid $gid"; else gid=""; check group fail "writer group $group has no gid"; fi
}
check_mode_and_acl() {
  local meta acl line lines=0 other="" n
  meta="$(stat -c '%u:%g:%a' -- "$store" 2>/dev/null)" || { check mode fail "store mode unreadable"; return; }
  if [ -z "$gid" ]; then check mode fail "no writer gid to compare (unverified)"
  elif [ "$meta" = "0:$gid:${want_mode#0}" ]; then check mode ok "$meta"
  else check mode fail "store is $meta, expected 0:$gid:${want_mode#0}"; fi
  acl="$(getfacl -cp -- "$store" 2>/dev/null)" || { check acl fail "ACL unreadable (unverified)"; return; }
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    lines=$((lines + 1))
    case "$line" in
      user::[r-][w-][x-]|group::[r-][w-][x-]) ;;
      other::---) other=1 ;;
      *) check acl fail "unexpected ACL entry: $line"; return ;;
    esac
  done <<<"$acl"
  n=3
  if [ "$lines" = "$n" ] && [ -n "$other" ]; then check acl ok "base entries only, other has no access"
  else check acl fail "ACL is not exactly user, group and an empty other ($lines entries)"; fi
}
# --- exact approved launch paths ---------------------------------------------------------------
approved_sha=""
check_launch() {
  local hsha csha c
  if [ -z "$host_launch" ] || [ -z "$container_launch" ]; then check launch fail "approved host and container launch paths are not named"; return; fi
  if ! root_owned_fixed "$host_launch"; then check launch fail "host launch path $host_launch is not a root-owned fixed file"; return; fi
  if ! cmp -s -- "$host_launch" "$SCRIPT_DIR/rmd-claude-transcript-writer.sh"; then
    check launch fail "host launch path $host_launch is not the approved writer"; return
  fi
  hsha="$(sha256sum -- "$host_launch" 2>/dev/null)" || { check launch fail "launch digest unreadable"; return; }
  approved_sha="${hsha%% *}"
  for c in ${containers[@]+"${containers[@]}"}; do
    csha="$(docker exec "$c" sha256sum -- "$container_launch" 2>/dev/null)" || { check launch fail "container $c launch path unreadable"; return; }
    if [ "${csha%% *}" != "$approved_sha" ]; then check launch fail "container $c launch path is not the approved writer"; return; fi
  done
  check launch ok "host $host_launch and ${#containers[@]} container(s) run the approved writer"
}
# --- the cgroup that owns the writers and their descendants -------------------------------------
check_cgroups() {
  local cg procs content seen=0
  if [ "${#cgroups[@]}" = 0 ]; then check cgroup fail "no writer cgroup is named (unverified)"; return; fi
  for cg in "${cgroups[@]}"; do
    if [ ! -d "$cg" ] || [ -L "$cg" ]; then check cgroup fail "cgroup $cg is unreadable"; return; fi
    while IFS= read -r -d '' procs; do
      seen=1
      content="$(cat -- "$procs" 2>/dev/null)" || { check cgroup fail "member list $procs is unreadable"; return; }
      if [ -n "$content" ]; then check cgroup fail "a writer process is still in cgroup $cg"; return; fi
    done < <(find -P "$cg" -name cgroup.procs -print0 2>/dev/null)
  done
  if [ "$seen" = 1 ]; then check cgroup ok "${#cgroups[@]} cgroup(s) hold no process"; else check cgroup fail "no cgroup lists its members (unverified)"; fi
}
# --- a retained descriptor or current directory, by link metadata alone ------------------------
check_descriptors() {
  local link target p roots=() hit=""
  [ -d "$proc" ] || { check descriptor fail "process table $proc is unreadable (unverified)"; return; }
  roots=("$real" "$store")
  for p in ${aliases[@]+"${aliases[@]}"}; do roots+=("$p"); done
  [ -n "$container_store" ] && roots+=("$container_store")
  for link in "$proc"/[0-9]*/fd/* "$proc"/[0-9]*/cwd; do
    [ -L "$link" ] || continue
    case "$link" in "$proc/$$/"*) continue ;; esac
    target="$(readlink -- "$link" 2>/dev/null)" || continue
    for p in "${roots[@]}"; do
      case "$target" in "$p"|"$p"/*) hit="$link -> $target"; break ;; esac
    done
    [ -z "$hit" ] || break
  done
  if [ -n "$hit" ]; then check descriptor fail "a process still holds the store: $hit"; else check descriptor ok "no descriptor or current directory reaches the store"; fi
}
# --- the live runtime: containers, their images and mounts, and the approved launcher ----------
runtime_hash=""
check_runtime() {
  local c info mount facts=""
  [ "${#containers[@]}" -gt 0 ] && [ -n "$container_store" ] || { check runtime fail "no current writer container or its store path is named (unverified)"; return; }
  for c in "${containers[@]}"; do
    info="$(docker inspect -f '{{.Id}} {{.Image}} {{.State.StartedAt}}' "$c" 2>/dev/null)" || { check runtime fail "container $c cannot be inspected"; return; }
    mount="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "'"$container_store"'"}}{{.Source}}{{end}}{{end}}' "$c" 2>/dev/null)" || mount=""
    if [ "$mount" != "$real" ]; then check runtime fail "container $c does not mount this store at $container_store (${mount:-no mount})"; return; fi
    facts+="$c $info $mount"$'\n'
  done
  facts+="launch $approved_sha"$'\n'
  runtime_hash="$(printf '%s' "$facts" | sha256sum 2>/dev/null)" || { check runtime fail "runtime digest unavailable"; return; }
  runtime_hash="${runtime_hash%% *}"
  check runtime ok "fingerprint $runtime_hash"
}
# --- raw access first, then the guarded path, through a synthetic sentinel ---------------------
classify_open() { # classify_open NAME WHERE OUTPUT -> 0 when the open succeeded, 1 refused, 2 unverifiable
  case "$3" in
    *RMD-SENTINEL-OPENED*) return 0 ;;
    *"Permission denied"*) return 1 ;;
  esac
  return 2
}
raw_open_blocked() { # raw_open_blocked WHERE OUTPUT
  local rc=0
  classify_open raw "$1" "$2" || rc=$?
  case "$rc" in
    0) check raw fail "$1: a raw open of the sentinel was accepted" ; return 1 ;;
    1) return 0 ;;
    *) check raw fail "$1: the raw probe gave no verdict (unverified): ${2:-no output}"; return 1 ;;
  esac
}
check_access() {
  local sentinel="$store/$SENTINEL_NAME" out c ok=1 meta
  meta="$(stat -c '%u:%g:%a' -- "$sentinel" 2>/dev/null)" || { check raw fail "the synthetic sentinel $sentinel is missing (unverified)"; return; }
  if [ -L "$sentinel" ] || [ ! -f "$sentinel" ] || [ -z "$gid" ] || [ "$meta" != "0:$gid:660" ]; then
    check raw fail "the sentinel is not a root-owned 0660 file of the writer group ($meta)"; return
  fi
  out="$(setpriv --reuid="${RAW_USER%%:*}" --regid="${RAW_USER##*:}" --clear-groups bash -c "$OPEN_PROBE" _ "$sentinel" 2>&1)"
  raw_open_blocked host "$out" || ok=0
  for c in ${containers[@]+"${containers[@]}"}; do
    out="$(docker exec -u "$RAW_USER" "$c" bash -c "$OPEN_PROBE" _ "$container_store/$SENTINEL_NAME" 2>&1)"
    raw_open_blocked "container $c" "$out" || ok=0
  done
  [ "$ok" = 1 ] && check raw ok "host and ${#containers[@]} container(s) refuse a raw open"
  # Guarded access is the other half: a fence that blocks the writers too is not the rollout.
  # The real launcher takes the store's SHARED lock on its own descriptor, which an exclusive claim
  # held here would block forever. So an enrollment eases its claim to shared for the probes only
  # (a shared claim still excludes the archiver, which needs the exclusive lock) and must win the
  # exclusive claim back, without waiting, before any later fact or the receipt: a writer that
  # slipped in meanwhile still holds a shared lock, the regain fails and the store stays ineligible.
  ok=1
  if [ "$claim_held" = 1 ] && ! flock -n -s 6; then
    check guarded fail "the exclusive claim could not be eased to the shared one the launcher takes"; return
  fi
  out="$(CLAUDE_CONFIG_DIR="$store" timeout -k 5 "$PROBE_TIMEOUT" setpriv --reuid="$writer_uid" --regid="$gid" --groups="$gid" -- "$host_launch" "$store" bash -c "$OPEN_PROBE" _ "$sentinel" 6<&- 2>&1)"
  case "$out" in *RMD-SENTINEL-OPENED*) ;; *) check guarded fail "host: the guarded writer could not open the sentinel: ${out:-no output}"; ok=0 ;; esac
  for c in ${containers[@]+"${containers[@]}"}; do
    out="$(timeout -k 5 "$PROBE_TIMEOUT" docker exec -u "$writer_uid:$gid" "$c" "$container_launch" "$container_store" bash -c "$OPEN_PROBE" _ "$container_store/$SENTINEL_NAME" 6<&- 2>&1)"
    case "$out" in *RMD-SENTINEL-OPENED*) ;; *) check guarded fail "container $c: the guarded writer could not open the sentinel: ${out:-no output}"; ok=0 ;; esac
  done
  if [ "$claim_held" = 1 ] && ! flock -n -E 73 -x 6; then
    check guarded fail "the exclusive claim could not be regained after the probes: a writer holds the store"; ok=0
  fi
  [ "$ok" = 1 ] && check guarded ok "host and ${#containers[@]} container(s) open the sentinel through the launcher"
}
# --- the rollback must verify before any live receipt ------------------------------------------
check_rollback() {
  if [ -z "$rollback" ]; then check rollback fail "no rollback command is named (unverified)"; return; fi
  if ! root_owned_fixed "$rollback" || [ ! -x "$rollback" ]; then check rollback fail "rollback $rollback is not a root-owned executable"; return; fi
  if "$rollback" verify "$real" >/dev/null 2>&1; then check rollback ok "rollback verifies for $real"; else check rollback fail "rollback does not verify for $real"; fi
}
verify_all() {
  FAILS=0
  check_scope
  if [ "$FAILS" != 0 ]; then return; fi
  check_group
  check_mode_and_acl
  check_launch
  check_runtime
  check_access
  # After the probes, so a process they or a racing writer left behind is seen under the regained claim.
  check_cgroups
  check_descriptors
  check_rollback
}

boot_id() { local b; b="$(cat -- "$boot_file" 2>/dev/null)" || return 1; [[ "$b" =~ ^[0-9a-fA-F-]{8,}$ ]] && printf '%s\n' "$b"; }
receipt_path() { printf '%s/%s/%s\n' "${archive_root%/}" "$label" "$RECEIPT_NAME"; }

report_scope() {
  printf 'SCOPE store=%s id=%s namespaces=host,container containers=%s aliases=%s\n' \
    "${real:-$store}" "${store_id:-unknown}" "${containers[*]-}" "${aliases[*]-}"
  [ -z "$runtime_hash" ] || printf 'RUNTIME %s\n' "$runtime_hash"
}

if [ "$mode" = report ]; then
  verify_all
  report_scope
  if [ "$FAILS" = 0 ]; then echo 'RESULT eligible (report only: nothing changed, no receipt written)'; exit 0; fi
  echo "RESULT ineligible ($FAILS failed)"; exit 1
fi

# --- verify: a receipt is good only for this store, this boot and its lifetime -----------------
read_receipt() { # read_receipt FILE -> sets r_store r_lock r_boot r_runtime r_issued r_expires
  local f="$1" line n=0 meta
  r_store="" r_lock="" r_boot="" r_runtime="" r_issued="" r_expires=""
  [ -f "$f" ] && [ ! -L "$f" ] || return 1
  meta="$(stat -c '%u:%a' -- "$f" 2>/dev/null)" || return 1
  [ "$meta" = 0:400 ] || [ "$meta" = 0:600 ] || return 1
  while IFS= read -r line; do
    n=$((n + 1))
    case "$n:$line" in
      1:"rmd-enrollment-receipt v1") ;;
      2:store=*) r_store="${line#store=}" ;;
      3:lock=*) r_lock="${line#lock=}" ;;
      4:boot=*) r_boot="${line#boot=}" ;;
      5:runtime=*) r_runtime="${line#runtime=}" ;;
      6:issued=*) r_issued="${line#issued=}" ;;
      7:expires=*) r_expires="${line#expires=}" ;;
      *) return 1 ;;
    esac
  done <"$f"
  [ "$n" = 7 ] && [[ "$r_store" =~ ^[0-9]+:[0-9]+$ && "$r_lock" =~ ^[0-9]+:[0-9]+$ && "$r_issued" =~ ^[0-9]+$ && "$r_expires" =~ ^[0-9]+$ ]] &&
    [[ "$r_runtime" =~ ^[0-9a-f]{64}$ ]]
}
receipt_valid() { # receipt_valid -> 0 only for an unexpired, same-boot receipt of this exact store
  local ids now boot
  read_receipt "$(receipt_path)" || { echo 'receipt missing or malformed'; return 1; }
  ids="$(enrollment_ids)" || { echo 'store enrollment is not intact'; return 1; }
  [ "$r_store" = "${ids%% *}" ] && [ "$r_lock" = "${ids#* }" ] || { echo 'receipt names another store'; return 1; }
  boot="$(boot_id)" || { echo 'boot identity unreadable'; return 1; }
  [ "$r_boot" = "$boot" ] || { echo 'receipt belongs to another boot'; return 1; }
  now="$(date +%s)"
  [ "$r_expires" -gt "$r_issued" ] && [ $(( r_expires - r_issued )) -le "$MAX_TTL" ] || { echo 'receipt lifetime is out of bounds'; return 1; }
  [ "$now" -lt "$r_expires" ] && [ "$now" -ge "$r_issued" ] || { echo 'receipt is expired or not yet valid'; return 1; }
  echo "receipt valid until $r_expires"
}
if [ "$mode" = verify ]; then
  [ -d "$store" ] && [ ! -L "$store" ] || { echo 'receipt invalid: store is not a real directory'; exit 1; }
  if why="$(receipt_valid)"; then echo "$why"; exit 0; fi
  echo "receipt invalid: $why"; exit 1
fi

# --- enroll: root only, the exclusive claim held from the first recheck to the receipt ---------
if [ "$(id -u 2>/dev/null)" != 0 ]; then echo 'enroll refused: only root may publish a receipt' >&2; exit 77; fi
if [ -L "${archive_root%/}" ] || [ ! -d "${archive_root%/}" ]; then echo 'enroll refused: the archive root is not a real directory' >&2; exit 78; fi
case "$(cd -P -- "$archive_root" 2>/dev/null && pwd -P)/" in
  "$(cd -P -- "$store" 2>/dev/null && pwd -P)"/*) echo 'enroll refused: the archive root is inside the store' >&2; exit 78 ;;
esac
if [[ ! "$runtime_expect" =~ ^[0-9a-f]{64}$ ]]; then echo 'enroll refused: --runtime must be the RUNTIME a report printed' >&2; exit 78; fi
if ! ids="$(enrollment_ids)"; then echo 'enroll refused: the store is not enrolled for writer coordination' >&2; exit 75; fi
exec 6<"$store/$LOCK_NAME" || { echo 'enroll refused: the store lock cannot be opened' >&2; exit 75; }
rc=0
flock -n -E 73 6 || rc=$?
if [ "$rc" != 0 ]; then echo "enroll refused: the exclusive claim on the store is not available ($rc)" >&2; exit 75; fi
if [ "$store/$LOCK_NAME" -ef /dev/fd/6 ] && ids2="$(enrollment_ids)" && [ "$ids2" = "$ids" ]; then :
else echo 'enroll refused: the claimed lock is not the provisioned one' >&2; exit 75; fi
claim_held=1

verify_all
report_scope
if [ "$FAILS" != 0 ]; then echo "RESULT ineligible ($FAILS failed): no receipt written"; exit 1; fi
if [ "$runtime_hash" != "$runtime_expect" ]; then
  echo "RESULT ineligible: the runtime changed since the report ($runtime_hash, not $runtime_expect): no receipt written"; exit 1
fi
boot="$(boot_id)" || { echo 'RESULT ineligible: boot identity unreadable: no receipt written'; exit 1; }
dest="$(receipt_path)"
if [ -e "$dest" ] || [ -L "$dest" ]; then
  if read_receipt "$dest" && [ "$r_store" != "${ids%% *}" ] && [ "$(date +%s)" -lt "$r_expires" ]; then
    echo 'RESULT ineligible: an unexpired receipt of another store holds this label: no receipt written'; exit 1
  fi
  [ ! -L "$dest" ] || { echo 'RESULT ineligible: the receipt path is a symlink: no receipt written'; exit 1; }
fi
now="$(date +%s)"
tmp="$dest.tmp.$$"
if ! { umask 077; mkdir -p -- "$(dirname -- "$dest")" &&
  printf 'rmd-enrollment-receipt v1\nstore=%s\nlock=%s\nboot=%s\nruntime=%s\nissued=%s\nexpires=%s\n' \
    "${ids%% *}" "${ids#* }" "$boot" "$runtime_hash" "$now" "$((now + ttl))" >"$tmp" &&
  { sync -- "$tmp" 2>/dev/null || sync; } && mv -fT -- "$tmp" "$dest"; }; then
  rm -f -- "$tmp"; echo 'RESULT ineligible: the receipt could not be written atomically: no receipt written'; exit 1
fi
echo "RESULT enrolled: receipt $dest valid until $((now + ttl))"
exit 0
