# shellcheck shell=bash
# rmd-entrypoint, second stage: the loop that starts the daemon, records its exit and restarts it.
#
# W1-T12240: deploy/entrypoint.sh sources this file after its first checkout sync, so every
# function and variable of the first part is in scope here. It reads this copy from the checkout,
# or the image copy at /usr/local/lib/rmd/ when the checkout copy cannot run. A change here is live
# after the next freshness restart, with no image and no recycle.
# Why: docs/forensics/entrypoint.md#the-second-stage.

if [ "$supervise_daemon" -eq 1 ]; then
  log "daemon restart throttle: up to ${RESTART_THROTTLE_S}s, based on recent lifetimes"
else
  log "restart throttle: a NON-ZERO exit will sleep ${RESTART_THROTTLE_S}s before exiting, so docker restarts at that rate"
fi

# Duplicated from `DAEMON_EXIT_STALE` (src/lib/daemon.ts) — this script runs before any node
# process exists, so it cannot import the constant. test/entrypoint-boot.test.ts greps both this
# and the two below out of the file and asserts they equal the exported constants, so a drift is a
# red test, never a silent mis-route.
DAEMON_EXIT_STALE=75

# Duplicated from `DAEMON_EXIT_BLOCKED`, same reason and same falsifier as above.
DAEMON_EXIT_BLOCKED=76
# Duplicated from `DAEMON_EXIT_ENVIRONMENTAL`, same reason and same falsifier as above.
DAEMON_EXIT_ENVIRONMENTAL=77
DAEMON_EXIT_IDLE_STARVED=78
# 100, not the original 20: MEASURED 2026-08-18 merge rates (median 63/day) spend a budget of 20
# inside a single day, after which a routine freshness exit falls through and spends the crash
# budget instead — the exact conflation this whole block exists to undo. Worst case is
# FRESHNESS_RESTART_MAX x FRESHNESS_RESTART_PAUSE_S (500s), and every restart re-runs `sync_tree`'s
# real fetch, a cost accepted deliberately for the headroom.
# Why: docs/forensics/entrypoint.md#why-freshness_restart_max-is-100-measured-2026-08-18.
FRESHNESS_RESTART_MAX="${RMD_FRESHNESS_RESTART_MAX:-100}"
case "$FRESHNESS_RESTART_MAX" in
  '' | *[!0-9]*)
    log "RMD_FRESHNESS_RESTART_MAX is not a whole number — ignoring it and using 100"
    FRESHNESS_RESTART_MAX=100
    ;;
esac

# The freshness retry gets its own short pause, separate from the crash throttle above: a
# freshness restart is not the boot-failing-the-same-way shape that throttle exists to slow (see
# docs/forensics/entrypoint.md#the-restart-rate-limit--why-the-container-needs-one-at-all), and
# sleeping the full crash throttle here bought nothing but idle time. The bound is replaced, not
# removed — still capped at `FRESHNESS_RESTART_MAX` attempts.
FRESHNESS_RESTART_PAUSE_S="${RMD_FRESHNESS_RESTART_PAUSE_S:-5}"
case "$FRESHNESS_RESTART_PAUSE_S" in
  '' | *[!0-9]*)
    log "RMD_FRESHNESS_RESTART_PAUSE_S is not a whole number of seconds — ignoring it and using 5"
    FRESHNESS_RESTART_PAUSE_S=5
    ;;
esac

# ── W1-T2537: the blocked retry, the other half of the freshness loop ────────────────────────
# Invariant: a `blocked` stop is a COMPLETED drain pass, not a crash — charging it to docker's
# `on-failure:N` anyway left the container down for 46+ minutes after a pass that had actually
# dispatched three tasks (MEASURED 2026-08-30). The loop is self-sustaining: a red board is what
# produces blocked passes, so the crash budget empties fastest exactly when draining is needed most.
# The cap mirrors FRESHNESS_RESTART_MAX; the pause is the daemon's own DEFAULT_POLL_INTERVAL_MS
# (60s) — "check back once a minute while nothing is runnable" is what a blocked board is.
# Why: docs/forensics/entrypoint.md#the-blocked-retry--the-other-half-of-the-freshness-loop-w1-t2537.
BLOCKED_RESTART_MAX="${RMD_BLOCKED_RESTART_MAX:-100}"
case "$BLOCKED_RESTART_MAX" in
  '' | *[!0-9]*)
    log "RMD_BLOCKED_RESTART_MAX is not a whole number — ignoring it and using 100"
    BLOCKED_RESTART_MAX=100
    ;;
esac

ENVIRONMENTAL_RESTART_MAX="${RMD_ENVIRONMENTAL_RESTART_MAX:-100}"
case "$ENVIRONMENTAL_RESTART_MAX" in
  ''|*[!0-9]*)
    log "RMD_ENVIRONMENTAL_RESTART_MAX is not a whole number — ignoring it and using 100"
    ENVIRONMENTAL_RESTART_MAX=100
    ;;
esac
# WHY 300s AND NOT 60s: unlike a blocked pass, waiting is the ENTIRE remedy here. A GitHub primary
# rate limit resets on the hour and a secondary limit has held this account for ~90 minutes, so
# retrying a minute later just spends another refusal. Five minutes is short enough that a brief
# 5xx clears quickly and long enough that a real lockout is waited out rather than hammered.
ENVIRONMENTAL_RESTART_PAUSE_S="${RMD_ENVIRONMENTAL_RESTART_PAUSE_S:-300}"
case "$ENVIRONMENTAL_RESTART_PAUSE_S" in
  ''|*[!0-9]*)
    log "RMD_ENVIRONMENTAL_RESTART_PAUSE_S is not a whole number of seconds — ignoring it and using 300"
    ENVIRONMENTAL_RESTART_PAUSE_S=300
    ;;
