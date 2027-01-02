#!/usr/bin/env bash
# fleet-heartbeat publishes off-host liveness even when the fleet has no work.
# .github/workflows/fleet-heartbeat-watch.yml detects silence. Keep the reporter independent
# of the daemon and its Node stack: emptied node_modules can strand a still-running daemon.
#
# Daemon liveness mirrors deriveLastPoll (src/lib/daemon-health.ts). Every continuing tick
# logs some daemon.* step, so take the maximum UTC timestamp across the ledger union.
#
# Git plumbing publishes a parentless commit to a dedicated branch without touching the index
# or worktree, which checkCliFreshness requires clean. A private object store (W1-T10756)
# keeps beat objects out of the install clone. The watcher reads the branch with github.token.
# Exit 0 means liveness was published, even if the fleet is unhealthy or the supplement fails.
# Exit 1 means liveness could not be published.
#
# Schedule every five minutes. See STALE_AFTER_MINUTES in the watcher before changing cadence.
# Use host cron on container hosts (W1-T483) so the beat survives a daemon container's exit:
#   */5 * * * * RMD_ROOT=<state-root> RMD_HEARTBEAT_BRANCH=heartbeat-<host> \
#               <checkout>/scripts/fleet-heartbeat.sh >/dev/null 2>&1
# On launchd, use StartInterval 300 and ProgramArguments [<checkout>/scripts/fleet-heartbeat.sh].
# Give each host its own RMD_HEARTBEAT_BRANCH and list it in HEARTBEAT_BRANCHES. A shared branch
# lets healthy hosts overwrite evidence of a dead host (Azure outage, 2026-08-14).
# Optional overrides: RMD_ROOT, RMD_HEARTBEAT_BRANCH, RMD_HEARTBEAT_REMOTE,
# RMD_HEARTBEAT_CONTAINER (use `none` to skip its restart budget).

# Keep probes best-effort: `set -e` would turn an unreadable probe into a missing heartbeat.
set -uo pipefail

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
  registry_shadow_lib="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/deploy/registry-shadow.sh"
  if [ -r "$registry_shadow_lib" ] && . "$registry_shadow_lib" 2>/dev/null; then
    registry_shadow_start ${registry_shadow_forward[@]+"${registry_shadow_forward[@]}"}
    registry_shadow_forward+=(--selected-registry-pin "$registry_shadow_pin")
  else
    registry_shadow_observe() { :; }
    printf '%s\n' 'instance_registry.shell_shadow_unrecorded' >&2 || :
  fi
fi

# Resolve the install directory the same way bin/rmd does, symlink chain included, so this script
# and the verb it reports on can never disagree about which checkout they mean.
SOURCE="${BASH_SOURCE[0]}"
while [ -h "$SOURCE" ]; do
  LINK_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$LINK_DIR/$SOURCE"
done
INSTALL_DIR="$(cd -P "$(dirname "$SOURCE")/.." && pwd)"

BRANCH="${RMD_HEARTBEAT_BRANCH:-heartbeat}"
REMOTE="${RMD_HEARTBEAT_REMOTE:-origin}"
PAYLOAD_FILE="heartbeat.txt"

# Reject stale cron or launchd invocations for retired heartbeat-mini before any state or Git
# access. Keep the historical branch readable for incident evidence.
if [ "$BRANCH" = "heartbeat-mini" ]; then
  echo "fleet-heartbeat: heartbeat-mini is retired; no write performed." >&2
  exit 0
fi

# Read config.root with grep so the reporter needs neither jq nor Node. Missing or malformed
# ~/.config/remudero/config.json falls back to ~/Remudero as in src/lib/config.ts.
CONFIG_FILE="${HOME}/.config/remudero/config.json"
ROOT_SOURCE="default"
RMD_ROOT="${RMD_ROOT:-}"
if [ -n "$RMD_ROOT" ]; then
  ROOT_SOURCE="env"
elif [ -r "$CONFIG_FILE" ]; then
  RMD_ROOT="$(grep -o '"root"[[:space:]]*:[[:space:]]*"[^"]*"' "$CONFIG_FILE" 2>/dev/null | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/')"
  [ -n "$RMD_ROOT" ] && ROOT_SOURCE="config"
fi
[ -n "$RMD_ROOT" ] || RMD_ROOT="${HOME}/Remudero"
LEDGER="${RMD_ROOT}/state/ledger.ndjson"
STATE_FILE="${RMD_ROOT}/state/heartbeat-last.txt"

# Serialize every invocation in the script (W1-T3627). Overlapping scans amplified disk pressure
# until no beat finished on 2026-09-15. `flock -n` skips a late beat and the kernel releases its
# FD lock at exit. The re-exec guard lives in the environment to prevent recursive locking.
if [ -z "${RMD_HEARTBEAT_LOCK_HELD:-}" ]; then
  HEARTBEAT_LOCK="${RMD_ROOT}/state/heartbeat.lock"
  mkdir -p "${RMD_ROOT}/state" 2>/dev/null || true
  # Keep beating on hosts without flock, including macOS.
  if command -v flock >/dev/null 2>&1; then
    export RMD_HEARTBEAT_LOCK_HELD=1
    exec flock -n "$HEARTBEAT_LOCK" "$0" ${registry_shadow_forward[@]+"${registry_shadow_forward[@]}"} "$@"
  fi
fi

# W1-T17939: a short disk starts every store's own cleanup now (scripts/disk-relief.mjs), not at the janitor's next
# six-hour pass. It runs before the beat, because a full disk fails the beat. On a disk with room this is one `df`.
# The cleanup is detached, at the lowest priority, and closes the inherited lock descriptor, or it would hold back
# every beat until it ends. Only on a host with the data disk, and in a test only through the seam.
RELIEF_DISK="${RMD_HEARTBEAT_DATA_DISK:-/mnt/rmd}"
RELIEF_TOOL="${RMD_HEARTBEAT_RELIEF_TOOL:-}"
if [ -z "$RELIEF_TOOL" ] && [ -z "${NODE_TEST_CONTEXT:-}" ] && [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
  RELIEF_TOOL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts/disk-relief.mjs"
fi
if [ -n "$RELIEF_TOOL" ] && [ -d "$RELIEF_DISK" ] && [ "$(uname -s 2>/dev/null)" = "Linux" ] && command -v node >/dev/null 2>&1; then
  RELIEF_USED_PCT="$(df -Pk / "$RELIEF_DISK" 2>/dev/null | awk 'NR>1 {sub(/%/, "", $5); if ($5+0 > m) m=$5+0} END {print m+0}')"
  # W1-T18034: since when a disk is short, for the beat's verdict on the cleanup. A `df` that read nothing changes nothing.
  # The cleanup starts at SHORT_PCT of scripts/disk-relief.mjs; the clock of the verdict still starts at 80%.
  RELIEF_SINCE_FILE="${RMD_ROOT}/state/disk-relief-short-since"
  RELIEF_START=""
  if [ "${RELIEF_USED_PCT:-0}" -ge "${RMD_HEARTBEAT_RELIEF_PCT:-80}" ]; then
    [ -s "$RELIEF_SINCE_FILE" ] || date -u +%s >"$RELIEF_SINCE_FILE" 2>/dev/null || true
  elif [ "${RELIEF_USED_PCT:-0}" -gt 0 ]; then
    rm -f "$RELIEF_SINCE_FILE"
  fi
  if [ "${RELIEF_USED_PCT:-0}" -ge "${RMD_HEARTBEAT_RELIEF_PCT:-76}" ]; then
    RELIEF_START=1
  elif [ "${RELIEF_USED_PCT:-0}" -gt 0 ]; then
    # W1-T18131: a cleanup that left a disk above its goal goes on below the start mark; the tool ends it at the goal.
    grep -q '"unfinished":\["' "${RMD_ROOT}/state/disk-relief-last.json" 2>/dev/null && RELIEF_START=1
  fi
  if [ -n "$RELIEF_START" ]; then
    (
      for fd in /proc/self/fd/*; do
        fd="${fd##*/}"
        [ "$fd" -le 2 ] || [ "$fd" -eq 255 ] || eval "exec ${fd}>&-" # 255 is bash's own, closed by exec
      done
      RMD_ROOT="$RMD_ROOT" RMD_DISK_RELIEF_BASE="$RELIEF_DISK" exec setsid nice -n 19 node --no-warnings "$RELIEF_TOOL"
    ) </dev/null >"${RMD_ROOT}/state/disk-relief.log" 2>&1 &
  fi
fi

# Try GNU date, then BSD date. An unparseable timestamp has unknown age.
epoch_of() {
  local iso="$1" out
  [ -n "$iso" ] || return 0
  if out=$(date -u -d "$iso" +%s 2>/dev/null); then printf '%s' "$out"; return 0; fi
  # BSD `date -j -f` cannot read fractional seconds or the trailing Z, so both are stripped.
  local trimmed="${iso%Z}"
  trimmed="${trimmed%.*}"
  if out=$(date -u -j -f "%Y-%m-%dT%H:%M:%S" "$trimmed" +%s 2>/dev/null); then printf '%s' "$out"; return 0; fi
  return 0
}

human_age() {
  local s="$1"
  if [ -z "$s" ]; then printf 'unknown'; return 0; fi
  if [ "$s" -lt 60 ]; then printf '%ds' "$s"
  elif [ "$s" -lt 3600 ]; then printf '%dm' "$((s / 60))"
  else printf '%dh%dm' "$((s / 3600))" "$(((s % 3600) / 60))"; fi
}

NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
NOW_EPOCH="$(date -u +%s)"

# Check whether the CLI can run so the heartbeat can report an emptied node_modules.
TSX_PATH="${INSTALL_DIR}/node_modules/.bin/tsx"
if [ -x "$TSX_PATH" ]; then TSX_PRESENT="yes"; else TSX_PRESENT="no"; fi
if [ -d "${INSTALL_DIR}/node_modules" ]; then
  # `-A`, because the entries that matter most here are dotted: `.bin` (which holds tsx) and
  # `.package-lock.json`. A plain `ls -1` reports an emptied-but-for-dotfiles directory as 0.
  NODE_MODULES_ENTRIES="$(ls -1A "${INSTALL_DIR}/node_modules" 2>/dev/null | wc -l | tr -d ' ')"
else
  NODE_MODULES_ENTRIES="0"
fi
if [ "$TSX_PRESENT" = "yes" ]; then
  RMD_VERDICT="ok"
elif [ "$NODE_MODULES_ENTRIES" = "0" ]; then
  RMD_VERDICT="BROKEN: node_modules is empty — every rmd verb and the launchd supervisor are dead"
else
  RMD_VERDICT="BROKEN: node_modules/.bin/tsx is missing — every rmd verb is dead"
fi

# ── probe: daemon liveness, the max ts over the `daemon.` prefix ──────────────────────────────
DAEMON_LAST_TS=""
DAEMON_LAST_STEP=""
DAEMON_BOOT_TS=""
DAEMON_BOOT_SHA=""
# W1-T494: initialize to unknown before checking ledger readability.
STALE_PIN_SHA=""
STALE_PIN_NEW_SHA=""
STALE_PIN_TS=""
STALE_PIN_VERDICT="unknown — no readable ledger"
TREE_DIRTY="unknown"
STALE_LINE=""
DIRTY_LINE=""
BOOT_EPOCH_FOR_PIN=""
LEDGER_STATE="ok"
if [ ! -r "$LEDGER" ]; then
  LEDGER_STATE="unreadable — no ledger at ${LEDGER}"
else
  # appendLedger writes a leading "ts" field. Torn rows that lack that shape are ignored.
  # Read the live, plain rotation, and gzipped rotation forms (W1-T3227). Recent daemon.* rows
  # can rotate out of the live file, leaving an old escalation as its newest row (#4782).

  # One newest-first pass replaces three full scans (#11937). Return the maximum daemon ts T,
  # the last daemon step on a row at T in union order, and the newest boot by timestamp.
  # For ties, union order is live, plain, gzip, then glob order within each. File order alone
  # once let an archived boot outrank a newer live boot (2026-12-03).
  # A rotation stamp bounds every row (rotateLedgerLocked, compactedArchiveName, W1-T4100).
  # Skip older rotations only when their stamps rule out every remaining answer. Read unstamped
  # rotations and continue to the oldest when an answer is absent. LC_ALL=C keeps byte ordering.
  # Falsifier: test/the-beat-answers-its-ledger-questions-in-one-pass.test.ts.
  ledger_union_answers() {
    local _f
    {
      printf '%s\n' "$LEDGER"
      for _f in "${RMD_ROOT}/state/"ledger.*.ndjson "${RMD_ROOT}/state/"ledger.*.ndjson.gz; do
        [ -e "$_f" ] && printf '%s\n' "$_f"
      done
    } | LC_ALL=C awk '
      # A single-quoted path for the one command this runs; the quote char is made, never written,
      # so this program never closes the single quotes it is written inside.
      function shq(s,   q) { q = sprintf("%c", 39); gsub(q, q "\"" q "\"" q, s); return q s q }
      function stampof(p,   n) {
        n = p; sub(/.*\//, "", n)
        if (n ~ /^ledger\.[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]-[0-9][0-9]-[0-9][0-9]-[0-9][0-9][0-9]Z\.ndjson(\.gz)?$/)
          return substr(n, 8, 10) "T" substr(n, 19, 2) ":" substr(n, 22, 2) ":" substr(n, 25, 2)
        return "~"
      }
      function consider(line, r, ln,   rest, p, m, ts, v, tok, s) {
        if (wantQ && index(line, "\"step\":\"daemon") && line ~ /"step":"daemon\./) {
          if (substr(line, 1, 7) == "{\"ts\":\"") {
            rest = substr(line, 8); p = index(rest, "\"")
            if (p > 0) { ts = substr(rest, 1, p - 1); if (!haveMax || ts > max) { max = ts; haveMax = 1 } }
          }
          tok = ""; s = line
          while (match(s, /"step":"daemon\.[^"]*"/)) { tok = substr(s, RSTART + 8, RLENGTH - 9); s = substr(s, RSTART + RLENGTH) }
          if (tok != "") {
            s = line
            while ((p = index(s, "\"ts\":\"")) > 0) {
              s = substr(s, p + 6); m = index(s, "\"")
              if (m == 0) break
              v = substr(s, 1, m - 1); s = substr(s, m + 1)
              if (haveMax && v < max) continue
              if (!(v in candTok) || r > candRank[v] || (r == candRank[v] && ln >= candLine[v])) {
                candTok[v] = tok; candRank[v] = r; candLine[v] = ln
              }
            }
          }
        }
        if (index(line, "daemon") && line ~ /"step":"daemon.boot"/) {
          ts = ""
          if (substr(line, 1, 7) == "{\"ts\":\"") { rest = substr(line, 8); p = index(rest, "\""); if (p > 0) ts = substr(rest, 1, p - 1) }
          if (bootLine == "" || ts > bootMax || (ts == bootMax && r >= bootRank)) { bootLine = line; bootMax = ts; bootRank = r }
        }
      }
      function scanfile(i,   p, cmd, line, ln) {
        p = path[i]; ln = 0
        if (p ~ /\.gz$/) {
          cmd = "gzip -dc -- " shq(p) " 2>/dev/null"
          while ((cmd | getline line) > 0) consider(line, i, ++ln)
          close(cmd)
        } else {
          while ((getline line < p) > 0) consider(line, i, ++ln)
          close(p)
        }
      }
      { path[NR - 1] = $0; n = NR - 1 }
      END {
        for (i = 1; i <= n; i++) { st[i] = stampof(path[i]); ord[i] = i }
        for (i = 2; i <= n; i++) {
          k = ord[i]; j = i - 1
          while (j >= 1 && (st[ord[j]] < st[k] || (st[ord[j]] == st[k] && ord[j] < k))) { ord[j + 1] = ord[j]; j-- }
          ord[j + 1] = k
        }
        haveMax = 0; max = ""; bootRank = -1; bootLine = ""; bootMax = ""; wantQ = 1
        if (n >= 0) scanfile(0)
        for (k = 1; k <= n; k++) {
          i = ord[k]
          if (wantQ && haveMax && st[i] != "~" && st[i] < substr(max, 1, 19)) wantQ = 0
          if (!wantQ && bootLine != "" && st[i] < substr(bootMax, 1, 19)) break
          scanfile(i)
        }
        print "T=" max
        print "S=" ((max != "" && (max in candTok)) ? candTok[max] : "")
        print "B=" bootLine
      }' 2>/dev/null
  }
  BOOT_LINE=""
  while IFS= read -r _answer; do
    case "$_answer" in
      T=*) DAEMON_LAST_TS="${_answer#T=}" ;;
      S=*) DAEMON_LAST_STEP="${_answer#S=}" ;;
      B=*) BOOT_LINE="${_answer#B=}" ;;
    esac
  done <<LEDGER_ANSWERS
$(ledger_union_answers)
LEDGER_ANSWERS
  if [ -n "$BOOT_LINE" ]; then
    DAEMON_BOOT_TS="$(printf '%s' "$BOOT_LINE" | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
    DAEMON_BOOT_SHA="$(printf '%s' "$BOOT_LINE" | grep -o '"head_sha":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
  fi

  # Stale pin (W1-T494): daemonFreshnessFromService keeps a daemon running on a dirty install
  # to avoid a restart loop. daemon.stale_code has both SHAs even when boot and install agree
  # on the same old SHA. Read the latest row without Git or network calls. Rotation retains
  # the newest row per step, so this probe needs no DECISION_RELEVANT_LEDGER_STEPS entry.
  STALE_LINE="$(grep -F '"step":"daemon.stale_code"' "$LEDGER" 2>/dev/null | tail -n 1)"
  DIRTY_LINE="$(grep -F '"step":"daemon.tree_dirty"' "$LEDGER" 2>/dev/null | tail -n 1)"
  if [ -n "$STALE_LINE" ]; then
    STALE_PIN_TS="$(printf '%s' "$STALE_LINE" | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
    STALE_PIN_SHA="$(printf '%s' "$STALE_LINE" | grep -o '"old_sha":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
    STALE_PIN_NEW_SHA="$(printf '%s' "$STALE_LINE" | grep -o '"new_sha":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
  fi
  # A row OLDER than the current boot describes a previous incarnation and must not be reported as
  # the running one — the beat's whole purpose here is to say what THIS process is pinned to.
  STALE_EPOCH="$(epoch_of "$STALE_PIN_TS")"
  DIRTY_TS="$(printf '%s' "$DIRTY_LINE" | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
  DIRTY_EPOCH="$(epoch_of "$DIRTY_TS")"
  BOOT_EPOCH_FOR_PIN="$(epoch_of "$DAEMON_BOOT_TS")"
  if [ -n "$STALE_EPOCH" ] && [ -n "$BOOT_EPOCH_FOR_PIN" ] && [ "$STALE_EPOCH" -ge "$BOOT_EPOCH_FOR_PIN" ]; then
    STALE_PIN_VERDICT="STALE: running ${STALE_PIN_SHA:-unknown}, origin advanced to ${STALE_PIN_NEW_SHA:-unknown}"
  elif [ -n "$DAEMON_BOOT_TS" ]; then
    STALE_PIN_VERDICT="ok"
  else
    STALE_PIN_VERDICT="unknown — no daemon.boot line to date the pin against"
  fi
  if [ -n "$DIRTY_EPOCH" ] && [ -n "$BOOT_EPOCH_FOR_PIN" ] && [ "$DIRTY_EPOCH" -ge "$BOOT_EPOCH_FOR_PIN" ]; then
    TREE_DIRTY="yes"
  elif [ -n "$DAEMON_BOOT_TS" ]; then
    TREE_DIRTY="no"
  fi
fi

DAEMON_LAST_EPOCH="$(epoch_of "$DAEMON_LAST_TS")"
DAEMON_AGE_S=""
if [ -n "$DAEMON_LAST_EPOCH" ]; then DAEMON_AGE_S="$((NOW_EPOCH - DAEMON_LAST_EPOCH))"; fi
BOOT_EPOCH="$(epoch_of "$DAEMON_BOOT_TS")"
BOOT_AGE_S=""
if [ -n "$BOOT_EPOCH" ]; then BOOT_AGE_S="$((NOW_EPOCH - BOOT_EPOCH))"; fi

# Allow ten minutes for multiple DEFAULT_POLL_INTERVAL_MS ticks or a slow GitHub read.
DAEMON_STALE_AFTER_S=600
if [ -z "$DAEMON_AGE_S" ]; then
  DAEMON_VERDICT="unknown — no daemon.* line in the ledger"
elif [ "$DAEMON_AGE_S" -le "$DAEMON_STALE_AFTER_S" ]; then
  DAEMON_VERDICT="live"
else
  DAEMON_VERDICT="STALE — last poll $(human_age "$DAEMON_AGE_S") ago"
fi

# ── probe: drain verdict (W1-T12939) ─────────────────────────────────────────────────────────────
# A held instance writes `daemon.pause` each poll, carrying the in-flight census (`in_flight_count`,
# `in_flight_oldest_age_ms`) and its hold episode (`drain_episode`); the first empty census of an episode
# writes `daemon.drained` with the same episode, a unit appearing after it `daemon.drain_reopened`. This
# reads the newest of them. DEGRADE TO `unknown`, NEVER TO `drained`: an unreadable ledger, a daemon whose
# newest line is stale (the same rule as daemon_verdict), or a pause row with no census says so.
DRAIN_VERDICT="unknown — no readable ledger"
if [ "$LEDGER_STATE" = "ok" ]; then
  if [ -z "$DAEMON_AGE_S" ] || [ "$DAEMON_AGE_S" -gt "$DAEMON_STALE_AFTER_S" ]; then
    DRAIN_VERDICT="unknown — the daemon's newest ledger line is stale or absent"
  else
    DRAIN_PAUSE_LINE="$(grep -F '"step":"daemon.pause"' "$LEDGER" 2>/dev/null | tail -n 1)"
    DRAIN_PAUSE_TS="$(printf '%s' "$DRAIN_PAUSE_LINE" | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
    DRAIN_PAUSE_EPOCH="$(epoch_of "$DRAIN_PAUSE_TS")"
    if [ -z "$DRAIN_PAUSE_LINE" ] || [ -z "$DRAIN_PAUSE_EPOCH" ] || [ "$((NOW_EPOCH - DRAIN_PAUSE_EPOCH))" -gt "$DAEMON_STALE_AFTER_S" ]; then
      DRAIN_VERDICT="not-paused"
    else
      DRAIN_COUNT="$(printf '%s' "$DRAIN_PAUSE_LINE" | grep -o '"in_flight_count":[0-9]*' | head -n 1 | cut -d: -f2)"
      DRAIN_OLDEST_MS="$(printf '%s' "$DRAIN_PAUSE_LINE" | grep -o '"in_flight_oldest_age_ms":[0-9]*' | head -n 1 | cut -d: -f2)"
      DRAIN_EPISODE="$(printf '%s' "$DRAIN_PAUSE_LINE" | grep -o '"drain_episode":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
      DRAIN_STATE_LINE="$(grep -E '"step":"daemon\.(drained|drain_reopened)"' "$LEDGER" 2>/dev/null | tail -n 1)"
      DRAIN_STATE_TS="$(printf '%s' "$DRAIN_STATE_LINE" | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
      DRAIN_STATE_EPISODE="$(printf '%s' "$DRAIN_STATE_LINE" | grep -o '"drain_episode":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
      if [ -z "$DRAIN_COUNT" ]; then
        DRAIN_VERDICT="unknown — the newest daemon.pause row carries no in-flight census"
      elif [ "$DRAIN_COUNT" -gt 0 ]; then
        DRAIN_VERDICT="draining — ${DRAIN_COUNT} in flight"
        if [ -n "$DRAIN_OLDEST_MS" ]; then DRAIN_VERDICT="${DRAIN_VERDICT}, oldest $(human_age "$((DRAIN_OLDEST_MS / 1000))")"; fi
      elif printf '%s' "$DRAIN_PAUSE_LINE" | grep -qF '"in_flight_unobserved"'; then
        # An empty census that names the unit kinds it could not see is not a drained claim: a garden child or judge call may be live.
        DRAIN_VERDICT="unknown — the census does not cover every kind of in-flight unit"
      elif [ -n "$DRAIN_EPISODE" ] && [ "$DRAIN_EPISODE" = "$DRAIN_STATE_EPISODE" ] && printf '%s' "$DRAIN_STATE_LINE" | grep -qF '"step":"daemon.drained"'; then
        DRAIN_VERDICT="drained — at ${DRAIN_STATE_TS}"
      else
        DRAIN_VERDICT="draining — 0 in flight, the daemon.drained row for this hold is not written yet"
      fi
    fi
  fi
fi

# ── probe: deploy-supervisor liveness (W1-T2349, W1-T13388) ──────────────────────────────────
# A launchd cycle always leaves a deploy.* row. The host watchdog can finish a healthy tick before
# deploy-run, or spend a long time in its oneshot service. Keep the ledger age in the payload and
# consult the watchdog when the row is old. With no deploy row the verdict is unknown and the age
# field is absent, as on hosts that have never run a deploy cycle.
SUPERVISOR_LAST_TS=""
SUPERVISOR_LAST_STEP=""
SUPERVISOR_SOURCE="ledger"
if [ ! -r "$LEDGER" ]; then
  SUPERVISOR_SOURCE="unreadable — no ledger at ${LEDGER}"
else
  SUPERVISOR_LAST_TS="$(grep '"step":"deploy\.' "$LEDGER" 2>/dev/null \
    | sed -n 's/^{"ts":"\([^"]*\)".*/\1/p' | sort | tail -n 1)"
  if [ -n "$SUPERVISOR_LAST_TS" ]; then
    SUPERVISOR_LAST_STEP="$(grep -F "\"ts\":\"${SUPERVISOR_LAST_TS}\"" "$LEDGER" 2>/dev/null \
      | grep -o '"step":"deploy\.[^"]*"' | tail -n 1 | cut -d'"' -f4)"
  else
    SUPERVISOR_SOURCE="no deploy.* line in the ledger — this host may never run a deploy-supervisor cycle (the container host advances via deploy/entrypoint.sh instead, W1-T483)"
  fi
fi

SUPERVISOR_LAST_EPOCH="$(epoch_of "$SUPERVISOR_LAST_TS")"
SUPERVISOR_AGE_S=""
if [ -n "$SUPERVISOR_LAST_EPOCH" ]; then SUPERVISOR_AGE_S="$((NOW_EPOCH - SUPERVISOR_LAST_EPOCH))"; fi

