#!/bin/bash
# deploy/mac/tmp-reclaim.sh — reclaim session scratch from /private/tmp on the operator Mac.
#
# WHY: on 2026-09-23 the Mac filled to 0 bytes free. 33 GB of /private/tmp was checkouts and scratch
# that interactive sessions made (remudero-*, wt-*, pr*-fix, ...) and never removed. lib/tmp.ts only
# sweeps rmd's own `rmd-*` dirs, and this Mac rarely reboots, so nothing else ever cleared them.
#
#   deploy/mac/tmp-reclaim.sh            # dry run: what would go, and how much
#   deploy/mac/tmp-reclaim.sh --apply    # delete it (what the scheduled job runs)
#
# It only touches entries OWNED BY THE ACCOUNT RUNNING IT, so each Mac account schedules its own copy
# (deploy/mac/install-tmp-reclaim.sh). It NEVER deletes recent paths, Claude/macOS names, symlinks,
# mixed-owner paths, Git checkouts/worktrees, scheduled log/lock files, or paths with process/CWD/open
# use or an incomplete safety scan. Those paths are recorded for review instead of silently skipped.
#
# The age window is always six hours for BOTH mtime and ctime, regardless of free space.
# Restored/backdated files are recent when their kernel change time is recent. Each account runs its own hourly
# sweep; ownership, process/CWD/open-file, symlink, and Git checks below still fail closed. Old
# regular log files are eligible too, except when the current crontab schedules that path or any
# safety check is uncertain.

# ~/.config/remudero/janitor.conf is an account-owned Git-format file (mode 0600):
#   [janitor]
#     operatorAccount = craigoley
#     ownerRemote = github.com/craigoley
# ownerRemote is the literal host/owner used for Remudero repository URLs.
rmd_janitor_setting() {
  local config="$1" key="$2" fallback="$3" value status
  value=$(git config --no-includes --file "$config" --get "janitor.$key")
  status=$?
  case "$status" in 0) ;; 1) value=$fallback ;; *) return 2 ;; esac
  case "$key:$value" in
    operatorAccount:*) [[ "$value" =~ ^[A-Za-z0-9._-]+$ ]] || return 2 ;;
    ownerRemote:*) [[ "$value" =~ ^[A-Za-z0-9.-]+/[A-Za-z0-9._-]+$ ]] || return 2 ;;
  esac
  printf '%s\n' "$value"
}

rmd_janitor_private_config() {
  local config="$1" account="$2" path mode mask=077
  [ -f "$config" ] || return 1
  for path in "$config" "${config%/*}" "$account/.config" "$account"; do
    [ -O "$path" ] && [ ! -L "$path" ] || return 1
    mode=$(stat -f '%Lp' "$path" 2>/dev/null) || mode=$(stat -c '%a' "$path" 2>/dev/null) || return 1
    case "$mode" in ''|*[!0-7]*) return 1 ;; esac
    [ "$((8#$mode & mask))" -eq 0 ] || return 1
    mask=022
  done
}

rmd_janitor_origin_matches() {
  local url="$1" owner_remote="$2" repo="$3"
  case "$url" in
    *"${owner_remote%/*}"[:/]"${owner_remote##*/}/$repo"|*"${owner_remote%/*}"[:/]"${owner_remote##*/}/$repo.git") return 0 ;;
    *) return 1 ;;
  esac
}

# The full janitor reads these values without running the temp sweep.
if [ "${1:-}" = --read-janitor-config ]; then
  [ "$#" = 4 ] || exit 2
  config="$2/.config/remudero/janitor.conf"
  rmd_janitor_private_config "$config" "$2" || exit 2
  operator=$(rmd_janitor_setting "$config" operatorAccount "$3") || exit 2
  owner_remote=$(rmd_janitor_setting "$config" ownerRemote "$4") || exit 2
  printf '%s\t%s\n' "$operator" "$owner_remote"
  exit 0
fi

set -u
# Cron supplies /usr/bin:/bin, while macOS installs lsof under /usr/sbin.
# Append system tools without changing caller precedence or trusting user package bins.
export PATH="${PATH:-/usr/bin:/bin}:/usr/sbin:/sbin"
shopt -s nullglob
SEED_GUARD_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [ -f "$SEED_GUARD_DIR/dependency-seed-guard.sh" ]; then
  # shellcheck source=deploy/dependency-seed-guard.sh
  source "$SEED_GUARD_DIR/dependency-seed-guard.sh"
elif [ -f "$SEED_GUARD_DIR/../dependency-seed-guard.sh" ]; then
  # shellcheck source=deploy/dependency-seed-guard.sh
  source "$SEED_GUARD_DIR/../dependency-seed-guard.sh"
else
  rmd_dependency_seed_risk() { echo 'dependency seed guard unavailable'; return 0; }
fi

APPLY=0
TSX_ONLY=0
REFRESH_ONLY=0
for option in "$@"; do
  case "$option" in --apply) APPLY=1 ;; --dry-run) APPLY=0 ;; --tsx-only) TSX_ONLY=1 ;;
    --refresh-install) REFRESH_ONLY=1 ;;
    *) printf 'unknown cleanup option: %s\n' "$option" >&2; exit 2 ;;
  esac
done
REFRESH_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)

