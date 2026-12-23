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

ledger_wake() {
  printf '{"ts":"%s","run_id":"IDLE-UPKEEP","task_id":"DAEMON","step":"daemon.idle_starved.%s","lane":"daemon","repo":"%s","idle_since":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$1" "$repo" "$since" >> "$state/ledger.ndjson" || exit 2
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
if [ "$mode" = local ]; then
  if [ -e "$event" ] && ! [ "$event" -ot "$marker" ] && [ "$event" -nt "$seen" ]; then
    record="$(cat "$event" 2>/dev/null)" || record=""
    case "$record" in
      *'"event":"issue_comment"'*) exit 10 ;;
      *'"event":"check_run"'* | *'"event":"status"'* | *'"event":"workflow_run"'*) ;;
      *) touch -r "$event" "$seen" || exit 2; exit 20 ;;
    esac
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
prs="$(GH_TOKEN="$GH_TOKEN" run_bounded gh api "repos/$repo/pulls?state=open&per_page=1")" || exit 2
count="$(printf '%s' "$prs" | jq -er 'if type == "array" then length else error("invalid PR board") end')" || exit 2
if [ "$count" != 0 ]; then exit 10; fi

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

if [ "$mode" = full ]; then
  remote_line="$(run_bounded git -C "$checkout" ls-remote --heads origin refs/heads/main)" || exit 2
  remote_sha="${remote_line%%[[:space:]]*}"
  [[ "$remote_sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
  if [ "$remote_sha" != "$base_sha" ]; then exit 10; fi
  for source in dependabot code-scanning secret-scanning; do
    if newer_than_park created_at 900 "repos/$repo/$source/alerts?state=open&sort=created&direction=desc&per_page=1"; then exit 10; fi
  done
fi
exit 0