HEARTBEAT_SYSTEMCTL="${RMD_HEARTBEAT_SYSTEMCTL:-systemctl}"

# systemctl show renders timestamps as "Mon YYYY-MM-DD HH:MM:SS UTC" and finite timespans as
# space-separated terms such as "1h 15min" or "4.500000s". Compare in seconds like the ledger.
watchdog_within_window() {
  local stamp="$1" span="$2" epoch
  [[ "$stamp" == ???\ ????-??-??\ ??:??:??\ UTC ]] || return 1
  [[ "$span" != *$'\n'* ]] || return 1
  stamp="${stamp#* }"
  stamp="${stamp% UTC}"
  epoch="$(epoch_of "${stamp/ /T}Z")"
  [ -n "$epoch" ] && [ "$epoch" -le "$NOW_EPOCH" ] || return 1
  LC_ALL=C awk -v age="$((NOW_EPOCH - epoch))" -v span="$span" 'BEGIN {
    scale["y"] = 31557600; scale["month"] = 2629800; scale["w"] = 604800
    scale["d"] = 86400; scale["h"] = 3600; scale["min"] = 60
    scale["s"] = 1; scale["ms"] = 0.001; scale["us"] = 0.000001
    count = split(span, terms, " ")
    for (i = 1; i <= count; i++) {
      if (!match(terms[i], /^[0-9]+(\.[0-9]+)?/)) exit 1
      unit = substr(terms[i], RLENGTH + 1)
      if (!(unit in scale)) exit 1
      limit += substr(terms[i], 1, RLENGTH) * scale[unit]
    }
    exit !(limit > 0 && age <= limit)
  }'
}

watchdog_supervisor_source() {
  local timer=rmd-fleet-watchdog.timer service=rmd-fleet-watchdog.service
  local properties trigger interval state substate started timeout
  command -v "$HEARTBEAT_SYSTEMCTL" >/dev/null 2>&1 || return 1
  if properties="$(LC_ALL=C TZ=UTC "$HEARTBEAT_SYSTEMCTL" show "$timer" \
      -p ActiveState -p LastTriggerUSec -p TimersMonotonic 2>/dev/null </dev/null)"; then
    state="$(sed -n 's/^ActiveState=//p' <<< "$properties")"
    trigger="$(sed -n 's/^LastTriggerUSec=//p' <<< "$properties")"
    interval="$(sed -n 's/^TimersMonotonic={ OnUnitActiveUSec=\([^;]*\) ;.*/\1/p' <<< "$properties")"
    if [ "$state" = active ] && watchdog_within_window "$trigger" "$interval"; then
      printf '%s LastTriggerUSec=%s within OnUnitActiveUSec=%s' "$timer" "$trigger" "$interval"
      return 0
    fi
  fi
  properties="$(LC_ALL=C TZ=UTC "$HEARTBEAT_SYSTEMCTL" show "$service" \
    -p ActiveState -p SubState -p ExecMainStartTimestamp -p TimeoutStartUSec 2>/dev/null </dev/null)" || return 1
  state="$(sed -n 's/^ActiveState=//p' <<< "$properties")"
  substate="$(sed -n 's/^SubState=//p' <<< "$properties")"
  case "$state:$substate" in activating:start|active:running) ;; *) return 1 ;; esac
  started="$(sed -n 's/^ExecMainStartTimestamp=//p' <<< "$properties")"
  timeout="$(sed -n 's/^TimeoutStartUSec=//p' <<< "$properties")"
  watchdog_within_window "$started" "$timeout" || return 1
  printf '%s ExecMainStartTimestamp=%s within TimeoutStartUSec=%s' "$service" "$started" "$timeout"
}

# Ledger fallback for launchd's 120s cycle, allowing the same 10x margin as the daemon probe.
SUPERVISOR_STALE_AFTER_S=1200
if [ -z "$SUPERVISOR_AGE_S" ]; then
  SUPERVISOR_VERDICT="unknown"
elif [ "$SUPERVISOR_AGE_S" -le "$SUPERVISOR_STALE_AFTER_S" ]; then
  SUPERVISOR_VERDICT="live"
elif watchdog_source="$(watchdog_supervisor_source)"; then
  SUPERVISOR_SOURCE="$watchdog_source"
  SUPERVISOR_VERDICT="live"
else
  SUPERVISOR_VERDICT="STALE — last deploy cycle $(human_age "$SUPERVISOR_AGE_S") ago"
fi

DISPATCH_LAST_TS=""
DISPATCH_TS_LIST=""
DISPATCH_BLOCK_REASON="none"
if [ -f "$LEDGER" ]; then
  # W1-T13249: the newest run that PASSED its dispatch claim (`dispatch.claim` with proceed true), or the newest run.start
  # of a run that took no claim — never a run the claim refused before spend (run.start is logged before the claim).
  DISPATCH_SCAN="$(grep -E '"step":"(run\.start|dispatch\.claim)"' "$LEDGER" 2>/dev/null | awk '
    function field(line, key,    m, v) {
      if (!match(line, "\"" key "\":\"[^\"]*\"")) return ""
      v = substr(line, RSTART, RLENGTH); sub("^\"" key "\":\"", "", v); sub("\"$", "", v); return v
    }
    index($0, "\"step\":\"dispatch.claim\"") {
      rid = field($0, "run_id"); if (rid != "") claimed[rid] = 1
      if (index($0, "\"proceed\":true")) {
        if (best == "" || field($0, "ts") > best) best = field($0, "ts")
        listed[++nl] = field($0, "ts")
      }
      next
    }
    index($0, "\"lane\":\"run-task\"") { n++; rids[n] = field($0, "run_id"); tss[n] = field($0, "ts") }
    END {
      for (i = 1; i <= n; i++) if ((rids[i] == "" || !(rids[i] in claimed)) && tss[i] > best) best = tss[i]
      for (i = 1; i <= n; i++) if (rids[i] == "" || !(rids[i] in claimed)) listed[++nl] = tss[i]
      print best
      for (i = 1; i <= nl; i++) print listed[i]
    }')"
  # First line: the newest dispatch (unchanged W1-T13249 answer). The rest: every dispatch the same rule counts.
  DISPATCH_LAST_TS="$(printf '%s\n' "$DISPATCH_SCAN" | head -n 1)"
  DISPATCH_TS_LIST="$(printf '%s\n' "$DISPATCH_SCAN" | tail -n +2)"
  BLOCK_LINE="$(grep -E '"step":"(daemon_selfrestart_for_freshness|daemon\.pause|dispatch\.skipped)"' "$LEDGER" 2>/dev/null | tail -n 1)"
  if [ -n "$BLOCK_LINE" ]; then
    BLOCK_STEP="$(printf '%s' "$BLOCK_LINE" | grep -o '"step":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
    BLOCK_WHY="$(printf '%s' "$BLOCK_LINE" | grep -o '"reason":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
    DISPATCH_LAST_BLOCK_TS="$(printf '%s' "$BLOCK_LINE" | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
    DISPATCH_LAST_BLOCK="${BLOCK_STEP}${BLOCK_WHY:+:${BLOCK_WHY}}"
    # The newest block row is in force only until a dispatch follows it. daemon_selfrestart_for_freshness is written
    # at the old lifetime's exit, so without this check an ended restart read as a live hold after every boot.
    BLOCK_EPOCH="$(epoch_of "$DISPATCH_LAST_BLOCK_TS")"
    LAST_DISPATCH_EPOCH="$(epoch_of "$DISPATCH_LAST_TS")"
    if [ -z "$LAST_DISPATCH_EPOCH" ] || [ -z "$BLOCK_EPOCH" ] || [ "$BLOCK_EPOCH" -ge "$LAST_DISPATCH_EPOCH" ]; then
      DISPATCH_BLOCK_REASON="$DISPATCH_LAST_BLOCK"
    fi
  fi
fi

DISPATCH_LAST_EPOCH="$(epoch_of "$DISPATCH_LAST_TS")"
DISPATCH_AGE_S=""
if [ -n "$DISPATCH_LAST_EPOCH" ]; then DISPATCH_AGE_S="$((NOW_EPOCH - DISPATCH_LAST_EPOCH))"; fi

# W1-T13256: the stall bound is 3× P90 of the latest 50 dispatch gaps within seven days
# (W1-T13249), with a 30-minute floor for bursts. With fewer than eight gaps use 21600 s.
# Use the live ledger's retained rows to avoid a whole-union scan on every beat (W1-T3227).
# On 2026-11-16 a 5h48m dispatch gap passed under the fixed six-hour threshold.
DISPATCH_STALL_FALLBACK_S=21600
DISPATCH_STALL_MIN_GAPS=8
DISPATCH_STALL_PROBE="$(printf '%s\n' "$DISPATCH_TS_LIST" | LC_ALL=C sort -u | awk -v now="$NOW_EPOCH" '
  function epoch(ts,   y, m, d, era, yoe, doy, doe) {
    if (ts !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/) return -1
    y = substr(ts, 1, 4) + 0; m = substr(ts, 6, 2) + 0; d = substr(ts, 9, 2) + 0
    if (m <= 2) y--
    era = int(y / 400); yoe = y - era * 400
    doy = int((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
    doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
    return (era * 146097 + doe - 719468) * 86400 + substr(ts, 12, 2) * 3600 + substr(ts, 15, 2) * 60 + substr(ts, 18, 2)
  }
  { e = epoch($0); if (e >= 0 && e >= now - 604800) t[++n] = e }
  END {
    for (i = 2; i <= n; i++) g[i - 1] = t[i] - t[i - 1]
    ng = n > 1 ? n - 1 : 0
    first = ng > 50 ? ng - 49 : 1; k = 0
    for (i = first; i <= ng; i++) w[++k] = g[i]
    for (i = 2; i <= k; i++) { v = w[i]; j = i - 1; while (j >= 1 && w[j] > v) { w[j + 1] = w[j]; j-- } w[j + 1] = v }
    r = int(0.9 * k); if (r < 0.9 * k) r++
    print k, (k > 0 ? w[r] : 0)
  }')"
DISPATCH_STALL_GAPS="${DISPATCH_STALL_PROBE%% *}"
DISPATCH_STALL_P90_S="${DISPATCH_STALL_PROBE##* }"
case "$DISPATCH_STALL_GAPS" in ''|*[!0-9]*) DISPATCH_STALL_GAPS=0; DISPATCH_STALL_P90_S=0 ;; esac
if [ "$DISPATCH_STALL_GAPS" -ge "$DISPATCH_STALL_MIN_GAPS" ]; then
  DISPATCH_STALLED_AFTER_S="$((DISPATCH_STALL_P90_S * 3))"
  DISPATCH_STALL_BOUND_SOURCE="derived:p90x3(gaps=${DISPATCH_STALL_GAPS},p90=${DISPATCH_STALL_P90_S}s)"
  if [ "$DISPATCH_STALLED_AFTER_S" -lt 1800 ]; then
    DISPATCH_STALLED_AFTER_S=1800
    DISPATCH_STALL_BOUND_SOURCE="derived:floor1800(gaps=${DISPATCH_STALL_GAPS},p90=${DISPATCH_STALL_P90_S}s)"
  fi
else
  DISPATCH_STALLED_AFTER_S="$DISPATCH_STALL_FALLBACK_S"
  DISPATCH_STALL_BOUND_SOURCE="fixed-fallback:too-few-gaps(${DISPATCH_STALL_GAPS}<${DISPATCH_STALL_MIN_GAPS})"
fi
if [ "$DAEMON_LAST_STEP" = "daemon.idle_starved.pulse" ] && [ -n "$DAEMON_AGE_S" ] && [ "$DAEMON_AGE_S" -le "$DAEMON_STALE_AFTER_S" ]; then
  DISPATCH_VERDICT="idle_starved — no open PRs or auto-build tasks at last admission"
elif [ -z "$DISPATCH_AGE_S" ]; then
  DISPATCH_VERDICT="unknown"
elif [ "$DISPATCH_AGE_S" -le "$DISPATCH_STALLED_AFTER_S" ]; then
  DISPATCH_VERDICT="building"
else
  DISPATCH_VERDICT="STALLED — last build dispatch $(human_age "$DISPATCH_AGE_S") ago; last block: ${DISPATCH_BLOCK_REASON}"
fi

# ── probe: cheap diagnostics ──────────────────────────────────────────────────────────────────
# `df -Pk` is the POSIX-portable form and reports 1K blocks on both macOS and Linux, so this one
# expression is correct on the mini and on any future host. `readDiskFreeBytes`
# (src/lib/daemon-health.ts) computes the same headroom from statfs for the console's widget.
DISK_FREE_KB="$(df -Pk "$RMD_ROOT" 2>/dev/null | awk 'NR==2 {print $4}')"
[ -n "$DISK_FREE_KB" ] || DISK_FREE_KB="unknown"

# W1-T2767: report host filesystems separately. On 2026-09-02 the OS disk filled while
# RMD_ROOT on the data disk stayed green (W1-T2757, W1-T2758). A container's overlay or binds
# cannot reliably represent host /. Dedup by df's device column. Failed reads are unknown.
df_field() { df -Pk "$1" 2>/dev/null | awk -v c="$2" 'NR==2 {print $c}'; }
ROOT_FS_FREE_KB="$(df_field / 4)"; [ -n "$ROOT_FS_FREE_KB" ] || ROOT_FS_FREE_KB="unknown"
ROOT_FS_DEVICE="$(df_field / 1)";  [ -n "$ROOT_FS_DEVICE" ]  || ROOT_FS_DEVICE="unknown"
STATE_FS_DEVICE="$(df_field "$RMD_ROOT" 1)"; [ -n "$STATE_FS_DEVICE" ] || STATE_FS_DEVICE="unknown"

# The smallest READABLE headroom across the distinct devices — the number a reader should alarm on,
# since any one of them filling halts the fleet. `unknown` only when nothing was readable; a single
# unreadable device never drags a readable minimum to `unknown`, and never invents a 0.
DISK_MIN_FREE_KB="unknown"
for _kb in "$DISK_FREE_KB" "$ROOT_FS_FREE_KB"; do
  case "$_kb" in ''|*[!0-9]*) continue ;; esac
  case "$DISK_MIN_FREE_KB" in
    unknown) DISK_MIN_FREE_KB="$_kb" ;;
    *) [ "$_kb" -lt "$DISK_MIN_FREE_KB" ] && DISK_MIN_FREE_KB="$_kb" ;;
  esac
done

# W1-T5549: include scratch, which holds worktrees and swap and can fill independently.
# RMD_SCRATCH_ROOT defaults to /mnt/scratch. A missing root is absent and an unreadable one
# is unknown. Fold a numeric reading into the minimum unless its known device is already counted.
SCRATCH_ROOT="${RMD_SCRATCH_ROOT:-/mnt/scratch}"
if [ -d "$SCRATCH_ROOT" ]; then
  SCRATCH_FS_FREE_KB="$(df_field "$SCRATCH_ROOT" 4)"
  case "$SCRATCH_FS_FREE_KB" in ''|*[!0-9]*) SCRATCH_FS_FREE_KB="unknown" ;; esac
  SCRATCH_FS_DEVICE="$(df_field "$SCRATCH_ROOT" 1)"; [ -n "$SCRATCH_FS_DEVICE" ] || SCRATCH_FS_DEVICE="unknown"
else
  SCRATCH_FS_FREE_KB="absent"; SCRATCH_FS_DEVICE="absent"
fi
SCRATCH_FS_SHARED="no"
if [ "$SCRATCH_FS_DEVICE" != "unknown" ] && { [ "$SCRATCH_FS_DEVICE" = "$ROOT_FS_DEVICE" ] || [ "$SCRATCH_FS_DEVICE" = "$STATE_FS_DEVICE" ]; }; then
  SCRATCH_FS_SHARED="yes"
fi
if [ "$SCRATCH_FS_SHARED" = "no" ]; then
  case "$SCRATCH_FS_FREE_KB" in
    ''|*[!0-9]*) ;;
    *) case "$DISK_MIN_FREE_KB" in
         unknown) DISK_MIN_FREE_KB="$SCRATCH_FS_FREE_KB" ;;
         *) [ "$SCRATCH_FS_FREE_KB" -lt "$DISK_MIN_FREE_KB" ] && DISK_MIN_FREE_KB="$SCRATCH_FS_FREE_KB" ;;
       esac ;;
  esac
fi

# ── probe: swap, inodes, total size, the janitor's last result, consumer sizes (W1-T4804) ──────
# WHY: every host resource this fleet loses (disk, swap, inodes) was seen only AFTER it ran out.
# The gardener (src/lib/host-resource-gardener.ts) fits a trend over these beats, so each value is
# a plain number or the literal `unknown` — NEVER an invented 0. `unknown` swap is not "no swap".
# Numeric check shared by every field below: digits only, else unknown.
num_or_unknown() { case "$1" in ''|*[!0-9]*) printf 'unknown' ;; *) printf '%s' "$1" ;; esac; }

ROOT_FS_TOTAL_KB="$(num_or_unknown "$(df_field / 2)")"

# W1-T12253: mirror the host janitor's marks by device; unreadable sizes cannot imply zero reserve.
volume_reserve_kb() {
  local total="$1" device="$2" marks="$WATCH_FS" entry path mark pct free kb candidate reserve="unknown" root_watched=no
  case "$total" in ''|*[!0-9]*|?????????????????*) printf unknown; return ;; esac
  [ "$total" -gt 0 ] && [ "$device" != unknown ] || { printf unknown; return; }
  for entry in $marks; do [ "${entry%:*}" = / ] && root_watched=yes; done
  [ "$root_watched" = yes ] || marks="/:$HIGH_WATER $marks"
  for entry in $marks; do
    path="${entry%:*}"; mark="${entry##*:}"; pct="${mark%%/*}"; free=""
    case "$entry" in *:*) ;; *) printf unknown; return ;; esac
    case "$mark" in */*) free="${mark#*/}" ;; esac
    case "$pct" in ''|*[!0-9]*|????*) printf unknown; return ;; esac
    case "$free" in '' ) ;; *[!0-9KMGT]*|[KMGT]*|*[KMGT]?*) printf unknown; return ;; esac
    kb="${free%[KMGT]}"
    case "$kb" in ????????????????*) printf unknown; return ;; esac
    pct=$((10#$pct)); kb=$((10#${kb:-0}))
    [ -n "$path" ] && [ "$pct" -le 100 ] || { printf unknown; return; }
    case "$free" in
      *M) kb=$((kb * 1024)) ;; *G) kb=$((kb * 1048576)) ;; *T) kb=$((kb * 1073741824)) ;;
    esac
    [ "$(df_field "$path" 1)" = "$device" ] || continue
    candidate=$((10#$total * (100 - pct) / 100))
    [ "$kb" -le "$candidate" ] || candidate="$kb"
    if [ "$reserve" = unknown ] || [ "$candidate" -gt "$reserve" ]; then reserve="$candidate"; fi
  done
  printf '%s' "$reserve"
}
ROOT_FS_RESERVE_KB=unknown; STATE_FS_RESERVE_KB=unknown
if [ "$(uname -s 2>/dev/null)" = Linux ]; then
  HIGH_WATER="${HIGH_WATER:-85}"
  WATCH_FS="${RMD_CLEANUP_WATCH_FS-/mnt/rmd:85 /mnt/scratch:90/40G}"
  ROOT_FS_RESERVE_KB="$(volume_reserve_kb "$ROOT_FS_TOTAL_KB" "$ROOT_FS_DEVICE")"
  STATE_FS_TOTAL_KB="$(num_or_unknown "$(df_field "$RMD_ROOT" 2)")"
  STATE_FS_RESERVE_KB="$(volume_reserve_kb "$STATE_FS_TOTAL_KB" "$STATE_FS_DEVICE")"
fi
STATE_FS_RESERVE_LINE=""
if [ "$STATE_FS_DEVICE" != "$ROOT_FS_DEVICE" ] || [ "$STATE_FS_DEVICE" = unknown ]; then
  STATE_FS_RESERVE_LINE="
state_fs_reserve_kb=${STATE_FS_RESERVE_KB}"
fi

# Free inodes on `/`: the column is found by its HEADER (`IFree` on Linux, `ifree` on macOS) because
# the column position differs between the two. A filesystem that reports no inode table (`-`) is
# `unknown`.
inodes_free() {
  local out
  out="$(df -Pi / 2>/dev/null | awk 'NR==1 {for (i=1;i<=NF;i++) if (tolower($i)=="ifree") c=i} NR==2 && c {print $c}')"
  case "$out" in ''|*[!0-9]*) out="$(df -i / 2>/dev/null | awk 'NR==1 {for (i=1;i<=NF;i++) if (tolower($i)=="ifree") c=i} NR==2 && c {print $c}')" ;; esac
  num_or_unknown "$out"
}
ROOT_FS_INODES_FREE="$(inodes_free)"

# Swap. Linux reads /proc/meminfo; macOS reads `sysctl vm.swapusage` ("total = 7168.00M  used =
# 5427.25M  free = ..."). Both seams are overridable (RMD_MEMINFO, RMD_SYSCTL) so the tests can
# drive the unreadable case on any host.
SWAP_USED_KB="unknown"; SWAP_TOTAL_KB="unknown"
MEMINFO="${RMD_MEMINFO:-/proc/meminfo}"
SYSCTL_BIN="${RMD_SYSCTL:-sysctl}"
if [ -r "$MEMINFO" ]; then
  _swap_total="$(awk '/^SwapTotal:/ {print $2}' "$MEMINFO" 2>/dev/null)"
  _swap_free="$(awk '/^SwapFree:/ {print $2}' "$MEMINFO" 2>/dev/null)"
  case "${_swap_total}${_swap_free}" in
    ''|*[!0-9]*) : ;;
    *)
      if [ -n "$_swap_total" ] && [ -n "$_swap_free" ] && [ "$_swap_free" -le "$_swap_total" ]; then
        SWAP_TOTAL_KB="$_swap_total"; SWAP_USED_KB="$((_swap_total - _swap_free))"
      fi ;;
  esac
elif command -v "$SYSCTL_BIN" >/dev/null 2>&1; then
  _swap_pair="$("$SYSCTL_BIN" -n vm.swapusage 2>/dev/null | awk '
    function kb(v,   n, u) { n = v + 0; u = substr(v, length(v)); if (u == "G") return n * 1048576; if (u == "M") return n * 1024; if (u == "K") return n; return -1 }
    { for (i = 1; i <= NF; i++) { if ($i == "total") t = $(i + 2); if ($i == "used") u2 = $(i + 2) } }
    END { a = kb(t); b = kb(u2); if (t != "" && u2 != "" && a >= 0 && b >= 0) printf "%d %d", a, b }')"
  if [ -n "$_swap_pair" ]; then SWAP_TOTAL_KB="${_swap_pair% *}"; SWAP_USED_KB="${_swap_pair#* }"; fi
fi