# Replace the code in this install folder with `origin/main` of the checkout that its installer
# recorded in `install-source`. Both installed layouts hold this file, and remudero-janitor.sh calls
# it with --refresh-install. It reads only the ref as the checkout last fetched it: no fetch, and
# never a file of the working tree. Any read that fails keeps every installed file. The pass that
# calls it keeps the code it started with; the next pass runs the new code.
rmd_janitor_refresh() ( # $1 = 1 to install, 0 to report only
  set -o pipefail
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY
  kept() { printf 'janitor refresh: kept (%s)\n' "$1"; exit 0; }
  dir=$REFRESH_DIR record="$REFRESH_DIR/install-source"
  [ -n "$dir" ] || kept 'install folder unreadable'
  [ -f "$record" ] && [ ! -L "$record" ] && [ -r "$record" ] || kept "no install-source record in $dir"
  [ -O "$dir" ] && [ -O "$record" ] || kept "install folder owned by another account: $dir"
  local account config owner_remote=github.com/craigoley
  account=$(cd "${REMUDERO_JANITOR_ACCOUNT_HOME:-$HOME}" && pwd -P) || kept 'account home unreadable'
  config="$account/.config/remudero/janitor.conf"
  if [ -e "$config" ] || [ -L "$config" ]; then
    rmd_janitor_private_config "$config" "$account" || kept "unsafe janitor config: $config"
    owner_remote=$(rmd_janitor_setting "$config" ownerRemote "$owner_remote") || kept "invalid janitor config: $config"
  else
    printf 'janitor config: missing %s; using built-in values\n' "$config"
  fi
  checkout='' layout='' origin=''
  while IFS='=' read -r key value || [ -n "$key" ]; do
    case "$key" in checkout) checkout=$value ;; layout) layout=$value ;; origin) origin=$value ;; esac
  done < "$record"
  case "$checkout" in /*) ;; *) kept 'install-source names no absolute checkout' ;; esac
  guards='workspace-retirement-guard.sh:deploy/workspace-retirement-guard.sh'
  cache='dependency-seed-guard.sh:deploy/dependency-seed-guard.sh tmp-reclaim.sh:deploy/mac/tmp-reclaim.sh cache-reclaim.py:deploy/mac/cache-reclaim.py'
  janitor='preserve-retire.py:deploy/mac/preserve-retire.py remudero-janitor.sh:deploy/mac/remudero-janitor.sh'
  case "$layout" in
    home-bin) installer=deploy/mac/install-janitor.sh files="$guards $cache $janitor" ;;
    shared) installer=deploy/mac/install-janitor.sh files="$guards $cache $janitor"
      [ "${dir##*/}" = remudero-mac ] || kept "shared layout outside a remudero-mac folder: $dir" ;;
    application-support) installer=deploy/mac/install-tmp-reclaim.sh files=$cache
      support=$(cd "$HOME/Library/Application Support/remudero" 2>/dev/null && pwd -P)
      [ "$support" = "$dir" ] || kept "application-support layout outside $HOME/Library/Application Support/remudero" ;;
    *) kept "install-source names an unknown layout: ${layout:-none}" ;;
  esac
  [ -d "$checkout" ] && [ -O "$checkout" ] || kept "checkout unreadable or owned by another account: $checkout"
  g() { git -C "$checkout" "$@"; }
  current=$(g remote get-url origin 2>/dev/null) || kept "checkout has no readable origin: $checkout"
  [ "$current" = "$origin" ] || kept "checkout origin $current is not the recorded origin ${origin:-none}"
  rmd_janitor_origin_matches "$origin" "$owner_remote" remudero || kept "origin is not the remudero repository: $origin"
  commit=$(g rev-parse --verify --quiet 'refs/remotes/origin/main^{commit}' 2>/dev/null) || kept "origin/main unreadable in $checkout"
  for pair in $files "installer:$installer"; do
    g cat-file -e "$commit:${pair#*:}" 2>/dev/null || kept "source set at origin/main is not complete: ${pair#*:} missing"
  done
  changed=()
  for pair in $files; do
    name=${pair%%:*}
    new=$(g rev-parse --verify --quiet "$commit:${pair#*:}") || kept "origin/main unreadable: ${pair#*:}"
    old=absent
    if [ -e "$dir/$name" ]; then old=$(g hash-object --no-filters -- "$dir/$name") || kept "installed file unreadable: $name"; fi
    [ "$old" = "$new" ] || changed+=("$name $old -> $new")
  done
  short=${commit:0:12}
  [ "${#changed[@]}" -gt 0 ] || { printf 'janitor refresh: current at %s\n' "$short"; exit 0; }
  if [ "$1" != 1 ]; then
    printf 'janitor refresh: would install %d files from %s\n' "${#changed[@]}" "$short"
    printf 'janitor refresh: would replace %s\n' "${changed[@]}"
    exit 0
  fi
  stage=$(mktemp -d "${TMPDIR:-/tmp}/rmd-janitor-refresh.XXXXXX") || kept 'temporary folder unavailable'
  trap 'rm -rf "$stage"' EXIT
  g archive --format=tar "$commit" -- deploy/workspace-retirement-guard.sh deploy/dependency-seed-guard.sh deploy/mac \
    | tar -xf - -C "$stage" || kept "git archive of $short failed"
  # An installer without a code-only mode would rewrite the schedule; never run one.
  grep -q -- '--code-only)' "$stage/$installer" || kept "$installer at $short has no code-only mode"
  case "$layout" in
    home-bin) out=$(REMUDERO_JANITOR_INSTALL_DIR="$dir" bash "$stage/$installer" --code-only 2>&1) ;;
    shared) out=$(bash "$stage/$installer" --shared-root "${dir%/*}" --code-only 2>&1) ;;
    *) out=$(bash "$stage/$installer" --code-only 2>&1) ;;
  esac || { printf 'janitor refresh: failed (installer exit %s: %s)\n' "$?" "${out##*$'\n'}"; exit 0; }
  for pair in $files; do
    name=${pair%%:*}
    [ "$(g hash-object --no-filters -- "$dir/$name" 2>/dev/null)" = "$(g rev-parse "$commit:${pair#*:}")" ] ||
      { printf 'janitor refresh: failed (%s differs from %s after the install)\n' "$name" "$short"; exit 0; }
  done
  printf 'janitor refresh: replaced %s\n' "${changed[@]}"
  printf 'janitor refresh: installed %d files from %s\n' "${#changed[@]}" "$short"
)
if [ "$REFRESH_ONLY" = 1 ]; then rmd_janitor_refresh "$APPLY"; exit 0; fi
ROOT="${RMD_RECLAIM_ROOT:-/private/tmp}"
SESSION_ROOT="${RMD_RECLAIM_SESSION_ROOT:-$HOME/Remudero/.session-scratch}"
REPORT="${RMD_RECLAIM_REPORT:-$HOME/Library/Logs/remudero/tmp-reclaim-kept.txt}"
ME=$(id -un)
if [ "$(uname)" = Darwin ]; then owner() { stat -f %Su "$1"; }; else owner() { stat -c %U "$1"; }; fi
AGE_MIN=360

# Preserve log paths used by recurring jobs. If the crontab cannot be read, fail closed for logs.
CRON_READ_OK=0
CRON_TEXT=""
if command -v crontab >/dev/null 2>&1; then
  CRON_OUTPUT=$(crontab -l 2>&1); CRON_STATUS=$?
  if [ "$CRON_STATUS" -eq 0 ]; then
    CRON_TEXT="$CRON_OUTPUT"; CRON_READ_OK=1
  elif printf '%s\n' "$CRON_OUTPUT" | grep -F 'no crontab for' >/dev/null 2>&1; then
    CRON_READ_OK=1
  fi
fi

# Free space is reported for context only; it never changes the fixed six-hour age window.
if [ -n "${RMD_RECLAIM_FREE_PCT:-}" ]; then
  FREE_PCT=$RMD_RECLAIM_FREE_PCT
else
  read -r total avail < <(df -k "$ROOT" 2>/dev/null | awk 'NR==2 {print $2, $4}')
  case "${total:-x}${avail:-x}" in
    *[!0-9]*) FREE_PCT=unknown ;;
    *) if [ "$total" -gt 0 ]; then FREE_PCT=$(( avail * 100 / total )); else FREE_PCT=unknown; fi ;;
  esac
fi
case "$FREE_PCT" in
  ""|*[!0-9]*) FREE_PCT=unknown ;;
  *) : ;;
esac
BEFORE_AVAIL_KB=$(df -k "$ROOT" 2>/dev/null | awk 'NR==2 {print $4}')
# tsx's transpile cache is regenerable, so it follows the same fixed six-hour window.
TSX_AGE_MIN=$AGE_MIN
TSX_FIND="${RMD_RECLAIM_TSX_FIND:-find}"
LSOF_CMD="${RMD_RECLAIM_LSOF:-$(command -v lsof 2>/dev/null || printf '/usr/sbin/lsof')}"
# lsof's stderr is kept apart from its findings: a mount it cannot stat (another account's
# CoreDevice DeviceFS, a session's private disk image) makes it warn on every call.
LSOF_ERR=$(mktemp "${TMPDIR:-/tmp}/tmp-reclaim-lsof.XXXXXX") || { echo 'lsof stderr file unavailable' >&2; exit 2; }
trap 'rm -f "$LSOF_ERR"' EXIT
# Names that long-running host services own. Extend per account, one shell glob per line,
# in ~/.config/remudero/tmp-reclaim-keep (or RMD_RECLAIM_KEEP_FILE).
# `rmd-test-slots` is the shared slot folder of src/lib/test-slot.ts: its holders mark use with
# `slot-<n>.json` records, never a lock or pid file, so its name alone must hold it.
KEEP_NAMES=('openclaw*' 'ollama*' 'rmd-test-slots')
KEEP_FILE="${RMD_RECLAIM_KEEP_FILE:-$HOME/.config/remudero/tmp-reclaim-keep}"
if [ -f "$KEEP_FILE" ]; then
  while IFS= read -r keep_name || [ -n "$keep_name" ]; do
    case "$keep_name" in ''|'#'*) continue ;; esac
    KEEP_NAMES+=("$keep_name")
  done < "$KEEP_FILE"
fi
if [ -n "${TMPDIR:-}" ]; then
  TSX_TMP_ROOT="${TMPDIR%/}"
elif [ "$(uname)" = Darwin ]; then
  TSX_TMP_ROOT="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || printf '/tmp')"
else
  TSX_TMP_ROOT="/tmp"