esac
BLOCKED_RESTART_PAUSE_S="${RMD_BLOCKED_RESTART_PAUSE_S:-60}"
case "$BLOCKED_RESTART_PAUSE_S" in
  '' | *[!0-9]*)
    log "RMD_BLOCKED_RESTART_PAUSE_S is not a whole number of seconds — ignoring it and using 60"
    BLOCKED_RESTART_PAUSE_S=60
    ;;
esac

# ── Signal forwarding (W1-T1067): restore what `exec` gives for free ────────────────────────
# Invariant: once the throttle is non-zero, this shell runs the daemon as a SEPARATE backgrounded
# process rather than exec'ing it, so a signal tini sends no longer reaches the daemon unless this
# shell forwards it. Without the trap below, this shell's default TERM disposition is to die
# immediately, orphaning the daemon with nothing forwarded until docker's SIGKILL grace period —
# too late for its own handler to release `state/drain.lock` (measured on a live container: node
# had already been SIGKILLed with the lock still held).
# Trap: a handled TERM must exit 0, or `docker stop` never sticks. The daemon re-raises the signal
# against itself once its cleanup is done, so a clean stop still carries wait status 143 — which
# `on-failure` cannot tell from a crash, so an operator's stop silently comes back on its own
# (measured cost: ~24 minutes and ~$45 before anyone noticed). `signal_forwarded` is the fact this
# shell knows and `daemonExitCode` cannot: it is what received TERM/INT and chose to forward it,
# set only after a live child was actually signalled, never inferred from the exit code alone.
# Falsifier: the real exit code is captured inside the trap's own fresh `wait`, not by resuming the
# interrupted one — bash returns a pseudo-status >128 from an interrupted `wait`, which describes
# bash's own interruption, never the child's outcome.
# Why: docs/forensics/entrypoint.md#signal-forwarding--restoring-what-exec-gives-for-free-w1-t1067.
signal_forwarded=""
child_pid=""
child_rc=""
successor_pid=""
# A stop that arrives while no process can take it (between the daemon's exit 79 and the watch on its
# successor) is kept here and forwarded once the successor is known, never dropped.
pending_signal=""
forward_signal() {
  sig="$1"
  # W1-T14546: while the loop watches a handed-off successor, `child_pid` is only the poll's sleep;
  # the daemon that holds the locks is the successor, so the signal goes to it, and the shell
  # waits by pid (it cannot `wait` a process that is not its child) until it has exited.
  if [ -n "$successor_pid" ]; then
    log "received $sig — forwarding to handed-off successor pid $successor_pid so it can release its locks before exiting"
    kill "-$sig" "$successor_pid" 2>/dev/null || true
    while successor_alive "$successor_pid"; do sleep 0.2; done
    if [ -n "$child_pid" ]; then kill "$child_pid" 2>/dev/null || true; fi
    child_rc=0
    signal_forwarded=1
    return 0
  fi
  if [ -n "$child_pid" ]; then
    log "received $sig — forwarding to pid $child_pid so it can release its locks before exiting"
    kill "-$sig" "$child_pid" 2>/dev/null || true
    child_rc=0
    wait "$child_pid" 2>/dev/null || child_rc=$?
    signal_forwarded=1
    return 0
  fi
  pending_signal="$sig"
}
trap 'forward_signal TERM' TERM
trap 'forward_signal INT' INT

# ── W1-T14546: a handed-off successor, watched by pid ───────────────────────────────────────
# Duplicated from `DAEMON_EXIT_HANDED_OFF` (src/lib/daemon.ts), pinned like the codes above.
# Defined below the signal-forwarding boundary because suites run this section on its own. The
# daemon exits 79 only after a standby it started holds the run; the loop then watches that
# successor by pid (it is not this shell's child) instead of starting a daemon.
DAEMON_EXIT_HANDED_OFF=79
HANDOFF_DIR="$CONFIG_ROOT/state/daemon-handoff"
HANDOFF_WATCH_INTERVAL_S="${RMD_HANDOFF_WATCH_INTERVAL_S:-2}"
case "$HANDOFF_WATCH_INTERVAL_S" in
  '' | *[!0-9]* | 0)
    log "RMD_HANDOFF_WATCH_INTERVAL_S is not a positive whole number of seconds — ignoring it and using 2"
    HANDOFF_WATCH_INTERVAL_S=2
    ;;
esac

# A live pid alone is not enough: a reused pid, or a successor that already exited and is waiting
# to be reaped, must read as gone. Where /proc is readable the command line must still name the
# daemon (a zombie's is empty).
successor_alive() {
  local pid="$1" cmd=""
  kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/cmdline" ]; then
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" || return 1
    case "$cmd" in *daemon*) return 0 ;; *) return 1 ;; esac
  fi
  return 0
}

# Prints the successor's pid and run id from `successor.pid` ("<pid> <runId>"), or fails when the
# file is missing, malformed or names no live daemon.
handed_off_successor() {
  local pid="" run=""
  [ -f "$HANDOFF_DIR/successor.pid" ] || return 1
  IFS=' ' read -r pid run < "$HANDOFF_DIR/successor.pid" || [ -n "$pid" ] || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  successor_alive "$pid" || return 1
  printf '%s %s\n' "$pid" "${run:-}"
}

# W1-T14547: a successor that crashes within this window of its handoff is a bad sha; the daemon is
# started once from its predecessor's code tree (named in record.env) instead of from the synced
# checkout. Deliberate exits (0 and 75-79) are not crashes and never roll back.
HANDOFF_ROLLBACK_WINDOW_S="${RMD_HANDOFF_ROLLBACK_WINDOW_S:-900}"
rolled_back_sha=""
rollback_cwd=""
handoff_record_field() { sed -n "s/^$1=//p" "$HANDOFF_DIR/record.env" 2>/dev/null | head -n 1; }
drain_lock_has_live_holder() {
  local pid
  pid="$(sed -n 's/.*"pid":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$CONFIG_ROOT/state/drain.lock" 2>/dev/null | head -n 1)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}