# Select the newest completed result across Azure and the two Mac jobs.
JANITOR_LOGS="${RMD_JANITOR_LOGS:-${HOME}/host-cleanup.log:/tmp/remudero-janitor-*.log:${HOME}/Library/Logs/remudero/janitor.log:${HOME}/Library/Logs/remudero/tmp-reclaim.log}"
JANITOR_LOG=none; JANITOR_TS=unknown; JANITOR_BEFORE=unknown; JANITOR_AFTER=unknown; JANITOR_FREED=unknown
JANITOR_REMOVED=unknown; JANITOR_BYTES=unknown; JANITOR_PHASE_LINES=""; JANITOR_FLEET_LINES=""
JANITOR_STATE="${RMD_ROOT}/state/heartbeat-janitor.txt"
read_janitor_pass() {
  LC_ALL=C awk '
    function count(v) { return v ~ /^[0-9]+$/ ? v : "unknown" }
    function size(v) { gsub(/ /, "", v); return v ~ /^[0-9]+(\.[0-9]+)?[KMGT]?B$/ ? v : "unknown" }
    function bytes(v,   unit, power) {
      if (size(v) == "unknown") return "unknown"
      unit = substr(v, length(v) - 1, 1)
      power = unit ~ /^[KMGT]$/ ? index("KMGT", unit) : 0
      return sprintf("%.0f", (v + 0) * (1024 ^ power))
    }
    function add(a, b) { return a == "unknown" || b == "unknown" ? "unknown" : sprintf("%.0f", a + b) }
    function phase(name, root, n, b,   key) {
      key = name "|" root
      if (key in phase_entries) {
        n = add(phase_entries[key], n); b = add(phase_bytes[key], b)
      }
      phase_entries[key] = n; phase_bytes[key] = b
    }
    function reset(   key) {
      for (key in phase_entries) { delete phase_entries[key]; delete phase_bytes[key] }
      kind = stamp = session_root = ""; dry = 0
      fleet = " - - - - -"
      before = after = freed = removed = total = "unknown"
      tally_count = tally_bytes = tsx_count = tsx_bytes = 0
      tallied = 0
    }
    function finish(complete,   key, b) {
      if (kind != "" && !dry && (!awaiting_end || complete)) {
        if (kind == "azure" && tallied) { removed = tally_count; total = tally_bytes }
        saved = line " " (stamp == "" ? "mtime" : stamp) " " before " " after " " freed " " removed " " total fleet "\n"
        for (key in phase_entries) {
          b = phase_bytes[key]
          saved = saved (b == "unknown" ? -1 : b) "\t" key "|" phase_entries[key] "|" b "\n"
        }
      }
      reset(); awaiting_end = 0
    }
    function start(name) { if (kind != "") finish(); kind = name; stamp = ts; line = NR }
    function field(name, message,   i, fields) {
      split(message, fields, " ")
      for (i in fields) if (index(fields[i], name "=") == 1) return substr(fields[i], length(name) + 2)
      return ""
    }
    BEGIN { reset() }
    {
      msg = $0; ts = ""
      if (match(msg, /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z? /)) {
        ts = substr(msg, 1, RLENGTH - 1); msg = substr(msg, RLENGTH + 1)
      }
      if (msg ~ /^rmd-host-cleanup: retention idle /) { finish(); awaiting_end = 1 }
      else if (msg ~ /^rmd-host-cleanup: decision-report /) finish(1)
      else if (msg ~ /^rmd-host-cleanup: fleet-transcripts mode=/) {
        fleet = " " field("mode", msg) " " field("store_dev", msg) " " field("archive_dev", msg) " " field("state_dev", msg) " " field("scratch_dev", msg)
      }
      else if (msg ~ /^rmd-host-cleanup: DRY_RUN=1/) dry = 1
      else if (msg ~ /^rmd-host-cleanup: [^ ]+ ([0-9]+%|unknown) -> ([0-9]+%|unknown)( |$)/) {
        start("azure")
        split(msg, parts, " "); before = parts[3]; after = parts[5]
        if (msg ~ / MB reclaimed this pass\)$/) {
          freed = size(substr(parts[6], 2 + (parts[6] ~ /^\([-+~]/)) parts[7])
          if (parts[6] !~ /^\(-/) total = bytes(freed)
        }
      } else if (msg ~ /^rmd-host-cleanup: reclaim-total: nothing to reclaim /) tallied = 1
      else if (msg ~ /^rmd-host-cleanup: reclaim-total [^ ]+ / &&
          match(msg, /: reclaimed [^ ]+ MB \([^ ]+ bytes\) in [^ ]+ entries$/)) {
        start_of_counts = RSTART
        sub(/^rmd-host-cleanup: reclaim-total /, "", msg)
        split(msg, parts, " "); name = parts[1]
        start_of_counts -= length("rmd-host-cleanup: reclaim-total ")
        root = substr(msg, length(name) + 2, start_of_counts - length(name) - 2)
        split(substr(msg, start_of_counts + length(": reclaimed ")), parts, " ")
        n = count(parts[6]); b = count(substr(parts[3], 2))
        phase(name, root, n, b)
        tallied = 1; tally_count = add(tally_count, n); tally_bytes = add(tally_bytes, b)
      } else if (msg ~ /^=== janitor start:/) {
        finish(); dry = (field("apply", msg) == "0")
      } else if (msg ~ /^=== done: removed=/) {
        start("mac")
        if (field("removed-complete", msg) != "no") removed = add(count(field("removed", msg)), tsx_count)
        freed = size(field("reclaimed", msg) "B"); total = add(bytes(freed), tsx_bytes)
        free = field("free", msg); sub(/GiB$/, "", free); split(free, parts, "->")
        before = size(parts[1] "GB"); after = size(parts[2] "GB")
        finish()
      } else if (msg ~ /^janitor \([^)]*\): freed /) {
        start("mac")
        sub(/^janitor \([^)]*\): freed ~?/, "", msg); split(msg, parts, /; free space | -> /)
        freed = size(parts[1]); total = bytes(freed); before = size(parts[2]); after = size(parts[3])
        finish()
      } else if (msg ~ /^(generated-cache: )?pruned tsx cache files=/) {
        if (kind == "temp") finish()
        n = count(field("files", msg)); b = count(field("bytes", msg))
        sub(/^.*\): /, "", msg)
        if (msg ~ /^\//) phase("tsx", msg, n, b)
        tsx_count = add(tsx_count, n); tsx_bytes = add(tsx_bytes, b)
      } else if (msg ~ /^leftover stem=.* removed=[^ ]+ bytes=[^ ]+$/) {
        if (kind == "temp") finish()
        fields = split(msg, parts, " ")
        phase("leftovers", "unknown", count(substr(parts[fields - 1], 9)), count(substr(parts[fields], 7)))
      } else if (msg ~ /^Would delete:/) finish()
      else if (msg ~ /^Deleted: [^ ]+ entries, /) {
        start("temp")
        split(msg, parts, " "); removed = count(parts[2]); freed = size(parts[4] parts[5])
        total = bytes(freed); phase("temp", "unknown", removed, total)
        awaiting_end = (msg ~ /; risky retained=/)
      } else if (kind == "temp" && msg ~ /^tsx files pruned: /) {
        split(msg, parts, " "); sub(/,$/, "", parts[4]); n = count(parts[4])
        if (n == "unknown" || tsx_count == "unknown" || n != tsx_count) {
          phase("tsx", "unknown", n, n == "0" ? 0 : "unknown")
          tsx_bytes = n == "0" ? 0 : "unknown"
        } else if (n == "0") phase("tsx", "unknown", 0, 0)
        removed = add(removed, n); total = add(total, tsx_bytes)
      } else if (kind == "temp" && msg ~ /^session scratch (dirs|files) deleted: /) {
        split(msg, parts, " "); sub(/,$/, "", parts[5])
        if (parts[3] == "dirs" && sub(/^.* \(root /, "", msg)) {
          sub(/; age window .*$/, "", msg); session_root = msg
        }
        phase("session-" parts[3], session_root == "" ? "unknown" : session_root, count(parts[5]), bytes(parts[6] parts[7]))
        if (parts[3] == "files") finish(1)
      }
    }
    END { finish(); printf "%s", saved }' "$1" 2>/dev/null
}

_janitor_files="$(printf '%s\n' "$JANITOR_LOGS" | tr ':' '\n' | while IFS= read -r _pat; do
  if [ -f "$_pat" ]; then printf '%s\n' "$_pat"; continue; fi
  IFS=$'\n'
  for _f in $_pat; do [ ! -f "$_f" ] || printf '%s\n' "$_f"; done
done)"
_janitor_latest=0; _janitor_key=""
IFS=' ' read -r _saved_epoch _saved_key 2>/dev/null < "$JANITOR_STATE" || :
while IFS= read -r _file; do
  [ -n "$_file" ] || continue
  _file_stat="$(stat -c '%Y %d:%i' "$_file" 2>/dev/null || stat -f '%m %d:%i' "$_file" 2>/dev/null)" || continue
  [ "$JANITOR_LOG" != none ] || JANITOR_LOG="$_file"
  _result="$(read_janitor_pass "$_file")" || continue
  [ -n "$_result" ] || continue
  read -r _line _stamp _before _after _freed _removed _bytes _fleet_mode _fleet_store _fleet_archive _fleet_state _fleet_scratch <<< "$_result"
  _key=""
  case "$_stamp" in
    mtime)
      # Untimestamped logs can grow after a summary. Pin the first observed mtime to its position.
      _key="${_file_stat#* }:$_line"; _epoch="${_file_stat%% *}"
      if [ "$_key" = "${_saved_key:-}" ]; then _epoch="$_saved_epoch"; fi ;;
    *Z) _epoch="$(epoch_of "$_stamp")" ;;
    *)
      _epoch="$(date -d "$_stamp" +%s 2>/dev/null || date -j -f '%Y-%m-%dT%H:%M:%S' "$_stamp" +%s 2>/dev/null)" || continue ;;
  esac
  case "$_epoch" in ''|*[!0-9]*) continue ;; esac
  [ "$_epoch" -gt "$_janitor_latest" ] || continue
  _iso="$(date -u -d "@$_epoch" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$_epoch" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" || continue
  _janitor_latest="$_epoch"; _janitor_key="$_key"; JANITOR_LOG="$_file"
  JANITOR_TS="$_iso"; JANITOR_BEFORE="$_before"; JANITOR_AFTER="$_after"; JANITOR_FREED="$_freed"
  JANITOR_REMOVED="$_removed"; JANITOR_BYTES="$_bytes"
  JANITOR_FLEET_LINES=""
  if [ "$_fleet_mode" != - ]; then
    JANITOR_FLEET_LINES="$(printf 'janitor_fleet_mode=%s\njanitor_fleet_store_dev=%s\njanitor_fleet_archive_dev=%s\njanitor_fleet_state_dev=%s\njanitor_fleet_scratch_dev=%s' "$_fleet_mode" "$_fleet_store" "$_fleet_archive" "$_fleet_state" "$_fleet_scratch")"
  fi
  JANITOR_PHASE_LINES="$(printf '%s\n' "$_result" | sed '1d' | LC_ALL=C sort -nr | awk 'NR <= 8 { sub(/^[^\t]*\t/, ""); print "janitor_phase_" NR "=" $0 }')"
done <<< "$_janitor_files"
if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != 1 ] && [ -n "$_janitor_key" ] && [ "$_janitor_key" != "${_saved_key:-}" ] \
  && _janitor_tmp="$(mktemp "$RMD_ROOT/state/.heartbeat-janitor.XXXXXX" 2>/dev/null)"; then
  if ! { printf '%s %s\n' "$_janitor_latest" "$_janitor_key" > "$_janitor_tmp" && mv -f "$_janitor_tmp" "$JANITOR_STATE"; }; then
    rm -f "$_janitor_tmp"
  fi
fi

# Consumer walks run every RMD_CONSUMER_EVERY beats (default 6), after liveness is published.
# RMD_CONSUMER_WALK_BUDGET_S (default 120 s) bounds walks; failed or cut reads publish unknown, never 0.
# `du -sk /mnt/rmd` once held liveness for 11-16 min in disk-wait (2026-10-06, #9643).
CONSUMER_EVERY="${RMD_CONSUMER_EVERY:-6}"
case "$CONSUMER_EVERY" in ''|*[!0-9]*|0) CONSUMER_EVERY=6 ;; esac
CONSUMER_WALK_BUDGET_S="${RMD_CONSUMER_WALK_BUDGET_S:-120}"
case "$CONSUMER_WALK_BUDGET_S" in ''|*[!0-9]*|0) CONSUMER_WALK_BUDGET_S=120 ;; esac
CONSUMER_WALK_CUT=""
CONSUMER_RESUME=""
CONSUMER_WALK_STARTED=""
CONSUMER_RETRY=""
BEAT_N_FILE="${RMD_ROOT}/state/heartbeat-count.txt"
BEAT_N=0
if [ -r "$BEAT_N_FILE" ]; then BEAT_N="$(head -n 1 "$BEAT_N_FILE" 2>/dev/null)"; fi
case "$BEAT_N" in ''|*[!0-9]*) BEAT_N=0 ;; esac
CONSUMER_LINES=""
# A whole filesystem's root reads its used KB from statfs: `du -sk /mnt/rmd` walked every inode at
# the data disk's IOPS cap for minutes (2026-10-09). A bind of a subdirectory still walks.
mount_root_used_kb() {
  [ "$(findmnt -n -o FSROOT -M "$1" 2>/dev/null)" = "/" ] || return 1
  df_field "$1" 3
}
# ionice -c3 is kept for hosts whose block scheduler is BFQ; it is a NO-OP under `none` and `mq-deadline` (the
# Azure host's nvme0n1), so the adaptive schedule is what keeps the walk off a busy data disk. Each du runs under
# `timeout` for what is left of the budget, none starts once it is spent (both 124); without `timeout`, between walks.
du_idle() {
  local left
  left=$((CONSUMER_WALK_DEADLINE - $(date +%s)))
  [ "$left" -gt 0 ] || return 124
  command -v timeout >/dev/null 2>&1 || left=""
  if command -v ionice >/dev/null 2>&1; then ${left:+timeout "$left"} ionice -c3 -t nice -n 19 du -sk "$@"; else ${left:+timeout "$left"} nice -n 19 du -sk "$@"; fi
}
# A walk that ran out of time goes on at the next measuring beat with the names it had cut, and keeps the sizes it has.
# Before, every walk began again at the first name and ran out at the same place, so on 2027-01-02 the folders at the
# end were never measured. The first name of a beat has the whole budget: if even that cuts it, it waits for the next walk.
consumer_due() {
  case ",${CONSUMER_RESUME}," in ,,|*",$1,"*) return 0 ;; esac
  local kept
  kept="$(last_consumer_sizes | grep -E "^consumer_${2:-$1}_(kb|device|unread)=")" || return 1
  CONSUMER_LINES="${CONSUMER_LINES}
${kept}"
  return 1
}
consumer_cut() {
  CONSUMER_WALK_CUT="${CONSUMER_WALK_CUT:+${CONSUMER_WALK_CUT},}$1"
  [ -z "$CONSUMER_WALK_STARTED" ] || CONSUMER_RETRY="${CONSUMER_RETRY:+${CONSUMER_RETRY},}$1"
}
# One total over "$@" in DU_KB. A file that vanished during the walk is no error: a folder in use always has some, and
# du exits 1 for them, so the live state folder read unknown on 2026-12-31 while it held most of a filling disk.
# Any other complaint fails the read, and DU_WHY names it: cut, denied, absent or error.
du_total() {
  local out status
  DU_KB=""; DU_WHY=""
  out="$(LC_ALL=C du_idle "$@" 2>&1)"; status=$?
  [ "$status" != 124 ] || { DU_WHY=cut; return 1; }
  out="$(printf '%s\n' "$out" | awk -v status="$status" '
    /^(nice|ionice): / { next }
    /^du: / { if (/Permission denied$/) denied = 1; else if (/No such file or directory$/) gone = 1; else bad = 1; next }
    $1 ~ /^[0-9]+$/ { s += $1; n++; next }
    NF { bad = 1 }
    END {
      if (denied) print "denied"
      else if (bad || (status != 0 && !gone)) print "error"
      else if (n == 0) print (gone ? "absent" : "error")
      else printf "%.0f", s
    }')"
  case "$out" in ''|*[!0-9]*) DU_WHY="${out:-error}"; return 1 ;; esac
  DU_KB="$out"
}
consumer_kb() {
  local name="$1" total=0 seen=0 why="" p kb device devices="" paths=""
  consumer_due "$name" || return 0
  shift
  for p in "$@"; do
    case "$p" in *'*'*) continue ;; esac
    case "
$paths
" in *"
$p
"*) continue ;; esac
    paths="${paths}
${p}"
    seen=1
    if kb="$(mount_root_used_kb "$p")" && [[ "$kb" =~ ^[0-9]+$ ]]; then
      total=$((total + kb))
    elif du_total "$p"; then
      total=$((total + DU_KB))
    else
      [ "$why" = cut ] || why="$DU_WHY"
    fi
    device="$(df_field "$p" 1)"; [ -n "$device" ] || device="unknown"
    devices="${devices}
${device}"
  done
  if [ "$seen" = 0 ] || [ -n "$why" ]; then total="unknown"; fi
  if [ "$why" = cut ]; then consumer_cut "$name"; fi
  CONSUMER_WALK_STARTED=1
  if [ -z "$devices" ] || [[ "$devices" = *unknown* ]]; then
    devices="unknown"
  else
    devices="$(printf '%s\n' "$devices" | sed '/^$/d' | sort -u | paste -sd, -)"
  fi
  CONSUMER_LINES="${CONSUMER_LINES}
consumer_${name}_kb=${total}
consumer_${name}_device=${devices}${why:+
consumer_${name}_unread=${why}}"
  return 0
}