fi
TSX_PRUNED_N=0; TSX_SKIPPED=0; ENTRY_GONE_K=''
del_k=0; del_n=0; risky=(); risky_n=0
session_del_k=0; session_del_n=0; session_file_n=0; session_file_k=0
RECLAIM_STATUS=0
DECISION_HOME="$HOME"
[ "$TSX_ONLY" != 1 ] || DECISION_HOME="${REMUDERO_JANITOR_ACCOUNT_HOME:-$HOME}"
REMUDERO_JANITOR_DECISION_LOG="${REMUDERO_JANITOR_DECISION_LOG:-$DECISION_HOME/.local/state/remudero/janitor-decisions.tsv}"
case "$REMUDERO_JANITOR_DECISION_LOG" in
  /*) ;;
  *) REMUDERO_JANITOR_DECISION_LOG="$PWD/$REMUDERO_JANITOR_DECISION_LOG" ;;
esac
export REMUDERO_JANITOR_DECISION_LOG
DECISION_PASS_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
DECISION_LOG_ID=""
FAILED_RECEIPTS=()
# Receipt writing needs only the system Python. Keep caller-specific Python
# wrappers on the Node compile-cache delegation, which uses its own scan policy.
RECEIPT_PYTHON=$(command -p -v python3 || printf '%s\n' python3)

path_receipt() {
  local path="$1" action="${2:-decided}" identity failed
  for failed in "${FAILED_RECEIPTS[@]+"${FAILED_RECEIPTS[@]}"}"; do
    [ "$failed" != "$path" ] || return 1
  done
  if identity=$("$RECEIPT_PYTHON" -I "$SEED_GUARD_DIR/cache-reclaim.py" --record-temp-decision \
      "$path" "$DECISION_PASS_ID" "$DECISION_LOG_ID" "$action" 2>&1) && [ -n "$identity" ]; then
    DECISION_LOG_ID="$identity"
    return 0
  fi
  printf '%s\n' "$identity" >&2
  if [ "$action" = decided ]; then
    report_risk 'decision receipt unavailable' "$path"
    FAILED_RECEIPTS+=("$path")
  fi
  RECLAIM_STATUS=2
  return 1
}

report_risk() {
  local reason="$1" path="$2"
  risky+=("$reason | $path")
  risky_n=$((risky_n + 1))
  printf 'KEEP RISKY (%s): %s\n' "$reason" "$path"
}

# Return a reason when the path is scheduled output or scheduling status is uncertain.
scheduled_log_risk() {
  local path="$1" alias
  case "$path" in /*) ;; *) path="$ROOT_REAL/${path#./}" ;; esac
  [ "$CRON_READ_OK" = 1 ] || { echo 'crontab unavailable; scheduled-log status unknown'; return 0; }
  case "$CRON_TEXT" in
    *"$path"*) echo 'scheduled log path referenced by crontab'; return 0 ;;
  esac
  if [ "$ROOT_REAL" = /private/tmp ]; then
    alias="/tmp/${path##*/}"
    case "$CRON_TEXT" in
      *"$alias"*) echo 'scheduled /tmp log path referenced by crontab'; return 0 ;;
    esac
  fi
  return 1
}

# Succeed when lsof's last stderr leaves `path` unverified. A "can't stat()" warning for a
# mount outside `path` says nothing about it; one for a mount inside or above it does, and
# any other message is unexplained.
lsof_warning_covers() {
  awk -v p="$1" '
    /^lsof: WARNING: can.t stat\(\) [^ ]+ file system \// {
      m = $0; sub(/^lsof: WARNING: can.t stat\(\) [^ ]+ file system /, "", m)
      if (m == p || index(m, p "/") == 1 || index(p, m "/") == 1) bad = 1
      next
    }
    /^[ \t]+Output information may be incomplete\.$/ { next }
    /^[ \t]+assuming "dev=[0-9A-Fa-fx]+" from mount table$/ { next }
    NF { bad = 1 }
    END { exit !bad }
  ' "$LSOF_ERR"
}