# Succeeds, printing "<predecessor tree> <predecessor sha> <successor sha> <seconds since the handoff>",
# when the successor `$2` exiting `$1` must roll back: at most once per successor sha.
handoff_rollback_due() {
  local code="$1" run="$2" yielded now age tree
  case "$code" in 0|75|76|77|78|79) return 1 ;; esac
  [ -n "$run" ] && [ "$(handoff_record_field successor_run_id)" = "$run" ] || return 1
  yielded="$(handoff_record_field yielded_at_ms)"
  [[ "$yielded" =~ ^[0-9]+$ ]] || return 1
  now="$(node -p 'Date.now()')" || return 1
  age=$(( (now - yielded) / 1000 ))
  [ "$age" -lt "$HANDOFF_ROLLBACK_WINDOW_S" ] || return 1
  tree="$(handoff_record_field predecessor_tree)"
  [ -n "$tree" ] && [ -d "$tree" ] || return 1
  [ "$(handoff_record_field successor_sha)" != "$rolled_back_sha" ] || return 1
  drain_lock_has_live_holder && return 1
  printf '%s %s %s %s\n' "$tree" "$(handoff_record_field predecessor_sha)" "$(handoff_record_field successor_sha)" "$age"
}

# W1-T14730: the host watchdog and the deploy read the daemon's code as `$TREE`'s HEAD, but a successor runs from its own
# daemon slot, so after a handoff the shared checkout is moved to the sha the live daemon runs: to the successor's
# when it takes the run, back to the predecessor's on a rollback. `$1` is the sha. Best effort: a failure only logs,
# because the daemon itself never runs from this checkout while a slot holds the run.
follow_live_sha() {
  local sha="$1" head out
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 0
  head="$(git -C "$TREE" rev-parse HEAD 2>/dev/null)"
  [ "$head" != "$sha" ] || return 0
  git -C "$TREE" cat-file -e "${sha}^{commit}" 2>/dev/null || git -C "$TREE" fetch -q origin 2>/dev/null || :
  if ! git -C "$TREE" cat-file -e "${sha}^{commit}" 2>/dev/null; then
    log "handoff_tree_unmoved: $TREE stays at ${head:-unknown}: commit $sha is not in it after a fetch"
    return 0
  fi
  clear_redundant_untracked "$sha"
  if out="$(git -C "$TREE" checkout -q --detach "$sha" 2>&1)"; then
    log "handoff_tree_followed: $TREE moved from ${head:-unknown} to $sha, the sha the live daemon runs"
  else
    log "handoff_tree_unmoved: $TREE stays at ${head:-unknown}: git refused to move it to $sha: ${out//$'\n'/ }"
  fi
}

# Waits for the successor to exit, then sets `rc` to the code it wrote to `<pid>.exit`. No file
# (a SIGKILL, an OOM kill, a crash before its exit hook) is a crash: rc 1.
watch_successor() {
  local pid="$1" exit_file="$HANDOFF_DIR/$1.exit" code="" held=""
  successor_pid="$pid"
  if [ -n "$pending_signal" ]; then
    held="$pending_signal"
    pending_signal=""
    forward_signal "$held"
  fi
  while successor_alive "$pid"; do
    sleep "$HANDOFF_WATCH_INTERVAL_S" &
    child_pid=$!
    wait "$child_pid" 2>/dev/null || true
    child_pid=""
    [ -z "$signal_forwarded" ] || break
  done
  successor_pid=""
  if [ -n "$signal_forwarded" ]; then
    rc="${child_rc:-0}"
    return 0
  fi
  if [ -f "$exit_file" ] && { IFS= read -r code < "$exit_file" || [ -n "$code" ]; } && [[ "$code" =~ ^[0-9]{1,3}$ ]]; then
    rc="$code"
    log "handed-off successor pid $pid exited $rc"
  else
    rc=1
    log "handed-off successor pid $pid exited with no exit file at $exit_file — treating it as a crash (exit 1)"
  fi
  rm -f -- "$exit_file"
}

if [ "${1:-}" = "./bin/rmd" ] && [ "${2:-}" = "daemon" ]; then
  export RMD_IDLE_STARVED_SUPERVISED=1
fi