# Every folder and file on the data disk that no consumer above measures, two levels down, in one du. Each one that holds
# UNLISTED_FLOOR_KB, or cannot be read, is published under its own path. Without this, 45 GiB of a filling disk had no
# name on 2027-01-02. A path that is no filesystem's root is not walked: it would be some other disk.
UNLISTED_FLOOR_KB=1048576
consumer_kb_unlisted() {
  local disk="$1" top p device out status paths=()
  consumer_due disk_unlisted 'disk_.*' || return 0
  mount_root_used_kb "$disk" >/dev/null || return 0
  for top in "$disk"/*; do
    case "$top" in "$disk"/agent-codex*|"$disk"/tmp|"$disk"/lost+found) continue ;; esac
    [ -e "$top" ] && [ ! -L "$top" ] || continue
    [ -d "$top" ] && [ -r "$top" ] && [ -x "$top" ] || { paths+=("$top"); continue; }
    for p in "$top"/* "$top"/.[!.]*; do
      case "$p" in "$top"/child-entries|"$top"/state-backups) continue ;; esac
      [ -e "$p" ] && [ ! -L "$p" ] && ! [ "$p" -ef "${RMD_ROOT}/state" ] && paths+=("$p")
    done
  done
  [ "${#paths[@]}" -gt 0 ] || return 0
  device="$(df_field "$disk" 1)"
  out="$(LC_ALL=C du_idle "${paths[@]}" 2>&1)"; status=$?
  [ "$status" != 124 ] || consumer_cut disk_unlisted
  CONSUMER_LINES="${CONSUMER_LINES}$(printf '%s\n' "$out" | awk -v disk="$disk/" -v floor="$UNLISTED_FLOOR_KB" -v device="${device:-unknown}" '
    function named(path) { path = tolower(substr(path, length(disk) + 1)); gsub(/[^a-z0-9]/, "_", path); return "consumer_disk_" path }
    /^du: .*Permission denied$/ {
      path = $0; sub(/^[^\047]*\047/, "", path); sub(/\047: Permission denied$/, "", path)
      n = split(substr(path, length(disk) + 1), part, "/"); denied[named(disk part[1] (n > 1 ? "/" part[2] : ""))] = 1; next
    }
    /^[0-9]+\t/ { kb = $1; path = $0; sub(/^[0-9]+\t/, "", path); size[named(path)] += kb }
    END {
      for (name in denied) { printf "\n%s_kb=unknown\n%s_device=%s\n%s_unread=denied", name, name, device, name; delete size[name] }
      for (name in size) if (size[name] >= floor) printf "\n%s_kb=%.0f\n%s_device=%s", name, size[name], name, device
    }')"
}

# Batch temp entries into one du and use one df per root (W1-T13190). A failed, cut, or
# nonnumeric result makes the whole total unknown (du_total). Each direct child uses the root's device.
consumer_kb_by_root() {
  local name="$1" total=0 seen=0 why="" p root device devices="" paths="" roots="" group=()
  consumer_due "$name" || return 0
  shift
  for p in "$@"; do
    case "$p" in *'*'*) continue ;; esac
    case "
$paths
" in *"
$p
"*) continue ;; esac
    paths="${paths}
${p}"
    seen=1
    case "
$roots
" in *"
${p%/*}
"*) : ;; *) roots="${roots}
${p%/*}" ;; esac
  done
  while IFS= read -r root; do
    [ -n "$root" ] || continue
    group=()
    while IFS= read -r p; do
      [ -n "$p" ] || continue
      [ "${p%/*}" = "$root" ] && group+=("$p")
    done <<<"$paths"
    if du_total "${group[@]}"; then
      total=$((total + DU_KB))
    else
      [ "$why" = cut ] || why="$DU_WHY"
    fi
    device="$(df_field "${group[0]}" 1)"; [ -n "$device" ] || device="unknown"
    devices="${devices}
${device}"
  done <<<"$roots"
  if [ "$seen" = 0 ] || [ -n "$why" ]; then total="unknown"; fi
  if [ "$why" = cut ]; then consumer_cut "$name"; fi
  CONSUMER_WALK_STARTED=1
  if [ -z "$devices" ] || [[ "$devices" = *unknown* ]]; then
    devices="unknown"
  else
    devices="$(printf '%s\n' "$devices" | sed '/^$/d' | sort -u | paste -sd, -)"
  fi
  CONSUMER_LINES="${CONSUMER_LINES}
consumer_${name}_kb=${total}
consumer_${name}_device=${devices}${why:+
consumer_${name}_unread=${why}}"
  return 0
}

live_consumer_path() {
  local path="$1" destination="$2" source
  source="$(printf '%s\n' "$CONSUMER_MOUNTS" | awk -F '\t' -v p="$path" -v d="$destination" '$2==p || $2==d {print $1; exit}')"
  case "$source" in /*) printf '%s' "$source" ;; *) printf '%s' "$path" ;; esac
}
# The walk is due only when the consumers' disks have MOVED: the summed used KB of their distinct filesystems
# (statfs, no walk) drifted from the last walk by more than twice the observed beat-to-beat noise, which decays by
# a quarter each scheduled beat so a one-off swing does not suppress walks for long. A falling disk drifts every
# beat and keeps walking; a quiet one stops paying a multi-minute metadata walk at the data disk's IOPS cap
# (2026-10-09: 94% util ~470 r/s for ~1 min per walk). No state, an unreadable signature or a stale walk walks.
CONSUMER_STATE_FILE="${RMD_ROOT}/state/consumer-probe.state"
CONSUMER_BACKSTOP_S="${RMD_CONSUMER_BACKSTOP_S:-21600}"
case "$CONSUMER_BACKSTOP_S" in ''|*[!0-9]*) CONSUMER_BACKSTOP_S=21600 ;; esac
consumer_state() { awk -F= -v k="$1" '$1==k {print $2; exit}' "$CONSUMER_STATE_FILE" 2>/dev/null; }
consumer_signature_kb() {
  local root line device used seen="" total=0 any=0
  for root in "$RMD_ROOT" "$HOME" "${TMPDIR:-/tmp}" /mnt/rmd /var/lib/containerd /var/lib/docker; do
    line="$(df -Pk "$root" 2>/dev/null | awk 'NR==2 {print $1, $3}')" || continue
    device="${line%% *}"; used="${line##* }"
    [ -n "$device" ] && [[ "$used" =~ ^[0-9]+$ ]] || continue
    case " $seen " in *" $device "*) continue ;; esac
    seen="$seen $device"; total=$((total + used)); any=1
  done
  [ "$any" = 1 ] && printf '%s' "$total"
}
# A walk's sizes are kept here, and every beat publishes them again with the time they were measured. The branch
# holds one beat, so sizes that only the walking beat carried were gone five minutes later: the gardener, which
# looks every 30 minutes, last saw any on 2026-12-23 and named eight-day-old sizes on a low-disk page.
CONSUMER_SIZES_FILE="${RMD_ROOT}/state/consumer-sizes.last"
# Sizes with no time are not repeated: a reader would take them for new ones.
last_consumer_sizes() { grep -q '^consumer_measured_ts=' "$CONSUMER_SIZES_FILE" 2>/dev/null || return 1; grep -E '^consumer_([a-z0-9_]+_(kb|device|unread)|measured_ts)=' "$CONSUMER_SIZES_FILE" 2>/dev/null; }
CONSUMER_PROBE=""
if [ $((BEAT_N % CONSUMER_EVERY)) -eq 0 ]; then
  CONSUMER_NOW_S="$(date +%s)"
  CONSUMER_USED_KB="$(consumer_signature_kb)"
  WALK_USED_KB="$(consumer_state walk_used_kb)"; WALK_EPOCH="$(consumer_state walk_epoch)"
  PREV_USED_KB="$(consumer_state prev_used_kb)"; NOISE_KB="$(consumer_state noise_kb)"
  CONSUMER_PROBE="walked"
  if [[ "$CONSUMER_USED_KB" =~ ^[0-9]+$ ]] && [[ "$WALK_USED_KB" =~ ^[0-9]+$ ]] && [[ "$WALK_EPOCH" =~ ^[0-9]+$ ]] \
    && [[ "$PREV_USED_KB" =~ ^[0-9]+$ ]] && [[ "$NOISE_KB" =~ ^[0-9]+$ ]]; then
    step=$((CONSUMER_USED_KB - PREV_USED_KB)); step=${step#-}
    decayed=$((NOISE_KB * 3 / 4)); NOISE_KB=$(( step > decayed ? step : decayed ))
    drift=$((CONSUMER_USED_KB - WALK_USED_KB)); drift=${drift#-}
    if [ "$drift" -le $((2 * NOISE_KB)) ] && [ $((CONSUMER_NOW_S - WALK_EPOCH)) -lt "$CONSUMER_BACKSTOP_S" ]; then
      CONSUMER_PROBE="unchanged"
    fi
    CONSUMER_RESUME="$(consumer_state resume)"
    if [ -n "$CONSUMER_RESUME" ]; then CONSUMER_PROBE="walked"; last_consumer_sizes >/dev/null || CONSUMER_RESUME=""; fi
  else
    NOISE_KB=0
  fi
fi
# The pacing counter advances on every real beat, published or not: advanced only after a confirmed
# push, a failing push left it on a measuring beat and every 5-minute beat re-walked the disks.
if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
  mkdir -p "$(dirname "$BEAT_N_FILE")" 2>/dev/null && printf '%s\n' "$((BEAT_N + 1))" > "$BEAT_N_FILE" 2>/dev/null
fi

# Block-device pressure. The 2026-10-09 /mnt/rmd incident showed high I/O wait despite free space.
# Publish whole-disk util, await and tps for host roots and daemon bind mounts, with top cgroup
# readers. The host-resource gardener uses these measurements to escalate sustained saturation.
# Delta counters in state/heartbeat-io.txt over elapsed time. The first beat, reset counters
# and unreadable counters produce unknown or absent values. Skip paths with no block device.
# Reads are limited to Docker metadata, procfs/sysfs/cgroups and one findmnt per distinct path.
# Fixture seams: RMD_DISKSTATS, RMD_SYS_DEV_BLOCK, RMD_CGROUP_ROOT.
IO_DISKSTATS="${RMD_DISKSTATS:-/proc/diskstats}"
IO_SYS_DEV_BLOCK="${RMD_SYS_DEV_BLOCK:-/sys/dev/block}"
IO_CGROUP_ROOT="${RMD_CGROUP_ROOT:-/sys/fs/cgroup}"
IO_STATE_FILE="${RMD_ROOT}/state/heartbeat-io.txt"
IO_LINES=""
if [ -r "$IO_DISKSTATS" ] && command -v findmnt >/dev/null 2>&1; then
  IO_RUNTIME="${RMD_HEARTBEAT_DOCKER:-docker}"
  IO_CONTAINERS="$("$IO_RUNTIME" ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null)" || IO_CONTAINERS=""
  IO_DAEMONS="$(printf '%s\n' "$IO_CONTAINERS" | awk 'NF == 2 && $2 ~ /^remudero-.*daemon$/ {print $2}')"
  IO_ROLE_PATHS="$(printf 'root\t/\nstate\t%s\nscratch\t%s\n' "$RMD_ROOT" "$SCRATCH_ROOT")"
  if [ -n "$IO_DAEMONS" ]; then
    # shellcheck disable=SC2086 # one argument per container name, by design
    _io_mounts="$("$IO_RUNTIME" inspect $IO_DAEMONS --format '{{range .Mounts}}{{printf "%s\n" .Source}}{{end}}' 2>/dev/null)" || _io_mounts=""
    IO_ROLE_PATHS="${IO_ROLE_PATHS}
$(printf '%s\n' "$_io_mounts" | awk 'NF && !seen[$0]++ {print "daemon\t" $0}')"
  fi
  # path -> whole-disk major:minor, one `findmnt` per distinct path.
  IO_DEV_ROLES=""
  _tab="$(printf '\t')"
  while IFS="$_tab" read -r _role _path; do
    [ -n "$_path" ] || continue
    _mm="$(findmnt -n -o MAJ:MIN -T "$_path" 2>/dev/null | head -n 1 | tr -d ' ')"
    case "$_mm" in *:*) : ;; *) continue ;; esac
    [ -e "$IO_SYS_DEV_BLOCK/$_mm" ] || continue
    if [ -e "$IO_SYS_DEV_BLOCK/$_mm/partition" ]; then
      _mm="$(cd -P "$IO_SYS_DEV_BLOCK/$_mm/.." 2>/dev/null && cat dev 2>/dev/null | tr -d ' ')"
      case "$_mm" in *:*) : ;; *) continue ;; esac
    fi
    IO_DEV_ROLES="${IO_DEV_ROLES}${_mm} ${_role}
"
  done <<EOF_IO_PATHS
$IO_ROLE_PATHS
EOF_IO_PATHS

  if [ -n "$IO_DEV_ROLES" ]; then
    _io_now="$(mktemp "${TMPDIR:-/tmp}/rmd-heartbeat-io.XXXXXX" 2>/dev/null)" || _io_now=""
  else
    _io_now=""
  fi
  if [ -n "$_io_now" ]; then
    {
      printf 'epoch %s\n' "$NOW_EPOCH"
      printf '%s' "$IO_DEV_ROLES" | awk 'NF == 2 {print "role", $1, $2}'
      # disk <mm> <name> <reads> <writes> <read ms> <write ms> <io ticks ms>
      printf '%s' "$IO_DEV_ROLES" | awk -v f="$IO_DISKSTATS" '
        NF == 2 { want[$1] = 1 }
        END { while ((getline line < f) > 0) { n = split(line, a, " "); if (n >= 13 && ((a[1] ":" a[2]) in want)) print "disk", a[1] ":" a[2], a[3], a[4], a[8], a[7], a[11], a[13] } }'
      # cg <cgroup dir> <label> <mm> <rbytes> <wbytes> <rios> <wios>
      for _io_stat in "$IO_CGROUP_ROOT"/*.slice/*/io.stat "$IO_CGROUP_ROOT"/*.scope/io.stat; do
        [ -r "$_io_stat" ] || continue
        _io_dir="$(basename "$(dirname "$_io_stat")")"
        _io_label="$_io_dir"
        case "$_io_dir" in
          docker-*.scope)
            _io_id="${_io_dir#docker-}"; _io_id="${_io_id%.scope}"
            _io_name="$(printf '%s\n' "$IO_CONTAINERS" | awk -v id="$_io_id" '$1 == id {print $2; exit}')"
            if [ -n "$_io_name" ]; then _io_label="$_io_name"; else _io_label="docker-$(printf '%s' "$_io_id" | cut -c1-12)"; fi ;;
        esac
        _io_label="$(printf '%s' "$_io_label" | tr -c 'A-Za-z0-9_.-' '_')"
        awk -v dir="$_io_dir" -v label="$_io_label" '
          { rb = wb = ri = wi = ""
            for (i = 2; i <= NF; i++) { split($i, kv, "="); if (kv[1] == "rbytes") rb = kv[2]; else if (kv[1] == "wbytes") wb = kv[2]; else if (kv[1] == "rios") ri = kv[2]; else if (kv[1] == "wios") wi = kv[2] }
            if (rb != "" && wb != "" && ri != "" && wi != "") print "cg", dir, label, $1, rb, wb, ri, wi }' "$_io_stat" 2>/dev/null
      done
    } > "$_io_now"

    IO_PREV="$IO_STATE_FILE"; [ -r "$IO_PREV" ] || IO_PREV=/dev/null
    # One pass over (previous, current). Rates: util = busy ms / elapsed ms, await = (read ms +
    # write ms) / completed ios, tps = completed ios / s. Top readers by read bytes per device.
    _io_rows="$(awk -v daemons=" $(printf '%s' "$IO_DAEMONS" | tr '\n' ' ') " '
      function r1(x) { return sprintf("%.1f", x) }
      FILENAME == ARGV[1] {
        if ($1 == "epoch") pe = $2
        else if ($1 == "disk") { pr[$2] = $4; pw[$2] = $5; prm[$2] = $6; pwm[$2] = $7; pt[$2] = $8 }
        else if ($1 == "cg") { k = $2 SUBSEP $4; prb[k] = $5; pwb[k] = $6; pri[k] = $7; pwi[k] = $8; pseen[k] = 1 }
        next
      }
      $1 == "epoch" { ce = $2; dt = (pe != "" && ce > pe) ? ce - pe : 0; next }
      $1 == "role" { if (!((($2) SUBSEP ($3)) in rs)) { rs[$2 SUBSEP $3] = 1; roles[$2] = (roles[$2] == "" ? $3 : roles[$2] "," $3) }; next }
      $1 == "disk" {
        name[$2] = $3; devs = (devs == "" ? $3 : devs "," $3)
        print "L", "io_" $3 "_roles=" roles[$2]
        dr = $4 - pr[$2]; dw = $5 - pw[$2]; dms = ($6 - prm[$2]) + ($7 - pwm[$2]); dtk = $8 - pt[$2]
        if (dt > 0 && ($2 in pt) && dr >= 0 && dw >= 0 && dms >= 0 && dtk >= 0) {
          u = dtk / (dt * 10); if (u > 100) u = 100
          ios = dr + dw
          print "L", "io_" $3 "_util_pct=" sprintf("%d", u + 0.5)
          print "L", "io_" $3 "_await_ms=" (ios > 0 ? r1(dms / ios) : "0.0")
          print "L", "io_" $3 "_tps=" r1(ios / dt)
        } else {
          print "L", "io_" $3 "_util_pct=unknown"
        }
        next
      }
      $1 == "cg" {
        k = $2 SUBSEP $4
        if (dt <= 0 || !(k in pseen) || !($4 in name)) next
        drb = $5 - prb[k]; dwb = $6 - pwb[k]; dri = $7 - pri[k]; dwi = $8 - pwi[k]
        if (drb < 0 || dwb < 0 || dri < 0 || dwi < 0) next
        if (drb > 0) print "R", name[$4], $3, sprintf("%d", drb / dt + 0.5), r1(dri / dt)
        if (index(daemons, " " $3 " ") > 0)
          print "L", "io_cg_" $3 "_" name[$4] "=rbps=" sprintf("%d", drb / dt + 0.5) " wbps=" sprintf("%d", dwb / dt + 0.5) " riops=" r1(dri / dt) " wiops=" r1(dwi / dt)
        next
      }
      END {
        print "L", "io_devices=" devs
        print "L", "io_interval_s=" (dt > 0 ? dt : "unknown")
      }' "$IO_PREV" "$_io_now" 2>/dev/null)"
    IO_LINES="$(printf '%s\n' "$_io_rows" | awk '$1 == "L" {sub(/^L /, ""); print}')"
    _io_readers="$(printf '%s\n' "$_io_rows" | awk '$1 == "R"' | sort -k4,4nr | awk '
      { if (++n[$2] <= 5) top[$2] = (top[$2] == "" ? "" : top[$2] ",") $3 ":" $4 ":" $5 }
      END { for (d in top) print "io_" d "_readers=" top[d] }' | sort)"
    [ -n "$_io_readers" ] && IO_LINES="${IO_LINES}
${_io_readers}"
    if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
      mkdir -p "$(dirname "$IO_STATE_FILE")" 2>/dev/null && mv -f "$_io_now" "$IO_STATE_FILE" 2>/dev/null
    fi
    rm -f "$_io_now" 2>/dev/null
  fi
fi
[ -n "$IO_LINES" ] || IO_LINES="io_source=unreadable"

# Daemon memory.high telemetry (deploy/memory-high-tuner.sh, #10486). The core daemon refaulted
# cache at its ceiling on 2026-10-10. Publish cgroup limits and usage, high events and refault
# deltas, policy floor and the tuner's last adjustment. Use the instance's state receipt first,
# then its ledger. Use the launch annotation for an unlearned policy floor. Report action `none`
# only at or below policy, and unknown deltas on first read, recycle, reset, or read failure.
# Reads use Docker metadata, cgroup counters and a bounded ledger tail.
# Fixture seams: RMD_CGROUP_ROOT, RMD_HEARTBEAT_DOCKER, RMD_INSTANCE_REGISTRY.
MEM_REGISTRY="${RMD_INSTANCE_REGISTRY:-${INSTALL_DIR}/.remudero/daemon-instances.yaml}"
registry_shadow_observe heartbeat "" "" host
MEM_CGROUP_ROOT="${RMD_CGROUP_ROOT:-/sys/fs/cgroup}"
MEM_STATE_FILE="${RMD_ROOT}/state/heartbeat-mem.txt"
MEM_LINES=""
MEM_RUNTIME="${RMD_HEARTBEAT_DOCKER:-docker}"
MEM_CONTAINERS="$("$MEM_RUNTIME" ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null | awk 'NF == 2 && $2 ~ /^remudero-.*daemon$/')" || MEM_CONTAINERS=""
MEM_STATE_DIRS="$(awk 'function emit() { if (c != "" && d != "") print c, d, n, (r == "" ? "-" : r) }
  { sub(/[[:space:]]+#.*/, "") } /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { emit(); c = d = r = ""; n = $1; sub(/:$/, "", n); next }
  /^    container_name:/ { c = $2; gsub(/"/, "", c) } /^    state_dir:/ { d = $2; gsub(/"/, "", d) }
  /^    github_repo:/ { r = $2; gsub(/"/, "", r) }
  END { emit() }' "$MEM_REGISTRY" 2>/dev/null)" || MEM_STATE_DIRS=""

mem_cgroup_dir() {
  local d
  for d in "$MEM_CGROUP_ROOT/system.slice/docker-$1.scope" "$MEM_CGROUP_ROOT/docker/$1"; do
    [ -r "$d/memory.high" ] && { printf '%s' "$d"; return 0; }
  done
}

rmd_mounts() {
  "$MEM_RUNTIME" inspect "$1" --format '{{range .Mounts}}{{printf "%s\t%s\n" .Source .Destination}}{{end}}' 2>/dev/null
}

# The longest destination wins: a scratch bind can override the parent state-volume bind.
rmd_mounted_tree() {
  local mounts="$1" code="$2" src dest tree="" best=0
  while IFS=$'\t' read -r src dest; do
    case "$src" in /*) : ;; *) continue ;; esac
    case "$dest" in /*) : ;; *) continue ;; esac
    dest="${dest%/}"
    case "$code" in
      "$dest"|"$dest"/*)
        if [ -z "$tree" ] || [ "${#dest}" -gt "$best" ]; then
          tree="${src%/}${code#"$dest"}"; best="${#dest}"
        fi ;;
    esac
  done <<EOF_RMD_MOUNTS
$mounts
EOF_RMD_MOUNTS
  [ -n "$tree" ] || return 1
  printf '%s' "$tree"
}

RMD_INSTANCE_LINES=""
if [ -n "$MEM_CONTAINERS" ]; then
  _rmd_issues=""; _rmd_broken=0
  while read -r _rmd_id _rmd_name; do
    [ -n "$_rmd_name" ] || continue
    _rmd_tsx=unknown; _rmd_entries=unknown; _rmd_tree=""
    if _rmd_mounts="$(rmd_mounts "$_rmd_name")" &&
       _rmd_tree="$(rmd_mounted_tree "$_rmd_mounts" /home/node/Remudero/remudero)" &&
       [ -d "$_rmd_tree" ] && [ -r "$_rmd_tree" ] && [ -x "$_rmd_tree" ]; then
      if [ ! -e "$_rmd_tree/node_modules" ]; then
        _rmd_entries=0
      elif _rmd_listing="$(ls -1A "$_rmd_tree/node_modules" 2>/dev/null)"; then
        _rmd_entries=0
        [ -z "$_rmd_listing" ] || _rmd_entries="$(printf '%s\n' "$_rmd_listing" | wc -l | tr -d ' ')"
      fi
      if [ "$_rmd_entries" != unknown ]; then
        if [ -x "$_rmd_tree/node_modules/.bin/tsx" ]; then _rmd_tsx=yes; else _rmd_tsx=no; fi
      fi
    else
      _rmd_tree="${_rmd_tree:-unknown}"
    fi
    if [ "$_rmd_tsx" = no ]; then
      _rmd_broken=1
      _rmd_issues="${_rmd_issues}${_rmd_name} tree ${_rmd_tree}: tsx missing (${_rmd_entries} node_modules entries); "
    elif [ "$_rmd_tsx" = unknown ]; then
      _rmd_issues="${_rmd_issues}${_rmd_name} tree ${_rmd_tree}: unknown; "
    fi
    RMD_INSTANCE_LINES="${RMD_INSTANCE_LINES}
rmd_${_rmd_name}_tree=${_rmd_tree}
rmd_${_rmd_name}_tsx=${_rmd_tsx}
rmd_${_rmd_name}_node_modules_entries=${_rmd_entries}"
  done <<EOF_RMD_CONTAINERS
$MEM_CONTAINERS
EOF_RMD_CONTAINERS
  if [ "$_rmd_broken" = 1 ]; then RMD_VERDICT="BROKEN: ${_rmd_issues%; }"
  elif [ -n "$_rmd_issues" ]; then RMD_VERDICT="unknown: ${_rmd_issues%; }"
  else RMD_VERDICT=ok; fi
fi

if [ -n "$MEM_CONTAINERS" ]; then
  # name -> the MemoryHigh annotation the launcher started it with ("uint64 <bytes>").
  # shellcheck disable=SC2046 # one argument per container name, by design
  MEM_ANNOTATIONS="$("$MEM_RUNTIME" inspect $(printf '%s\n' "$MEM_CONTAINERS" | awk '{print $2}') \
    --format '{{.Name}} {{index .HostConfig.Annotations "org.systemd.property.MemoryHigh"}}' 2>/dev/null)" || MEM_ANNOTATIONS=""
  MEM_PREV_EPOCH=""; MEM_PREV=""
  if [ -r "$MEM_STATE_FILE" ]; then
    MEM_PREV_EPOCH="$(awk '$1 == "epoch" {print $2; exit}' "$MEM_STATE_FILE" 2>/dev/null)"
    MEM_PREV="$(awk '$1 == "cg"' "$MEM_STATE_FILE" 2>/dev/null)"
  fi
  MEM_DT=""
  case "$MEM_PREV_EPOCH" in ''|*[!0-9]*) : ;; *) [ "$NOW_EPOCH" -gt "$MEM_PREV_EPOCH" ] && MEM_DT=$((NOW_EPOCH - MEM_PREV_EPOCH)) ;; esac
  MEM_SNAPSHOT="epoch ${NOW_EPOCH}"
  mem_mib() { case "$1" in max) printf 'max' ;; ''|*[!0-9]*) printf 'unknown' ;; *) printf '%s' $(($1 / 1048576)) ;; esac; }
  mem_num() { case "$1" in ''|*[!0-9]*) printf 'unknown' ;; *) printf '%s' "$1" ;; esac; }
  mem_one_line() { printf '%s' "$1" | tr '\n\r' '  ' | cut -c1-400; }
  while read -r _mem_id _mem_name; do
    [ -n "$_mem_name" ] || continue
    # A container name is not a repository identity. Ambiguous/missing registry rows stay unknown;
    # the actual Docker id still distinguishes independent children with the same name.
    _mem_instance=""; _mem_repo=""
    read -r _mem_instance _mem_repo <<EOF_MEM_TARGET
$(printf '%s\n' "$MEM_STATE_DIRS" | awk -v n="$_mem_name" '$1 == n { count++; instance = $3; repo = $4 }
  END { if (count == 1 && repo != "-") print instance, repo }')
EOF_MEM_TARGET
    registry_shadow_observe heartbeat "$_mem_instance" "$_mem_repo" host "$_mem_id|$_mem_name"
    _mem_cg="$(mem_cgroup_dir "$_mem_id")"
    _mem_high=""; _mem_max=""; _mem_cur=""; _mem_anon=""; _mem_file=""; _mem_ev=""; _mem_rf=""; _mem_swap=""; _mem_swap_max=""
    if [ -n "$_mem_cg" ]; then
      _mem_high="$(cat "$_mem_cg/memory.high" 2>/dev/null)"
      _mem_swap="$(cat "$_mem_cg/memory.swap.current" 2>/dev/null)"
      _mem_swap_max="$(cat "$_mem_cg/memory.swap.max" 2>/dev/null)"
      _mem_max="$(cat "$_mem_cg/memory.max" 2>/dev/null)"
      _mem_cur="$(cat "$_mem_cg/memory.current" 2>/dev/null)"
      _mem_ev="$(awk '$1 == "high" {print $2; exit}' "$_mem_cg/memory.events" 2>/dev/null)"
      read -r _mem_anon _mem_file _mem_rf <<EOF_MEM_STAT
$(awk '$1 == "anon" {a = $2} $1 == "file" {f = $2} $1 == "workingset_refault_file" {r = $2}
       END {print (a == "" ? "-" : a), (f == "" ? "-" : f), (r == "" ? "-" : r)}' "$_mem_cg/memory.stat" 2>/dev/null)
EOF_MEM_STAT
    fi
    _mem_ev="$(mem_num "$_mem_ev")"; _mem_rf="$(mem_num "$_mem_rf")"
    MEM_LINES="${MEM_LINES}
mem_${_mem_name}_high_mib=$(mem_mib "$_mem_high")
mem_${_mem_name}_max_mib=$(mem_mib "$_mem_max")
mem_${_mem_name}_current_mib=$(mem_mib "$_mem_cur")
mem_${_mem_name}_anon_mib=$(mem_mib "$_mem_anon")
mem_${_mem_name}_file_mib=$(mem_mib "$_mem_file")
mem_${_mem_name}_swap_mib=$(mem_mib "$_mem_swap")
mem_${_mem_name}_swap_max_mib=$(mem_mib "$_mem_swap_max")"
    # Deltas only against the SAME container id: a recycle starts its counters from zero.
    _mem_dev="unknown"; _mem_drf="unknown"
    _mem_prev_line="$(printf '%s\n' "$MEM_PREV" | awk -v n="$_mem_name" -v id="$_mem_id" '$2 == n && $3 == id {print; exit}')"
    if [ -n "$MEM_DT" ] && [ -n "$_mem_prev_line" ]; then
      read -r _ _ _ _mem_pev _mem_prf <<EOF_MEM_PREV
$_mem_prev_line
EOF_MEM_PREV
      if [ "$_mem_ev" != unknown ] && [ "$(mem_num "$_mem_pev")" != unknown ] && [ "$_mem_ev" -ge "$_mem_pev" ]; then _mem_dev=$((_mem_ev - _mem_pev)); fi
      if [ "$_mem_rf" != unknown ] && [ "$(mem_num "$_mem_prf")" != unknown ] && [ "$_mem_rf" -ge "$_mem_prf" ]; then _mem_drf=$((_mem_rf - _mem_prf)); fi
    fi
    [ "$_mem_ev" != unknown ] && [ "$_mem_rf" != unknown ] && MEM_SNAPSHOT="${MEM_SNAPSHOT}
cg ${_mem_name} ${_mem_id} ${_mem_ev} ${_mem_rf}"
    # The tuner's word: its state file first (written with every adjustment), else the latest ledger row.
    _mem_root="$(printf '%s\n' "$MEM_STATE_DIRS" | awk -v n="$_mem_name" '$1 == n {print $2; exit}')"
    _mem_tuned="${_mem_root:-$RMD_ROOT}/state/memory-high-tuned-${_mem_name}.json"
    _mem_ledger="${_mem_root:-$RMD_ROOT}/state/ledger.ndjson"
    _mem_policy="unknown"; _mem_policy_src="unknown"; _mem_act="none"; _mem_why="none"; _mem_ts="none"
    if [ -r "$_mem_tuned" ] && grep -q "\"container\":\"${_mem_name}\"" "$_mem_tuned" 2>/dev/null; then
      _mem_policy="$(mem_num "$(sed -n 's/.*"policy_mib":\([0-9][0-9]*\).*/\1/p' "$_mem_tuned" 2>/dev/null | head -n 1)")"
      [ "$_mem_policy" = unknown ] || _mem_policy_src="tuned_state"
      _mem_ts="$(sed -n 's/.*"updated_at":"\([^"]*\)".*/\1/p' "$_mem_tuned" 2>/dev/null | head -n 1)"
      _mem_why="$(sed -n 's/.*"reason":"\([^"]*\)".*/\1/p' "$_mem_tuned" 2>/dev/null | head -n 1)"
      # mht_record writes the reason as "<action>: <why>".
      case "$_mem_why" in grow:*|shrink:*|restore:*|floor:*) _mem_act="${_mem_why%%:*}"; _mem_why="${_mem_why#*: }" ;; *) _mem_act="unknown" ;; esac
    elif [ -r "$_mem_ledger" ]; then
      _mem_row="$(tail -c 4000000 "$_mem_ledger" 2>/dev/null | grep -F '"step":"host.memory_high.adjusted"' | grep -F "\"container\":\"${_mem_name}\"" | tail -n 1)"
      if [ -n "$_mem_row" ]; then
        _mem_act="$(printf '%s' "$_mem_row" | sed -n 's/.*"action":"\([a-z]*\)".*/\1/p')"; [ -n "$_mem_act" ] || _mem_act="unknown"
        _mem_ts="$(printf '%s' "$_mem_row" | sed -n 's/^{"ts":"\([^"]*\)".*/\1/p')"
        _mem_why="$(printf '%s' "$_mem_row" | sed -n 's/.*"reason":"\([^"]*\)".*/\1/p')"
        _mem_policy="$(mem_num "$(printf '%s' "$_mem_row" | sed -n 's/.*"policy_mib":\([0-9][0-9]*\).*/\1/p')")"
        [ "$_mem_policy" = unknown ] || _mem_policy_src="ledger"
      fi
    fi
    if [ "$_mem_policy" = unknown ]; then
      # Never tuned: the launcher started it at the policy value, which rides as its annotation.
      _mem_ann="$(printf '%s\n' "$MEM_ANNOTATIONS" | awk -v n="/${_mem_name}" '$1 == n && $NF ~ /^[0-9]+$/ {print $NF; exit}')"
      if [ -n "$_mem_ann" ]; then _mem_policy="$(mem_mib "$_mem_ann")"; _mem_policy_src="launch_annotation"; fi
    fi
    _mem_live="$(mem_mib "$_mem_high")"
    if [ "$_mem_act" = none ] && { [ "$_mem_policy" = unknown ] || [ "$_mem_live" = unknown ] || [ "$_mem_live" = max ] || [ "$_mem_live" -gt "$_mem_policy" ] 2>/dev/null; }; then
      _mem_act="unknown"; _mem_why="unknown"; _mem_ts="unknown" # above policy (or unmeasured) with no record found
    fi
    MEM_LINES="${MEM_LINES}
mem_${_mem_name}_policy_high_mib=${_mem_policy}
mem_${_mem_name}_policy_source=${_mem_policy_src}
mem_${_mem_name}_high_events_delta=${_mem_dev}
mem_${_mem_name}_refault_file_pages_delta=${_mem_drf}
mem_${_mem_name}_tuner_action=${_mem_act}
mem_${_mem_name}_tuner_ts=${_mem_ts:-unknown}
mem_${_mem_name}_tuner_reason=$(mem_one_line "${_mem_why:-unknown}")"
  done <<EOF_MEM_CONTAINERS
$MEM_CONTAINERS
EOF_MEM_CONTAINERS
  MEM_LINES="mem_containers=$(printf '%s\n' "$MEM_CONTAINERS" | awk '{print $2}' | paste -sd, -)
mem_interval_s=${MEM_DT:-unknown}${MEM_LINES}"
  if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
    mkdir -p "$(dirname "$MEM_STATE_FILE")" 2>/dev/null && printf '%s\n' "$MEM_SNAPSHOT" > "${MEM_STATE_FILE}.tmp.$$" 2>/dev/null &&
      mv -f "${MEM_STATE_FILE}.tmp.$$" "$MEM_STATE_FILE" 2>/dev/null
  fi
fi
[ -n "$MEM_LINES" ] || MEM_LINES="mem_source=unreadable"

# W1-T15414: observation only. Sum finite memory.high over every running fleet container (serve
# included), each cgroup once, beside host RAM read in the same pass. The sum is a known subtotal
# unless fleet_memory_high_sample=complete. A failed container listing is unknown, never zero.
FLEET_HIGH_NAMES=unknown; FLEET_HIGH_SUM=unknown; FLEET_HIGH_SAMPLE=unreadable
FLEET_HIGH_FINITE=unknown; FLEET_HIGH_UNLIMITED=unknown; FLEET_HIGH_UNREADABLE=unknown
FLEET_PS_READ=0
if _fleet_ps="$("$MEM_RUNTIME" ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null)"; then
  FLEET_PS_READ=1
  _fleet_names=""; _fleet_seen=" "; _fleet_bytes=0
  FLEET_HIGH_FINITE=0; FLEET_HIGH_UNLIMITED=0; FLEET_HIGH_UNREADABLE=0
  while read -r _fleet_id _fleet_name; do
    case "$_fleet_name" in remudero-*) : ;; *) continue ;; esac
    _fleet_cg="$(mem_cgroup_dir "$_fleet_id")"
    _fleet_key="${_fleet_cg:-$_fleet_id}"
    case "$_fleet_seen" in *" $_fleet_key "*) continue ;; esac
    _fleet_seen="${_fleet_seen}${_fleet_key} "
    _fleet_names="${_fleet_names:+${_fleet_names},}${_fleet_name}"
    _fleet_high=""
    [ -z "$_fleet_cg" ] || _fleet_high="$(cat "$_fleet_cg/memory.high" 2>/dev/null)"
    case "$_fleet_high" in
      max) FLEET_HIGH_UNLIMITED=$((FLEET_HIGH_UNLIMITED + 1)) ;;
      ''|*[!0-9]*) FLEET_HIGH_UNREADABLE=$((FLEET_HIGH_UNREADABLE + 1)) ;;
      *) FLEET_HIGH_FINITE=$((FLEET_HIGH_FINITE + 1)); _fleet_bytes=$((_fleet_bytes + _fleet_high)) ;;
    esac
  done <<EOF_FLEET_CONTAINERS
$_fleet_ps
EOF_FLEET_CONTAINERS
  FLEET_HIGH_NAMES="${_fleet_names:-none}"
  FLEET_HIGH_SUM=$((_fleet_bytes / 1048576))
  if [ "$FLEET_HIGH_UNREADABLE" = 0 ]; then FLEET_HIGH_SAMPLE=complete; else FLEET_HIGH_SAMPLE=incomplete; fi
fi
# CPU is APPENDED like memory: which container is spending the host's CPUs, and how much of the host
# is busy outside the fleet's cgroups. Every _pct is percent of ONE CPU over the beat interval (as
# `top` and `docker stats` count), so host_cpu_capacity_pct is the ceiling. Per-container usage comes
# from each cgroup's cpu.stat usage_usec, and host busy time from /proc/stat. Each value is a delta
# against the previous beat's sample in its own state file, the same container id only (a recycle
# restarts its counter). First beat, counter reset, future sample or failed read: unknown, never 0.
# Load and CPU PSI are read as published.
# Fixture seams: RMD_PROC_STAT_PATH, RMD_LOADAVG_PATH, RMD_HOST_PSI_CPU_PATH (and RMD_CGROUP_ROOT).
HOST_PROC_STAT="${RMD_PROC_STAT_PATH:-/proc/stat}"
HOST_LOADAVG="${RMD_LOADAVG_PATH:-/proc/loadavg}"
HOST_PSI_CPU="${RMD_HOST_PSI_CPU_PATH:-/proc/pressure/cpu}"
CPU_STATE_FILE="${RMD_ROOT}/state/heartbeat-cpu.txt"
CPU_PREV_EPOCH="$(awk '$1 == "epoch" {print $2; exit}' "$CPU_STATE_FILE" 2>/dev/null)"
CPU_PREV_HOST="$(awk '$1 == "host" {print $2, $3; exit}' "$CPU_STATE_FILE" 2>/dev/null)"
CPU_PREV_CG="$(awk '$1 == "cg"' "$CPU_STATE_FILE" 2>/dev/null)"
CPU_DT=""
case "$CPU_PREV_EPOCH" in ''|*[!0-9]*) : ;; *) [ "$NOW_EPOCH" -gt "$CPU_PREV_EPOCH" ] && CPU_DT=$((NOW_EPOCH - CPU_PREV_EPOCH)) ;; esac
CPU_SNAPSHOT="epoch ${NOW_EPOCH}"
# Host: busy = user+nice+system+irq+softirq+steal, total adds idle+iowait (guest time is inside user).
# Sums print with %.0f: an awk that prints large numbers through OFMT (%.6g) would turn a month of
# ticks into scientific notation, which the numeric guards below read as unknown.
read -r _cpu_busy _cpu_total _cpu_count <<EOF_CPU_STAT
$(awk '$1 == "cpu" {b = $2 + $3 + $4 + $7 + $8 + $9; t = b + $5 + $6; seen = 1} $1 ~ /^cpu[0-9]+$/ {n++}
  END {if (seen) printf "%.0f %.0f %s\n", b, t, (n ? n : "-"); else print "-", "-", (n ? n : "-")}' "$HOST_PROC_STAT" 2>/dev/null)
EOF_CPU_STAT
case "$_cpu_count" in ''|*[!0-9]*) HOST_CPU_COUNT=unknown ;; *) HOST_CPU_COUNT="$_cpu_count" ;; esac
HOST_CPU_PCT=unknown
case "$_cpu_busy$_cpu_total" in ''|*[!0-9]*) : ;; *)
  CPU_SNAPSHOT="${CPU_SNAPSHOT}