# Return success when activity is found or cannot be ruled out. Process args
# catch explicit paths; CWD and descriptor scans catch relative/open use.
path_is_live_or_unknown() {
  local path="$1" ps_text cwd_text open_text status alt cwd_target
  # lsof and ps print absolute paths, so a ROOT-relative "./entry" is matched by its real path.
  case "$path" in /*) ;; *) path="$ROOT_REAL/${path#./}" ;; esac
  if ! ps_text=$(ps -A -ww -o command= 2>/dev/null); then
    echo 'process list unavailable'; return 0
  fi
  if printf '%s\n' "$ps_text" | grep -F -- "$path" >/dev/null; then
    echo 'process command references path'; return 0
  fi
  case "$path" in /private/tmp|/private/tmp/*)
    alt="/tmp${path#/private/tmp}"
    if printf '%s\n' "$ps_text" | grep -F -- "$alt" >/dev/null; then
      echo 'process command references /tmp alias'; return 0
    fi
    ;;
  esac
  if ! command -v "$LSOF_CMD" >/dev/null 2>&1; then
    echo 'lsof unavailable'; return 0
  fi
  if [ -d "$path" ]; then
    cwd_target="$path"
  elif [ "${path%/*}" != "$ROOT_REAL" ]; then
    cwd_target="${path%/*}"
  else
    # The sweeper itself is cwd=$ROOT while scanning top-level files.
    cwd_target="$path"
  fi
  cwd_text=$("$LSOF_CMD" -nP -a -d cwd -Fn 2>"$LSOF_ERR"); status=$?
  if [ "$status" -ne 0 ] || lsof_warning_covers "$cwd_target"; then
    echo 'cwd scan unavailable'; return 0
  fi
  if printf '%s\n' "$cwd_text" | awk -v p="$cwd_target" '/^n/ { x=substr($0,2); if (x==p || index(x,p "/")==1) found=1 } END { exit !found }'; then
    echo 'process working directory is inside path'; return 0
  fi
  case "$cwd_target" in /private/tmp|/private/tmp/*)
    if printf '%s\n' "$cwd_text" | awk -v p="/tmp${cwd_target#/private/tmp}" '/^n/ { x=substr($0,2); if (x==p || index(x,p "/")==1) found=1 } END { exit !found }'; then
      echo 'process working directory uses /tmp alias'; return 0
    fi
    ;;
  esac
  if [ -d "$path" ]; then
    open_text=$("$LSOF_CMD" -nP -Fn +D "$path" 2>"$LSOF_ERR"); status=$?
  else
    open_text=$("$LSOF_CMD" -nP -Fn "$path" 2>"$LSOF_ERR"); status=$?
  fi
  if [ -n "$open_text" ] || [ "$status" -gt 1 ] || lsof_warning_covers "$path"; then
    echo 'open file or lsof scan uncertain'; return 0
  fi
  return 1
}

# Descendant symlinks are never followed. They are safe to unlink with stale
# scratch only when their target is in the candidate, or when a dangling alias
# names a path within ROOT. Existing sibling or external targets remain risky.
symlink_risk() {
  local tree="$1" tree_real link_scan status
  [ -d "$tree" ] || return 1
  tree_real=$(cd "$tree" 2>/dev/null && pwd -P)
  [ -n "$tree_real" ] || { echo 'symlink parent could not be resolved'; return 0; }
  # The shell body is intentionally passed literally to find's child process.
  # shellcheck disable=SC2016
  link_scan=$(find "$tree" -xdev -type l -exec /bin/sh -c '
    candidate="$1"; cleanup_root="$2"; shift 2
    for link do
      target=$(readlink "$link") || { echo "symlink target unreadable: $link"; exit 1; }
      case "/$target/" in
        */../*|*/./*) echo "contains symlink with path traversal: $link -> $target"; exit 1 ;;
      esac
      case "$target" in
        /*) target_path="$target" ;;
        *)
          link_parent=$(cd "$(dirname "$link")" 2>/dev/null && pwd -P) || { echo "symlink parent unavailable: $link"; exit 1; }
          target_path="$link_parent/$target"
          ;;
      esac
      if [ "$cleanup_root" = /private/tmp ]; then
        case "$target_path" in /tmp/*) target_path="/private/tmp/${target_path#/tmp/}" ;; esac
      fi
      # A dangling link into a part of this same tree that is already gone is removed with it.
      case "$target_path" in "$candidate"/*) [ -e "$target_path" ] || [ -L "$target_path" ] || continue ;; esac
      target_parent=$(cd "$(dirname "$target_path")" 2>/dev/null && pwd -P) || { echo "symlink target parent unavailable: $link -> $target"; exit 1; }
      target_real="$target_parent/${target_path##*/}"
      [ ! -L "$target_path" ] || { echo "symlink chain is unverified: $link -> $target"; exit 1; }
      case "$target_real" in
        "$candidate"|"$candidate"/*) ;;
        "$cleanup_root"|"$cleanup_root"/*)
          if [ -e "$target_path" ] || [ -L "$target_path" ]; then
            echo "contains symlink to another live temp entry: $link -> $target"
            exit 1
          fi
          ;;
        *) echo "contains symlink outside cleanup root: $link -> $target"; exit 1 ;;
      esac
    done
  ' sh "$tree_real" "$ROOT_REAL" {} + 2>&1); status=$?
  if [ "$status" -ne 0 ]; then
    [ -n "$link_scan" ] || link_scan='symlink scan unavailable'
    echo "$link_scan"
    return 0
  fi
  return 1
}

# Keep rules protect a matching entry, its contents, and any tree removed with it.
kept_name_risk() {
  local path="$1" parent keep_name found status names=()
  case "$path" in /*) ;; *) path="$ROOT_REAL/${path#./}" ;; esac
  parent="$path"
  while [ "$parent" != / ]; do
    for keep_name in "${KEEP_NAMES[@]}"; do
      # shellcheck disable=SC2254 # keep names are globs by design
      case "${parent##*/}" in $keep_name) echo "kept host-service name ($keep_name)"; return 0 ;; esac
    done
    parent=${parent%/*}; [ -n "$parent" ] || parent=/
  done
  for keep_name in "${KEEP_NAMES[@]}"; do
    [ "${#names[@]}" -eq 0 ] || names+=(-o)
    names+=(-name "$keep_name")
  done
  found=$(find "$path" -xdev \( "${names[@]}" \) -print -quit 2>/dev/null); status=$?
  [ "$status" -eq 0 ] || { echo 'keep-name scan unavailable'; return 0; }
  [ -z "$found" ] || { echo "contains kept host-service name: $found"; return 0; }
  return 1
}

# Test suites leave temp trees of fixture repositories that were never meant to
# be published: no remote at all, or only a path remote to another fixture in
# the same tree. Their history exists nowhere else by design. Print the first
# repository that could hold real work (a network remote, a store or remote
# outside this tree, unreadable config) and return success; return 1 when
# every repository inside is such a fixture.
fixture_git_risk() {
  local tree="$1" marker repo line url target gitdir status markers
  tree=$(cd "$tree" 2>/dev/null && pwd -P) || { printf '%s' "$1"; return 0; }
  markers=$(find "$tree" -xdev -name .git -print 2>/dev/null); status=$?
  [ "$status" -eq 0 ] && [ -n "$markers" ] || { printf '%s' "$tree"; return 0; }
  # Spend reservations, ledgers and other state never make a tree a fixture.
  line=$(find "$tree" -xdev \( -name 'openweight-allowance*' -o -name 'ledger' -o -name 'ledger.*' -o -name '*.ndjson' -o -name '*.sqlite*' \) -print -quit 2>/dev/null); status=$?
  [ "$status" -eq 0 ] && [ -z "$line" ] || { printf '%s' "${line:-$tree}"; return 0; }
  while IFS= read -r marker; do
    repo=${marker%/.git}
    if [ -f "$marker" ] && [ ! -L "$marker" ]; then
      IFS= read -r line < "$marker" 2>/dev/null || { printf '%s' "$marker"; return 0; }
      gitdir=${line#gitdir: }
      case "$gitdir" in /*) ;; *) gitdir="$repo/$gitdir" ;; esac
      gitdir=$(cd "$gitdir" 2>/dev/null && pwd -P) || { printf '%s' "$marker"; return 0; }
      case "$gitdir" in "$tree"/*) ;; *) printf '%s' "$marker"; return 0 ;; esac
    elif [ ! -d "$marker" ] || [ -L "$marker" ]; then printf '%s' "$marker"; return 0
    else gitdir=$(cd "$marker" 2>/dev/null && pwd -P) || { printf '%s' "$marker"; return 0; }
    fi
    # Only a repository Git can open as exactly this .git qualifies; a bare or
    # half-made .git stand-in holds the tree.
    line=$(GIT_CEILING_DIRECTORIES="${repo%/*}" git -C "$repo" rev-parse --absolute-git-dir 2>/dev/null) || { printf '%s' "$marker"; return 0; }
    line=$(cd "$line" 2>/dev/null && pwd -P) || { printf '%s' "$marker"; return 0; }
    [ "$line" = "$gitdir" ] || { printf '%s' "$marker"; return 0; }
    line=$(GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$repo" config --get-regexp '^remote\..*\.(url|pushurl)$' 2>/dev/null); status=$?
    [ "$status" -le 1 ] || { printf '%s' "$marker"; return 0; }
    while read -r _ url; do
      [ -n "$url" ] || continue
      case "$url" in *://*|*@*:*) [ "${url#file://}" != "$url" ] || { printf '%s' "$marker"; return 0; } ;; esac
      target=${url#file://}
      case "$target" in /*) ;; *) target="$repo/$target" ;; esac
      target=$(cd "$target" 2>/dev/null && pwd -P) || { printf '%s' "$marker"; return 0; }
      case "$target" in "$tree"/*) ;; *) printf '%s' "$marker"; return 0 ;; esac
    done <<< "$line"
  done <<< "$markers"
  return 1
}

# Print a reason and return success if a path must be retained.
artifact_risk() {
  local path="$1" found status owner_name structure_only="${2:-0}" top
  if found=$(rmd_dependency_seed_risk "$path"); then echo "$found"; return 0; fi
  [ ! -L "$path" ] || { echo 'symbolic link'; return 0; }
  owner_name=$(owner "$path" 2>/dev/null)
  [ "$owner_name" = "$ME" ] || { echo "owned by ${owner_name:-unknown}"; return 0; }
  if found=$(kept_name_risk "$path"); then echo "$found"; return 0; fi
  found=$(find "$path" -xdev ! -user "$ME" -print -quit 2>/dev/null); status=$?
  [ "$status" -eq 0 ] || { echo 'ownership scan unavailable'; return 0; }
  [ -z "$found" ] || { echo "contains foreign-owned content: $found"; return 0; }
  if [ -d "$path" ]; then
    if found=$(symlink_risk "$path"); then echo "$found"; return 0; fi
  fi
  found=$(find "$path" -xdev -name .git -print -quit 2>/dev/null); status=$?
  [ "$status" -eq 0 ] || { echo 'Git metadata scan unavailable'; return 0; }
  if [ -n "$found" ]; then
    # Only whole-tree retirement of a top-level temp entry can use the fixture exception;
    # leaf pruning, session scratch and anything nested keep every checkout.
    case "$path" in "${TEMP_ROOT_REAL:-/-}"/*/*|./*/*) top=0 ;; "${TEMP_ROOT_REAL:-/-}"/*|./*) top=1 ;; *) top=0 ;; esac
    [ "$structure_only" = 0 ] && [ "${ROOT_REAL:-}" = "${TEMP_ROOT_REAL:-}" ] && [ "$top" = 1 ] && ! found=$(fixture_git_risk "$path") || {
      echo "Git checkout/worktree: $found"; return 0; }
  fi
  case "${path##*/}" in
    claude-*|com.apple.*|launchd*|powerlog|.X*|.font-unix|.ICE-unix) echo 'protected Claude/macOS temp name'; return 0 ;;
  esac
  case "${path##*/}" in
    .env|.env.*|*password*|*secret*|*token*|*credential*|*keychain*|*.pem|*.p12|*.pfx|*.keytab|id_rsa*|id_ed25519*) echo 'credential-like filename'; return 0 ;;
    *.log)
      [ -f "$path" ] || { echo 'log-like path is not a regular file'; return 0; }
      if found=$(scheduled_log_risk "$path"); then echo "$found"; return 0; fi
      ;;
    *.lock|*.pid|*.sock) echo 'coordination file may be reused'; return 0 ;;
  esac
  [ "$structure_only" = 1 ] && return 1
  path_is_live_or_unknown "$path" && return 0
  return 1
}