idle_starved_wait() {
  local repo_arg="" arg previous="" owner="" repo="" slug="" checkout="" base_sha="" origin_url="" probe_rc=0 probe_mode="" i marker since
  local pulse_started=0 remaining=0 cohort_rc=0 nap=0 local_rc=0 event_due=0
  for arg in "$@"; do
    if [ "$previous" = "--repo" ]; then repo_arg="$arg"; break; fi
    previous="$arg"
  done
  [ -n "$repo_arg" ] || return 2
  repo="${repo_arg##*/}"
  if [[ "$repo_arg" == */* ]]; then
    slug="$repo_arg"
  else
    origin_url="$(git -C "$TREE" remote get-url origin)" || return 2
    if [[ "$origin_url" =~ github\.com[:/]([A-Za-z0-9_.-]+)/[A-Za-z0-9_.-]+(\.git)?$ ]]; then
      owner="${BASH_REMATCH[1]}"
    else
      return 2
    fi
    slug="$owner/$repo"
  fi
  [[ "$slug" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 2
  checkout="$CONFIG_ROOT/repos/$repo"
  base_sha="$(git -C "$checkout" rev-parse --verify HEAD)" || return 2
  [[ "$base_sha" =~ ^[0-9a-f]{40}$ ]] || return 2
  marker="$CONFIG_ROOT/state/idle-starved.marker"
  [ -f "$marker" ] || return 2
  IFS= read -r since < "$marker" || return 2
  [[ "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.000Z$ ]] || return 2
  log "idle_starved: $slug at $base_sha; watching local requests every 5s, the PR board every 300s and full state every 1800s with no model worker"
  while :; do
    i=0
    while [ "$i" -lt 6 ]; do
      printf '{"ts":"%s","run_id":"IDLE-%s","task_id":"DAEMON","step":"daemon.idle_starved.pulse","lane":"daemon","repo":"%s"}\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "${base_sha:0:12}" "$slug" >> "$CONFIG_ROOT/state/ledger.ndjson" || return 2
      [ ! -e "$CONFIG_ROOT/state/STOP" ] || { log "idle_starved: STOP requested"; return 0; }
      # Keep the private cohort checkpoint moving without a model worker. The maintenance
      # budget is part of this 300s pulse, not added to the PR wake/probe interval. A slow
      # or failed projection is logged and abandoned; it never changes the supervisor's flow.
      pulse_started="$(date +%s)"
      cohort_rc=0
      timeout -k 5s 120s node --import tsx "$TREE/src/lib/benchmark-cohort.ts" "$CONFIG_ROOT/state" &
      child_pid=$!
      wait "$child_pid" || cohort_rc=$?
      child_pid=""
      if [ -n "$signal_forwarded" ]; then return 0; fi
      [ "$cohort_rc" -eq 0 ] || log "idle_starved: benchmark cohort pass unavailable (exit $cohort_rc)"
      [ ! -e "$CONFIG_ROOT/state/STOP" ] || { log "idle_starved: STOP requested"; return 0; }
      remaining=$((300 - ($(date +%s) - pulse_started)))
      [ "$remaining" -gt 0 ] || remaining=1
      # Between pulses, look at this instance's own files every few seconds: a Console request or a GitHub event ends the wait.
      # Whole seconds of sleep, not the clock, bound the wait, so a held clock cannot stretch a pulse.
      event_due=0
      probe_rc=0
      while [ "$remaining" -gt 0 ]; do
        nap=5
        [ "$remaining" -ge "$nap" ] || nap="$remaining"
        sleep "$nap" &
        child_pid=$!
        wait "$child_pid" || probe_rc=$?
        child_pid=""
        if [ -n "$signal_forwarded" ]; then return 0; fi
        [ "$probe_rc" -eq 0 ] || return 2
        remaining=$((remaining - nap))
        [ ! -e "$CONFIG_ROOT/state/STOP" ] || { log "idle_starved: STOP requested"; return 0; }
        local_rc=0
        bash "$TREE/deploy/idle-starved-probe.sh" "$slug" "$checkout" "$base_sha" "$CONFIG_ROOT/state" "$since" "$marker" "$TREE" local || local_rc=$?
        if [ "$local_rc" -eq 10 ]; then
          log "idle_starved: wake ($slug local request); resuming full daemon"
          return 1
        fi
        if [ "$local_rc" -eq 20 ]; then event_due=1; break; fi
      done
      i=$((i + 1))
      probe_mode=pr-board
      if [ "$i" -eq 6 ] || [ "$event_due" -eq 1 ]; then probe_mode=full; fi
      probe_rc=0
      bash "$TREE/deploy/idle-starved-probe.sh" "$slug" "$checkout" "$base_sha" "$CONFIG_ROOT/state" "$since" "$marker" "$TREE" "$probe_mode" &
      child_pid=$!
      wait "$child_pid" || probe_rc=$?
      child_pid=""
      if [ -n "$signal_forwarded" ]; then return 0; fi
      if [ "$probe_rc" -ne 0 ]; then
        log "idle_starved: wake ($slug $probe_mode probe exit $probe_rc); resuming full daemon"
        if [ "$probe_rc" -eq 10 ]; then return 1; fi
        return 3
      fi
      if [ "$probe_mode" = full ]; then log "idle_starved: $slug remains empty"; fi
    done
  done
}

# Trap: the exit code must be captured from the SAME command that runs it — `if "$@"; then ...; fi;
# rc=$?` reads $? from the compound, which is 0 whenever the condition merely tested false, so a
# crashing daemon read as a success. Backgrounded, not foreground, so the trap above can react
# while it runs; `child_rc` starts empty every pass and only the trap sets it, so an unsignaled
# exit leaves `rc` exactly what the plain `wait` below produces.
# One `daemon.process.exit` row per daemon process: the loop's own child, or (W1-T14546) a handed-off
# successor, which has no heap-line capture here (`heap_path` empty).
persist_daemon_exit() {
  local run_id="$1" code="$2" heap_path="$3"
  if ! node --input-type=commonjs - "$CONFIG_ROOT/state/ledger.ndjson" "$run_id" "$code" "$heap_path" "$signal_forwarded" <<'DAEMON_EXIT_EVIDENCE'
const fs = require('node:fs');
const [ledger, runId, code, heapPath, forwarded] = process.argv.slice(2);
const heapLine = heapPath ? fs.readFileSync(heapPath, 'utf8').trim() : '';
fs.appendFileSync(ledger, JSON.stringify({
  ts: new Date().toISOString(), run_id: runId, task_id: 'DAEMON', step: 'daemon.process.exit',
  exit_code: Number(code), clean_exit: Boolean(forwarded) || [0, 75, 79].includes(Number(code)),
  heap_limit_line: heapLine || null,
}) + '\n');
DAEMON_EXIT_EVIDENCE
  then log "could not persist daemon exit evidence (exit $code)"; fi
}

throttle_daemon_crash() {
  local decision tier recent_crashes sleep_s reason
  if ! decision="$(node --input-type=commonjs - "$CONFIG_ROOT/state/ledger.ndjson" "$1" "$RESTART_THROTTLE_S" <<'DAEMON_CRASH_THROTTLE'
const fs = require('node:fs');
const { dirname, join } = require('node:path');
const { gunzipSync } = require('node:zlib');
const [ledger, runId, configured] = process.argv.slice(2);
const cap = Number(configured);
const now = Date.now();
// Start at the smallest exact halving of the cap that still buys at least a second.
const topTier = cap > 0 ? Math.floor(Math.log2(cap)) + 1 : 0;

let archivesRead = 0;
function readHistory() {
  const boots = new Map();
  const shortCrashes = new Set();
  // W1-T20358: each boot records how long the run before it lived, and rotation keeps those rows in the live ledger.
  const kept = new Map();
  // This run's own boot and two kept lifetimes tell a long run apart. A short one needs the older boots to count its streak.
  const settled = () => {
    const lifetimes = keptLifetimes(kept);
    return lifetimes.length > 1 && boots.has(runId) && now - boots.get(runId) > medianOf(lifetimes);
  };
  // Read the live tail first and then the newest rotations, within the ledger's 64 MiB archive read budget.
  let remaining = 64 * 1024 * 1024;
  function read(source) {
    const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error('crash history is not a regular file');
      const compressed = source.endsWith('.gz');
      if (compressed && stat.size > remaining) return false;
      const bytes = Buffer.alloc(Math.min(stat.size, remaining));
      const offset = stat.size - bytes.length;
      if (fs.readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) {
        throw new Error('crash history changed during read');
      }
      let data = bytes;
      try {
        if (compressed) data = gunzipSync(bytes, { maxOutputLength: remaining });
      } catch (error) {
        // An archive that unpacks to more than what is left spends the budget; it is not unreadable.
        if (error.code === 'ERR_BUFFER_TOO_LARGE') return false;
        throw error;
      }
      remaining -= data.length;
      const lines = data.toString('utf8').split('\n');
      // A byte tail can start partway through a record.
      for (let index = offset > 0 ? 1 : 0; index < lines.length; index++) {
        const line = lines[index];
        if (!/"step"\s*:\s*"daemon\.(?:boot|crash_throttle|crash\.abnormal_exit|clean_exit\.observed)"/.test(line)) continue;
        const row = JSON.parse(line);
        if (row.task_id !== 'DAEMON' || typeof row.run_id !== 'string') continue;
        const at = Date.parse(row.ts);
        if (!Number.isFinite(at)) throw new Error('invalid daemon timestamp');
        if (at > now) continue;
        if (row.step === 'daemon.boot') boots.set(row.run_id, at);
        if (typeof row.prior_run_id === 'string' && Number.isFinite(row.lifetime_ms)) kept.set(row.prior_run_id, row);
        if (row.step === 'daemon.crash_throttle' && row.reason === 'short_lifetime') shortCrashes.add(row.run_id);
      }
      return remaining > 0 && boots.size <= topTier && !settled();
    } finally {
      fs.closeSync(fd);
    }
  }
  if (read(ledger)) {
    const dir = dirname(ledger);
    const archives = fs.readdirSync(dir)
      .filter((name) => /^ledger\.\d{4}-\d{2}-\d{2}T[^/]*\.ndjson(?:\.gz)?$/.test(name)).sort();
    // Compaction groups rows by UTC day. Include the first cut after the boot day for a rotation spanning midnight.
    const currentBoot = boots.get(runId);
    const bootDay = currentBoot === undefined ? undefined : new Date(currentBoot).toISOString().slice(0, 10);
    const crossing = bootDay === undefined ? -1 : archives.findIndex((name) => name.split('T', 1)[0] > `ledger.${bootDay}`);
    for (let i = crossing < 0 ? archives.length - 1 : crossing; i >= 0; i--) {
      archivesRead++;
      if (!read(join(dir, archives[i]))) break;
    }
  }
  const ordered = [...boots].sort((a, b) => b[1] - a[1]);
  return { boots: ordered.slice(0, topTier + 1), shortCrashes, lifetimes: keptLifetimes(kept) };
}

/** The newest kept lifetimes. An idle park (lifetimeRecordOf's two signs) says nothing about how long a busy run lives. */
function keptLifetimes(kept) {
  return [...kept.values()]
    .filter((row) => row.clean_step !== 'daemon.idle_starved.enter' &&
      !(row.exit_code === 78 && row.stop_detail === 'confirmed empty PR board and no task that can start'))
    .sort((a, b) => Date.parse(b.ended_ts) - Date.parse(a.ended_ts)).slice(0, topTier).map((row) => row.lifetime_ms);
}

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

let tier = topTier, recentCrashes = null, sleep = cap, reason = 'disabled', readError;
if (cap > 0) {
  reason = 'insufficient_history';
  try {
    const { boots, shortCrashes, lifetimes } = readHistory();
    const learned = lifetimes.length > 1;
    if ((learned || boots.length > 1) && boots[0]?.[0] === runId) {
      const median = medianOf(learned ? lifetimes : boots.slice(1).map((boot, i) => boots[i][1] - boot[1]));
      recentCrashes = 0;
      if (now - boots[0][1] > median) {
        tier = 0;
        sleep = 0;
        reason = 'isolated';
      } else {
        recentCrashes = 1;
        for (const [id] of boots.slice(1)) {
          // A prior decision proves the run crashed and was short against the baseline at its exit.
          if (!shortCrashes.has(id)) break;
          recentCrashes++;
        }
        tier = Math.min(recentCrashes, topTier);
        sleep = cap / 2 ** (topTier - tier);
        reason = 'short_lifetime';
      }
    }
  } catch (error) {
    console.error(`rmd-entrypoint: could not read daemon crash history (${error.message})`);
    reason = 'unreadable_history';
    readError = String(error.message).slice(0, 240);
  }
}
const step = 'daemon.crash_throttle';
try {
  fs.appendFileSync(ledger, JSON.stringify({
    ts: new Date(now).toISOString(), run_id: runId, task_id: 'DAEMON', step,
    tier, recent_crashes: recentCrashes, sleep_s: sleep, reason, archives_read: archivesRead, error: readError,
  }) + '\n');
} catch (error) {
  console.error(`rmd-entrypoint: could not persist ${step} (${error.message})`);
}
console.log(`${tier} ${recentCrashes} ${sleep} ${reason}`);
DAEMON_CRASH_THROTTLE
)"; then
    decision="top null $RESTART_THROTTLE_S decision_failed"
  fi
  read -r tier recent_crashes sleep_s reason <<< "$decision"
  local fields="tier=$tier recent_crashes=$recent_crashes sleep_s=$sleep_s reason=$reason"
  if [ "$sleep_s" = 0 ] && [ "$reason" != disabled ]; then
    log "exited $2 — handing off immediately ($fields)"
  else
    log "exited $2 — sleeping ${sleep_s}s before exiting ($fields)"
    sleep "$sleep_s"
  fi
}

freshness_restarts=0
blocked_restarts=0
environmental_restarts=0
# W1-T12240: a re-run after a changed checkout copy keeps the counts of the run before it.
case "${RMD_SUPERVISE_FRESHNESS_RESTARTS:-}" in ''|*[!0-9]*) ;; *) freshness_restarts="$RMD_SUPERVISE_FRESHNESS_RESTARTS" ;; esac
case "${RMD_SUPERVISE_BLOCKED_RESTARTS:-}" in ''|*[!0-9]*) ;; *) blocked_restarts="$RMD_SUPERVISE_BLOCKED_RESTARTS" ;; esac
case "${RMD_SUPERVISE_ENVIRONMENTAL_RESTARTS:-}" in ''|*[!0-9]*) ;; *) environmental_restarts="$RMD_SUPERVISE_ENVIRONMENTAL_RESTARTS" ;; esac
unset RMD_SUPERVISE_FRESHNESS_RESTARTS RMD_SUPERVISE_BLOCKED_RESTARTS RMD_SUPERVISE_ENVIRONMENTAL_RESTARTS
while :; do
  rc=0
  child_rc=""
  signal_forwarded=""
  crash_run_id=""
  # Establish the observation boundary BEFORE Node can decide to sleep. A control or human
  # approval arriving after that decision but before exit 78 must be newer than this marker.
  if [ "${RMD_IDLE_STARVED_SUPERVISED:-}" = "1" ]; then
    mkdir -p "$CONFIG_ROOT/state" || die "cannot prepare idle_starved state directory"
    date -u +%Y-%m-%dT%H:%M:%S.000Z > "$CONFIG_ROOT/state/idle-starved.marker" || die "cannot prepare idle_starved marker"
    rm -f -- "$CONFIG_ROOT/state/idle-starved.wake-at" || die "cannot clear the last idle_starved wake time"
  fi
  SUPERVISE_DAEMON_STARTED=1
  if [ "$supervise_daemon" -eq 1 ]; then
    export REMUDERO_RUN_ID="DAEMON-$(date +%s%3N)-$$"
    crash_run_id="$REMUDERO_RUN_ID"
    mkdir -p "$CONFIG_ROOT/state"
    heap_line_path="$CONFIG_ROOT/state/.daemon-heap-line-$$"
    : > "$heap_line_path"
    stderr_end="RMD-STDERR-END-${REMUDERO_RUN_ID}-$$"
    exec 19> >(node --input-type=commonjs -e '
const fs = require("node:fs");
const { once } = require("node:events");
const [evidence, stop] = process.argv.slice(1);
const marker = Buffer.from(stop);
async function forwardLine(line) {
  const content = line[line.length - 1] === 10 ? line.subarray(0, -1) : line;
  if (content.equals(marker)) return false;
  if (/heap limit/i.test(content.toString("latin1"))) {
    fs.writeFileSync(evidence, Buffer.concat([content.subarray(0, 240), Buffer.from("\n")]));
  }
  if (!process.stdout.write(line)) await once(process.stdout, "drain");
  return true;
}
(async () => {
  let parts = [], size = 0;
  for await (const chunk of process.stdin) {
    let offset = 0, newline;
    while ((newline = chunk.indexOf(10, offset)) !== -1) {
      const piece = chunk.subarray(offset, newline + 1);
      const line = parts.length ? Buffer.concat([...parts, piece], size + piece.length) : piece;
      parts = [];
      size = 0;
      if (!await forwardLine(line)) return;
      offset = newline + 1;
    }
    if (offset < chunk.length) {
      const tail = chunk.subarray(offset);
      parts.push(tail);
      size += tail.length;
    }
  }
  if (size) await forwardLine(Buffer.concat(parts, size));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
    ' "$heap_line_path" "$stderr_end" >&2)
    daemon_stderr_pid=$!
    "$@" 2>&19 &
  else
    "$@" &
  fi
  child_pid=$!
  wait "$child_pid" || rc=$?
  if [ -n "$child_rc" ]; then
    rc=$child_rc
  fi
  child_pid=""

  if [ "$supervise_daemon" -eq 1 ]; then
    # End the observer explicitly: orphaned workers may still hold their inherited stderr open.
    printf '\n%s\n' "$stderr_end" >&19 || log "stderr observer already exited"
    exec 19>&-
    wait "$daemon_stderr_pid" || log "stderr observer failed; exit status is still recorded"
    persist_daemon_exit "$REMUDERO_RUN_ID" "$rc" "$heap_line_path"
    rm -f -- "$heap_line_path"
    unset REMUDERO_RUN_ID
  fi
  # W1-T14547: a rolled-back run started from its predecessor's tree; every later start is from the checkout.
  if [ -n "$rollback_cwd" ]; then
    cd "$TREE" || die "cannot return to $TREE after a rollback run"
    rollback_cwd=""
  fi

  # W1-T14546: exit 79 means a standby this daemon started already holds the run. Watch it by pid
  # instead of starting a daemon (no sync_tree: the successor runs from its own daemon slot), then
  # route the code it exits with through the cases below; a successor may itself hand off again.
  while [ "$rc" -eq "$DAEMON_EXIT_HANDED_OFF" ]; do
    successor=""
    if ! successor="$(handed_off_successor)"; then
      # A stop that reached the exiting daemon ends here: there is no successor to stop and nothing to start.
      [ -z "$signal_forwarded" ] || { rm -f -- "$HANDOFF_DIR/successor.pid"; break; }
      log "handoff_successor_missing: exited $rc (handed off) but $HANDOFF_DIR/successor.pid names no live daemon — cold-starting now"
      rm -f -- "$HANDOFF_DIR/successor.pid"
      sync_tree
      log "checkout: $(git -C "$TREE" rev-parse HEAD) ($REF)"
      resolve_rmd_on_path
      supervise_follow_checkout "$freshness_restarts" "$blocked_restarts" "$environmental_restarts"
      continue 2
    fi
    rm -f -- "$HANDOFF_DIR/successor.pid"
    successor_run="${successor#* }"
    successor="${successor%% *}"
    crash_run_id="$successor_run"
    log "exited $rc (handed off) — watching successor pid $successor${successor_run:+ ($successor_run)} instead of starting a daemon"
    # A stop the exiting daemon already took is owed to the successor, which now holds the run.
    if [ -n "$signal_forwarded" ]; then
      pending_signal="${sig:-TERM}"
      signal_forwarded=""
    fi
    [ -n "$successor_run" ] && [ "$(handoff_record_field successor_run_id)" = "$successor_run" ] &&
      follow_live_sha "$(handoff_record_field successor_sha)"
    # W1-T14752: a standby's stdout and stderr go to its own log file (spawnStandbyDaemon), so once it holds the run
    # that file is copied to this container's stderr until the successor exits; docker logs would otherwise go silent.
    successor_log_pid=""
    if [ -n "$successor_run" ] && [ -f "$CONFIG_ROOT/state/daemon-standby/${successor_run}.log" ]; then
      tail -n +1 -F --pid="$successor" -- "$CONFIG_ROOT/state/daemon-standby/${successor_run}.log" >&2 2>/dev/null &
      successor_log_pid=$!
    fi
    watch_successor "$successor"
    if [ -n "$successor_log_pid" ]; then
      # tail ends itself within a second of the successor's exit, after its last lines; a stop cuts it short.
      successor_alive "$successor" && kill "$successor_log_pid" 2>/dev/null
      wait "$successor_log_pid" 2>/dev/null || :
      successor_log_pid=""
    fi
    if [ "$supervise_daemon" -eq 1 ] && [ -n "$successor_run" ]; then
      persist_daemon_exit "$successor_run" "$rc" ""
    fi
    if [ -z "$signal_forwarded" ] && rollback="$(handoff_rollback_due "$rc" "$successor_run")"; then
      read -r rollback_tree rollback_sha bad_sha rollback_age <<< "$rollback"
      rolled_back_sha="$bad_sha"
      rm -f -- "$HANDOFF_DIR/record.env"
      log "handoff_rolled_back: successor ${bad_sha:-unknown} ($successor_run) exited $rc ${rollback_age}s after the handoff — starting the daemon once from $rollback_tree at ${rollback_sha:-unknown}"
      follow_live_sha "$rollback_sha"
      cd "$rollback_tree" || die "cannot enter rollback tree $rollback_tree"
      rollback_cwd="$rollback_tree"
      continue 2
    fi
  done

  # W1-T2586: A SIGNAL THIS SHELL ITSELF FORWARDED OUTRANKS EVERY OTHER CLASSIFICATION BELOW.
  # `signal_forwarded` is set ONLY inside `forward_signal`, ONLY after TERM/INT was actually sent
  # to a live child — so reaching here with it set means an operator (or a supervisor's `docker
  # stop`) asked this container to shut down, the daemon was told, and it exited AS A RESULT,
  # whatever its raw wait status ($rc, typically 143 — 128+SIGTERM). That is what a graceful
  # operator stop means to every process supervisor: exit 0, and RIGHT NOW, never after the crash
  # throttle below. THE UNSIGNALED PATHS ARE ALL LEFT ALONE: this branch cannot fire without a
  # real forwarded signal, so a genuine crash (no signal, non-zero $rc) still falls through to
  # the non-zero handling further down and is still counted by docker exactly as before.
  if [ -n "$signal_forwarded" ]; then
    log "operator stop handled: $sig was forwarded and the daemon exited $rc as a result — reporting a CLEAN exit (0) so on-failure does not read a deliberate stop as a crash"
    exit 0
  fi

  if [ "$rc" -eq 0 ]; then
    log "exited 0 — not throttled (a STOP is a clean stop; --restart=on-failure leaves the container down)"
    exit 0
  fi

  if [ "$rc" -eq "$DAEMON_EXIT_IDLE_STARVED" ] && [ "${RMD_IDLE_STARVED_SUPERVISED:-}" = "1" ]; then
    idle_rc=0
    idle_starved_wait "$@" || idle_rc=$?
    rm -f -- "$CONFIG_ROOT/state/idle-starved.marker"
    if [ "$idle_rc" -eq 0 ]; then
      log "idle_starved: deliberate stop — exiting cleanly"
      exit 0
    fi
    if [ "$idle_rc" -eq 2 ]; then
      log "idle_starved: supervisor setup/clock failed; disabling quiet mode for this process and resuming normally"
      export RMD_IDLE_STARVED_SUPERVISED=0
    elif [ "$idle_rc" -eq 3 ]; then
      log "idle_starved: remote probe uncertain; daemon will re-evaluate and may return to quiet mode"
    fi
    sync_tree
    log "checkout: $(git -C "$TREE" rev-parse HEAD) ($REF)"
    resolve_rmd_on_path
    supervise_follow_checkout "$freshness_restarts" "$blocked_restarts" "$environmental_restarts"
    continue
  fi

  # A `stale` stop is not a failure — the daemon wants exactly this restart, on code that has
  # since merged — so serving it here means docker never counts it, and the re-sync makes the
  # retry meaningful rather than a re-run of the same tree.
  if [ "$rc" -eq "$DAEMON_EXIT_STALE" ] && [ "$freshness_restarts" -lt "$FRESHNESS_RESTART_MAX" ]; then
    freshness_restarts=$((freshness_restarts + 1))
    log "exited $rc (freshness) — restart ${freshness_restarts}/${FRESHNESS_RESTART_MAX} IN-CONTAINER, so docker's on-failure budget is not spent"
    log "  sleeping ${FRESHNESS_RESTART_PAUSE_S}s (not the ${RESTART_THROTTLE_S}s crash throttle) then re-running the fetch/checkout so the staleness actually clears"
    sleep "$FRESHNESS_RESTART_PAUSE_S"
    sync_tree
    log "checkout: $(git -C "$TREE" rev-parse HEAD) ($REF)"
    resolve_rmd_on_path
    supervise_follow_checkout "$freshness_restarts" "$blocked_restarts" "$environmental_restarts"
    continue
  fi

  # W1-T2537 — the second case that does not spend the budget: a `blocked` stop is a pass that
  # ran to COMPLETION, so re-syncing first gives the next pass a genuinely different board. Past
  # the cap it falls through to the crash throttle, so the bound is replaced, never removed.
  if [ "$rc" -eq "$DAEMON_EXIT_BLOCKED" ] && [ "$blocked_restarts" -lt "$BLOCKED_RESTART_MAX" ]; then
    blocked_restarts=$((blocked_restarts + 1))
    log "exited $rc (blocked) — restart ${blocked_restarts}/${BLOCKED_RESTART_MAX} IN-CONTAINER, so docker's on-failure budget is not spent"
    log "  a blocked pass is a COMPLETED pass, not a crash; sleeping ${BLOCKED_RESTART_PAUSE_S}s then re-running the fetch/checkout so the next pass sees any merges"
    sleep "$BLOCKED_RESTART_PAUSE_S"
    sync_tree
    log "checkout: $(git -C "$TREE" rev-parse HEAD) ($REF)"
    resolve_rmd_on_path
    supervise_follow_checkout "$freshness_restarts" "$blocked_restarts" "$environmental_restarts"
    continue
  fi

  # W1-T2546 — the third case that does not spend the budget: an environmental refusal (a GitHub
  # rate-limit 403, a 5xx, a transport fault) is not a crash, and waiting is the correct response.
  # During a lockout window every pass can die this way, draining the crash budget at the rate the
  # limiter refuses. Past the cap it falls through to the crash throttle, bound replaced not removed.
  # Why: docs/forensics/entrypoint.md#the-environmental-refusal-retry-arm-w1-t2546.
  if [ "$rc" -eq "$DAEMON_EXIT_ENVIRONMENTAL" ] && [ "$environmental_restarts" -lt "$ENVIRONMENTAL_RESTART_MAX" ]; then
    environmental_restarts=$((environmental_restarts + 1))
    log "exited $rc (environmental) — restart ${environmental_restarts}/${ENVIRONMENTAL_RESTART_MAX} IN-CONTAINER, so docker's on-failure budget is not spent"
    log "  an environmental refusal is not a crash; sleeping ${ENVIRONMENTAL_RESTART_PAUSE_S}s to let the limit reset, then re-running the fetch/checkout"
    sleep "$ENVIRONMENTAL_RESTART_PAUSE_S"
    sync_tree
    log "checkout: $(git -C "$TREE" rev-parse HEAD) ($REF)"
    resolve_rmd_on_path
    supervise_follow_checkout "$freshness_restarts" "$blocked_restarts" "$environmental_restarts"
    continue
  fi

  # Everything else exits, and is counted: a crash reaches here on its first attempt, so
  # `--restart=on-failure:N` still bounds a crash loop exactly as before this block existed.
  if [ "$rc" -eq "$DAEMON_EXIT_STALE" ]; then
    log "exited $rc (freshness) — but ${FRESHNESS_RESTART_MAX} in-container restarts are already spent, so this one goes to docker's count"
  fi
  if [ "$rc" -eq "$DAEMON_EXIT_BLOCKED" ]; then
    log "exited $rc (blocked) — but ${BLOCKED_RESTART_MAX} in-container restarts are already spent, so this one goes to docker's count"
  fi
  if [ "$rc" -eq "$DAEMON_EXIT_ENVIRONMENTAL" ]; then
    log "exited $rc (environmental) — but ${ENVIRONMENTAL_RESTART_MAX} in-container restarts are already spent, so this one goes to docker's count"
  fi
  if [ "$supervise_daemon" -eq 1 ]; then
    throttle_daemon_crash "$crash_run_id" "$rc"
  else
    log "exited $rc — sleeping ${RESTART_THROTTLE_S}s before exiting so the restart is rate-limited, not just counted"
    sleep "$RESTART_THROTTLE_S"
  fi
  exit "$rc"
done