host ${_cpu_busy} ${_cpu_total}"
  read -r _cpu_pb _cpu_pt <<EOF_CPU_PREV_HOST
$CPU_PREV_HOST
EOF_CPU_PREV_HOST
  case "$_cpu_pb$_cpu_pt" in ''|*[!0-9]*) : ;; *)
    if [ -n "$CPU_DT" ] && [ "$HOST_CPU_COUNT" != unknown ] && [ "$_cpu_busy" -ge "$_cpu_pb" ] && [ "$_cpu_total" -gt "$_cpu_pt" ]; then
      HOST_CPU_PCT=$(((_cpu_busy - _cpu_pb) * 100 * HOST_CPU_COUNT / (_cpu_total - _cpu_pt)))
    fi ;;
  esac ;;
esac
HOST_CPU_CAPACITY=unknown
[ "$HOST_CPU_COUNT" = unknown ] || HOST_CPU_CAPACITY=$((HOST_CPU_COUNT * 100))
# Per container: every running remudero-* container, serve included, each cgroup once.
CPU_LINES=""; CPU_NAMES=unknown; FLEET_CPU_PCT=unknown; CPU_SAMPLE=unreadable
if _cpu_ps="$("$MEM_RUNTIME" ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null)"; then
  _cpu_names=""; _cpu_seen=" "; _cpu_sum=0; _cpu_unknown=0
  while read -r _cpu_id _cpu_name; do
    case "$_cpu_name" in remudero-*) : ;; *) continue ;; esac
    _cpu_cg="$(mem_cgroup_dir "$_cpu_id")"
    _cpu_key="${_cpu_cg:-$_cpu_id}"
    case "$_cpu_seen" in *" $_cpu_key "*) continue ;; esac
    _cpu_seen="${_cpu_seen}${_cpu_key} "
    _cpu_names="${_cpu_names:+${_cpu_names},}${_cpu_name}"
    _cpu_usec=""
    [ -z "$_cpu_cg" ] || _cpu_usec="$(awk '$1 == "usage_usec" {print $2; exit}' "$_cpu_cg/cpu.stat" 2>/dev/null)"
    _cpu_pct=unknown
    case "$_cpu_usec" in ''|*[!0-9]*) : ;; *)
      CPU_SNAPSHOT="${CPU_SNAPSHOT}
cg ${_cpu_name} ${_cpu_id} ${_cpu_usec}"
      _cpu_prev="$(printf '%s\n' "$CPU_PREV_CG" | awk -v n="$_cpu_name" -v id="$_cpu_id" '$2 == n && $3 == id {print $4; exit}')"
      case "$_cpu_prev" in ''|*[!0-9]*) : ;; *)
        if [ -n "$CPU_DT" ] && [ "$_cpu_usec" -ge "$_cpu_prev" ]; then
          _cpu_pct=$(((_cpu_usec - _cpu_prev) / (CPU_DT * 10000)))
        fi ;;
      esac ;;
    esac
    if [ "$_cpu_pct" = unknown ]; then _cpu_unknown=$((_cpu_unknown + 1)); else _cpu_sum=$((_cpu_sum + _cpu_pct)); fi
    CPU_LINES="${CPU_LINES}
cpu_${_cpu_name}_pct=${_cpu_pct}"
  done <<EOF_CPU_CONTAINERS
$_cpu_ps
EOF_CPU_CONTAINERS
  CPU_NAMES="${_cpu_names:-none}"
  if [ "$_cpu_unknown" = 0 ]; then CPU_SAMPLE=complete; FLEET_CPU_PCT="$_cpu_sum"; else CPU_SAMPLE=incomplete; fi
fi
OUTSIDE_FLEET_CPU_PCT=unknown
if [ "$FLEET_CPU_PCT" != unknown ] && [ "$HOST_CPU_PCT" != unknown ]; then
  OUTSIDE_FLEET_CPU_PCT=$((HOST_CPU_PCT - FLEET_CPU_PCT))
  [ "$OUTSIDE_FLEET_CPU_PCT" -ge 0 ] || OUTSIDE_FLEET_CPU_PCT=0 # the two reads are moments apart
fi
if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
  mkdir -p "$(dirname "$CPU_STATE_FILE")" 2>/dev/null && printf '%s\n' "$CPU_SNAPSHOT" > "${CPU_STATE_FILE}.tmp.$$" 2>/dev/null &&
    mv -f "${CPU_STATE_FILE}.tmp.$$" "$CPU_STATE_FILE" 2>/dev/null
fi
read -r HOST_LOAD1 HOST_LOAD5 HOST_LOAD15 _ <<EOF_LOADAVG
$(cat "$HOST_LOADAVG" 2>/dev/null)
EOF_LOADAVG
cpu_num() { case "$1" in ''|*[!0-9.]*) printf 'unknown' ;; *) printf '%s' "$1" ;; esac; }
host_psi_cpu() { awk -v k="$1" '$1 == "some" { for (i = 2; i <= NF; i++) if (index($i, k "=") == 1) { print substr($i, length(k) + 2); exit } }' "$HOST_PSI_CPU" 2>/dev/null; }
FLEET_CPU_LINES="cpu_containers=${CPU_NAMES}
cpu_sample=${CPU_SAMPLE}
cpu_interval_s=${CPU_DT:-unknown}${CPU_LINES}
fleet_cpu_pct=${FLEET_CPU_PCT}
host_cpu_count=${HOST_CPU_COUNT}
host_cpu_capacity_pct=${HOST_CPU_CAPACITY}
host_cpu_pct=${HOST_CPU_PCT}
outside_fleet_cpu_pct=${OUTSIDE_FLEET_CPU_PCT}
host_load_1m=$(cpu_num "$HOST_LOAD1")
host_load_5m=$(cpu_num "$HOST_LOAD5")
host_load_15m=$(cpu_num "$HOST_LOAD15")
host_psi_cpu_some_avg10=$(cpu_num "$(host_psi_cpu avg10)")
host_psi_cpu_some_avg60=$(cpu_num "$(host_psi_cpu avg60)")
host_psi_cpu_some_avg300=$(cpu_num "$(host_psi_cpu avg300)")"

host_mem_mib() { awk -v k="$1:" '$1 == k && $2 ~ /^[0-9]+$/ {printf "%d", $2 / 1024; exit}' "$MEMINFO" 2>/dev/null; }
HOST_MEM_TOTAL="$(host_mem_mib MemTotal)"
HOST_MEM_AVAILABLE="$(host_mem_mib MemAvailable)"
# The launchers' own reserve, sourced in a subshell so the policy cannot touch this script's state.
HOST_MEM_RESERVE="$(. "${INSTALL_DIR}/deploy/resource-policy.sh" >/dev/null 2>&1 && printf '%s' "$RMD_HOST_RESERVE_MIB")"
case "$HOST_MEM_RESERVE" in ''|*[!0-9]*) HOST_MEM_RESERVE=unknown ;; esac
# Host memory pressure as a rate, not a level: swap_used_kb counts cold pages parked long ago, so it
# cannot say whether the host is swapping NOW. pswpin+zswpin and pswpout are deltas over the beat
# interval (pages/s), kept in their own state file; PSI memory avg10 is read as published.
HOST_VMSTAT="${RMD_VMSTAT_PATH:-/proc/vmstat}"
HOST_PSI_MEMORY="${RMD_HOST_PSI_MEMORY_PATH:-/proc/pressure/memory}"
HOST_VM_STATE_FILE="${RMD_ROOT}/state/heartbeat-vm.txt"
HOST_SWAPIN_RATE=unknown; HOST_SWAPOUT_RATE=unknown; HOST_VM_INTERVAL=unknown
read -r _vm_in _vm_out <<EOF_HOST_VMSTAT
$(awk '$1 == "pswpin" || $1 == "zswpin" {i += $2; si = 1} $1 == "pswpout" {o = $2; so = 1}
  END {if (si) printf "%.0f ", i; else printf "- "; if (so) printf "%.0f\n", o; else print "-"}' "$HOST_VMSTAT" 2>/dev/null)
EOF_HOST_VMSTAT
case "$_vm_in" in ''|*[!0-9]*) _vm_in="" ;; esac
case "$_vm_out" in ''|*[!0-9]*) _vm_out="" ;; esac
if [ -n "$_vm_in" ] && [ -n "$_vm_out" ]; then
  _vm_prev="$(awk '$1 == "vm" {print $2, $3, $4; exit}' "$HOST_VM_STATE_FILE" 2>/dev/null)"
  read -r _vm_pe _vm_pi _vm_po <<EOF_HOST_VM_PREV
$_vm_prev
EOF_HOST_VM_PREV
  case "$_vm_pe$_vm_pi$_vm_po" in ''|*[!0-9]*) : ;; *)
    if [ "$NOW_EPOCH" -gt "$_vm_pe" ] && [ "$_vm_in" -ge "$_vm_pi" ] && [ "$_vm_out" -ge "$_vm_po" ]; then
      HOST_VM_INTERVAL=$((NOW_EPOCH - _vm_pe))
      HOST_SWAPIN_RATE=$(((_vm_in - _vm_pi) / HOST_VM_INTERVAL))
      HOST_SWAPOUT_RATE=$(((_vm_out - _vm_po) / HOST_VM_INTERVAL))
    fi ;;
  esac
  if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
    mkdir -p "$(dirname "$HOST_VM_STATE_FILE")" 2>/dev/null &&
      printf 'vm %s %s %s\n' "$NOW_EPOCH" "$_vm_in" "$_vm_out" > "${HOST_VM_STATE_FILE}.tmp.$$" 2>/dev/null &&
      mv -f "${HOST_VM_STATE_FILE}.tmp.$$" "$HOST_VM_STATE_FILE" 2>/dev/null
  fi
fi
host_psi_avg10() { awk -v k="$1" '$1 == k { for (i = 2; i <= NF; i++) if ($i ~ /^avg10=/) { sub(/^avg10=/, "", $i); print $i; exit } }' "$HOST_PSI_MEMORY" 2>/dev/null; }
HOST_PSI_SOME="$(host_psi_avg10 some)"; HOST_PSI_FULL="$(host_psi_avg10 full)"
case "$HOST_PSI_SOME" in ''|*[!0-9.]*) HOST_PSI_SOME=unknown ;; esac
case "$HOST_PSI_FULL" in ''|*[!0-9.]*) HOST_PSI_FULL=unknown ;; esac
FLEET_MEM_LINES="fleet_memory_high_containers=${FLEET_HIGH_NAMES}
fleet_memory_high_sample=${FLEET_HIGH_SAMPLE}
fleet_memory_high_finite_sum_mib=${FLEET_HIGH_SUM}
fleet_memory_high_finite_count=${FLEET_HIGH_FINITE}
fleet_memory_high_unlimited_count=${FLEET_HIGH_UNLIMITED}
fleet_memory_high_unreadable_count=${FLEET_HIGH_UNREADABLE}
host_memory_total_mib=${HOST_MEM_TOTAL:-unknown}
host_memory_reserve_mib=${HOST_MEM_RESERVE}
host_memory_available_mib=${HOST_MEM_AVAILABLE:-unknown}
host_swapin_pages_per_s=${HOST_SWAPIN_RATE}
host_swapout_pages_per_s=${HOST_SWAPOUT_RATE}
host_swap_rate_interval_s=${HOST_VM_INTERVAL}
host_psi_memory_some_avg10=${HOST_PSI_SOME}
host_psi_memory_full_avg10=${HOST_PSI_FULL}"

LEDGER_BYTES="unknown"
if [ -r "$LEDGER" ]; then
  LEDGER_BYTES="$(wc -c < "$LEDGER" 2>/dev/null | tr -d ' ')"
fi

INSTALL_SHA="$(git -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null)"
[ -n "$INSTALL_SHA" ] || INSTALL_SHA="unknown"

# ── probe: does this beat run the converged install's code? (W1-T10756) ───────────────────────
# `install_dir`/`install_head_sha` above name the directory the beat RUNS FROM. A cron line that
# names an old checkout kept reporting a healthy beat from code that stopped moving on 2026-10-16,
# and nothing said so. This compares the RUNNING FILE's blob with the blob the converged install
# carries at HEAD: evidence, with no time threshold. The install root is RMD_HEARTBEAT_INSTALL_ROOT,
# else config.json's installRoot, else ${RMD_ROOT}/daemon-install (resolveInstallRoot's default).
# A FAILED READ IS NEVER `current`: any root, sha or blob that cannot be read reports `unknown` with
# the reason (invariant a-failed-read-is-never-current).
CODE_INSTALL_ROOT="${RMD_HEARTBEAT_INSTALL_ROOT:-}"
if [ -z "$CODE_INSTALL_ROOT" ]; then
  CODE_INSTALL_ROOT="$(grep -o '"installRoot"[[:space:]]*:[[:space:]]*"[^"]*"' "$CONFIG_FILE" 2>/dev/null | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/')"
fi
[ -n "$CODE_INSTALL_ROOT" ] || CODE_INSTALL_ROOT="${RMD_ROOT}/daemon-install"
# Read-only: no `-w`, so hashing the running file writes nothing anywhere. --no-filters so the blob is
# the file's raw bytes, which is what bash is executing.
BEAT_SCRIPT_BLOB="$(git hash-object --no-filters -- "$SOURCE" 2>/dev/null < /dev/null)" || BEAT_SCRIPT_BLOB=""
CODE_ROOT_SHA=""
CODE_ROOT_BLOB=""
if [ -d "$CODE_INSTALL_ROOT" ]; then
  # --verify -q: a bare `rev-parse` of a name it cannot resolve ECHOES THE NAME on stdout (exit 128), and
  # that echo would be read as a blob. With --verify a failed read prints nothing, so it is `unknown`.
  CODE_ROOT_SHA="$(git -C "$CODE_INSTALL_ROOT" rev-parse --verify -q --short HEAD 2>/dev/null)" || CODE_ROOT_SHA=""
  CODE_ROOT_BLOB="$(git -C "$CODE_INSTALL_ROOT" rev-parse --verify -q HEAD:scripts/fleet-heartbeat.sh 2>/dev/null)" || CODE_ROOT_BLOB=""
fi
if [ ! -d "$CODE_INSTALL_ROOT" ]; then
  CODE_VERDICT="unknown — no install root at ${CODE_INSTALL_ROOT}"
elif [ -z "$CODE_ROOT_SHA" ]; then
  CODE_VERDICT="unknown — cannot read HEAD of the install root ${CODE_INSTALL_ROOT}"
elif [ -z "$CODE_ROOT_BLOB" ]; then
  CODE_VERDICT="unknown — the install root ${CODE_INSTALL_ROOT} at ${CODE_ROOT_SHA} has no scripts/fleet-heartbeat.sh"
elif [ -z "$BEAT_SCRIPT_BLOB" ]; then
  CODE_VERDICT="unknown — cannot hash the running script ${SOURCE}"
elif [ "$BEAT_SCRIPT_BLOB" = "$CODE_ROOT_BLOB" ]; then
  CODE_VERDICT="current"
else
  CODE_VERDICT="STALE — running ${SOURCE} (${BEAT_SCRIPT_BLOB}), the converged install ${CODE_INSTALL_ROOT} at ${CODE_ROOT_SHA} carries ${CODE_ROOT_BLOB}"
fi

# Docker restart budget (W1-T483, W1-T3411). on-failure:N counts each nonzero exit, including
# routine daemonExitCode freshness restarts. A healthy interval does not replenish the budget.
# The host can still inspect a stopped container until it is removed.
# A clean exit (exited, not running, code 0) is operator_stopped, whatever the count (W1-T13178).
# Otherwise at cap a running container is AT_LIMIT and a nonrunning one is STOPPED_RETRY_EXHAUSTED.
# An unavailable or malformed read leaves the readings absent. It reads unknown unless the count
# and maximum parsed at the cap, which stays alarming. A short answer never reads ok.
# restart_source explains the failed read. A zero count would imply an intact budget.
RESTART_CONTAINER="${RMD_HEARTBEAT_CONTAINER:-remudero-daemon}"
# Allow an explicit runtime path or a compatible Podman runtime. A nonexistent override
# lets the fixture exercise missing-runtime behavior on a host with Docker.
RESTART_RUNTIME="${RMD_HEARTBEAT_DOCKER:-docker}"
RESTART_COUNT=""
RESTART_MAX=""
RESTART_POLICY=""
RESTART_VERDICT="unknown"
CONTAINER_STATE=""
CONTAINER_EXIT_CODE=""
if [ "$RESTART_CONTAINER" = "none" ]; then
  RESTART_SOURCE="skipped — RMD_HEARTBEAT_CONTAINER=none"
  RESTART_VERDICT="skipped"
elif ! command -v "$RESTART_RUNTIME" >/dev/null 2>&1; then
  RESTART_SOURCE="unavailable — no ${RESTART_RUNTIME} on this host"
else
  RESTART_RAW="$("$RESTART_RUNTIME" inspect "$RESTART_CONTAINER" \
    --format '{{.RestartCount}} {{.HostConfig.RestartPolicy.MaximumRetryCount}} {{.HostConfig.RestartPolicy.Name}} {{.State.Status}} {{.State.Running}} {{.State.ExitCode}}' \
    2>/dev/null)"
  if [ -z "$RESTART_RAW" ]; then
    RESTART_SOURCE="unavailable — ${RESTART_RUNTIME} inspect ${RESTART_CONTAINER} returned nothing"
  else
    read -r RESTART_COUNT RESTART_MAX RESTART_POLICY RESTART_STATE RESTART_RUNNING RESTART_EXIT_CODE <<<"$RESTART_RAW"
    # Each token is checked before use. The reason names the first bad field, never the raw answer.
    # The last three may be absent (a short answer) but may not be junk.
    RESTART_BAD=""
    case "${RESTART_COUNT:-}" in '' | *[!0-9]*) RESTART_BAD="no numeric RestartCount" ;; esac
    case "${RESTART_MAX:-}" in '' | *[!0-9]*) RESTART_BAD="${RESTART_BAD:-no numeric MaximumRetryCount}" ;; esac
    case "${RESTART_POLICY:-}" in
      no | always | unless-stopped | on-failure) ;;
      *) RESTART_BAD="${RESTART_BAD:-no known RestartPolicy.Name}" ;;
    esac
    case "${RESTART_STATE:-}" in
      '' | created | configured | restarting | running | removing | paused | stopping | stopped | exited | dead) ;;
      *) RESTART_BAD="${RESTART_BAD:-no known State.Status}" ;;
    esac
    case "${RESTART_RUNNING:-}" in '' | true | false) ;; *) RESTART_BAD="${RESTART_BAD:-no boolean State.Running}" ;; esac
    case "${RESTART_EXIT_CODE:-}" in
      '' | [0-9] | [0-9][0-9] | [0-9][0-9][0-9]) ;;
      *) RESTART_BAD="${RESTART_BAD:-no numeric State.ExitCode}" ;;
    esac
    if [ -n "$RESTART_BAD" ]; then
      RESTART_SOURCE="unavailable — ${RESTART_RUNTIME} inspect ${RESTART_CONTAINER} gave ${RESTART_BAD}"
    elif [ -z "${RESTART_EXIT_CODE:-}" ]; then
      RESTART_SOURCE="incomplete — ${RESTART_RUNTIME} inspect ${RESTART_CONTAINER} answered without every state field"
    else
      RESTART_SOURCE="${RESTART_RUNTIME} inspect ${RESTART_CONTAINER}"
      CONTAINER_STATE="$RESTART_STATE"
      CONTAINER_EXIT_CODE="$RESTART_EXIT_CODE"
    fi
    case "${RESTART_COUNT:-}/${RESTART_MAX:-}" in
      /* | */ | *[!0-9/]*) ;;
      *)
        if [ "$CONTAINER_STATE" = "exited" ] && [ "$RESTART_RUNNING" = "false" ] && [ "$CONTAINER_EXIT_CODE" = "0" ]; then
          RESTART_VERDICT="operator_stopped"
        # Docker reports MaximumRetryCount=0 for uncapped policies. Publish unlimited in words.
        elif [ -z "$RESTART_BAD" ] && { [ "$RESTART_POLICY" != "on-failure" ] || [ "$RESTART_MAX" = "0" ]; }; then
          RESTART_VERDICT="unlimited"
        elif [ "$RESTART_MAX" != "0" ] && [ "$RESTART_COUNT" -ge "$RESTART_MAX" ]; then
          # At cap, only an explicit running status or flag supports AT_LIMIT.
          if [ "$RESTART_STATE" = "running" ]; then
            RESTART_VERDICT="AT_LIMIT"
          elif [ "${RESTART_RUNNING:-}" = "true" ]; then
            RESTART_VERDICT="AT_LIMIT"
          else
            RESTART_VERDICT="STOPPED_RETRY_EXHAUSTED"
          fi
        elif [ -n "$CONTAINER_STATE" ]; then
          RESTART_VERDICT="ok"
        fi
        ;;
    esac
    # A malformed answer publishes no number: a lone bound is not a budget, and zero is never invented.
    if [ -n "$RESTART_BAD" ]; then
      RESTART_COUNT=""
      RESTART_MAX=""
    elif [ "$RESTART_POLICY" != "on-failure" ] || [ "$RESTART_MAX" = "0" ]; then
      RESTART_MAX="unlimited"
    fi
  fi
fi

# The promotion sets the argv title in logPromoted (src/lib/daemon-standby.ts).
# Docker Engine lists PIDs from the host. Podman's ps flags list namespace PIDs, so
# require its explicit HPID column when the server is not identified as Docker Engine.
DAEMON_HOST_PID=""
if [ "$RESTART_CONTAINER" != "none" ] && command -v "$RESTART_RUNTIME" >/dev/null 2>&1; then
  PID_TIMEOUT=()
  ! command -v timeout >/dev/null 2>&1 || PID_TIMEOUT=(timeout 5)
  DAEMON_HOST_PID="$(
    if engine="$("${PID_TIMEOUT[@]+"${PID_TIMEOUT[@]}"}" "$RESTART_RUNTIME" version \
        --format '{{range .Server.Components}}{{if eq .Name "Engine"}}{{.Name}}{{end}}{{end}}' 2>/dev/null)" \
      && [ "$engine" = "Engine" ]; then
      pid_header=PID
      top_format=(-ww -eo pid,args)
    else
      pid_header=HPID
      top_format=(hpid,args)
    fi
    "${PID_TIMEOUT[@]+"${PID_TIMEOUT[@]}"}" "$RESTART_RUNTIME" top "$RESTART_CONTAINER" "${top_format[@]}" 2>/dev/null |
      LC_ALL=C awk -v pid_header="$pid_header" '
        NR == 1 { if (NF != 2 || $1 != pid_header || $2 != "COMMAND") exit 1; next }
        NF < 2 || $1 !~ /^[1-9][0-9]*$/ { exit 1 }
        $2 == "rmd" && $3 == "daemon" && $4 == "active" { count++; pid = $1 }
        END { if (count == 1) print pid }
      '
  )" || DAEMON_HOST_PID=""
fi

# Image build SHA (W1-T496). The boot and install SHAs describe the mounted checkout (W1-T494).
# Read /etc/rmd-build-sha from the same container as the restart probe to identify shipped
# Dockerfile or entrypoint code. Accept only Git-hex SHAs, omitting the field for failed reads
# or the Dockerfile's default `unknown`. See CLAUDE.md's baked-path rule.
IMAGE_BUILD_SHA=""
if [ "$RESTART_CONTAINER" = "none" ]; then
  IMAGE_BUILD_SHA_SOURCE="skipped — RMD_HEARTBEAT_CONTAINER=none"
elif ! command -v "$RESTART_RUNTIME" >/dev/null 2>&1; then
  IMAGE_BUILD_SHA_SOURCE="unavailable — no ${RESTART_RUNTIME} on this host"