# A fresh file must not keep unrelated old files in the same scratch folder
# forever. Keep the directory itself, but assess old regular files individually.
prune_old_tree_files() {
  local tree="$1" file status recent owner_name why file_dir abs k old_candidate
  old_candidate=$(find "$tree" -xdev -type f -mmin "+$AGE_MIN" -cmin "+$AGE_MIN" -print -quit 2>/dev/null); status=$?
  if [ "$status" -ne 0 ]; then report_risk 'nested age scan unavailable' "$ROOT_REAL/${tree#./}"; return 0; fi
  [ -n "$old_candidate" ] || return 0
  why=$(artifact_risk "$tree" 1)
  if [ -n "$why" ]; then report_risk "$why" "$ROOT_REAL/${tree#./}"; return 0; fi
  # A live enclosing scratch run protects all of its leaves, not only the one
  # descriptor/CWD the process happens to hold while this scan observes it.
  if why=$(path_is_live_or_unknown "$tree"); then report_risk "$why" "$ROOT_REAL/${tree#./}"; return 0; fi
  while IFS= read -r -d '' file; do
    recent=$(find "$file" -xdev \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print -quit 2>/dev/null); status=$?
    if [ "$status" -ne 0 ]; then report_risk 'nested age recheck unavailable' "$ROOT_REAL/${file#./}"; continue; fi
    [ -z "$recent" ] || continue
    owner_name=$(owner "$file" 2>/dev/null)
    if [ "$owner_name" != "$ME" ]; then report_risk "nested file owned by ${owner_name:-unknown}" "$ROOT_REAL/${file#./}"; continue; fi
    file_dir=$(cd "$(dirname "$file")" 2>/dev/null && pwd -P)
    [ -n "$file_dir" ] || { report_risk 'nested path could not be resolved' "$ROOT_REAL/${file#./}"; continue; }
    abs="$file_dir/${file##*/}"
    case "${file##*/}" in
      .env|.env.*|*password*|*secret*|*token*|*credential*|*keychain*|*.pem|*.p12|*.pfx|*.keytab|id_rsa*|id_ed25519*) report_risk 'credential-like filename' "$abs"; continue ;;
    esac
    if why=$(path_is_live_or_unknown "$abs"); then report_risk "$why" "$abs"; continue; fi
    case "${file##*/}" in
      *.log)
        if why=$(scheduled_log_risk "$abs"); then report_risk "$why" "$abs"; continue; fi
        ;;
      *.lock|*.pid|*.sock) report_risk 'nested coordination file may be in use' "$abs"; continue ;;
    esac
    k=$(du -xsk "$abs" 2>/dev/null | cut -f1)
    [ -n "$k" ] || { report_risk 'nested size scan unavailable' "$abs"; continue; }
    if [ "$APPLY" = 1 ]; then
      path_receipt "$abs" || continue
      recent=$(find "$abs" -xdev \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print -quit 2>/dev/null); status=$?
      if [ "$status" -ne 0 ]; then report_risk 'nested age recheck unavailable' "$abs"; continue; fi
      [ -z "$recent" ] || continue
      if why=$(path_is_live_or_unknown "$tree"); then report_risk "$why" "$ROOT_REAL/${tree#./}"; return 0; fi
      if why=$(path_is_live_or_unknown "$abs"); then report_risk "$why" "$abs"; continue; fi
      if ! rm -f -- "$abs"; then report_risk 'nested file delete failed' "$abs"; continue; fi
      echo "deleted old nested file: $abs"
    else
      printf 'WOULD DELETE nested file %s (%s KiB)\n' "$abs" "$k"
    fi
    del_k=$((del_k + ${k:-0})); del_n=$((del_n + 1))
  done < <(find "$tree" -xdev -type f -user "$ME" -mmin "+$AGE_MIN" -cmin "+$AGE_MIN" -print0 2>/dev/null)
}

# Print the files that a process holds open under the resolved cache "$1", one path per line.
# Return 1 with a reason when the whole cache must stay: the process list or an lsof result is
# unreadable, a process command names the cache, a working directory is inside it, or lsof
# names a path that is not under the cache.
tsx_cache_open_files() {
  local real="$1" why open_text status names
  if ! why=$(path_is_live_or_unknown "$real"); then return 0; fi
  [ "$why" = 'open file or lsof scan uncertain' ] || { echo "$why"; return 1; }
  # That reason covers an open file and an unreadable scan. Read the names to tell them apart;
  # the delete relies on this read alone, so it must be complete.
  open_text=$("$LSOF_CMD" -nP -Fn +D "$real" 2>"$LSOF_ERR"); status=$?
  if [ "$status" -gt 1 ] || lsof_warning_covers "$real"; then echo "$why"; return 1; fi
  if ! names=$(printf '%s\n' "$open_text" | TSX_CACHE="$real" LC_ALL=C awk '
    /^n/ {
      name = substr($0, 2)
      if (name == ENVIRON["TSX_CACHE"]) next
      if (index(name, ENVIRON["TSX_CACHE"] "/") != 1) { bad = 1; exit }
      print name
    }
    END { exit bad }
  '); then echo "$why"; return 1; fi
  # No name explains the reason: the first read failed, or the file closed since. Hold the cache.
  [ -n "$names" ] || { echo "$why"; return 1; }
  printf '%s\n' "$names"
}

# TSX caches are write-once compiled files, and tsx reads a missing one as a cache miss. Keep
# the cache directory itself; prune only regular, account-owned entries older than the age
# window. A file that a process holds open stays, and every other old file goes (W1-T12252):
# a host that runs tsx all day always has one open file, and that must not hold the cache.
# A scan that cannot be read still holds the whole cache.
prune_tsx_cache() {
  local dir="$1" strict="${2:-0}" files owner_name count active parent entry entries
  local real open again doomed total held bytes removed eligible incomplete
  [ -d "$dir" ] && [ ! -L "$dir" ] || return 0
  owner_name=$(owner "$dir" 2>/dev/null)
  if [ "$owner_name" != "$ME" ]; then
    TSX_SKIPPED=$((TSX_SKIPPED+1)); report_risk "TSX cache owned by ${owner_name:-unknown}" "$dir"; return 0
  fi
  if active=$(kept_name_risk "$dir"); then report_risk "$active" "$dir"; return 0; fi
  if [ "$strict" = 1 ]; then
    parent="$dir"
    while [ "$parent" != / ]; do
      if [ -e "$parent/.git" ] || [ -L "$parent/.git" ] || [ -e "$parent/.rmd-janitor-keep" ]; then
        report_risk 'TSX discovery retains Git-owned or explicitly retained data' "$dir"; return 0
      fi
      parent=${parent%/*}; [ -n "$parent" ] || parent=/
    done
    if active=$(rmd_dependency_seed_risk "$dir"); then report_risk "$active" "$dir"; return 0; fi
    entries=$(find -P "$dir" -xdev ! -type d -print 2>/dev/null) || { report_risk 'TSX content scan unavailable' "$dir"; return 0; }
    while IFS= read -r entry; do
      [ -n "$entry" ] || continue
      # tsx creates <pid>.pipe Unix sockets beside its transpile cache. Keep
      # these IPC endpoints, but do not let one hide old cache files. The
      # process and working-directory checks below still hold a cache in use.
      # After 4.23.15 the cache is tsx-cache-<uid> and holds one <number>-expiry marker.
      if [ -S "$entry" ] && [ ! -L "$entry" ] && [[ "${entry##*/}" =~ ^[0-9]+\.pipe$ ]] && [ "$(owner "$entry" 2>/dev/null)" = "$ME" ]; then
        continue
      fi
      if [ ! -f "$entry" ] || [ -L "$entry" ] || [[ ! "${entry##*/}" =~ ^[0-9]+-([0-9a-f]{40}|expiry)$ ]]; then
        report_risk 'TSX discovery contains unrecognized or special data' "$dir"; return 0
      fi
    done <<< "$entries"
  fi
  # lsof prints resolved paths, so the files are listed below the resolved cache path.
  real=$(cd "$dir" 2>/dev/null && pwd -P) || real=""
  case "$real" in ''|*$'\n'*)
    TSX_SKIPPED=$((TSX_SKIPPED+1)); report_risk 'TSX cache path unverified' "$dir"; return 0 ;;
  esac
  # A name with a line break cannot be listed one path per line; such a file stays.
  if ! files=$("$TSX_FIND" "$real" -xdev -type f -user "$ME" ! -name $'*\n*' -mmin "+$TSX_AGE_MIN" -cmin "+$TSX_AGE_MIN" -print 2>/dev/null); then
    TSX_SKIPPED=$((TSX_SKIPPED+1)); report_risk 'TSX cache age scan unverified' "$dir"; return 0
  fi
  [ -n "$files" ] || return 0
  if ! open=$(tsx_cache_open_files "$real"); then
    TSX_SKIPPED=$((TSX_SKIPPED+1)); report_risk "TSX cache $open" "$dir"; return 0
  fi
  if [ "$APPLY" = 1 ]; then
    # Read the open files again immediately before the delete. A file open in either read stays.
    if ! again=$(tsx_cache_open_files "$real"); then
      TSX_SKIPPED=$((TSX_SKIPPED+1)); report_risk "TSX cache $again" "$dir"; return 0
    fi
    open="$open"$'\n'"$again"
  fi
  # lsof escapes a backslash and every byte outside printable ASCII, so such a name cannot be
  # compared with its list. While any file is open, a file with such a name stays.
  doomed=$(LC_ALL=C awk '
    NR == FNR { if ($0 != "") { open[$0] = 1; any = 1 }; next }
    $0 == "" || ($0 in open) { next }
    any && ($0 ~ /[^ -~]/ || index($0, "\\")) { next }
    { print }
  ' <(printf '%s\n' "$open") <(printf '%s\n' "$files"))
  total=$(printf '%s\n' "$files" | awk '$0 != "" { n++ } END { print n+0 }')
  count=$(printf '%s\n' "$doomed" | awk '$0 != "" { n++ } END { print n+0 }')
  held=$((total - count))
  if [ "$count" -eq 0 ]; then
    echo "kept tsx cache files held open=$held (older than $TSX_AGE_MIN min): $dir"; return 0
  fi
  # Measure before the delete. A file that vanished since the listing adds nothing.
  bytes=$(printf '%s\n' "$doomed" | tr '\n' '\0' | xargs -0 du -k 2>/dev/null | awk '{ kb += $1 } END { printf "%d", kb * 1024 }')
  case "$bytes" in ''|*[!0-9]*) bytes=0 ;; esac
  if [ "$APPLY" = 1 ]; then
    # Recheck each listed path's owner, type and age. Vanished or changed files
    # are passed over, and a failed receipt retains only its own candidate.
    incomplete=0; removed=0
    while IFS= read -r entry; do
      eligible=$("$TSX_FIND" "$entry" -maxdepth 0 -type f -user "$ME" -mmin "+$TSX_AGE_MIN" -cmin "+$TSX_AGE_MIN" -print 2>/dev/null) || {
        # A pathname that vanished since discovery is normal.
        if [ -e "$entry" ] || [ -L "$entry" ]; then incomplete=1; fi
        continue
      }
      [ "$eligible" = "$entry" ] || continue
      path_receipt "$entry" || { incomplete=1; continue; }
      if rm -f -- "$entry" && [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
        removed=$((removed+1))
      else
        incomplete=1
      fi
    done <<< "$doomed"
    if [ "$incomplete" = 1 ]; then
      TSX_SKIPPED=$((TSX_SKIPPED+1)); report_risk 'TSX cache prune incomplete' "$dir"
    fi
    TSX_PRUNED_N=$((TSX_PRUNED_N+removed))
    echo "pruned tsx cache files=$removed bytes=$bytes kept-open=$held (older than $TSX_AGE_MIN min): $dir"
  else
    TSX_PRUNED_N=$((TSX_PRUNED_N+count))
    echo "would prune tsx cache files=$count bytes=$bytes kept-open=$held (older than $TSX_AGE_MIN min): $dir"
  fi
}

# The keep rule for the compile cache in the slot folder: every kept name but the built-in one of that folder.
slot_cache_keep_risk() {
  local keep_name lifted=0 others=()
  for keep_name in "${KEEP_NAMES[@]}"; do
    if [ "$lifted" = 0 ] && [ "$keep_name" = rmd-test-slots ]; then lifted=1; else others+=("$keep_name"); fi
  done
  KEEP_NAMES=("${others[@]}") # its caller reads this in a subshell, so the list itself is unchanged
  kept_name_risk "$1"
}

prune_node_compile_cache() {
  local dir="$1" keep_check="${2:-kept_name_risk}" resolved mode why
  [ -d "$dir" ] && [ ! -L "$dir" ] || return 0
  if why=$("$keep_check" "$dir"); then report_risk "$why" "$dir"; return 0; fi
  if [ ! -f "$SEED_GUARD_DIR/cache-reclaim.py" ] || ! command -v python3 >/dev/null 2>&1; then
    report_risk 'Node compile-cache helper unavailable; no generic fallback' "$dir"; return 0
  fi
  resolved=$(cd "$dir" 2>/dev/null && pwd -P) || { report_risk 'Node cache path unavailable' "$dir"; return 0; }
  mode=()
  [ "$APPLY" != 1 ] || mode=(--apply)
  # W1-T19174: from its own folder. Run from a parent of the cache, the helper counts its own command as a user of it.
  if ! (cd "$SEED_GUARD_DIR" && python3 "$SEED_GUARD_DIR/cache-reclaim.py" --node-compile-cache "$resolved" "${mode[@]+"${mode[@]}"}"); then
    [ "$APPLY" != 1 ] || RECLAIM_STATUS=2
    report_risk 'Node compile-cache cleanup refused or removal verification unavailable' "$dir"
  fi
}

process_tmp_entry() {
  local path="$1" old_check old_status why k entry_owner
  [ -e "$path" ] || return 0
  # TSX is a regenerable per-file cache, handled separately; never remove its root.
  case "${path##*/}" in tsx-*) prune_tsx_cache "$path"; return 0;; esac
  case "${path##*/}" in node-compile-cache) prune_node_compile_cache "$path"; return 0;; esac
  # Each account owns its own hourly sweep. Check ownership before traversal so
  # mode-700 paths owned by the other account aren't mislabeled as scan failures.
  entry_owner=$(owner "$path" 2>/dev/null)
  if [ "$entry_owner" != "$ME" ]; then
    report_risk "owned by ${entry_owner:-unknown}; age check requires owner account" "$ROOT_REAL/${path#./}"
    return 0
  fi
  old_check=$(find "$path" -xdev \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print -quit 2>/dev/null); old_status=$?
  if [ "$old_status" -ne 0 ]; then report_risk 'age scan unavailable' "$ROOT_REAL/${path#./}"; return 0; fi
  if [ -n "$old_check" ]; then
    if [ -d "$path" ] && [ ! -L "$path" ]; then
      prune_old_tree_files "$path"
    fi
    return 0
  fi
  why=$(artifact_risk "$path")
  if [ -n "$why" ]; then report_risk "$why" "$ROOT_REAL/${path#./}"; return 0; fi
  # Sizing may be slow, or a run may start while it executes. Keep sizing before
  # the final age/activity qualification rather than leaving a gap before rm.
  k=$(du -xsk "$path" 2>/dev/null | cut -f1)
  if [ -z "$k" ]; then report_risk 'size scan unavailable' "$ROOT_REAL/${path#./}"; return 0; fi
  # Recheck age and every risk gate after sizing, immediately before deletion.
  if [ "$APPLY" = 1 ]; then
    path_receipt "$ROOT_REAL/${path#./}" || return 0
    old_check=$(find "$path" -xdev \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print -quit 2>/dev/null); old_status=$?
    if [ "$old_status" -ne 0 ]; then report_risk 'age recheck unavailable' "$ROOT_REAL/${path#./}"; return 0; fi
    [ -z "$old_check" ] || return 0
    why=$(artifact_risk "$path")
    if [ -n "$why" ]; then report_risk "$why" "$ROOT_REAL/${path#./}"; return 0; fi
  fi
  del_k=$(( del_k + ${k:-0} )); del_n=$(( del_n + 1 ))
  if [ "$APPLY" = 1 ]; then
    if ! rm -rf "$path"; then report_risk 'delete failed/incomplete' "$ROOT_REAL/${path#./}"; else ENTRY_GONE_K=$k; fi
  else
    printf 'WOULD DELETE %s (%s KiB)\n' "$ROOT_REAL/${path#./}" "$k"; ENTRY_GONE_K=$k
  fi
}

