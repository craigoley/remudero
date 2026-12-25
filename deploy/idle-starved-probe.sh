#!/usr/bin/env bash
# Exit 0 when the target is still empty and today's upkeep wake is not due, 10 when there is work.
# Mode `local` reads only this instance's own files, every few seconds; it exits 20 when a GitHub event needs a `full` look.
# Uncertainty wakes Node. A new engine revision is not work: every wake re-syncs the tree, so the next one starts on it.
set -euo pipefail

repo="${1:?owner/repo required}"
checkout="${2:?target checkout required}"
base_sha="${3:?baseline commit required}"
state="${4:?state directory required}"
since="${5:?entry timestamp required}"
marker="${6:?entry marker required}"
engine="${7:?engine checkout required}"
mode="${8:-full}"
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || exit 2
[[ "$base_sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
[[ "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.000Z$ ]] || exit 2
[[ "$mode" = full || "$mode" = pr-board || "$mode" = local ]] || exit 2
[[ -d "$state" && -f "$marker" ]] || exit 2
[[ -d "$engine" ]] || exit 2

run_bounded() {
  if command -v timeout >/dev/null 2>&1; then timeout 45 "$@"; else "$@"; fi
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

ledger_wake() {
  printf '{"ts":"%s","run_id":"IDLE-UPKEEP","task_id":"DAEMON","step":"daemon.idle_starved.%s","lane":"daemon","repo":"%s","idle_since":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$1" "$repo" "$since" | ledger_append "$state/ledger.ndjson" || exit 2
}

# Console controls, inbox replies and a restart request are work even when the GitHub board is still empty.
for pattern in "$state"/KICK_REQUESTED-* "$state"/PR_ACTION_REQUESTED-*; do
  if [ -e "$pattern" ]; then exit 10; fi
done
[ ! -e "$state/DRAIN_REQUESTED" ] || exit 10
# The daemon parks only with no approval queued or claimed, so any job here arrived since.
for pattern in "$state"/approval-jobs/*.json; do
  if [ -e "$pattern" ]; then exit 10; fi
done
for path in "$state/inbox-threads.jsonl" "$state/inbox-proposals.json" "$state/RESTART_REQUESTED" "$state"/product-notes/*.json; do
  if [ -e "$path" ] && ! [ "$path" -ot "$marker" ]; then exit 10; fi
done

# The daemon parks with the time its next known work comes due: a plan run, or a failed task whose back-off ends.
if [ -e "$state/idle-starved.wake-at" ]; then
  IFS= read -r wake_at < "$state/idle-starved.wake-at" || exit 2
  [[ "$wake_at" =~ ^[0-9]{10,11}$ ]] || exit 2
  if [ "$(date +%s)" -ge "$wake_at" ]; then
    ledger_wake due_wake
    exit 10
  fi
fi

# Serve writes this marker for each signed GitHub event. An operator's answer is work by itself; a pull request event needs a
# look at GitHub. Check events come by the dozen for every push to main, so the regular reads below judge those.
event="$state/SWEEP_WAKE_REQUESTED"
seen="$state/idle-starved.event"
look_at="$state/idle-starved.look-at"
if [ "$mode" = local ]; then
  if [ -e "$event" ] && ! [ "$event" -ot "$marker" ] && [ "$event" -nt "$seen" ]; then
    record="$(cat "$event" 2>/dev/null)" || record=""
    case "$record" in
      *'"event":"issue_comment"'*) exit 10 ;;
      *'"event":"check_run"'* | *'"event":"status"'* | *'"event":"workflow_run"'*) ;;
      *) touch -r "$event" "$seen" || exit 2; exit 20 ;;
    esac
  fi
  # A look this script booked itself: a plan-only pull request it let go by has had its few minutes.
  if [ -e "$look_at" ]; then
    IFS= read -r look_s < "$look_at" || look_s=0
    [[ "$look_s" =~ ^[0-9]{10,11}$ ]] || look_s=0
    if [ "$(date +%s)" -ge "$look_s" ]; then
      rm -f -- "$look_at" || exit 2
      exit 20
    fi
  fi
  exit 0
fi

# One wake a day after parking keeps the daemon's own upkeep (security alerts, gardens, clean-up) on newest code.
UPKEEP_WAKE_S=86400
now="$(date +%s)" || exit 2
since_s="$(jq -nr --arg since "$since" '$since | sub("\\.000Z$"; "Z") | fromdateiso8601')" || exit 2
if [ "$((now - since_s))" -ge "$UPKEEP_WAKE_S" ]; then
  ledger_wake upkeep_wake
  exit 10
fi

# A human-task release, or an operator's release of a task that failed too often, is a ledger event, not a plan commit. Read all
# three rotation forms, but only files written since this sleep began: an older archive cannot hold a newer one.
approvals=""
for file in "$state"/ledger.ndjson "$state"/ledger.*.ndjson "$state"/ledger.*.ndjson.gz; do
  [ -f "$file" ] || continue
  if [ "$file" -ot "$marker" ]; then continue; fi
  rc=0
  part="$(zgrep -hF -e '"step":"ratify.approved"' -e '"step":"dispatch.breaker_released"' "$file" 2>/dev/null)" || rc=$?
  [ "$rc" -le 1 ] || exit 2
  approvals+="$part"$'\n'
done
new_approvals="$(printf '%s' "$approvals" | jq -ser --arg since "$since" \
  'map(select((.step == "ratify.approved" or .step == "dispatch.breaker_released") and .ts >= $since)) | length')" || exit 2
[ "$new_approvals" = 0 ] || exit 10

# App auth is minted inside the ordinary Node daemon, so its process-local GH_TOKEN dies
# with that process. A short-lived, no-model Node process reuses the same signer/exchange here.
# Never print the token or pass it as a process argument; gh reads it from the environment.
if [ -n "${GH_APP_ID:-}" ] && [ -n "${GH_APP_INSTALLATION_ID:-}" ] && [ -n "${GH_APP_PRIVATE_KEY_PATH:-}" ]; then
  GH_TOKEN="$(cd "$engine" && run_bounded node --import tsx --input-type=module -e \
    'import {refreshInstallationToken} from "./src/lib/github-app.ts"; const r=await refreshInstallationToken(); if (!r.ok || !process.env.GH_TOKEN) process.exit(2); process.stdout.write(process.env.GH_TOKEN);')" || exit 2
  export GH_TOKEN
fi
[ -n "${GH_TOKEN:-}" ] || exit 2
prs="$(GH_TOKEN="$GH_TOKEN" run_bounded gh api "repos/$repo/pulls?state=open&per_page=10")" || exit 2

# A plan-only pull request usually merges itself within a minute, before a daemon could finish booting. Let one go by until it is
# PLAN_PR_SETTLE_S old, and book a look for that moment. One that changes anything else, or has a failed check, is work now.
PLAN_PR_SETTLE_S=300
young="$(printf '%s' "$prs" | jq -er --argjson from "$((now - PLAN_PR_SETTLE_S))" 'if type != "array" then error("invalid PR board")
  elif length == 0 then "none"
  elif length < 10 and all(.[]; (.number | type) == "number" and (.head.sha | type) == "string" and (.created_at | type) == "string"
    and (.created_at | fromdateiso8601) > $from) then .[] | "\(.number) \(.head.sha) \(.created_at | fromdateiso8601)"
  else "work" end')" || exit 2
if [ "$young" = work ]; then exit 10; fi
if [ "$young" != none ]; then
  first=""
  while read -r number head created; do
    [[ "$number" =~ ^[0-9]+$ && "$head" =~ ^[0-9a-f]{40}$ && "$created" =~ ^[0-9]+$ ]] || exit 10
    files="$(run_bounded gh api "repos/$repo/pulls/$number/files?per_page=100")" || exit 2
    printf '%s' "$files" | jq -e 'type == "array" and length > 0 and length < 100
      and all(.[] | .filename, (.previous_filename // empty); startswith("plan/"))' >/dev/null 2>&1 || exit 10
    checks="$(run_bounded gh api "repos/$repo/commits/$head/check-runs?per_page=100")" || exit 2
    printf '%s' "$checks" | jq -e '(.check_runs | length) < 100 and ([.check_runs[].conclusion | select(. != null)]
      | all(. != "failure" and . != "timed_out" and . != "action_required" and . != "startup_failure"))' >/dev/null 2>&1 || exit 10
    # A review verdict is a commit status, not a check run. GitHub's combined state is "failure" when any status failed.
    statuses="$(run_bounded gh api "repos/$repo/commits/$head/status?per_page=1")" || exit 2
    printf '%s' "$statuses" | jq -e '.state == "success" or .state == "pending"' >/dev/null 2>&1 || exit 10
    if [ -z "$first" ] || [ "$created" -lt "$first" ]; then first="$created"; fi
  done <<< "$young"
  printf '%s\n' "$((first + PLAN_PR_SETTLE_S))" > "$look_at" || exit 2
fi

# Newer than the park, or not work: the daemon's last pass judged main, and it read the open alerts at most ten minutes before
# parking (PARK_ALERT_READ_MINUTES in daemon.ts), so alerts get a margin. A read this repository does not allow (a feature that
# is off) is no wake; the daily upkeep wake still covers it.
newer_than_park() {
  local field="$1" margin_s="$2" answer
  answer="$(run_bounded gh api "$3" 2>/dev/null)" || return 1
  printf '%s' "$answer" | jq -e --argjson from "$((since_s - margin_s))" --arg field "$field" \
    '[(if type == "array" then . else .workflow_runs end)[][$field] | select(fromdateiso8601 >= $from)] | length > 0' >/dev/null 2>&1
}
if newer_than_park updated_at 0 "repos/$repo/actions/runs?branch=main&event=push&status=failure&per_page=5"; then exit 10; fi

# True only when main gained nothing but another daemon's work: task records that name another repository (one plan can hold tasks
# for several, and this daemon starts none of the others'), and landed notes and review findings. Only the home repository's own
# daemon turns those into tasks (daemonCommand gives no other one the auto-triage rung); a note about this product is a local file,
# read above. A record whose reader is not plain from its text or path is work. Another repository's change can still free a task
# here, so this holds for OTHER_REPO_MOVES_S after parking and any later move wakes the daemon.
OTHER_REPO_MOVES_S=7200
HOME_DAEMON_RECORD='^plan/(feedback/[A-Za-z0-9._-]+\.yaml|review-findings/pr-[0-9]+/[0-9a-f]+\.md)$'
home_daemon_is_another() {
  local url
  url="$(git -C "$engine" remote get-url origin 2>/dev/null)" || return 1
  [[ "$url" =~ github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$ ]] || return 1
  url="${BASH_REMATCH[1]%.git}"
  [ "${url,,}" != "${repo,,}" ]
}
only_other_daemons_records() {
  local to="$1" paths path tasks=0
  [ "$((now - since_s))" -lt "$OTHER_REPO_MOVES_S" ] || return 1
  run_bounded git -C "$checkout" fetch --quiet --no-tags --no-write-fetch-head --no-auto-maintenance --refmap="" origin refs/heads/main 2>/dev/null || return 1
  git -C "$checkout" merge-base --is-ancestor "$base_sha" "$to" 2>/dev/null || return 1
  paths="$(git -C "$checkout" diff --name-only --no-renames "$base_sha" "$to")" || return 1
  [ -n "$paths" ] || return 1
  while IFS= read -r path; do
    if [[ "$path" =~ ^plan/tasks\.d/[A-Za-z0-9._-]+\.yaml$ ]]; then tasks=1; continue; fi
    [[ "$path" =~ $HOME_DAEMON_RECORD ]] && home_daemon_is_another || return 1
  done <<< "$paths"
  [ "$tasks" -eq 1 ] || return 0
  # Whole files as context, so both the old and the new text of every record pass through one read.
  git -C "$checkout" diff --no-color --no-ext-diff --no-textconv --text --no-renames --unified=1000000 "$base_sha" "$to" -- plan/tasks.d | awk -v own="${repo##*/}" '
    function side(k) { if (records[k] != ids[k] || records[k] != repos[k]) bad = 1; total += records[k] }
    function close_file() { if (files) { total = 0; side("-"); side("+"); if (!total) bad = 1 }; split("", records); split("", ids); split("", repos) }
    function count(k, line, value) {
      if (line ~ /^-/) records[k]++
      if (line ~ /^- id:/) ids[k]++
      if (line ~ /^  repo:/) {
        repos[k]++
        value = line; sub(/^  repo:[ \t]*/, "", value); sub(/[ \t]+#.*$/, "", value); gsub(/["\047 \t\r]/, "", value); sub(/^.*\//, "", value)
        if (value == "" || value == own || value !~ /^[A-Za-z0-9_.-]+$/) bad = 1
      }
    }
    /^diff --git / { close_file(); files++; body = 0; next }
    /^@@ / { body = 1; next }
    !body { next }
    { mark = substr($0, 1, 1); text = substr($0, 2) }
    mark == " " { count("-", text); count("+", text) }
    mark == "-" || mark == "+" { count(mark, text) }
    END { close_file(); exit (bad || !files) }'
}

if [ "$mode" = full ]; then
  remote_line="$(run_bounded git -C "$checkout" ls-remote --heads origin refs/heads/main)" || exit 2
  remote_sha="${remote_line%%[[:space:]]*}"
  [[ "$remote_sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
  if [ "$remote_sha" != "$base_sha" ] && ! only_other_daemons_records "$remote_sha"; then exit 10; fi
  for source in dependabot code-scanning secret-scanning; do
    if newer_than_park created_at 900 "repos/$repo/$source/alerts?state=open&sort=created&direction=desc&per_page=1"; then exit 10; fi
  done
fi
exit 0