else
  IMAGE_BUILD_SHA_RAW="$("$RESTART_RUNTIME" exec "$RESTART_CONTAINER" cat /etc/rmd-build-sha 2>/dev/null | tr -d '[:space:]')"
  case "$IMAGE_BUILD_SHA_RAW" in
    '')
      IMAGE_BUILD_SHA_SOURCE="unavailable — ${RESTART_RUNTIME} exec ${RESTART_CONTAINER} cat /etc/rmd-build-sha returned nothing"
      ;;
    *[!0-9a-fA-F]*)
      IMAGE_BUILD_SHA_SOURCE="unavailable — ${RESTART_RUNTIME} exec ${RESTART_CONTAINER} cat /etc/rmd-build-sha gave a non-sha value"
      ;;
    *)
      IMAGE_BUILD_SHA="$IMAGE_BUILD_SHA_RAW"
      IMAGE_BUILD_SHA_SOURCE="${RESTART_RUNTIME} exec ${RESTART_CONTAINER} cat /etc/rmd-build-sha"
      ;;
  esac
fi

# ── probe: does the live container still carry its commissioned mounts? (W1-T2858) ───────────────
# `rmd serve` has no Docker socket, so THIS host-side beat is the only place the mount verdict of
# deploy/container-runtime-contract.sh (W1-T2857) can be measured. It is written as one sanitized
# snapshot, `state/fleet-runtime-health.json`, that Serve reads (src/lib/fleet-runtime-health.ts).
# Expectations mirror deploy/recycle-container.sh: state and Claude always, Codex and the container
# provider config only when their host directory exists. Host source paths are used for comparison
# and never written; a failed verifier is `unknown`, never `healthy`, and never stops the beat.
RUNTIME_HEALTH_FILE="${RMD_ROOT}/state/fleet-runtime-health.json"
RUNTIME_HEALTH_VERDICT="unknown"
RUNTIME_HEALTH_REASON="inspect-unreadable"
RUNTIME_HEALTH_TAIL=""
RUNTIME_HEALTH_VERIFIER="${INSTALL_DIR}/deploy/container-runtime-contract.sh"
if [ "$RESTART_CONTAINER" = "none" ]; then
  RUNTIME_HEALTH_REASON="skipped"
elif ! printf '%s' "$RESTART_CONTAINER" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$'; then
  RUNTIME_HEALTH_REASON="bad-container-name"
elif [ ! -x "$RUNTIME_HEALTH_VERIFIER" ]; then
  RUNTIME_HEALTH_REASON="verifier-missing"
else
  RH_HOME="${HOME:-/root}"
  RH_STATE_DIR="${RMD_STATE_DIR:-$RMD_ROOT}"
  RH_ARGS=(--container "$RESTART_CONTAINER"
    --expect "$RH_STATE_DIR" /home/node/Remudero rw
    --expect "${RMD_CLAUDE_DIR:-${RH_HOME}/.claude}" /home/node/.claude rw)
  RH_CODEX="${RMD_CODEX_DIR:-${RH_HOME}/.codex}"
  RH_CONFIG="${RMD_CONTAINER_CONFIG_DIR:-${RH_HOME}/.config/remudero-container}"
  [ ! -d "$RH_CODEX" ] || RH_ARGS+=(--expect "$RH_CODEX" /home/node/.codex rw)
  [ ! -d "$RH_CONFIG" ] || RH_ARGS+=(--expect "$RH_CONFIG" /home/node/.config/remudero rw)
  # A hung `docker inspect` must cost this beat seconds, not the beat.
  RH_TIMEOUT=()
  ! command -v timeout >/dev/null 2>&1 || RH_TIMEOUT=(timeout 20)
  RH_OUT="$(${RH_TIMEOUT[@]+"${RH_TIMEOUT[@]}"} "$RUNTIME_HEALTH_VERIFIER" "${RH_ARGS[@]}" 2>/dev/null)"
  RH_STATUS="$(printf '%s' "$RH_OUT" | sed -n 's/^{"status":"\([a-z]*\)".*/\1/p')"
  RH_TAIL="${RH_OUT#*\"checked\":}"
  case "$RH_STATUS" in healthy | drift) ;; *) RH_STATUS="" ;; esac
  if [ -n "$RH_STATUS" ] && printf '%s' "$RH_TAIL" | grep -Eq '^[0-9]+,"drift":\[.*\]\}$'; then
    RUNTIME_HEALTH_VERDICT="$RH_STATUS"
    RUNTIME_HEALTH_REASON=""
    RUNTIME_HEALTH_TAIL="$RH_TAIL"
  fi
fi
if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ] || [ "${RMD_RUNTIME_HEALTH_WRITE:-}" = "1" ]; then
  RH_HOST="$(hostname 2>/dev/null | tr -cd 'A-Za-z0-9._-' | cut -c1-64)"
  if [ "$RUNTIME_HEALTH_VERDICT" = "unknown" ]; then
    RH_JSON="$(printf '{"version":1,"observed_at":"%s","host":"%s","container":"%s","status":"unknown","reason":"%s"}' \
      "$NOW_ISO" "${RH_HOST:-unknown}" "$(printf '%s' "$RESTART_CONTAINER" | tr -cd 'A-Za-z0-9_.-' | cut -c1-128)" "$RUNTIME_HEALTH_REASON")"
  else
    RH_JSON="$(printf '{"version":1,"observed_at":"%s","host":"%s","container":"%s","status":"%s","checked":%s' \
      "$NOW_ISO" "${RH_HOST:-unknown}" "$RESTART_CONTAINER" "$RUNTIME_HEALTH_VERDICT" "$RUNTIME_HEALTH_TAIL")"
  fi
  # Atomic: Serve must never read a half-written file. Same directory, so `mv` is a rename(2).
  if mkdir -p "${RMD_ROOT}/state" 2>/dev/null \
    && RH_TMP="$(mktemp "${RMD_ROOT}/state/.fleet-runtime-health.XXXXXX" 2>/dev/null)"; then
    if printf '%s\n' "$RH_JSON" > "$RH_TMP" 2>/dev/null && chmod 0644 "$RH_TMP" 2>/dev/null && mv -f "$RH_TMP" "$RUNTIME_HEALTH_FILE" 2>/dev/null; then
      :
    else
      rm -f "$RH_TMP" 2>/dev/null
      printf 'fleet-heartbeat: runtime-health snapshot not written to %s\n' "$RUNTIME_HEALTH_FILE" >&2
    fi
  else
    printf 'fleet-heartbeat: runtime-health snapshot not written to %s\n' "$RUNTIME_HEALTH_FILE" >&2
  fi
fi

# W1-T10751: resolve the live checkout and repos binds. On a failed mount read, use the
# scratch launch plan, then the state disk, as scratch_live_checkout does for the checkout.
gc_mount_targets() (
  local name state_dir mounts checkout repos foreign path planned_checkout planned_repos
  local code_dest=/home/node/Remudero/remudero repos_dest=/home/node/Remudero/repos
  local serve_state
  serve_state="$(awk '$3 == "core" { print $2; exit }' <<< "$MEM_STATE_DIRS")"
  if [ -r "$INSTALL_DIR/deploy/scratch-mounts.sh" ]; then
    . "$INSTALL_DIR/deploy/scratch-mounts.sh"
  fi
  gc_target() {
    local kind="$1" mounted="$2" planned="$3" leaf="$4"
    if [ -n "$mounted" ]; then
      printf '%s\t%s\tdocker\t%s\n' "$kind" "$name" "$mounted"
    elif [ -n "$planned" ]; then
      printf '%s\t%s\tscratch-plan\t%s\n' "$kind" "$name" "$planned"
    elif [[ "$state_dir" = /* ]]; then
      printf '%s\t%s\tstate-dir\t%s/%s\n' "$kind" "$name" "${state_dir%/}" "$leaf"
    else
      printf 'unknown\t%s\tdocker\tunknown:%s\n' "$name" "$kind"
    fi
  }
  [ -n "$MEM_STATE_DIRS" ] || printf 'unknown\t-\tregistry\tunknown:registry\n'
  while read -r name state_dir _; do
    [ -n "$name" ] || continue
    if [ "$FLEET_PS_READ" = 1 ] && ! awk -v name="$name" '$2 == name { found=1 } END { exit !found }' <<< "$_fleet_ps"; then
      continue
    fi
    checkout=""; repos=""; planned_checkout=""; planned_repos=""
    if [ "$FLEET_PS_READ" = 1 ] && mounts="$(rmd_mounts "$name")"; then
      checkout="$(rmd_mounted_tree "$mounts" "$code_dest")" || checkout=""
      repos="$(rmd_mounted_tree "$mounts" "$repos_dest")" || repos=""
      if [ "$name" = remudero-serve ]; then
        # Serve can also share the registered instances' read-only repos binds.
        for foreign in $(awk '$3 != "core" { print $3 }' <<< "$MEM_STATE_DIRS"); do
          if path="$(rmd_mounted_tree "$mounts" "/home/node/rmd-instances/$foreign/repos")"; then
            printf 'repos\t%s\tdocker\t%s\n' "$name" "$path"
          fi
        done
      fi
    fi
    if { [ -z "$checkout" ] || [ -z "$repos" ]; } && [[ "$state_dir" = /* ]] &&
       declare -F scratch_plan >/dev/null && scratch_plan "$state_dir" "$name"; then
      planned_checkout="$SCRATCH_CODE_DIR"
      planned_repos="$(rmd_mounted_tree "$SCRATCH_BINDS" "$repos_dest")" || planned_repos=""
    fi
    gc_target tree "$checkout" "$planned_checkout" remudero
    gc_target repos "$repos" "$planned_repos" repos
  done <<< "$MEM_STATE_DIRS"$'\n'"remudero-serve ${serve_state:--} serve -"
)

# Repair only the install clone's own stale heartbeat reflog warning.
heal_own_gc_log() (
  unset GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
  node - "$INSTALL_DIR" "$REMOTE" "$BRANCH" <<'HEAL_GC'
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const [dir, remote, branch] = process.argv.slice(2);
const git = (...args) => execFileSync("git", ["-C", dir, ...args], {encoding:"utf8", stdio:["ignore","pipe","ignore"]}).trim();
const preventTracking = () => {
  const key = `remote.${remote}.fetch`;
  const exclusion = `^refs/heads/${branch}`;
  // --get-all exits 1 when no fetch refspec is configured; the gardener's explicit-refspec fetch overrides this exclusion, so keeping it is safe.
  let specs;
  try { specs = git("config", "--get-all", key).split("\n"); }
  catch (error) { if (error.status !== 1) throw error; specs = []; }
  if (!specs.includes(exclusion)) git("config", "--add", key, exclusion);
};
try {
  const log = path.resolve(dir, git("rev-parse", "--git-path", "gc.log"));
  if (!fs.existsSync(log)) { preventTracking(); process.exit(0); }
  if (!fs.lstatSync(log).isFile()) process.exit(0);
  const bytes = fs.readFileSync(log);
  const ref = `refs/remotes/${remote}/${branch}`;
  const warning = `warning: reflog of '${ref}' references pruned commits`;
  const lines = bytes.toString("utf8").split("\n").filter(line => line !== "");
  if (!lines.length || lines.some(line => line !== warning)) process.exit(0);
  git("update-ref", "-d", ref);
  preventTracking();
  if (!fs.readFileSync(log).equals(bytes)) process.exit(0);
  fs.unlinkSync(log);
  console.log(ref);
  console.log(lines[0]);
} catch (error) {
  if (error.code !== "ENOENT") console.error(`fleet-heartbeat: gc repair unavailable: ${error.message}`);
}
HEAL_GC
)
GC_REPAIRED="$(heal_own_gc_log)"
GC_REPAIRED="${GC_REPAIRED:-none}"
GC_VERDICT="unknown — gc probe unavailable"
GC_DISABLED_REASON=none
GC_LINES=""
if GC_SAMPLE="$(nice -n 19 node - "$(gc_mount_targets)" "$STATE_FILE" "$NOW_ISO" "${RMD_HEARTBEAT_DRY_RUN:-}" <<'GC_PROBE'
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { dirname, join } = require("node:path");
const { createHash } = require("node:crypto");
const [targets, lastBeat, stamp, dryRun] = process.argv.slice(2);
const stateFile = join(dirname(lastBeat), "heartbeat-gc.json");
const oneLine = (value) => value.replace(/[\r\n]/g, " ");
function optional(read) {
  try { return read(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
function stat(path) {
  return fs.lstatSync(path, { throwIfNoEntry: false, bigint: true });
}
function entries(path) {
  return fs.readdirSync(path, { withFileTypes: true });
}

let previous = {}, stateError;
try {
  const stored = optional(() => JSON.parse(fs.readFileSync(stateFile, "utf8")));
  // heartbeat-last advances after the push. A failed publish cannot establish persistence.
  if (stored && stored.stamp === optional(() => fs.readFileSync(lastBeat, "utf8").trim())) {
    previous = stored.trees;
  }
} catch (error) {
  stateError = error.code ?? "invalid snapshot";
}

const trees = new Map();
function add(path, name, source, error) {
  if (!error) {
    try { path = fs.realpathSync(path); }
    catch (failure) { error = failure.code; }
  }
  if (!trees.has(path)) trees.set(path, { names: new Set(), sources: new Set(), error });
  const tree = trees.get(path);
  tree.names.add(name);
  tree.sources.add(source);
}

for (const row of targets.split("\n").filter(Boolean)) {
  const [kind, name, source, path] = row.split("\t");
  if (kind === "unknown") {
    add(path, name, source, "mount or registry unavailable");
  } else if (kind === "tree") {
    add(path, name, source);
  } else {
    try {
      // Managed clones are immediate children of repos/, alongside non-repository caches.
      let found = false;
      for (const entry of entries(path)) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const child = join(path, entry.name);
        try {
          if (!stat(join(child, ".git")) && !stat(join(child, "objects"))) continue;
          add(child, name, source);
        } catch (error) {
          add(child, name, source, error.code);
        }
        found = true;
      }
      if (!found && source !== "docker") add(path, name, source, "live mount unavailable");
    } catch (error) {
      add(path, name, source, error.code);
    }
  }
}

function readTree(path) {
  const dotGit = join(path, ".git");
  const dir = stat(dotGit) ? dotGit : path;
  const objects = join(dir, "objects");
  const logPath = join(dir, "gc.log");
  const log = stat(logPath);
  if (log && !log.isFile()) throw Error("gc.log is not a regular file");
  const reason = log ? execFileSync("head", ["-n", "1", logPath], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).replace(/\n$/, "") : null;
  const markers = {};
  function record(rel) {
    const info = stat(join(dir, rel));
    if (info) markers[rel] = String(info.mtimeNs);
  }
  function refLocks(rel) {
    for (const entry of optional(() => entries(join(dir, rel))) ?? []) {
      const child = join(rel, entry.name);
      if (entry.isDirectory()) refLocks(child);
      else if (entry.name.endsWith(".lock")) record(child);
    }
  }
  // Keep in step with leftoverCandidates in src/lib/object-reaper.ts.
  for (const rel of ["objects/maintenance.lock", "gc.pid", "gc.log.lock"]) record(rel);
  for (const entry of optional(() => entries(join(objects, "pack"))) ?? []) {
    if (/^tmp_(pack|idx)_/.test(entry.name)) record(join("objects/pack", entry.name));
  }
  refLocks("refs");
  refLocks("logs/refs");

  let count = 0, bytes = 0;
  for (const prefix of entries(objects)) {
    if (!/^[a-f0-9]{2}$/.test(prefix.name)) continue;
    const fanout = join(objects, prefix.name);
    for (const name of optional(() => fs.readdirSync(fanout)) ?? []) {
      if (!/^(?:[a-f0-9]{38}|[a-f0-9]{62})$/.test(name)) continue;
      const file = stat(join(fanout, name));
      if (file?.isFile()) {
        count++;
        bytes += Number(file.size);
      }
    }
  }
  return { reason, markers, count, bytes };
}

const current = {}, lines = [];
const rank = { ok: 0, "first-seen": 1, unknown: 2, UNHEALTHY: 3 };
let worst, logReason;
for (const path of [...trees.keys()].sort()) {
  const { names, sources, error } = trees.get(path);
  let verdict, detail;
  try {
    if (error) throw Error(error);
    const reading = readTree(path);
    const before = previous[path];
    const hasLog = reading.reason !== null;
    current[path] = { log: hasLog, count: reading.count, bytes: reading.bytes, markers: reading.markers };
    const leftovers = Object.keys(reading.markers).sort();
    const persistent = leftovers.filter((rel) => before?.markers?.[rel] === reading.markers[rel]);
    if (hasLog && before?.log) persistent.unshift("gc.log");
    verdict = persistent.length ? "UNHEALTHY" : hasLog || leftovers.length ? "first-seen" : "ok";
    const uncertain = stateError ?? (sources.size === 1 && sources.has("docker") ? undefined : "live mount unavailable");
    if (uncertain && verdict === "ok") verdict = "unknown";
    const delta = (key) => before ? String(reading[key] - before[key]) : "unknown";
    detail = [
      `gc_log=${hasLog ? "present" : "absent"}`,
      `leftovers=${leftovers.map((rel) => `${rel}@${reading.markers[rel]}`).join(",") || "none"}`,
      `persistent=${persistent.join(",") || "none"}`,
      `loose_count=${reading.count} loose_bytes=${reading.bytes}`,
      `loose_count_delta=${delta("count")} loose_bytes_delta=${delta("bytes")}`,
      ...(uncertain ? [`reason=${uncertain}`] : []),
      ...(hasLog ? [`gc_log_reason=${reading.reason}`] : []),
    ].join(" ");
    if (hasLog && (!logReason || rank[verdict] > logReason.rank)) logReason = { text: reading.reason, rank: rank[verdict] };
  } catch (failure) {
    verdict = "unknown";
    detail = `reason=${failure.code ?? failure.message}`;
  }
  // The index follows the canonical host path even when another tree appears or disappears.
  const index = BigInt("0x" + createHash("sha256").update(path).digest("hex").slice(0, 16));
  lines.push(oneLine(`gc_tree_${index}=${path} mounters=${[...names].sort().join(",")} verdict=${verdict} source=${[...sources].sort().join(",")} ${detail}`));
  if (!worst || rank[verdict] > worst.rank) worst = { verdict, path, rank: rank[verdict] };
}
if (dryRun !== "1") {
  const tmp = `${stateFile}.tmp.${process.pid}`;
  try {
    fs.mkdirSync(dirname(stateFile), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ stamp, trees: current }));
    fs.renameSync(tmp, stateFile);
  } catch (error) {
    console.error(`fleet-heartbeat: GC snapshot not saved (${error.code})`);
    try { optional(() => fs.unlinkSync(tmp)); }
    catch (cleanupError) { console.error(`fleet-heartbeat: GC snapshot temp retained (${cleanupError.code})`); }
  }
}
console.log(worst ? oneLine(worst.verdict === "ok" ? "ok" : `${worst.verdict} — ${worst.path}`) : "unknown — no mounted trees");
console.log(logReason ? oneLine(logReason.text) : "none");
for (const line of lines) console.log(line);
GC_PROBE
)"; then
  GC_VERDICT="${GC_SAMPLE%%$'\n'*}"
  GC_SAMPLE="${GC_SAMPLE#*$'\n'}"
  GC_DISABLED_REASON="${GC_SAMPLE%%$'\n'*}"
  [[ "$GC_SAMPLE" != *$'\n'* ]] || GC_LINES=$'\n'"${GC_SAMPLE#*$'\n'}"
fi

# ── probe: refs of the install clone that name an object it lacks (W1-T13410) ──
# Read only: no fetch, fsck, gc or update-ref. Not finished inside the BACKSTOP reads unknown, never 0.
REFS_BACKSTOP_S="${RMD_HEARTBEAT_REFS_BACKSTOP_S:-20}"
case "$REFS_BACKSTOP_S" in ''|*[!0-9]*|0) REFS_BACKSTOP_S=20 ;; esac
UNRESOLVABLE_REFS="unknown"
UNRESOLVABLE_REF_FIRST="none"
REFS_PROBE='set -o pipefail
refs="$(git -C "$1" for-each-ref --format="%(objectname) %(refname)")" || exit 3
[ -n "$refs" ] || { echo "0 none"; exit 0; }
ids="$(printf "%s\n" "$refs" | cut -d" " -f1 | sort -u | git -C "$1" cat-file --batch-check)" || exit 3
{ printf "%s\n" "$ids" | awk "\$NF==\"missing\" {print \"M\", \$1}"; printf "%s\n" "$refs" | sed "s/^/R /"; } |
  awk "\$1==\"M\" {m[\$2]=1; next} \$1==\"R\" && (\$2 in m) {c++; if (f==\"\") f=\$3} END {print c+0, (f==\"\" ? \"none\" : f)}"'
if command -v timeout >/dev/null 2>&1; then
  REFS_OUT="$(unset GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
    timeout "$REFS_BACKSTOP_S" nice -n 10 bash -c "$REFS_PROBE" refs-probe "$INSTALL_DIR" 2>/dev/null)" || REFS_OUT=""
  case "$REFS_OUT" in
    [0-9]*" "?*) UNRESOLVABLE_REFS="${REFS_OUT%% *}"; UNRESOLVABLE_REF_FIRST="${REFS_OUT#* }" ;;
  esac
fi

# The gap the MACHINE observed since its own last successful beat. This is what makes the
# watcher's threshold refinable later against a measured distribution instead of intuition — a
# force-pushed single-commit branch keeps no history of its own to measure.
PREV_BEAT_TS=""
if [ -r "$STATE_FILE" ]; then PREV_BEAT_TS="$(head -n 1 "$STATE_FILE" 2>/dev/null)"; fi
PREV_EPOCH="$(epoch_of "$PREV_BEAT_TS")"
SINCE_PREV_S=""
if [ -n "$PREV_EPOCH" ]; then SINCE_PREV_S="$((NOW_EPOCH - PREV_EPOCH))"; fi

# W1-T5319: read the refresh receipt without requiring node or jq on a damaged host.
acr_login_field() {
  printf '%s\n' "$ACR_LOGIN_RECEIPT" |
    sed -nE "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"(([^\"\\\\]|\\\\.)*)\".*/\1/p" |
    awk '{
      for (i = 1; i <= length($0); i++) {
        c = substr($0, i, 1)
        if (c == "\\") {
          c = substr($0, ++i, 1)
          if (c ~ /^[nrtbf]$/) c = " "
        }
        printf "%s", c
      }
      print ""
    }' | head -n 1
}
ACR_LOGIN_RESULT=unavailable
ACR_LOGIN_TS=""
ACR_LOGIN_REASON="the Azure CLI is not installed on this host"
ACR_LOGIN_REGISTRY=""
if command -v az >/dev/null 2>&1; then
  ACR_LOGIN_RECEIPT="$(cat "${RMD_ROOT}/state/acr-login.json" 2>/dev/null)"
  ACR_LOGIN_RESULT="$(acr_login_field result)"
  case "$ACR_LOGIN_RESULT" in
    ok|failed|unavailable)
      ACR_LOGIN_TS="$(acr_login_field ts)"
      ACR_LOGIN_REASON="$(acr_login_field reason)"
      ACR_LOGIN_REGISTRY="$(acr_login_field registry)"
      ;;
    *) ACR_LOGIN_RESULT=unknown; ACR_LOGIN_REASON="no readable registry refresh result" ;;
  esac
fi

BACKUP_RECEIPT="${RMD_STATE_SNAPSHOT_RECEIPT:-${XDG_STATE_HOME:-$HOME/.local/state}/remudero/state-snapshot.receipt}"
BACKUP_VERDICT="unknown — no snapshot receipt"
BACKUP_TS=""
BACKUP_OFFHOST=unknown
BACKUP_RESULT=""
BACKUP_REASON=""
if [ -f "$BACKUP_RECEIPT" ]; then
  if BACKUP_CONTENT="$(cat "$BACKUP_RECEIPT" 2>/dev/null)"; then
    while IFS='=' read -r backup_key backup_value; do
      case "$backup_key" in
        result) BACKUP_RESULT="$backup_value" ;;
        ts) BACKUP_TS="$backup_value" ;;
        offhost) BACKUP_OFFHOST="$backup_value" ;;
        reason) BACKUP_REASON="$backup_value" ;;
      esac
    done <<<"$BACKUP_CONTENT"
  fi
  BACKUP_VERDICT="unknown — unreadable snapshot receipt"
  BACKUP_EPOCH="$(epoch_of "$BACKUP_TS")"
  case "$BACKUP_RESULT:$BACKUP_OFFHOST" in
    ok:ok|ok:not-configured|failed:ok|failed:failed|failed:not-configured)
      if [ -n "$BACKUP_EPOCH" ] && [ "$BACKUP_EPOCH" -le "$NOW_EPOCH" ]; then
        BACKUP_AGE_S=$((NOW_EPOCH - BACKUP_EPOCH))
        if [ "$BACKUP_AGE_S" -gt 93600 ]; then
          BACKUP_VERDICT="STALE — last nightly snapshot run $(human_age "$BACKUP_AGE_S") ago"
        elif [ "$BACKUP_RESULT" = failed ]; then
          BACKUP_VERDICT="FAILED: ${BACKUP_REASON:-nightly snapshot failed without a reason}"
        else
          BACKUP_VERDICT=ok
        fi
      fi
      ;;
  esac
fi