# W1-T12257: every session of the account and macOS write to the temp folder of the account
# (TMPDIR, or `getconf DARWIN_USER_TEMP_DIR`), so the janitor owns a declared list of names there,
# never the folder. The patterns are the two prefixes of isRmdOwnedTempName (src/lib/tmp.ts).
USER_TMP_PATTERNS=('rmd-*' 'remudero-*')
# A name that ends in `-` or `.` and six letters or digits has the shape of a mkdtemp name.
MKDTEMP_NAME_RE='^(.+)[-.][A-Za-z0-9]{6}$'

# Print a reason and return success when the fleet entry "$1" holds a lock file, a pid file or a
# socket: a process may come back to it, so its age alone cannot release it.
fleet_entry_coordination_risk() {
  local found status
  found=$(find "$1" -xdev \( -name '*.lock' -o -name '*.pid' -o -name '*.sock' -o -type s \) -print -quit 2>/dev/null); status=$?
  [ "$status" -eq 0 ] || { echo 'coordination file scan unavailable'; return 0; }
  [ -z "$found" ] || { echo "holds a lock file, pid file or socket: $found"; return 0; }
  return 1
}

# Judge each direct child of the account temp folder whose name matches USER_TMP_PATTERNS with the
# entry function of the main root, and only count, never open, a mkdtemp-shaped name of another
# prefix. Print one `leftover` line for each fleet stem and one `unowned` line for each other stem.
sweep_user_tmp_fleet_entries() {
  local p name stem pattern matched why here saved_root="$ROOT_REAL" records='' unowned=''
  # The main loop has already judged every entry of this folder.
  [ "$TMP_REAL" != "$ROOT_REAL" ] || return 0
  here=$(pwd -P)
  cd "$TMP_REAL" || { report_risk 'account temp folder unavailable' "$TMP_REAL"; return 0; }
  ROOT_REAL="$TMP_REAL"
  for p in ./*; do
    name=${p#./}
    matched=0
    for pattern in "${USER_TMP_PATTERNS[@]}"; do
      # shellcheck disable=SC2254 # the patterns are globs by design
      case "$name" in $pattern) matched=1; break ;; esac
    done
    if [[ $name =~ $MKDTEMP_NAME_RE ]]; then stem=${BASH_REMATCH[1]}; else stem=$name; fi
    # A stem is one field of one line in the tallies below.
    stem=${stem//[[:cntrl:]]/?}
    if [ "$matched" = 0 ]; then
      [ "$stem" = "$name" ] || unowned+="$stem"$'\n'
      continue
    fi
    ENTRY_GONE_K=''
    # An entry of another owner goes to process_tmp_entry, which reports its owner unopened.
    if [ "$(owner "./$name" 2>/dev/null)" = "$ME" ] && why=$(fleet_entry_coordination_risk "./$name"); then
      report_risk "$why" "$TMP_REAL/$name"
    else
      process_tmp_entry "./$name"
    fi
    records+="$stem"$'\t'"${ENTRY_GONE_K:-x}"$'\n'
  done
  ROOT_REAL="$saved_root"
  cd "$here" || exit 1
  printf '%s' "$records" | LC_ALL=C awk -F '\t' 'NF == 2 { seen[$1] = 1; if ($2 != "x") { n[$1]++; b[$1] += $2 * 1024 } }
    END { for (s in seen) printf "leftover stem=%s removed=%d bytes=%.0f\n", s, n[s], b[s] }' | LC_ALL=C sort
  printf '%s' "$unowned" | LC_ALL=C awk 'NF { n[$0]++ } END { for (s in n) printf "unowned stem=%s left=%d\n", s, n[s] }' | LC_ALL=C sort
}

# Session scratch also judges regular leaves individually in mixed-age trees.
session_scratch_risk() {
  local path="$1" found status log_file why parent boundary
  boundary="$HOME"
  [ -z "${RMD_RECLAIM_SESSION_ROOT+x}" ] || boundary="$SESSION_ROOT_REAL"
  parent="$path"
  while [ "$parent" != "$boundary" ] && [ "$parent" != / ]; do
    [ ! -L "$parent" ] || { echo 'session scratch enclosing symlink'; return 0; }
    [ ! -e "$parent/.git" ] || { echo "Git checkout/worktree: $parent/.git"; return 0; }
    parent=${parent%/*}; [ -n "$parent" ] || parent=/
  done
  [ ! -e "$parent/.git" ] || { echo 'session scratch enclosing Git checkout'; return 0; }
  why=$(artifact_risk "$path")
  [ -z "$why" ] || { echo "$why"; return 0; }
  found=$(find "$path" -xdev ! -type d ! -type f -print -quit 2>/dev/null); status=$?
  [ "$status" -eq 0 ] || { echo 'session scratch file-type scan unavailable'; return 0; }
  [ -z "$found" ] || { echo "special file: $found"; return 0; }
  found=$(find "$path" -xdev -type f \( -name '.env' -o -name '.env.*' -o -iname '*password*' -o -iname '*secret*' -o -iname '*token*' -o -iname '*credential*' -o -iname '*keychain*' -o -iname '*.pem' -o -iname '*.p12' -o -iname '*.pfx' -o -iname '*.keytab' -o -name 'id_rsa*' -o -name 'id_ed25519*' \) -print -quit 2>/dev/null); status=$?
  [ "$status" -eq 0 ] || { echo 'session scratch sensitive-name scan unavailable'; return 0; }
  [ -z "$found" ] || { echo "credential-like filename: $found"; return 0; }
  found=$(find "$path" -xdev \( -iname '*.patch' -o -iname '*.diff' -o -iname '*.rej' -o -iname '*.orig' -o -name '*.lock' -o -name '*.pid' \) -print -quit 2>/dev/null); status=$?
  [ "$status" -eq 0 ] || { echo 'session scratch evidence scan unavailable'; return 0; }
  [ -z "$found" ] || { echo "retained evidence or coordination file: $found"; return 0; }
  while IFS= read -r -d '' log_file; do
    if why=$(scheduled_log_risk "$log_file"); then echo "$why"; return 0; fi
  done < <(find "$path" -xdev -type f -name '*.log' -print0 2>/dev/null)
  return 1
}

process_session_scratch_dir() {
  local path="$1" recent status why k file entries
  [ -e "$path" ] || [ -L "$path" ] || return 0
  if [ -L "$path" ]; then report_risk 'session scratch directory is a symlink' "$path"; return 0; fi
  why=$(session_scratch_risk "$path")
  if [ -n "$why" ]; then report_risk "$why" "$path"; return 0; fi
  # Preserve whole-tree retirement for an entirely idle direct child. Mixed
  # trees instead release eligible leaves without deleting their container.
  if [ -d "$path" ]; then
    recent=$(find "$path" -xdev \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print -quit 2>/dev/null); status=$?
    [ "$status" = 0 ] || { report_risk 'session scratch age scan unavailable' "$path"; return; }
    if [ -z "$recent" ]; then
      k=$(du -xsk "$path" 2>/dev/null | cut -f1)
      case "$k" in ''|*[!0-9]*) report_risk 'session scratch size unavailable' "$path"; return ;; esac
      if [ "$APPLY" = 1 ]; then
        path_receipt "$path" || return
        why=$(session_scratch_risk "$path")
        [ -z "$why" ] || { report_risk "$why" "$path"; return; }
        recent=$(find "$path" -xdev \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print -quit 2>/dev/null); status=$?
        [ "$status" = 0 ] && [ -z "$recent" ] || return
        rm -rf -- "$path" || { report_risk 'session scratch delete failed' "$path"; return; }
        path_receipt "$path" removed || exit 2
        printf 'deleted old session scratch directory (%s KiB): %s\n' "$k" "$path"
      else
        printf 'WOULD DELETE old session scratch directory %s (%s KiB)\n' "$path" "$k"
      fi
      session_del_k=$((session_del_k+k)); session_del_n=$((session_del_n+1)); return
    fi
    report_risk 'recent content inside session scratch directory; assessing idle leaves' "$path"
  fi
  entries=$(find "$path" -xdev -type f -mmin "+$AGE_MIN" -cmin "+$AGE_MIN" -print -quit 2>/dev/null) || {
    report_risk 'session scratch leaf scan unavailable' "$path"; return 0;
  }
  [ -n "$entries" ] || entries=''
  while IFS= read -r -d '' file; do
    k=$(du -xsk "$file" 2>/dev/null | cut -f1)
    case "$k" in ''|*[!0-9]*) report_risk 'session scratch size unavailable' "$file"; continue ;; esac
    recent=$(find "$file" -xdev \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print -quit 2>/dev/null); status=$?
    [ "$status" = 0 ] && [ -z "$recent" ] || continue
    # The direct-child tree must remain unused, even when only one leaf goes.
    why=$(session_scratch_risk "$path")
    if [ -n "$why" ]; then report_risk "$why" "$path"; return 0; fi
    if [ "$APPLY" = 1 ]; then
      path_receipt "$file" || continue
      recent=$(find "$file" -maxdepth 0 \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print 2>/dev/null); status=$?
      [ "$status" = 0 ] && [ -z "$recent" ] && [ -f "$file" ] && [ ! -L "$file" ] || continue
      if ! rm -f -- "$file"; then report_risk 'session scratch delete failed' "$file"; continue; fi
      path_receipt "$file" removed || exit 2
      printf 'deleted old session scratch file: %s\n' "$file"
    else
      printf 'WOULD DELETE session scratch file %s (%s KiB)\n' "$file" "$k"
    fi
    session_file_n=$((session_file_n+1)); session_file_k=$((session_file_k+k))
  done < <(find "$path" -xdev -type f -mmin "+$AGE_MIN" -cmin "+$AGE_MIN" -print0 2>/dev/null)
  [ -d "$path" ] || return 0
  # Unlinking a leaf changes its parent's ctime; preserve that fresh directory
  # until a later pass rather than exempting janitor-touched metadata from age.
  while IFS= read -r -d '' file; do
    why=$(session_scratch_risk "$path")
    [ -z "$why" ] || { report_risk "$why" "$path"; return; }
    recent=$(find "$file" -maxdepth 0 \( -mmin -"$AGE_MIN" -o -cmin -"$AGE_MIN" \) -print 2>/dev/null); status=$?
    [ "$status" = 0 ] && [ -z "$recent" ] || continue
    if [ "$APPLY" = 1 ]; then
      path_receipt "$file" || continue
      rmdir -- "$file" 2>/dev/null || continue
      path_receipt "$file" removed || exit 2
    fi
    session_del_n=$((session_del_n+1))
  done < <(find "$path" -xdev -depth -type d -empty -mmin "+$AGE_MIN" -cmin "+$AGE_MIN" -print0 2>/dev/null)
}

cd "$ROOT" || exit 1
ROOT_REAL=$(pwd -P)
TEMP_ROOT_REAL="$ROOT_REAL"
discover_tsx_caches() {
  # Scheduled janitor calls cover each configured root, including historical
  # job TMPDIRs. Never follow symlinks, enter dependencies/Git/runtime state,
  # or interpret an incomplete discovery as an empty population.
  caches=$(find -P "$ROOT_REAL" -xdev -maxdepth 8 \
    \( -name .git -o -name node_modules -o -name .claude -o -name .codex -o -name .ssh -o -name state -o -name lanes \) -prune -o \
    -type d \( -name 'tsx-[0-9]*' -o -name 'tsx-cache-[0-9]*' \) -print -prune 2>/dev/null)
  discovery_status=$?
  if [ "$discovery_status" -ne 0 ]; then report_risk 'TSX discovery incomplete' "$ROOT_REAL"; fi
  while IFS= read -r cache; do
    [ -n "$cache" ] || continue
    cache_uid=${cache##*/}; cache_uid=${cache_uid#tsx-}; cache_uid=${cache_uid#cache-}
    case "$cache_uid" in ''|*[!0-9]*) continue ;; esac
    prune_tsx_cache "$cache" 1
  done <<< "$caches"
}
if [ "$TSX_ONLY" = 0 ]; then
for p in ./* ./.[!.]*; do
  e=${p#./}
  [ -e "./$e" ] || continue
  # Node tests often put many disposable trees and a large TSX cache under /private/tmp/rt.
  # Handle its immediate children independently so the TSX batch guard runs once per cache,
  # rather than recursively treating every generated file as a separate live-path query.
  if [ "$e" = rt ] && [ -d "$p" ] && [ ! -L "$p" ]; then
    for child in "$p"/* "$p"/.[!.]*; do
      [ -e "$child" ] || continue
      process_tmp_entry "$child"
    done
    continue
  fi
  process_tmp_entry "./$e"
done
fi
discover_tsx_caches
# W1-T19174: test runs that hold a slot write their compile cache beside the slot records (src/lib/test-slot.ts). The records
# stay, whatever their age; this one child is trimmed like any other compile cache.
if [ "$TSX_ONLY" = 0 ] && [ -d "$ROOT_REAL/rmd-test-slots" ] && [ ! -L "$ROOT_REAL/rmd-test-slots" ]; then
  prune_node_compile_cache "$ROOT_REAL/rmd-test-slots/node-compile-cache" slot_cache_keep_risk
fi
TMP_REAL=$(cd "$TSX_TMP_ROOT" 2>/dev/null && pwd -P)
if [ -n "$TMP_REAL" ] && [ "$TMP_REAL" != "$ROOT_REAL" ]; then
  for p in "$TMP_REAL"/tsx-*; do
    [ -d "$p" ] && [ ! -L "$p" ] || continue
    cache_uid=${p##*/}; cache_uid=${cache_uid#tsx-}; cache_uid=${cache_uid#cache-}
    case "$cache_uid" in ''|*[!0-9]*) continue ;; esac
    prune_tsx_cache "$p" 1
  done
  if [ "$TSX_ONLY" = 0 ]; then
    prune_node_compile_cache "$TMP_REAL/node-compile-cache"
    sweep_user_tmp_fleet_entries
  fi
fi

# The account-local Remudero session scratch root is opt-in by existence, never created here.
# Without a test override, insist on the canonical ~/Remudero/.session-scratch location and reject
# symlinked roots/parents so a path swap cannot redirect cleanup elsewhere.
if [ "$TSX_ONLY" = 0 ] && { [ -e "$SESSION_ROOT" ] || [ -L "$SESSION_ROOT" ]; }; then
  session_root_ok=1
  if [ -L "$SESSION_ROOT" ] || [ ! -d "$SESSION_ROOT" ]; then
    report_risk 'session scratch root is not a real directory' "$SESSION_ROOT"; session_root_ok=0
  fi
  if [ "$session_root_ok" = 1 ] && [ -z "${RMD_RECLAIM_SESSION_ROOT+x}" ]; then
    home_real=$(cd "$HOME" 2>/dev/null && pwd -P)
    parent_real=$(cd "$HOME/Remudero" 2>/dev/null && pwd -P)
    parent_owner=$(owner "$parent_real" 2>/dev/null)
    if [ -L "$HOME/Remudero" ] || [ -z "$home_real" ] || [ "$parent_real" != "$home_real/Remudero" ] || [ "$parent_owner" != "$ME" ]; then
      report_risk 'Remudero session scratch parent is symlinked or unverified' "$SESSION_ROOT"; session_root_ok=0
    fi
  fi
  if [ "$session_root_ok" = 1 ]; then
    SESSION_ROOT_REAL=$(cd "$SESSION_ROOT" 2>/dev/null && pwd -P)
    if [ -z "$SESSION_ROOT_REAL" ] || [ "$(owner "$SESSION_ROOT_REAL" 2>/dev/null)" != "$ME" ] || { [ -z "${RMD_RECLAIM_SESSION_ROOT+x}" ] && [ "$SESSION_ROOT_REAL" != "$parent_real/.session-scratch" ]; }; then
      report_risk 'session scratch root owner/path unverified' "$SESSION_ROOT"; session_root_ok=0
    fi
  fi
  if [ "$session_root_ok" = 1 ] && { [ ! -r "$SESSION_ROOT_REAL" ] || [ ! -x "$SESSION_ROOT_REAL" ]; }; then
    report_risk 'session scratch root cannot be fully scanned' "$SESSION_ROOT"; session_root_ok=0
  fi
  if [ "$session_root_ok" = 1 ]; then
    ROOT_REAL="$SESSION_ROOT_REAL"
    while IFS= read -r -d '' p; do
      process_session_scratch_dir "$p"
    done < <(find "$SESSION_ROOT_REAL" -mindepth 1 -maxdepth 1 -print0 2>/dev/null)
  fi