# W1-T18034: whether the cleanup of a short disk works. Empty where no cleanup runs, which says nothing.
RELIEF_VERDICT=""
if [ "${RELIEF_USED_PCT:-0}" -gt 0 ]; then
  RELIEF_VERDICT=ok
  RELIEF_SINCE="$(grep -oE '^[0-9]+$' "$RELIEF_SINCE_FILE" 2>/dev/null)"
  if [ -n "$RELIEF_SINCE" ]; then
    RELIEF_LAST="$(cat "${RMD_ROOT}/state/disk-relief-last.json" 2>/dev/null)"
    RELIEF_LAST_MS="$(printf '%s' "$RELIEF_LAST" | sed -nE 's/.*"at_ms":([0-9]+).*/\1/p')"
    RELIEF_SHORT_S=$((NOW_EPOCH - RELIEF_SINCE))
    RELIEF_IDLE_S=$((NOW_EPOCH - ${RELIEF_LAST_MS:-0} / 1000))
    RELIEF_SAID="$(printf '%s' "$RELIEF_LAST" | sed -nE 's/.*"verdict":"([^"]*)".*/\1/p')"
    if [ "$RELIEF_SHORT_S" -ge 10800 ] && [ "$RELIEF_IDLE_S" -ge 10800 ]; then
      RELIEF_VERDICT="STALE: a disk has been short for $(human_age "$RELIEF_SHORT_S") and no cleanup pass has ended for 3 hours"
    elif [ "${RELIEF_SAID#FAILED}" != "$RELIEF_SAID" ]; then
      RELIEF_VERDICT="$RELIEF_SAID"
    elif [ "$RELIEF_SHORT_S" -ge 21600 ]; then
      RELIEF_VERDICT="FAILED: a disk has been short for $(human_age "$RELIEF_SHORT_S") although the cleanup runs"
    fi
  fi
fi

SPOOL_DIR="${RMD_ROOT}/state/escalation-spool"
SPOOL_PENDING=0
SPOOL_OLDEST_TS=""
SPOOL_OLDEST_EPOCH=""
SPOOL_MIN_LAST_EPOCH=""
SPOOL_LINES=""
spool_field() { grep -o "\"$1\":\"[^\"]*\"" "$2" 2>/dev/null | head -n 1 | sed "s/^\"$1\":\"//; s/\"\$//"; }
for spool_entry in "$SPOOL_DIR"/*.json; do
  [ -f "$spool_entry" ] || continue
  SPOOL_PENDING=$((SPOOL_PENDING + 1))
  spool_first="$(spool_field firstAt "$spool_entry")"
  spool_first_epoch="$(epoch_of "$spool_first")"
  spool_last_epoch="$(epoch_of "$(spool_field lastAt "$spool_entry")")"
  if [ -n "$spool_first_epoch" ] && { [ -z "$SPOOL_OLDEST_EPOCH" ] || [ "$spool_first_epoch" -lt "$SPOOL_OLDEST_EPOCH" ]; }; then
    SPOOL_OLDEST_EPOCH="$spool_first_epoch"
    SPOOL_OLDEST_TS="$spool_first"
  fi
  if [ -n "$spool_last_epoch" ] && { [ -z "$SPOOL_MIN_LAST_EPOCH" ] || [ "$spool_last_epoch" -lt "$SPOOL_MIN_LAST_EPOCH" ]; }; then
    SPOOL_MIN_LAST_EPOCH="$spool_last_epoch"
  fi
  SPOOL_LINES="${SPOOL_LINES}
escalation_spool_entry=${spool_first:-unknown} $(spool_field headline "$spool_entry")"
done
SPOOL_DRAIN_TS="$(head -n 1 "${SPOOL_DIR}/.drain-pass" 2>/dev/null)"
SPOOL_DRAIN_EPOCH="$(epoch_of "$SPOOL_DRAIN_TS")"
if [ "$SPOOL_PENDING" -eq 0 ]; then
  SPOOL_VERDICT=ok
elif [ -n "$SPOOL_DRAIN_EPOCH" ] && [ -n "$SPOOL_MIN_LAST_EPOCH" ] && [ "$SPOOL_DRAIN_EPOCH" -ge "$SPOOL_MIN_LAST_EPOCH" ]; then
  SPOOL_VERDICT="UNDELIVERED — ${SPOOL_PENDING} host-side escalation(s) pending; the daemon's drain pass at ${SPOOL_DRAIN_TS} ran after they were spooled and could not post them"
elif [ -n "$PREV_EPOCH" ] && [ -n "$SPOOL_OLDEST_EPOCH" ] && [ "$SPOOL_OLDEST_EPOCH" -le "$PREV_EPOCH" ] &&
     { [ -z "$SPOOL_DRAIN_EPOCH" ] || [ "$SPOOL_DRAIN_EPOCH" -lt "$SPOOL_OLDEST_EPOCH" ]; }; then
  SPOOL_VERDICT="UNDELIVERED — ${SPOOL_PENDING} host-side escalation(s) pending since ${SPOOL_OLDEST_TS}, already pending at the previous beat; no daemon drain pass since (last: ${SPOOL_DRAIN_TS:-never})"
else
  SPOOL_VERDICT="pending — ${SPOOL_PENDING} host-side escalation(s) spooled since the previous beat; the daemon drains on its next tick"
fi

CRASH_LOOP_FILE="${RMD_ROOT}/state/DAEMON_CRASH_LOOP"
CRASH_LOOP_LINE="$(head -n 1 "$CRASH_LOOP_FILE" 2>/dev/null | tr -d '\r')"
if [ -n "$CRASH_LOOP_LINE" ]; then
  CRASH_LOOP_VERDICT="CRASH_LOOP — ${CRASH_LOOP_LINE}"
elif [ -e "$CRASH_LOOP_FILE" ]; then
  CRASH_LOOP_VERDICT="CRASH_LOOP — the launcher's state/DAEMON_CRASH_LOOP marker is present but empty or unreadable"
else
  CRASH_LOOP_VERDICT=ok
fi

# The session reaper's last pass (deploy/rmd-session-reaper.sh), from its log and its unit. REFUSED,
# INCOMPLETE (no summary line, and not running, or already running at the previous beat) and FAILED
# alarm in fleet-heartbeat-watch.yml; a host with neither log nor pass reads unknown, silently.
REAPER_LOG="${RMD_SESSION_REAPER_LOG:-${HOME}/session-reaper.log}"
REAPER_VERDICT=unknown
reaper_pass="$(tail -c 1048576 "$REAPER_LOG" 2>/dev/null | grep -E '^(rmd-session-reaper: (pass|sessions) |REFUSE )' |
  awk '/^rmd-session-reaper: pass / { buf = "" } { buf = buf $0 "\n" } END { printf "%s", buf }')"
reaper_unit=""
if command -v "$HEARTBEAT_SYSTEMCTL" >/dev/null 2>&1; then
  reaper_unit="$("$HEARTBEAT_SYSTEMCTL" show rmd-session-reaper.service -p ActiveState -p Result 2>/dev/null </dev/null)"
fi
reaper_active="$(printf '%s\n' "$reaper_unit" | sed -n 's/^ActiveState=//p')"
reaper_result="$(printf '%s\n' "$reaper_unit" | sed -n 's/^Result=//p')"
reaper_refuse="$(printf '%s' "$reaper_pass" | grep -m 1 '^REFUSE ' | cut -c1-300)"
reaper_summary="$(printf '%s' "$reaper_pass" | grep '^rmd-session-reaper: sessions ' | tail -n 1 | cut -c1-300)"
reaper_started="$(printf '%s' "$reaper_pass" | sed -n 's/^rmd-session-reaper: pass \([^ ]*\) .*/\1/p' | head -n 1)"
if [ -n "$reaper_refuse" ]; then
  REAPER_VERDICT="REFUSED — ${reaper_refuse}"
elif [ -n "$reaper_started" ] && [ -z "$reaper_summary" ]; then
  reaper_started_epoch="$(epoch_of "$reaper_started")"
  case "$reaper_active" in
    active|activating)
      if [ -n "$PREV_EPOCH" ] && [ -n "$reaper_started_epoch" ] && [ "$reaper_started_epoch" -le "$PREV_EPOCH" ]; then
        REAPER_VERDICT="INCOMPLETE — the pass started ${reaper_started} was already running at the previous beat"
      else
        REAPER_VERDICT="running — a pass started ${reaper_started}"
      fi ;;
    *) REAPER_VERDICT="INCOMPLETE — the pass started ${reaper_started} ended before its summary line" ;;
  esac
elif [ -n "$reaper_result" ] && [ "$reaper_result" != success ]; then
  REAPER_VERDICT="FAILED — rmd-session-reaper.service result=${reaper_result}"
elif [ -n "$reaper_summary" ]; then
  REAPER_VERDICT="ok — ${reaper_summary#rmd-session-reaper: }"
fi

# Inbox draft age and shortlist recall. A 74-minute sweep and lock timeout delayed drafting
# on 2026-11-28. The newest inbox.draft_batch survives rotation in the live ledger. Accumulate
# recall in DRAFT_RECALL_STATE_FILE by adding only rows newer than the watermark. Losing state
# starts a new count from live rows, reported by draft_recall_since. Rows with cited=0 count as
# observed rows but do not measure recall. Use grep -a to avoid binary-ledger undercounts.
# Switching to topk requires at least 100 measurable rows with at least 95% of citations kept.
DRAFT_LAST_LINE="$(grep -aF '"step":"inbox.draft_batch"' "$LEDGER" 2>/dev/null | tail -n 1)"
DRAFT_LAST_TS="$(printf '%s' "$DRAFT_LAST_LINE" | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
DRAFT_LAST_EPOCH="$(epoch_of "$DRAFT_LAST_TS")"
DRAFT_LAST_AGE_S=""
if [ -n "$DRAFT_LAST_EPOCH" ]; then DRAFT_LAST_AGE_S="$((NOW_EPOCH - DRAFT_LAST_EPOCH))"; fi
# Draft stalls (2026-12-03). Every rung start records a batch, skip, defer, or error. If the
# latest row is older than twice INBOX_DRAFT_BATCH_MIN_GAP_MS, full passes are missing the rung
# (2026-12-01). With a recent row and a stale batch, use that row's reason for idle, deferred,
# or STALLED.
DRAFT_STALL_AFTER_S=6000
DRAFT_OUTCOME_LINE="$(grep -aE '"step":"inbox\.(draft_batch\.(skipped|deferred)|draft_rung\.error)"' "$LEDGER" 2>/dev/null | tail -n 1)"
draft_outcome_field() { printf '%s' "$DRAFT_OUTCOME_LINE" | grep -o "\"$1\":\"[^\"]*\"" | head -n 1 | cut -d'"' -f4; }
DRAFT_OUTCOME_TS="$(draft_outcome_field ts)"
DRAFT_OUTCOME=""
case "$(draft_outcome_field step)" in
  inbox.draft_batch.skipped) DRAFT_OUTCOME="skipped: $(draft_outcome_field reason)" ;;
  inbox.draft_batch.deferred) DRAFT_OUTCOME="deferred until $(draft_outcome_field until)" ;;
  inbox.draft_rung.error) DRAFT_OUTCOME="error: $(draft_outcome_field error | cut -c1-160)" ;;
esac
DRAFT_NEWEST_TS="$DRAFT_LAST_TS"
if [ -n "$DRAFT_OUTCOME_TS" ] && { [ -z "$DRAFT_NEWEST_TS" ] || [[ "$DRAFT_OUTCOME_TS" > "$DRAFT_NEWEST_TS" ]]; }; then
  DRAFT_NEWEST_TS="$DRAFT_OUTCOME_TS"
fi
DRAFT_NEWEST_EPOCH="$(epoch_of "$DRAFT_NEWEST_TS")"
DRAFT_STALL_VERDICT="ok"
# With no rung row at all, the daemon's boot is the start: a daemon up longer than the bound (paused before its first
# full pass, say) has not reached the rung either.
DRAFT_BOOT_EPOCH="$(epoch_of "$DAEMON_BOOT_TS")"
if [ -z "$DRAFT_NEWEST_EPOCH" ] && [ -n "$DRAFT_BOOT_EPOCH" ] && [ "$((NOW_EPOCH - DRAFT_BOOT_EPOCH))" -gt "$DRAFT_STALL_AFTER_S" ]; then
  DRAFT_STALL_VERDICT="STALLED — no draft rung row in the $((NOW_EPOCH - DRAFT_BOOT_EPOCH))s since daemon boot; full passes are not reaching the rung"
elif [ -z "$DRAFT_NEWEST_EPOCH" ]; then
  DRAFT_STALL_VERDICT="unknown — no draft rung row in the live ledger"
elif [ "$((NOW_EPOCH - DRAFT_NEWEST_EPOCH))" -gt "$DRAFT_STALL_AFTER_S" ]; then
  DRAFT_STALL_VERDICT="STALLED — no draft rung row for $((NOW_EPOCH - DRAFT_NEWEST_EPOCH))s; full passes are not reaching the rung"
elif [ -n "$DRAFT_LAST_AGE_S" ] && [ "$DRAFT_LAST_AGE_S" -le "$DRAFT_STALL_AFTER_S" ]; then
  DRAFT_STALL_VERDICT="ok"
else
  case "$DRAFT_OUTCOME" in
    "skipped: no open proposals"|"skipped: nothing due") DRAFT_STALL_VERDICT="idle — ${DRAFT_OUTCOME#skipped: } at ${DRAFT_OUTCOME_TS}" ;;
    "deferred until "*)
      DRAFT_UNTIL_EPOCH="$(epoch_of "${DRAFT_OUTCOME#deferred until }")"
      if [ -n "$DRAFT_UNTIL_EPOCH" ] && [ "$DRAFT_UNTIL_EPOCH" -gt "$NOW_EPOCH" ]; then
        DRAFT_STALL_VERDICT="deferred — ${DRAFT_OUTCOME} at ${DRAFT_OUTCOME_TS}"
      else
        DRAFT_STALL_VERDICT="STALLED — no batch for ${DRAFT_LAST_AGE_S:-unknown}s; newest rung outcome: ${DRAFT_OUTCOME} at ${DRAFT_OUTCOME_TS}, now past"
      fi ;;
    *) DRAFT_STALL_VERDICT="STALLED — no batch for ${DRAFT_LAST_AGE_S:-unknown}s; newest rung outcome: ${DRAFT_OUTCOME} at ${DRAFT_OUTCOME_TS}" ;;
  esac