fi
ROOT_REAL=$(cd "$ROOT" 2>/dev/null && pwd -P)
del_n=$((del_n + session_del_n + session_file_n)); del_k=$((del_k + session_del_k + session_file_k))
AFTER_AVAIL_KB=$(df -k "$ROOT" 2>/dev/null | awk 'NR==2 {print $4}')
case "$BEFORE_AVAIL_KB:$AFTER_AVAIL_KB" in
  *[!0-9:]*|:*|*:) actual_delta="unknown" ;;
  *) actual_delta=$((AFTER_AVAIL_KB - BEFORE_AVAIL_KB)) ;;
esac

[ $APPLY = 1 ] && verb="Deleted" || verb="Would delete"
printf '%s %s: %d entries, %d MB (free %s%%, age window %d min); risky retained=%d\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$verb" "$del_n" $(( del_k / 1024 )) "$FREE_PCT" "$AGE_MIN" "$risky_n"
printf 'tsx files %s: %d, skipped caches=%d; df avail %s -> %s KiB (delta %s KiB)\n' \
  "$([ "$APPLY" = 1 ] && printf 'pruned' || printf 'would-prune')" "$TSX_PRUNED_N" "$TSX_SKIPPED" "${BEFORE_AVAIL_KB:-unknown}" "${AFTER_AVAIL_KB:-unknown}" "$actual_delta"
printf 'session scratch dirs %s: %d, %d MB (root %s; age window %d min)\n' \
  "$([ "$APPLY" = 1 ] && printf 'deleted' || printf 'would-delete')" "$session_del_n" "$((session_del_k / 1024))" "$SESSION_ROOT" "$AGE_MIN"
printf 'session scratch files %s: %d, %d MB\n' \
  "$([ "$APPLY" = 1 ] && printf 'deleted' || printf 'would-delete')" "$session_file_n" "$((session_file_k / 1024))"

if [ $APPLY = 1 ]; then
  mkdir -p "$(dirname "$REPORT")"
  {
    echo "# $(date -u +%Y-%m-%dT%H:%M:%SZ) — retained risky paths under $ROOT and $SESSION_ROOT (age may be unknown; otherwise older than the $AGE_MIN min window)"
    if [ "$risky_n" -gt 0 ]; then printf '%s\n' "${risky[@]}"; fi
  } > "$REPORT"
fi
# The scheduled full pass refreshes its own install folder last; the delegated cache-only call does not.
[ "$TSX_ONLY" = 1 ] || rmd_janitor_refresh "$APPLY"
exit "$RECLAIM_STATUS"