fi
DRAFT_RECALL_STATE_FILE="${RMD_ROOT}/state/heartbeat-draft-recall.txt"
draft_recall_prev() { awk -F= -v k="$1" '$1==k {print $2; exit}' "$DRAFT_RECALL_STATE_FILE" 2>/dev/null; }
DRAFT_RECALL_STATE="$(grep -aF '"step":"inbox.draft_shortlist_recall"' "$LEDGER" 2>/dev/null | LC_ALL=C awk \
  -v last="$(draft_recall_prev last_ts)" -v since="$(draft_recall_prev since)" -v rows="$(draft_recall_prev rows)" \
  -v measurable="$(draft_recall_prev measurable)" -v cited="$(draft_recall_prev cited)" \
  -v in_sl="$(draft_recall_prev in_shortlist)" '
  function num(key,   m) {
    if (!match($0, "\"" key "\":[0-9]+")) return -1
    m = substr($0, RSTART, RLENGTH); sub(/.*:/, "", m); return m + 0
  }
  BEGIN { newest = last; first = since }
  {
    if (!match($0, /"ts":"[^"]*"/)) next
    ts = substr($0, RSTART + 6, RLENGTH - 7)
    if (last != "" && ts <= last) next
    c = num("cited"); s = num("in_shortlist")
    if (c < 0 || s < 0) next
    rows++
    if (since == "" && (first == "" || ts < first)) first = ts
    if (ts > newest) newest = ts
    if (c > 0) { measurable++; cited += c; in_sl += s }
  }
  END { printf "since=%s\nlast_ts=%s\nrows=%d\nmeasurable=%d\ncited=%d\nin_shortlist=%d\n", first, newest, rows, measurable, cited, in_sl }')"
draft_recall_now() { printf '%s\n' "$DRAFT_RECALL_STATE" | awk -F= -v k="$1" '$1==k {print $2; exit}'; }
DRAFT_RECALL_ROWS="$(draft_recall_now rows)"
DRAFT_RECALL_MEASURABLE="$(draft_recall_now measurable)"
DRAFT_RECALL_CITED="$(draft_recall_now cited)"
DRAFT_RECALL_IN="$(draft_recall_now in_shortlist)"
DRAFT_RECALL_SINCE_TS="$(draft_recall_now since)"
DRAFT_RECALL_PCT="none"
if [ "${DRAFT_RECALL_CITED:-0}" -gt 0 ]; then
  DRAFT_RECALL_PCT="$(awk -v s="$DRAFT_RECALL_IN" -v c="$DRAFT_RECALL_CITED" 'BEGIN { printf "%.1f", 100 * s / c }')"
fi
if [ "${DRAFT_RECALL_MEASURABLE:-0}" -lt 100 ]; then
  DRAFT_RECALL_VERDICT="collecting — ${DRAFT_RECALL_MEASURABLE:-0} of 100 measurable rows"
elif [ "$((DRAFT_RECALL_IN * 100))" -ge "$((DRAFT_RECALL_CITED * 95))" ]; then
  DRAFT_RECALL_VERDICT="ready — ${DRAFT_RECALL_PCT}% over ${DRAFT_RECALL_MEASURABLE} measurable rows"
else
  DRAFT_RECALL_VERDICT="BELOW — ${DRAFT_RECALL_PCT}% over ${DRAFT_RECALL_MEASURABLE} measurable rows, under 95%"
fi
if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
  mkdir -p "$(dirname "$DRAFT_RECALL_STATE_FILE")" 2>/dev/null &&
    printf '%s\n' "$DRAFT_RECALL_STATE" > "${DRAFT_RECALL_STATE_FILE}.tmp.$$" 2>/dev/null &&
    mv -f "${DRAFT_RECALL_STATE_FILE}.tmp.$$" "$DRAFT_RECALL_STATE_FILE" 2>/dev/null
fi

# Draft quality (2026-12-04): attempts, redrafts and cost per proposal over the newest 100 drafted
# proposals, from inbox.draft_account rows (retained live), and the lint checks that caused the most
# redrafts. The window is 100 distinct proposal ids: every row of a proposal adds its counts and cost,
# and a reframe's new draft input does not take a second slot. The newest row gives the outcome; the
# oldest pass of the newest input (a cash resume keeps its input) gives whether the first attempt was
# clean. Before this, judging a redraft fix took a hand read of the host ledger.
#
# Since boot (2026-12-11): the same counts over only the rows written since the daemon's newest boot, so a
# fix's effect reads off the beat within hours of the restart that deploys it, not once 100 new proposals
# have pushed every older one out of the window. Compaction keeps only the newest 200 account rows live
# (MAX_RETAINED_LINES_PER_STEP), so the since-boot sums also read each rotation whose stamp (its newest
# row, compactedArchiveName) is not before the boot; those rows count toward the since-boot keys only.
# Compaction drops the oldest first, so a live file whose oldest account row predates the boot needs none.
draft_boot_archived_accounts() {
  [ -n "${DAEMON_BOOT_TS:-}" ] || return 0
  local _f _n _oldest
  _oldest="$(grep -aF '"step":"inbox.draft_account"' "$LEDGER" 2>/dev/null | head -n 1 | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
  { [ -z "$_oldest" ] || [ "$_oldest" \< "$DAEMON_BOOT_TS" ]; } && return 0
  for _f in "${RMD_ROOT}/state/"ledger.*.ndjson "${RMD_ROOT}/state/"ledger.*.ndjson.gz; do
    [ -e "$_f" ] || continue
    _n="${_f##*/}"
    case "$_n" in
      ledger.[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]-[0-9][0-9]-[0-9][0-9]-[0-9][0-9][0-9]Z.ndjson*)
        [ "${_n:7:10}T${_n:18:2}:${_n:21:2}:${_n:24:2}" \< "${DAEMON_BOOT_TS:0:19}" ] && continue ;;
    esac
    case "$_f" in *.gz) gzip -dc "$_f" 2>/dev/null ;; *) cat "$_f" 2>/dev/null ;; esac |
      grep -aF '"step":"inbox.draft_account"' | sed 's/^/A /'
  done
}
DRAFT_QUALITY="$({ draft_boot_archived_accounts; grep -aF '"step":"inbox.draft_account"' "$LEDGER" 2>/dev/null | tail -n 1000; } | LC_ALL=C awk -v boot="${DAEMON_BOOT_TS:-}" '
  function num(row, key,   m) {
    if (!match(row, "\"" key "\":-?[0-9.eE+-]+")) return 0
    m = substr(row, RSTART, RLENGTH); sub(/^[^:]*:/, "", m); return m + 0
  }
  function str(row, key,   m,i,start,c,escaped) {
    if (!match(row, "\"" key "\":\"")) return ""
    start = RSTART + RLENGTH; escaped = 0
    for (i = start; i <= length(row); i++) {
      c = substr(row, i, 1)
      if (escaped) escaped = 0
      else if (c == "\\") escaped = 1
      else if (c == "\"") return substr(row, start, i - start)
    }
    return ""
  }
  # Adds a flat {"model":number} map of one row into an array keyed by model.
  function fold(row, key, into,   body, k, i, parts, name, v) {
    if (!match(row, "\"" key "\":\\{[^}]*\\}")) return
    body = substr(row, RSTART + length(key) + 4, RLENGTH - length(key) - 5); k = split(body, parts, ",")
    for (i = 1; i <= k; i++) if (match(parts[i], /^"[A-Za-z0-9._\/:-]+":-?[0-9.eE+-]+$/)) {
      name = parts[i]; sub(/^"/, "", name); sub(/".*/, "", name)
      v = parts[i]; sub(/.*":/, "", v); into[name] += v + 0
    }
  }
  { if (substr($0, 1, 2) == "A ") { archived[NR] = 1; rows[NR] = substr($0, 3) } else rows[NR] = $0 }
  END {
    for (r = NR; r >= 1; r--) {
      row = rows[r]
      if (!match(row, /"ts":"[^"]*"/)) continue
      ts = substr(row, RSTART + 6, RLENGTH - 7)
      key = str(row, "proposal_id"); input = str(row, "draft_input_key")
      if (boot != "" && ts >= boot && !(row in bootrow)) {
        bootrow[row] = 1
        if (!(key in bootseen)) { bootseen[key] = 1; bootn++ }
        bootrelints += num(row, "relints")
        if (row ~ /"tokens":/) { bootpriced += num(row, "attempts"); bootcost += num(row, "cost_usd"); boottokens += num(row, "tokens") }
      }
      if (r in archived) continue
      if (!(key in seen)) {
        if (n == 100) continue
        seen[key] = 1; newest[key] = input; n++
        if (row ~ /"outcome":"clean"/) clean++
      }
      since = ts
      attempts += num(row, "attempts"); relints += num(row, "relints"); cost += num(row, "cost_usd"); tokens += num(row, "tokens")
      if (row ~ /"tokens":/) { priced += num(row, "attempts"); pricedcost += num(row, "cost_usd") }
      fold(row, "model_attempts", mattempts); fold(row, "model_cost_usd", mcost); fold(row, "model_tokens", mtokens)
      if (row ~ /"contract_misses":\{/) { missrows++; fold(row, "contract_misses", misses) }
      if (input == newest[key]) firstclean[key] = (row ~ /"first_try_clean":true/)
      if (num(row, "autofixed") > 0) fixed[key] = 1
      if (row ~ /"escalated":true/) escalated[key] = 1
      if (match(row, /"relint_checks":\{[^}]*\}/)) {
        body = substr(row, RSTART + 17, RLENGTH - 18); k = split(body, parts, ",")
        for (i = 1; i <= k; i++) if (match(parts[i], /^"[a-z0-9-]+":[0-9]+$/)) {
          name = parts[i]; sub(/^"/, "", name); sub(/".*/, "", name)
          c = parts[i]; sub(/.*:/, "", c); checks[name] += c
        }
      }
    }
    printf "proposals=%d\nsince=%s\n", n, since
    if (boot != "") printf "boot_proposals=%d\n", bootn
    if (bootn > 0) printf "boot_redrafts_per_proposal=%.2f\n", bootrelints / bootn
    if (bootpriced > 0) printf "boot_cost_per_attempt_usd=%.4f\nboot_tokens_per_attempt=%d\n", bootcost / bootpriced, boottokens / bootpriced
    if (n == 0) exit
    for (key in firstclean) first += firstclean[key]
    for (key in fixed) nfixed++
    for (key in escalated) nescalated++
    printf "attempts_per_proposal=%.2f\nredrafts_per_proposal=%.2f\n", attempts / n, relints / n
    printf "first_try_clean_pct=%.1f\nclean_pct=%.1f\nautofix_pct=%.1f\nescalated_pct=%.1f\n", 100 * first / n, 100 * clean / n, 100 * nfixed / n, 100 * nescalated / n
    printf "cost_per_proposal_usd=%.4f\n", cost / n
    # Per attempt, over the rows that carry tokens and per-model spend (2026-12-09 on): why an attempt costs more is
    # either a pricier model mix or more tokens per attempt, and the beat now says which.
    if (priced > 0) {
      printf "cost_per_attempt_usd=%.4f\ntokens_per_attempt=%d\n", pricedcost / priced, tokens / priced
      mix = ""
      for (j = 0; j < 5; j++) {
        best = ""; bestc = 0
        for (name in mattempts) if (mattempts[name] > bestc || (mattempts[name] == bestc && name < best)) { best = name; bestc = mattempts[name] }
        if (best == "") break
        mix = mix (mix == "" ? "" : ",") sprintf("%s:%d:%.4f:%d", best, bestc, mcost[best] / bestc, mtokens[best] / bestc); delete mattempts[best]
      }
      printf "model_mix=%s\n", (mix == "" ? "none" : mix)
    }
    top = ""
    for (j = 0; j < 5; j++) {
      best = ""; bestc = 0
      for (name in checks) if (checks[name] > bestc || (checks[name] == bestc && name < best)) { best = name; bestc = checks[name] }
      if (best == "") break
      top = top (top == "" ? "" : ",") best ":" bestc; delete checks[best]
    }
    printf "top_checks=%s\n", (top == "" ? "none" : top)
    # Per model:shape, the answers that missed the fragment contract (2026-12-13 on), so an escalation spike names
    # its model and its shape without a hand read of the host ledger.
    if (missrows > 0) {
      top = ""
      for (j = 0; j < 5; j++) {
        best = ""; bestc = 0
        for (name in misses) if (misses[name] > bestc || (misses[name] == bestc && name < best)) { best = name; bestc = misses[name] }
        if (best == "") break
        top = top (top == "" ? "" : ",") best ":" bestc; delete misses[best]
      }
      printf "contract_misses=%s\n", (top == "" ? "none" : top)
    }
  }')"
draft_quality_now() { printf '%s\n' "$DRAFT_QUALITY" | awk -F= -v k="$1" '$1==k {print $2; exit}'; }
# The depends_on index the running code drafts with (src/lib/inbox.ts hostInboxDraftIndexMode): the newest
# inbox.draft_shortlist_recall row's mode, when that row was written since the newest boot.
DRAFT_BOOT_INDEX_MODE=""
DRAFT_RECALL_NEWEST="$(grep -aF '"step":"inbox.draft_shortlist_recall"' "$LEDGER" 2>/dev/null | tail -n 1)"
DRAFT_RECALL_NEWEST_TS="$(printf '%s' "$DRAFT_RECALL_NEWEST" | grep -o '"ts":"[^"]*"' | head -n 1 | cut -d'"' -f4)"
if [ -n "$DAEMON_BOOT_TS" ] && [ -n "$DRAFT_RECALL_NEWEST_TS" ] && ! [ "$DRAFT_RECALL_NEWEST_TS" \< "$DAEMON_BOOT_TS" ]; then
  DRAFT_BOOT_INDEX_MODE="$(printf '%s' "$DRAFT_RECALL_NEWEST" | grep -o '"mode":"[a-z]*"' | head -n 1 | cut -d'"' -f4)"
fi
DRAFT_QUALITY_N="$(draft_quality_now proposals)"
if [ "${DRAFT_QUALITY_N:-0}" -ge 100 ]; then
  DRAFT_QUALITY_VERDICT="measured — newest 100 drafted proposals"
else
  DRAFT_QUALITY_VERDICT="collecting — ${DRAFT_QUALITY_N:-0} of 100 drafted proposals"
fi

# ── the payload ───────────────────────────────────────────────────────────────────────────────
# `key=value`, one per line: greppable, phone-readable, and parseable by the watcher with no jq.
PAYLOAD="$(cat <<EOF
beat_ts=${NOW_ISO}
beat_host=$(hostname 2>/dev/null || printf 'unknown')
daemon_verdict=${DAEMON_VERDICT}
drain_verdict=${DRAIN_VERDICT}
daemon_last_ts=${DAEMON_LAST_TS:-none}
daemon_last_step=${DAEMON_LAST_STEP:-none}
daemon_last_age_s=${DAEMON_AGE_S:-unknown}
daemon_boot_ts=${DAEMON_BOOT_TS:-none}
daemon_boot_age_s=${BOOT_AGE_S:-unknown}
daemon_boot_head_sha=${DAEMON_BOOT_SHA:-none}
daemon_host_pid=${DAEMON_HOST_PID:-null}
stale_pin_verdict=${STALE_PIN_VERDICT}
stale_pin_sha=${STALE_PIN_SHA:-none}
stale_pin_new_sha=${STALE_PIN_NEW_SHA:-none}
stale_pin_ts=${STALE_PIN_TS:-none}
tree_dirty=${TREE_DIRTY}
dispatch_verdict=${DISPATCH_VERDICT}
dispatch_last_ts=${DISPATCH_LAST_TS:-none}
dispatch_last_age_s=${DISPATCH_AGE_S:-unknown}
dispatch_block_reason=${DISPATCH_BLOCK_REASON}
dispatch_last_block=${DISPATCH_LAST_BLOCK:-none}
dispatch_last_block_ts=${DISPATCH_LAST_BLOCK_TS:-none}
dispatch_stall_bound_s=${DISPATCH_STALLED_AFTER_S}
dispatch_stall_bound_source=${DISPATCH_STALL_BOUND_SOURCE}
supervisor_verdict=${SUPERVISOR_VERDICT}
supervisor_last_ts=${SUPERVISOR_LAST_TS:-none}
supervisor_last_step=${SUPERVISOR_LAST_STEP:-none}
supervisor_source=${SUPERVISOR_SOURCE}
rmd_verdict=${RMD_VERDICT}
tsx_present=${TSX_PRESENT}
node_modules_entries=${NODE_MODULES_ENTRIES}
install_dir=${INSTALL_DIR}
host_install_dir=${INSTALL_DIR}
host_install_tsx=${TSX_PRESENT}${RMD_INSTANCE_LINES}
install_head_sha=${INSTALL_SHA}
runtime_contract_verdict=${RUNTIME_HEALTH_VERDICT}
gc_repaired=${GC_REPAIRED//$'\n'/ }
gc_verdict=${GC_VERDICT}
gc_disabled_reason=${GC_DISABLED_REASON}${GC_LINES}
unresolvable_refs=${UNRESOLVABLE_REFS}
unresolvable_ref_first=${UNRESOLVABLE_REF_FIRST}
config_root=${RMD_ROOT}
config_root_source=${ROOT_SOURCE}
ledger_state=${LEDGER_STATE}
ledger_bytes=${LEDGER_BYTES}
disk_free_kb=${DISK_FREE_KB}
state_fs_device=${STATE_FS_DEVICE}
state_fs_free_kb=${DISK_FREE_KB}${STATE_FS_RESERVE_LINE}
root_fs_device=${ROOT_FS_DEVICE}
root_fs_free_kb=${ROOT_FS_FREE_KB}
root_fs_reserve_kb=${ROOT_FS_RESERVE_KB}
scratch_fs_device=${SCRATCH_FS_DEVICE}
scratch_fs_free_kb=${SCRATCH_FS_FREE_KB}
disk_min_free_kb=${DISK_MIN_FREE_KB}
root_fs_total_kb=${ROOT_FS_TOTAL_KB}
root_fs_inodes_free=${ROOT_FS_INODES_FREE}
swap_used_kb=${SWAP_USED_KB}
swap_total_kb=${SWAP_TOTAL_KB}
janitor_log=${JANITOR_LOG}
janitor_last_ts=${JANITOR_TS}
janitor_last_before=${JANITOR_BEFORE}
janitor_last_after=${JANITOR_AFTER}
janitor_last_freed=${JANITOR_FREED}
janitor_last_removed=${JANITOR_REMOVED}
janitor_last_freed_bytes=${JANITOR_BYTES}
${JANITOR_FLEET_LINES}
${JANITOR_PHASE_LINES}
prev_beat_ts=${PREV_BEAT_TS:-none}
since_prev_beat_s=${SINCE_PREV_S:-unknown}
restart_source=${RESTART_SOURCE}
restart_verdict=${RESTART_VERDICT}
image_build_sha_source=${IMAGE_BUILD_SHA_SOURCE}
acr_login_result=${ACR_LOGIN_RESULT}
acr_login_ts=${ACR_LOGIN_TS}
acr_login_reason=${ACR_LOGIN_REASON}
acr_login_registry=${ACR_LOGIN_REGISTRY}
backup_verdict=${BACKUP_VERDICT}
backup_ts=${BACKUP_TS}
backup_offhost=${BACKUP_OFFHOST}
disk_relief_verdict=${RELIEF_VERDICT}
EOF
)"

PAYLOAD="${PAYLOAD}
escalation_spool_verdict=${SPOOL_VERDICT}
escalation_spool_pending=${SPOOL_PENDING}
escalation_spool_drain_ts=${SPOOL_DRAIN_TS:-none}${SPOOL_LINES}"

PAYLOAD="${PAYLOAD}
draft_last_batch_ts=${DRAFT_LAST_TS:-none}
draft_last_outcome_ts=${DRAFT_OUTCOME_TS:-none}
draft_last_outcome=${DRAFT_OUTCOME:-none}
draft_stall_verdict=${DRAFT_STALL_VERDICT}
draft_recall_verdict=${DRAFT_RECALL_VERDICT}
draft_recall_since=${DRAFT_RECALL_SINCE_TS:-none}
draft_recall_rows=${DRAFT_RECALL_ROWS:-0}
draft_recall_measurable=${DRAFT_RECALL_MEASURABLE:-0}
draft_recall_cited=${DRAFT_RECALL_CITED:-0}
draft_recall_in_shortlist=${DRAFT_RECALL_IN:-0}
draft_recall_pct=${DRAFT_RECALL_PCT}
draft_quality_verdict=${DRAFT_QUALITY_VERDICT}
draft_quality_proposals=${DRAFT_QUALITY_N:-0}
draft_quality_since=$(draft_quality_now since | grep . || echo none)"
# Since the newest boot: absent, never zero, until the boot is known or a row since it carries the count.
for key in boot_proposals boot_redrafts_per_proposal boot_cost_per_attempt_usd boot_tokens_per_attempt; do
  value="$(draft_quality_now "$key")"
  if [ -n "$value" ]; then
    PAYLOAD="${PAYLOAD}
draft_quality_${key}=${value}"
  fi
done
if [ -n "$DRAFT_BOOT_INDEX_MODE" ]; then
  PAYLOAD="${PAYLOAD}
draft_quality_boot_index_mode=${DRAFT_BOOT_INDEX_MODE}"
fi
if [ "${DRAFT_QUALITY_N:-0}" -gt 0 ]; then
  for key in attempts_per_proposal redrafts_per_proposal first_try_clean_pct clean_pct autofix_pct escalated_pct cost_per_proposal_usd top_checks; do
    PAYLOAD="${PAYLOAD}
draft_quality_${key}=$(draft_quality_now "$key")"
  done
  # Absent, never zero, until a row in the window carries per-model spend (contract_misses: until one carries the count).
  for key in cost_per_attempt_usd tokens_per_attempt model_mix contract_misses; do
    value="$(draft_quality_now "$key")"
    if [ -n "$value" ]; then
      PAYLOAD="${PAYLOAD}
draft_quality_${key}=${value}"
    fi
  done
fi
# Absent, never zero, as supervisor_last_age_s below: no inbox.draft_batch row means no age.
if [ -n "$DRAFT_LAST_AGE_S" ]; then
  PAYLOAD="${PAYLOAD}
draft_last_batch_age_s=${DRAFT_LAST_AGE_S}"
fi

PAYLOAD="${PAYLOAD}
crash_loop_verdict=${CRASH_LOOP_VERDICT}
session_reaper_verdict=${REAPER_VERDICT}
beat_script_path=${SOURCE}
beat_script_blob=${BEAT_SCRIPT_BLOB:-unknown}
install_root=${CODE_INSTALL_ROOT}
install_root_head_sha=${CODE_ROOT_SHA:-unknown}
install_script_blob=${CODE_ROOT_BLOB:-unknown}
beat_code_verdict=${CODE_VERDICT}"

# Always publish supervisor_source. Append supervisor_last_age_s only after parsing a deploy row,
# so readers have no sentinel to coerce to a number.
if [ -n "$SUPERVISOR_AGE_S" ]; then
  PAYLOAD="${PAYLOAD}
supervisor_last_age_s=${SUPERVISOR_AGE_S}"
fi

# Always publish restart_source. Append numeric restart fields only after valid readings.
if [ -n "$RESTART_COUNT" ]; then
  PAYLOAD="${PAYLOAD}
restart_container=${RESTART_CONTAINER}
restart_count=${RESTART_COUNT}
restart_max=${RESTART_MAX}
restart_policy=${RESTART_POLICY}"
fi
# The state readings come only from a complete parse, so their absence means nothing was read.
if [ -n "$CONTAINER_STATE" ]; then
  PAYLOAD="${PAYLOAD}
container_state=${CONTAINER_STATE}
container_exit_code=${CONTAINER_EXIT_CODE}"
fi

# Always publish image_build_sha_source. Append image_build_sha only after validating it.
if [ -n "$IMAGE_BUILD_SHA" ]; then
  PAYLOAD="${PAYLOAD}
image_build_sha=${IMAGE_BUILD_SHA}"
fi

# Device pressure is APPENDED: absent device keys mean nothing was measured, never an idle disk.
PAYLOAD="${PAYLOAD}
${IO_LINES}"

# Memory is APPENDED the same way: absent mem_ keys mean nothing was measured, never an idle cgroup.
PAYLOAD="${PAYLOAD}
${MEM_LINES}
${FLEET_MEM_LINES}"
PAYLOAD="${PAYLOAD}
${FLEET_CPU_LINES}"

# The subject line IS the phone-readable answer — it is what shows on the branch listing without
# opening anything. Both verdicts ride in it, because the two failures it separates (a dead
# daemon on a healthy host, a broken install on a healthy host) call for different responses.
SUBJECT="heartbeat ${NOW_ISO}: daemon ${DAEMON_VERDICT%% *} | build ${DISPATCH_VERDICT%% *} | rmd ${RMD_VERDICT%%:*}"
# A spent restart budget is named too, so the branch listing is not green on it (W1-T13178).
case "$RESTART_VERDICT" in
  AT_LIMIT | STOPPED_RETRY_EXHAUSTED) SUBJECT="${SUBJECT} | restart ${RESTART_VERDICT}" ;;
esac

# ── publish ───────────────────────────────────────────────────────────────────────────────────
# An explicit identity so an unattended run never dies on an unset user.name/user.email; these are
# process-scoped exports and change nothing in any config file.
publish_beat() (
  PAYLOAD="$1"
  export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-remudero-heartbeat}"
  export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-heartbeat@remudero.invalid}"
  export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
  export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

  fail() {
    printf 'fleet-heartbeat: BEAT NOT PUBLISHED — %s\n' "$1" >&2
    exit 1
  }

  # An object store private to THIS beat (W1-T10756): the blob, tree and commit never enter the
  # checkout the script runs from. The commit is parentless, so nothing from that checkout's objects
  # is needed, and the push below reads the same private store. The removal is guarded to exactly the
  # directory this beat created.
  OBJ_PARENT="${RMD_ROOT}/state"
  mkdir -p "$OBJ_PARENT" 2>/dev/null || true
  BEAT_OBJECTS="$(mktemp -d "${OBJ_PARENT}/.beat-objects.XXXXXX" 2>/dev/null)" \
    || fail "could not create a private object store under ${OBJ_PARENT}"
  beat_objects_cleanup() {
    case "$BEAT_OBJECTS" in
      "${OBJ_PARENT}/.beat-objects."?*) [ -L "$BEAT_OBJECTS" ] || rm -rf -- "$BEAT_OBJECTS" ;;
    esac
  }
  trap beat_objects_cleanup EXIT
  export GIT_OBJECT_DIRECTORY="$BEAT_OBJECTS"

  blob="$(printf '%s\n' "$PAYLOAD" | git -C "$INSTALL_DIR" hash-object -w --stdin 2>/dev/null)" \
    || fail "could not write the payload blob"
  [ -n "$blob" ] || fail "hash-object produced no object id"

  tree="$(printf '100644 blob %s\t%s\n' "$blob" "$PAYLOAD_FILE" | git -C "$INSTALL_DIR" mktree 2>/dev/null)" \
    || fail "could not build the payload tree"
  [ -n "$tree" ] || fail "mktree produced no tree id"

  # No `-p`: a parentless root commit, so the force-push below replaces rather than extends.
  commit="$(git -C "$INSTALL_DIR" commit-tree "$tree" -m "$SUBJECT" 2>/dev/null)" \
    || fail "could not build the beat commit"
  [ -n "$commit" ] || fail "commit-tree produced no commit id"

  # The converged install may lack a credential helper (W1-T10756). If GH_TOKEN is set,
  # append a helper for this push via GIT_CONFIG_COUNT/KEY_n/VALUE_n. This preserves argv
  # subcommand position and gives existing helpers precedence. The helper reads its own
  # environment, keeping the token out of argv, payload and crontab.
  if [ -n "${GH_TOKEN:-}" ]; then
    cfg_n="${GIT_CONFIG_COUNT:-0}"
    case "$cfg_n" in ''|*[!0-9]*) cfg_n=0 ;; esac
    export "GIT_CONFIG_KEY_${cfg_n}=credential.helper"
    export "GIT_CONFIG_VALUE_${cfg_n}=!f() { echo username=x-access-token; echo \"password=\$GH_TOKEN\"; }; f"
    export GIT_CONFIG_COUNT=$((cfg_n + 1))
  fi
  # W1-T13327: push to the remote's URL. A push through a remote NAME moves its tracking ref to the
  # beat commit, which only the private store holds. A tracking ref already left that way is cleared.
  push_to="$(git -C "$INSTALL_DIR" remote get-url --push "$REMOTE" 2>/dev/null)" || push_to=""
  push_to="${push_to%%$'\n'*}"
  track_ref="refs/remotes/${REMOTE}/${BRANCH}"
  # $1 is a tip the ref had before the push and the clone holds, or empty. A ref naming an object the
  # clone lacks goes back to that tip, or is cleared when there is none.
  heal_track_ref() {
    (
      unset GIT_OBJECT_DIRECTORY
      tip="$(git -C "$INSTALL_DIR" rev-parse --verify -q "$track_ref" 2>/dev/null)" || exit 0
      [ -n "$tip" ] || exit 0
      git -C "$INSTALL_DIR" cat-file -e "$tip" 2>/dev/null && exit 0
      if [ -n "${1:-}" ]; then
        git -C "$INSTALL_DIR" update-ref "$track_ref" "$1" "$tip" >/dev/null 2>&1
      else
        git -C "$INSTALL_DIR" update-ref -d "$track_ref" "$tip" >/dev/null 2>&1
      fi
    ) || printf 'fleet-heartbeat: could not repair %s, which names an object this clone lacks\n' "$track_ref" >&2
  }
  held_tip=""
  if [ -n "$push_to" ]; then
    heal_track_ref
    held_tip="$(unset GIT_OBJECT_DIRECTORY; t="$(git -C "$INSTALL_DIR" rev-parse --verify -q "$track_ref" 2>/dev/null)" \
      && git -C "$INSTALL_DIR" cat-file -e "$t" 2>/dev/null && printf '%s' "$t")" || held_tip=""
  else
    push_to="$REMOTE"
  fi
  git -C "$INSTALL_DIR" push --force "$push_to" "${commit}:refs/heads/${BRANCH}" >/dev/null 2>&1 \
    || fail "push to ${REMOTE}/${BRANCH} failed"
  # Some git versions also move the tracking ref of a remote whose URL they are given; put it back.
  heal_track_ref "$held_tip"

  printf 'fleet-heartbeat: published %s to %s/%s — %s\n' "${commit:0:7}" "$REMOTE" "$BRANCH" "$SUBJECT"
)

# Liveness reaches the remote before any consumer walk; dry runs still print one complete payload.
if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
  EARLY_PAYLOAD="$PAYLOAD"
  LAST_CONSUMER_SIZES="$(last_consumer_sizes)" || LAST_CONSUMER_SIZES=""
  [ -z "$LAST_CONSUMER_SIZES" ] || EARLY_PAYLOAD="${EARLY_PAYLOAD}
${LAST_CONSUMER_SIZES}"
  [ "$CONSUMER_PROBE" != walked ] || EARLY_PAYLOAD="${EARLY_PAYLOAD}
consumer_walk_state=pending"
  publish_beat "$EARLY_PAYLOAD" || exit 1
  # Only after a CONFIRMED push, so `since_prev_beat_s` measures published beats rather than
  # attempts. Best-effort: a state file that cannot be written must not fail a beat that landed.
  mkdir -p "$(dirname "$STATE_FILE")" 2>/dev/null && printf '%s\n' "$NOW_ISO" > "$STATE_FILE" 2>/dev/null
fi

if [ "$CONSUMER_PROBE" = "walked" ]; then
  CONSUMER_NOW_S="$(date +%s)"
  CONSUMER_WALK_DEADLINE=$((CONSUMER_NOW_S + CONSUMER_WALK_BUDGET_S))
  CONSUMER_RUNTIME="${RMD_HEARTBEAT_DOCKER:-docker}"
  CONSUMER_MOUNTS="$("$CONSUMER_RUNTIME" inspect "${RMD_HEARTBEAT_CONTAINER:-remudero-daemon}" \
    --format '{{range .Mounts}}{{printf "%s\t%s\n" .Source .Destination}}{{end}}' 2>/dev/null)" || CONSUMER_MOUNTS=""
  LIVE_TMP="$(live_consumer_path "${RMD_ROOT}/tmp" /home/node/Remudero/tmp)"
  if [ "$(uname -s 2>/dev/null)" = "Linux" ]; then
    DATA_DISK="${RMD_HEARTBEAT_DATA_DISK:-/mnt/rmd}"
    consumer_kb compiled_builds "$DATA_DISK"/*/child-entries
    consumer_kb codex_home "$DATA_DISK"/agent-codex*
    consumer_kb state_backups "$DATA_DISK"/*/state-backups
    consumer_kb review_trees "$DATA_DISK"/*/state/engines/worktrees
    consumer_kb state_cache "$DATA_DISK"/*/state/cache
  fi
  consumer_kb worktrees "$(live_consumer_path "${RMD_ROOT}/worktrees" /home/node/Remudero/worktrees)"
  consumer_kb state "${RMD_ROOT}/state"
  if [ "$(uname -s 2>/dev/null)" = "Linux" ]; then
    DOCKER_ROOT="$("$CONSUMER_RUNTIME" info --format '{{.DockerRootDir}}' 2>/dev/null)" || DOCKER_ROOT=""
    case "$DOCKER_ROOT" in /*) : ;; *)
      DOCKER_ROOT="$(grep -o '"data-root"[[:space:]]*:[[:space:]]*"[^"]*"' \
        "${RMD_DOCKER_DAEMON_JSON:-/etc/docker/daemon.json}" 2>/dev/null | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/')" ;;
    esac
    case "$DOCKER_ROOT" in /*) : ;; *) DOCKER_ROOT=/var/lib/docker ;; esac
    consumer_kb docker "$DOCKER_ROOT"
    consumer_kb containerd /var/lib/containerd
    consumer_kb rmd_tmp /mnt/rmd/tmp
    consumer_kb rmd /mnt/rmd
  fi
  CONSUMER_TMP="${TMPDIR:-/tmp}"
  LIVE_SYSTEM_TMP="$(live_consumer_path "$CONSUMER_TMP" /tmp)"
  consumer_kb scratch "$CONSUMER_TMP"/claude* "$LIVE_SYSTEM_TMP"/claude* "$LIVE_TMP"
  consumer_kb coverage "$CONSUMER_TMP"/rmd-c-* "$LIVE_SYSTEM_TMP"/rmd-c-* /mnt/rmd/tmp/rmd-c-* "$LIVE_TMP"/rmd-c-* \
    "$(live_consumer_path "${RMD_ROOT}/.remudero-coverage" /home/node/Remudero/.remudero-coverage)" \
    "$(live_consumer_path "${RMD_ROOT}/repos/.remudero-coverage" /home/node/Remudero/repos/.remudero-coverage)"
  consumer_kb transcripts "${HOME}/.claude/projects" "${HOME}/.codex"
  consumer_kb npm_cache "${HOME}/.npm"
  TSX_CACHE_PATHS=()
  TMP_LEFTOVER_PATHS=()
  # The host's own /tmp, beside $TMPDIR. RMD_HEARTBEAT_SYSTEM_TMP is the fixtures' seam: without it a
  # fixture walks the real /tmp, and a busy CI runner's thousands of rmd-* dirs slow every beat.
  for temp_root in "$CONSUMER_TMP" "${RMD_HEARTBEAT_SYSTEM_TMP:-/tmp}" /mnt/scratch/tmp; do
    for temp_path in "$temp_root"/tsx-[0-9]* "$temp_root"/tsx-cache-[0-9]*; do
      [ -d "$temp_path" ] && TSX_CACHE_PATHS+=("$temp_path")
    done
    for temp_path in "$temp_root"/rmd-* "$temp_root"/remudero-*; do
      case "${temp_path##*/}" in rmd-c-*) continue ;; esac
      [ -e "$temp_path" ] && TMP_LEFTOVER_PATHS+=("$temp_path")
    done
  done
  consumer_kb tsx_cache ${TSX_CACHE_PATHS[@]+"${TSX_CACHE_PATHS[@]}"}
  consumer_kb_by_root tmp_leftovers ${TMP_LEFTOVER_PATHS[@]+"${TMP_LEFTOVER_PATHS[@]}"}
  consumer_kb hand_worktrees "${HOME}/rmd-work"
  # Last, so a walk that runs out of time still has every size above.
  if [ -n "${DATA_DISK:-}" ]; then consumer_kb_unlisted "$DATA_DISK"; fi
  # A walk in parts is as old as its first part.
  CONSUMER_MEASURED_TS="$NOW_ISO"
  if [ -n "$CONSUMER_RESUME" ]; then
    CONSUMER_MEASURED_TS="$(last_consumer_sizes | sed -n 's/^consumer_measured_ts=//p')"
  else
    WALK_USED_KB="$CONSUMER_USED_KB"; WALK_EPOCH="$CONSUMER_NOW_S"
  fi
  CONSUMER_LINES="${CONSUMER_LINES}
consumer_measured_ts=${CONSUMER_MEASURED_TS}"
  if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ]; then
    mkdir -p "$(dirname "$CONSUMER_SIZES_FILE")" 2>/dev/null && printf '%s\n' "$CONSUMER_LINES" > "$CONSUMER_SIZES_FILE" 2>/dev/null
  fi
  [ -z "$CONSUMER_WALK_CUT" ] || CONSUMER_PROBE="budget_exhausted"
elif [ -n "$CONSUMER_PROBE" ]; then
  CONSUMER_LINES="$(last_consumer_sizes)" || CONSUMER_LINES=""
  [ -z "$CONSUMER_LINES" ] || CONSUMER_LINES="
${CONSUMER_LINES}"
fi
if [ -n "$CONSUMER_PROBE" ]; then
  CONSUMER_LINES="${CONSUMER_LINES}
consumer_walk_state=${CONSUMER_PROBE}
consumer_walk_signature=${CONSUMER_USED_KB:-unknown}"
  [ -z "$CONSUMER_WALK_CUT" ] || CONSUMER_LINES="${CONSUMER_LINES}
consumer_walk_budget_exhausted=${CONSUMER_WALK_CUT}"
  if [ "${RMD_HEARTBEAT_DRY_RUN:-}" != "1" ] || [ "${RMD_CONSUMER_STATE_WRITE:-}" = "1" ]; then
    mkdir -p "$(dirname "$CONSUMER_STATE_FILE")" 2>/dev/null && printf 'walk_used_kb=%s\nwalk_epoch=%s\nprev_used_kb=%s\nnoise_kb=%s\nresume=%s\n' \
      "${WALK_USED_KB:-}" "${WALK_EPOCH:-}" "${CONSUMER_USED_KB:-}" "${NOISE_KB:-0}" "$CONSUMER_RETRY" > "$CONSUMER_STATE_FILE" 2>/dev/null
  fi
fi
if [ -n "$CONSUMER_LINES" ]; then
  PAYLOAD="${PAYLOAD}${CONSUMER_LINES}"
fi
if [ "${RMD_HEARTBEAT_DRY_RUN:-}" = "1" ]; then
  printf '%s\n' "$SUBJECT" "$PAYLOAD"
elif [ -n "$CONSUMER_LINES" ]; then
  publish_beat "$PAYLOAD" || printf 'fleet-heartbeat: consumer supplement failed; liveness was published.\n' >&2
fi
exit 0
