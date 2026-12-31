/**
 * `scripts/fleet-heartbeat.sh` — THE LAST UNTESTED SHELL CHECKER, AND THE ONE THAT HAS NEVER RUN.
 *
 * WHY THIS FILE EXISTS. All 17 JS/TS checkers in this repo ship with a committed test that hands
 * them a deliberately broken subject and asserts a non-zero exit. All four SHELL checkers shipped
 * with none — and every one that has since been given a test turned out to have a defect:
 * `verify-image.sh` (an apostrophe in a COMMENT truncated a `docker run` argument, so three checks
 * executed on the HOST), `host-update.sh` (`RepoDigests` is empty for a locally-built image, so
 * "no digest" read as "no image"), `entrypoint.sh` (the git identity write sat below a block that
 * `exec`s and never returns — found BY the test, not by reading). This script has the weakest
 * evidence of the four: it was validated against fixtures and a throwaway bare repo, and the Mac
 * mini has been down since it was written, so it has never executed on the machine it reports on.
 *
 * THE SHAPE IS THE PROVEN ONE, mirrored from those three: stub the binaries on PATH, run the REAL
 * script, assert on a recording. ONE difference worth stating rather than copying blindly — #1519
 * used a single SHARED call log because its ordering claims spanned two executables (`docker` and
 * `az`). Every claim here is about `git` alone, so a single-binary log is sufficient; the shared
 * format is kept for consistency, not because the reason applies.
 *
 * THE SUBJECT IS THE COMMITTED SCRIPT, ASSERTED BYTE-FOR-BYTE. The fixture copies the file so it
 * can control `INSTALL_DIR` (derived from `BASH_SOURCE`) and so the mutants have something to
 * mutate — but a copy that had drifted would make every result meaningless, so equality with the
 * real file is checked on every run.
 *
 * EVERY GUARD BELOW HAS A MUTANT. A test that only passes on the current script proves nothing
 * about the next edit, so each behaviour is re-run against a copy with that one behaviour broken,
 * and the guard must fail. The substitution target is asserted UNIQUE before each mutation.
 */
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runBeat, REAL_SCRIPT, REPO_ROOT, type Beat, type BeatOpts, type Call } from "#test/helpers/fleet-heartbeat-harness.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";


/** `key=value` lookup over a published payload. */
function field(payload: string, key: string): string | undefined {
  const line = payload.split("\n").find((l) => l.startsWith(`${key}=`));
  return line === undefined ? undefined : line.slice(key.length + 1);
}

/** The git subcommand of a recorded call, skipping `-C <dir>`. */
function sub(call: Call): string {
  let i = 0;
  while (call.argv[i] === "-C") i += 2;
  return call.argv[i] ?? "";
}

// The probe shifts only THIS process's clocks, including stat results (W1-T6035).
// A child process's clock still does not move.
// Read `date -u` through PATH as the heartbeat subprocess does, so both pick up the probe's
// `date` shim when present (W1-T17723). Keep milliseconds like appendLedger does.
function fixtureClock(): (msAgo: number) => string {
  const now = Date.parse(
    childProcess.execFileSync("date", ["-u", "+%Y-%m-%dT%H:%M:%S.000Z"], { encoding: "utf8" }).trim(),
  );
  return (msAgo) => new Date(now - msAgo).toISOString();
}

type RelativeRow = readonly [msAgo: number, fields: Record<string, unknown>];

function timestampRows(rows: readonly RelativeRow[], iso = fixtureClock()): string[] {
  return rows.map(([msAgo, fields]) => JSON.stringify({ ts: iso(msAgo), ...fields }));
}

/** A ledger whose newest `daemon.`-prefixed line is NOT the last line and NOT the newest line. */
const MIXED_ROWS: readonly RelativeRow[] = [
  [9 * 60_000, { step: "daemon.iteration", note: "older daemon line" }],
  // The NEWEST daemon line, deliberately NOT last in the file.
  [60_000, { step: "daemon.idle", note: "newest daemon line" }],
  // NEWER than every daemon line, but NOT a daemon step — must be ignored.
  [0, { step: "run.start", note: "not a daemon step" }],
  // LAST in the file, but older than the newest daemon line — `sort | tail` must beat append order.
  [5 * 60_000, { step: "daemon.headroom", note: "last line, not newest" }],
];

test("bash -n: the committed script parses", () => {
  const r = spawnSync("bash", ["-n", REAL_SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("retired heartbeat-mini exits before reading state or publishing", () => {
  const beat = runBeat({ env: { RMD_HEARTBEAT_BRANCH: "heartbeat-mini" } });
  assert.equal(beat.status, 0);
  assert.equal(beat.stdout, "");
  assert.match(beat.stderr, /heartbeat-mini is retired; no write performed/);
  assert.deepEqual(beat.calls, [], "a retired scheduler must not invoke git or any probe");
});

test("a beat publishes via git PLUMBING only — no porcelain, so a live checkout is never dirtied", () => {
  const beat = runBeat({ ledger: timestampRows(MIXED_ROWS) });
  assert.equal(beat.status, 0, `${beat.stdout}\n${beat.stderr}`);

  const subs = beat.calls.map(sub);
  assert.ok(beat.calls.length > 0, "the fixture must reach git at all");
  for (const s of ["hash-object", "mktree", "commit-tree", "push"]) {
    assert.ok(subs.includes(s), `the publish path must use ${s}, saw: ${subs.join(", ")}`);
  }
  // THE LOAD-BEARING NEGATIVE. `checkCliFreshness` refuses verbs on a dirty checkout, and the
  // launchd daemon loads its code from the operator checkout — a heartbeat that ran `git add` or
  // `git commit` would break the fleet it exists to watch. `commit-tree` is deliberately NOT in
  // this list and must not be confused with `commit`: the comparison is on exact tokens.
  for (const forbidden of ["add", "commit", "checkout", "switch", "reset", "stash", "merge", "rebase"]) {
    assert.ok(!subs.includes(forbidden), `porcelain '${forbidden}' must never be used, saw: ${subs.join(", ")}`);
  }
  // The tree names the payload file, so the branch is readable as a file rather than a bare message.
  assert.match(beat.treeInput, /heartbeat\.txt/, "the tree must carry heartbeat.txt");
});

test("each beat is a PARENTLESS root commit, so the branch stays one commit and never grows", () => {
  const beat = runBeat({ ledger: timestampRows(MIXED_ROWS) });
  const commitTree = beat.calls.find((c) => sub(c) === "commit-tree");
  assert.ok(commitTree, "fixture must reach commit-tree");
  assert.ok(
    !commitTree!.argv.includes("-p"),
    `commit-tree must take NO parent, argv was: ${commitTree!.argv.join(" ")}`,
  );
  const push = beat.calls.find((c) => sub(c) === "push");
  assert.ok(push!.argv.includes("--force"), "the beat is force-pushed over the branch");
});

test("daemon liveness is the MAX ts over daemon.-prefixed steps — not the last line, not another step (W1-T6035: timestamps follow the heartbeat clock)", () => {
  // MIRRORS `deriveLastPoll` rather than inventing a second rule. The fixture is built so that all
  // three wrong answers are distinguishable: the last LINE is older, the newest LINE is not a
  // daemon step, and only a MAX over the prefix picks the right one.
  const iso = fixtureClock();
  const beat = runBeat({ ledger: timestampRows(MIXED_ROWS, iso) });
  assert.equal(field(beat.published, "daemon_last_ts"), iso(60_000), "the newest daemon. line wins");
  assert.equal(field(beat.published, "daemon_last_step"), "daemon.idle");
  assert.equal(field(beat.published, "daemon_verdict"), "live");
});

test("W1-T13157 criterion 1: a fixture built after a simulated 15-minute delay still reads one minute old", (t) => {
  const iso = fixtureClock();
  const later = iso(-15 * 60_000);
  const laterEpoch = Date.parse(later) / 1_000;
  t.mock.method(childProcess, "execFileSync", () => later);

  const beat = runBeat({
    ledger: timestampRows(MIXED_ROWS),
    // Advance the beat's clock too, leaving its timestamp parser and stale decision in use.
    mutate: ['NOW_EPOCH="$(date -u +%s)"', `NOW_EPOCH=${laterEpoch}`],
  });
  assert.equal(beat.status, 0, beat.stderr);
  assert.equal(field(beat.published, "daemon_verdict"), "live");
  assert.equal(field(beat.published, "daemon_last_age_s"), "60");
});

test("the beat carries since_prev_beat_s, so the watcher threshold can be fitted to data later", () => {
  // The 30-minute watcher threshold is 6x the 5-minute cadence, chosen on an UNMEASURED
  // distribution. A force-pushed single-commit branch keeps no history of its own, so this field is
  // the ONLY record of the observed gap — a beat without it silently forecloses ever fitting it.
  const beat = runBeat({ ledger: timestampRows(MIXED_ROWS) });
  const v = field(beat.published, "since_prev_beat_s");
  assert.ok(v !== undefined && v !== "" && v !== "unknown", `since_prev_beat_s must be present and real, got ${v}`);
  assert.match(v!, /^\d+$/, "and a number of seconds");
});

test("a BROKEN INSTALL is reported as broken WHILE still carrying daemon liveness — the case the design turns on", () => {
  // THE THIRD CASE, and the reason this script is bash rather than an rmd verb: an emptied
  // node_modules kills every verb and the launchd supervisor while the already-running daemon keeps
  // serving from resident memory. A verb-based heartbeat goes SILENT here and reads as a power cut.
  const beat = runBeat({ ledger: timestampRows(MIXED_ROWS), tsx: false });
  assert.equal(beat.status, 0, "a broken install still publishes a beat — the verdict rides in the payload");
  assert.equal(field(beat.published, "tsx_present"), "no");
  assert.match(field(beat.published, "rmd_verdict") ?? "", /^BROKEN/, "the install is named broken");
  assert.equal(
    field(beat.published, "daemon_verdict"),
    "live",
    "and daemon liveness is STILL carried — a broken install must not be mistaken for a dead daemon",
  );
  assert.match(beat.stdout, /rmd BROKEN/, "the subject line separates the two failures for a phone");
});

test("RMD_HEARTBEAT_DRY_RUN=1 prints and exits without touching the remote", () => {
  const beat = runBeat({ ledger: timestampRows(MIXED_ROWS), env: { RMD_HEARTBEAT_DRY_RUN: "1" } });
  assert.equal(beat.status, 0);
  assert.match(beat.stdout, /beat_ts=/, "it prints the payload");
  assert.equal(beat.calls.filter((c) => sub(c) === "push").length, 0, "and pushes NOTHING");
  assert.equal(beat.calls.filter((c) => sub(c) === "commit-tree").length, 0, "and builds no commit");
});

// ── MUTANTS: each guard above is re-run against a script with that behaviour broken ───────────

test("MUTANT: a commit-tree that takes a parent is caught", () => {
  const beat = runBeat({
    ledger: timestampRows(MIXED_ROWS),
    mutate: ['commit-tree "$tree" -m "$SUBJECT"', 'commit-tree -p "$tree" "$tree" -m "$SUBJECT"'],
  });
  const commitTree = beat.calls.find((c) => sub(c) === "commit-tree");
  assert.ok(commitTree!.argv.includes("-p"), "the mutant must actually pass a parent");
});

test("MUTANT: keying liveness on ONE daemon step instead of the prefix is caught", () => {
  // The defect the design explicitly avoided — `runDaemon` has no single step that fires every
  // tick, so a single-step rule reports a stale or absent poll on a perfectly live daemon.
  const iso = fixtureClock();
  const beat = runBeat({
    ledger: timestampRows(MIXED_ROWS, iso),
    mutate: [`line ~ /"step":"daemon\\./)`, `line ~ /"step":"daemon\\.iteration"/)`],
  });
  assert.notEqual(
    field(beat.published, "daemon_last_ts"),
    iso(60_000),
    "a single-step rule must NOT still produce the max-over-prefix answer",
  );
  assert.equal(field(beat.published, "daemon_last_ts"), iso(9 * 60_000), "it reports the older iteration line");
});

test("MUTANT: taking the LAST daemon line instead of the max is caught", () => {
  // The one-pass union read (ledger_union_answers) keeps a running MAX; the mutant drops the
  // comparison, so every daemon line read simply overwrites the answer — the last line wins.
  const iso = fixtureClock();
  const beat = runBeat({
    ledger: timestampRows(MIXED_ROWS, iso),
    mutate: [`if (!haveMax || ts > max) { max = ts; haveMax = 1 }`, `{ max = ts; haveMax = 1 }`],
  });
  assert.equal(
    field(beat.published, "daemon_last_ts"),
    iso(5 * 60_000),
    "without the sort it takes the last APPENDED daemon line, which is not the newest",
  );
});

test("MUTANT: dropping since_prev_beat_s is caught", () => {
  const beat = runBeat({
    ledger: timestampRows(MIXED_ROWS),
    mutate: ["since_prev_beat_s=${SINCE_PREV_S:-unknown}\n", ""],
  });
  assert.equal(field(beat.published, "since_prev_beat_s"), undefined, "the mutant must really drop the field");
});

test("MUTANT: a heartbeat that cannot tell a broken install from a healthy one is caught", () => {
  const beat = runBeat({
    ledger: timestampRows(MIXED_ROWS),
    tsx: false,
    mutate: ['if [ -x "$TSX_PATH" ]; then TSX_PRESENT="yes"; else TSX_PRESENT="no"; fi', 'TSX_PRESENT="yes"'],
  });
  assert.equal(field(beat.published, "tsx_present"), "yes", "the mutant reports a broken install as healthy");
  assert.equal(field(beat.published, "rmd_verdict"), "ok", "and its verdict is wrong");
});

test("MUTANT: a dry run that still pushes is caught", () => {
  const beat = runBeat({
    ledger: timestampRows(MIXED_ROWS),
    env: { RMD_HEARTBEAT_DRY_RUN: "1" },
    mutate: ['if [ "${RMD_HEARTBEAT_DRY_RUN:-}" = "1" ]; then', 'if [ "${RMD_HEARTBEAT_DRY_RUN:-}" = "never" ]; then'],
  });
  assert.equal(beat.calls.filter((c) => sub(c) === "push").length, 1, "the mutant pushes despite the dry-run flag");
});

test("MUTANT: a retired heartbeat-mini that continues past the guard is caught", () => {
  const beat = runBeat({
    env: { RMD_HEARTBEAT_BRANCH: "heartbeat-mini" },
    mutate: [
      'if [ "$BRANCH" = "heartbeat-mini" ]; then\n  echo "fleet-heartbeat: heartbeat-mini is retired; no write performed." >&2\n  exit 0\nfi',
      'if [ "$BRANCH" = "heartbeat-mini" ]; then\n  echo "fleet-heartbeat: heartbeat-mini is retired; no write performed." >&2\nfi',
    ],
  });
  assert.notDeepEqual(beat.calls, [], "the mutant must reach the old probe/publish path");
});

// ── THE BRANCH THAT WILL ACTUALLY RUN ON THE MINI, AND HAS NEVER RUN ANYWHERE ─────────────────
// `epoch_of` tries GNU `date -u -d` first and falls back to BSD `date -u -j -f`. Every test above
// runs on Linux, so every one of them takes the GNU branch. The mini is macOS — it takes the OTHER
// branch, and the mini has been down since this script was written. These two tests are the only
// exercise that branch has ever had.

/** A `date` that behaves like BSD/macOS: `-d` is rejected, `-j -f` parses. */
const SYSTEM_DATE = process.platform === "darwin" ? "/bin/date" : "/usr/bin/date";
const BSD_PARSE =
  process.platform === "darwin"
    ? `exec ${SYSTEM_DATE} -u -j -f "$4" "$5" "$6"`
    : `exec ${SYSTEM_DATE} -u -d "$5" "$6"`;
const BSD_DATE = [
  "#!/usr/bin/env bash",
  "# BSD date: -d is not a parse flag and fails; -j -f is the parser.",
  "# ABSOLUTE PATH, never `env date`: this dir is FIRST on PATH, so resolving through PATH",
  "# re-execs this stub forever. That hung the suite twice before it was caught.",
  'for a in "$@"; do [ "$a" = "-d" ] && exit 1; done',
  'if [ "$1" = "-u" ] && [ "$2" = "-j" ] && [ "$3" = "-f" ]; then',
  `  ${BSD_PARSE}`,
  "fi",
  `exec ${SYSTEM_DATE} "$@"`,
  "",
].join("\n");

test("the BSD/macOS branch of epoch_of computes the SAME age the GNU branch does", () => {
  const ledger = timestampRows(MIXED_ROWS);
  const gnu = runBeat({ ledger });
  const bsd = runBeat({ ledger, dateStub: BSD_DATE });
  assert.equal(bsd.status, 0, `${bsd.stdout}\n${bsd.stderr}`);
  assert.equal(field(bsd.published, "daemon_verdict"), "live", "the mini must reach the same verdict");
  assert.equal(
    field(bsd.published, "daemon_last_ts"),
    field(gnu.published, "daemon_last_ts"),
    "and read the same timestamp",
  );
  // The beats run sequentially, so the ages can differ. Both must read the same timestamp as live.
  assert.match(field(bsd.published, "daemon_last_age_s") ?? "", /^\d+$/, "the BSD branch must parse, not give up");
});

test("FINDING: a `date` that ACCEPTS -d but ignores it makes every beat report a dead daemon as live", () => {
  // `epoch_of` probes GNU first and treats a ZERO EXIT as a correct parse. That is safe only if a
  // non-GNU `date` FAILS on `-d`. If any `date` on the PATH accepts `-d` and ignores its argument —
  // returning the CURRENT time — then every timestamp resolves to now, every age is 0, and every
  // beat reports `live` no matter how dead the daemon is. That is precisely the "green light on a
  // dead fleet" the script's own header calls worse than no light at all.
  //
  // I CANNOT SETTLE WHETHER macOS's `date` DOES THIS — there is no Mac here and the mini is down.
  // This test does not assert that it does. It demonstrates the CONSEQUENCE if it does, so the
  // question is on the record with a concrete failure rather than as a worry.
  const IGNORES_D = [
    "#!/usr/bin/env bash",
    "# A `date` that accepts -d and ignores it, returning NOW — the unsafe-but-plausible variant.",
    `for a in "$@"; do if [ "$a" = "-d" ]; then exec ${SYSTEM_DATE} -u +%s; fi; done`,
    `exec ${SYSTEM_DATE} "$@"`,
    "",
  ].join("\n");
  const stale = timestampRows([[72 * 3600_000, { step: "daemon.idle", note: "three days old" }]]);

  const honest = runBeat({ ledger: stale });
  assert.match(field(honest.published, "daemon_verdict") ?? "", /^STALE/, "a three-day-old poll IS stale");

  const lying = runBeat({ ledger: stale, dateStub: IGNORES_D });
  // NOW_EPOCH is captured BEFORE epoch_of(DAEMON_LAST_TS) runs (the script probes the CLI, reads
  // the ledger, etc. in between), so under this stub — where BOTH resolve to "the instant they
  // were called" — a whole second can legitimately tick over between the two calls, making the
  // age a small NEGATIVE number rather than exactly 0. The finding is that it is near-zero (NOT
  // the ~259200s a three-day-old timestamp would honestly report), not that it is exactly 0.
  const lyingAgeRaw = field(lying.published, "daemon_last_age_s") ?? "";
  const lyingAge = Number(lyingAgeRaw);
  assert.ok(
    Number.isFinite(lyingAge) && lyingAge <= 0 && lyingAge > -5,
    `every timestamp resolves to now, so the age should be ~0, got ${lyingAgeRaw}`,
  );
  assert.equal(
    field(lying.published, "daemon_verdict"),
    "live",
    "and a three-day-dead daemon is reported LIVE — the failure mode this records",
  );
});

// ── BUSY IS NOT DEAD: the `daemon.alive` in-dispatch liveness row ─────────────────────────────
// THE DEFECT THIS PAIR PINS. Every other `daemon.`-prefixed step is written when a tick CLOSES,
// so before `daemon.alive` existed the beat inferred liveness from WORK COMPLETION and a daemon
// inside a long dispatch was byte-identical to a dead one. MEASURED on the mini (live ledger +
// all 666 gzipped rotations, 898 `daemon.iteration` rows): the dispatch-to-next-`daemon.` window
// runs p75 21.2m / p90 39.5m, so 36.5% of dispatches already exceeded DAEMON_STALE_AFTER_S=600
// and read STALE while the fleet was working. Observed live: `rmd status` reported the daemon
// RUNNING with two runs in flight while this script published `daemon STALE`.
//
// THE SCRIPT IS UNCHANGED BY THAT FIX, AND THAT IS THE POINT — it already selects on the PREFIX,
// so a new `daemon.`-prefixed row corrects it, `deriveLastPoll`, and the console's
// GET /v1/daemon-health at once, with no threshold moved and no second liveness rule invented.
// These tests pin that contract from the reader's side so a future rename off the prefix is caught
// here and not in production.
//
// BOTH DIRECTIONS, DELIBERATELY PAIRED: a change that reported "live" unconditionally would pass
// the first test and is exactly what the second exists to catch.

/** A daemon that dispatched 21 minutes ago. */
const DISPATCH_ROWS: readonly RelativeRow[] = [
  [9_000_000, { step: "daemon.boot", head_sha: "0123456789abcdef0123456789abcdef01234567" }],
  [21 * 60_000, { step: "daemon.iteration", task: "W1-T409" }],
  [20 * 60_000, { step: "run.start", task_id: "W1-T409" }],
];

/** The in-dispatch heartbeat shows the daemon is still running. */
const MID_DISPATCH_ROWS: readonly RelativeRow[] = [
  ...DISPATCH_ROWS,
  [30_000, { step: "daemon.alive", phase: "dispatch", poll_interval_ms: 60_000 }],
];

test("a daemon INSIDE a long dispatch reads LIVE — the busy-versus-dead case that published a false STALE", () => {
  const beat = runBeat({ ledger: timestampRows(MID_DISPATCH_ROWS) });
  assert.equal(field(beat.published, "daemon_verdict"), "live", "a working daemon must not read STALE");
  assert.equal(field(beat.published, "daemon_last_step"), "daemon.alive", "the in-dispatch row is what won the max");
  assert.match(beat.stdout, /daemon live/, "and the phone-readable subject says so");
});

test("THE OTHER DIRECTION: a daemon that DIED mid-dispatch still reads STALE — the fix does not report live unconditionally", () => {
  // Same 21-minute-old dispatch, minus the liveness row. If this ever reads `live`, the signal has
  // become an unconditional green light, which is worse than the bug it replaced.
  const beat = runBeat({ ledger: timestampRows(DISPATCH_ROWS) });
  const v = field(beat.published, "daemon_verdict");
  assert.ok(v?.startsWith("STALE"), `W1-T13157 criterion 2: a dead daemon must still read STALE, got ${v}`);
  assert.equal(field(beat.published, "daemon_last_step"), "daemon.iteration", "the newest row is the dispatch itself");
  assert.match(beat.stdout, /daemon STALE/, "and the subject still carries the alarm");
});

test("MUTANT: a reader that excludes daemon.alive from the prefix is caught — the whole fix rides on that prefix", () => {
  const beat = runBeat({
    ledger: timestampRows(MID_DISPATCH_ROWS),
    mutate: [`line ~ /"step":"daemon\\./)`, `line ~ /"step":"daemon\\.(idle|iteration|headroom)"/)`],
  });
  const v = field(beat.published, "daemon_verdict");
  assert.ok(
    v?.startsWith("STALE"),
    `dropping daemon.alive from the read must resurrect the false STALE this fix removed, got ${v}`,
  );
});

// ── W1-T483: THE RESTART BUDGET, AND THE ABSENT-NEVER-ZERO RULE ───────────────────────────────
// `--restart=on-failure:N` caps the COUNT of automatic restarts and nothing restores it, while
// every non-zero exit — a routine freshness restart as much as a crash — spends one. Publishing
// the count while the fleet is UP is the only warning available; once the container is down there
// is nothing left to inspect. The failure direction is unusually dangerous here: `restart_count=0`
// is the most reassuring value in the range, so a read that FAILED must never produce it.

/** A container-runtime stub that answers the one `inspect --format` line the script asks for. */
const runtimeStub = (line: string): string => `#!/usr/bin/env bash\nprintf '%s\\n' ${JSON.stringify(line)}\n`;

const FRESH_ROWS: readonly RelativeRow[] = [
  [9_000_000, { step: "daemon.boot", head_sha: "0123456789abcdef0123456789abcdef01234567" }],
  [45_000, { step: "daemon.alive", tick: 3, poll_interval_ms: 60_000 }],
];

function beatWithProcessListing(
  table: string,
  { engine = "Engine", status = 0, ...beatOpts }: Pick<BeatOpts, "env" | "ledger"> & { engine?: string; status?: number } = {},
): Beat {
  const dockerStub = `case "$1" in
  version) printf '%s\\n' '${engine}' ;;
  top)
    if [ '${engine}' = 'Podman Engine' ] && [ "$3" != hpid,args ]; then
      printf '%s\\n' 'PID COMMAND' '37 rmd daemon active remudero DAEMON-1 slot-a'
      exit 0
    fi
    cat <<'PROCESS_TABLE'
${table}
PROCESS_TABLE
    exit ${status}
    ;;
  inspect)
    case "$*" in *'.State.Pid'*) printf '80123\\n' ;; esac
    ;;
  exec)
    case "$*" in *' ps'*) printf '%s\\n' 'PID COMMAND' '37 rmd daemon active remudero DAEMON-1 slot-a' ;; esac
    ;;
esac
`;
  return runBeat({ ...beatOpts, dockerStub, stateFiles: { "heartbeat-count.txt": "1\n" } });
}

test("fleet heartbeat publishes the host pid for exactly one promoted daemon process", () => {
  for (const [engine, header, format] of [
    ["Engine", "PID", ["-ww", "-eo", "pid,args"]],
    ["Podman Engine", "HPID", ["hpid,args"]],
  ] as const) {
    const beat = beatWithProcessListing([
      `   ${header}    COMMAND`,
      "  80123    /usr/bin/tini -- /entrypoint.sh",
      "  80124    node bin/rmd daemon --standby",
      "  80125    rmd daemon active remudero DAEMON-1 slot-a",
      "  80126    node worker.js rmd daemon active remudero",
    ].join("\n"), { engine, env: { RMD_HEARTBEAT_CONTAINER: "daemon-blue" } });
    assert.equal(beat.status, 0, beat.stderr);
    assert.equal(field(beat.published, "daemon_host_pid"), "80125", engine);
    assert.deepEqual(beat.dockerCalls.filter(([cmd]) => cmd === "top"), [["top", "daemon-blue", ...format]]);
  }
});

test("fleet heartbeat leaves the host pid unknown when process observation is not unique", () => {
  const title = "rmd daemon active remudero DAEMON-1 slot-a";
  const cases = [
    ["absent", "PID COMMAND\n80123 /usr/bin/tini", 0],
    ["ambiguous", `PID COMMAND\n80125 ${title}\n80126 rmd daemon active remudero DAEMON-2 slot-b`, 0],
    ["unreadable pid", `PID COMMAND\n- ${title}`, 0],
    ["failed read with partial output", `PID COMMAND\n80125 ${title}`, 1],
  ] as const;
  for (const [label, table, status] of cases) {
    const iso = fixtureClock();
    const beat = beatWithProcessListing(table, { status, ledger: timestampRows(FRESH_ROWS, iso) });
    assert.equal(beat.status, 0, beat.stderr);
    assert.equal(field(beat.published, "daemon_host_pid"), "null", label);
    assert.equal(field(beat.published, "daemon_last_step"), "daemon.alive", label);
    assert.equal(field(beat.published, "daemon_last_ts"), iso(45_000), label);
    assert.equal(field(beat.published, "daemon_verdict"), "live", label);
  }
});

test("fleet heartbeat never substitutes the container init or namespace pid for the host pid", () => {
  const beat = beatWithProcessListing("HPID COMMAND\n80123 /usr/bin/tini\n80125 node bin/rmd daemon --standby", {
    engine: "Podman Engine",
    ledger: timestampRows([[0, { step: "daemon.standby_promoted", pid: 37, host_pid: null }]]),
  });
  assert.equal(beat.status, 0, beat.stderr);
  assert.equal(field(beat.published, "daemon_host_pid"), "null");
});

test("the beat carries the container restart budget ALONGSIDE daemon liveness — both, or the field is worthless", () => {
  const beat = runBeat({ ledger: timestampRows(FRESH_ROWS), dockerStub: runtimeStub("1 5 on-failure running true 0") });
  assert.equal(beat.status, 0, "a beat that reads a budget must still publish");
  assert.equal(field(beat.published, "restart_count"), "1");
  assert.equal(field(beat.published, "restart_max"), "5");
  assert.equal(field(beat.published, "restart_policy"), "on-failure");
  // ALONGSIDE is the operative word: a budget field that displaced the liveness signal would trade
  // one blind spot for another, and liveness is the older and more important of the two.
  assert.equal(field(beat.published, "daemon_verdict"), "live");
  assert.equal(field(beat.published, "daemon_last_step"), "daemon.alive");
});

test("an UNREADABLE restart budget is ABSENT, never zero — the reassuring value must never come from a failed read", () => {
  // No runtime stub: the script is pointed at a path that does not exist, which is exactly what a
  // host without docker looks like. Shadowing `docker` on PATH could not produce this, because the
  // real /usr/bin/docker would still answer `command -v`.
  const beat = runBeat({ ledger: timestampRows(FRESH_ROWS) });
  assert.equal(beat.status, 0, "an unreadable budget must not fail the beat");
  assert.equal(field(beat.published, "restart_count"), undefined, "a failed read must publish NO count");
  assert.equal(field(beat.published, "restart_max"), undefined, "and no maximum either");
  assert.equal(field(beat.published, "restart_policy"), undefined, "and no policy");
  const why = field(beat.published, "restart_source");
  assert.match(String(why), /^unavailable — no /, `the reason must still be recorded, got ${why}`);
  // And the rest of the beat is unharmed — an absent budget is not a broken beat.
  assert.equal(field(beat.published, "daemon_verdict"), "live");
});

test("a runtime that answers with JUNK publishes no count either — a parse failure is a failed read", () => {
  const beat = runBeat({ ledger: timestampRows(FRESH_ROWS), dockerStub: runtimeStub("notanumber 5 on-failure running true 0") });
  assert.equal(field(beat.published, "restart_count"), undefined, "a non-numeric count must be dropped");
  assert.equal(field(beat.published, "restart_max"), undefined, "and the maximum with it — a lone bound is not a budget");
  assert.match(String(field(beat.published, "restart_source")), /gave no numeric RestartCount/);
});

test("an UNCAPPED policy says `unlimited` — docker reports 0 there, which would read as no restarts left", () => {
  const beat = runBeat({ ledger: timestampRows(FRESH_ROWS), dockerStub: runtimeStub("3 0 unless-stopped running true 0") });
  assert.equal(field(beat.published, "restart_count"), "3");
  assert.equal(field(beat.published, "restart_max"), "unlimited", "0 means NO CAP for unless-stopped, not an exhausted one");
  assert.equal(field(beat.published, "restart_policy"), "unless-stopped");
});

test("MUTANT: defaulting the restart count to 0 when the read fails is caught", () => {
  const beat = runBeat({
    ledger: timestampRows(FRESH_ROWS),
    mutate: ["if [ -n \"$RESTART_COUNT\" ]; then", 'RESTART_COUNT="${RESTART_COUNT:-0}"; if true; then'],
  });
  // THE MUTANT MUST PRODUCE THE DEFECT, which is what proves the real guard is load-bearing: with
  // the emptiness test replaced by a `:-0` default, a read that never happened publishes the most
  // reassuring value in the field's range. The unmutated script is asserted ABSENT two tests above,
  // so the pair brackets the behaviour from both sides.
  assert.equal(
    field(beat.published, "restart_count"),
    "0",
    "the mutation must actually synthesise the zero — otherwise this test proves nothing about the guard",
  );
});

// ── W1-T13178: A CLEAN STOP IS NOT A SPENT BUDGET ─────────────────────────────────────────────

const budgetBeat = (line: string, opts: BeatOpts = {}): Beat =>
  runBeat({ ledger: timestampRows(FRESH_ROWS), dockerStub: runtimeStub(line), ...opts });

/** The subject the beat committed, read off the recorded `commit-tree -m`. */
function subject(beat: Beat): string {
  const argv = beat.calls.find((c) => sub(c) === "commit-tree")?.argv ?? [];
  return argv[argv.indexOf("-m") + 1] ?? "";
}

test("W1-T13178 criterion 1: a container that exited 0 reads operator_stopped whatever its restart count, never exhausted", () => {
  for (const line of [
    "5 5 on-failure exited false 0",
    "7 5 on-failure exited false 0",
    "0 5 on-failure exited false 0",
    "2 0 unless-stopped exited false 0",
  ]) {
    const beat = budgetBeat(line);
    assert.equal(beat.status, 0, beat.stderr);
    assert.equal(field(beat.published, "restart_verdict"), "operator_stopped", line);
    assert.equal(field(beat.published, "container_state"), "exited", line);
    assert.equal(field(beat.published, "container_exit_code"), "0", line);
    assert.equal(field(beat.published, "daemon_verdict"), "live", "the ledger verdict is separate");
    assert.doesNotMatch(subject(beat), /restart/, line);
  }
  // The same budget after a NON-ZERO exit is still the fleet-down case.
  const crashed = budgetBeat("5 5 on-failure exited false 134");
  assert.equal(field(crashed.published, "restart_verdict"), "STOPPED_RETRY_EXHAUSTED");
  assert.equal(field(crashed.published, "container_exit_code"), "134");
  // A running container reports exit code 0 too, and is not stopped. The running FLAG alone keeps
  // a paused container at its cap out of the stopped verdict.
  for (const line of ["5 5 on-failure running true 0", "5 5 on-failure paused true 0"]) {
    assert.equal(field(budgetBeat(line).published, "restart_verdict"), "AT_LIMIT", line);
  }
});

test("W1-T13178 criterion 2: a missing or malformed runtime answer publishes a bounded reason and no healthy or exhausted value", () => {
  const readings = ["restart_count", "restart_max", "restart_policy", "container_state", "container_exit_code"];
  const malformed: ReadonlyArray<readonly [line: string, reason: RegExp]> = [
    ["", /returned nothing$/],
    ["junk 5 on-failure exited false 0", /gave no numeric RestartCount$/],
    ["1 junk on-failure running true 0", /gave no numeric MaximumRetryCount$/],
    ["1 5 junk running true 0", /gave no known RestartPolicy\.Name$/],
    ["1 5 on-failure junk true 0", /gave no known State\.Status$/],
    ["1 5 on-failure exited junk 0", /gave no boolean State\.Running$/],
    ["1 5 on-failure exited false junk", /gave no numeric State\.ExitCode$/],
    ["1 5 on-failure exited false 0 junk", /gave no numeric State\.ExitCode$/],
    // An empty policy name shifts every later token one place to the left.
    ["0 0 exited false 0", /gave no known RestartPolicy\.Name$/],
  ];
  for (const [line, reason] of malformed) {
    const beat = budgetBeat(line);
    assert.equal(beat.status, 0, beat.stderr);
    assert.equal(field(beat.published, "restart_verdict"), "unknown", line);
    assert.match(field(beat.published, "restart_source") ?? "", reason, line);
    assert.doesNotMatch(field(beat.published, "restart_source") ?? "", /junk/, "the raw answer is never echoed");
    for (const key of readings) assert.equal(field(beat.published, key), undefined, `${line}: ${key}`);
  }
  // A SHORT answer keeps the count it did read, but no state, and is never ok or operator_stopped.
  for (const [line, verdict] of [
    ["1 5 on-failure", "unknown"],
    ["1 5 on-failure exited false", "unknown"],
    ["5 5 on-failure exited false", "STOPPED_RETRY_EXHAUSTED"],
  ] as const) {
    const beat = budgetBeat(line);
    assert.equal(field(beat.published, "restart_verdict"), verdict, line);
    assert.match(field(beat.published, "restart_source") ?? "", /^incomplete — .* without every state field$/, line);
    assert.equal(field(beat.published, "container_state"), undefined, line);
    assert.equal(field(beat.published, "container_exit_code"), undefined, line);
  }
  // Count and maximum parsed at the cap but a later token did not: the alarming default stays.
  const atCap = budgetBeat("5 5 on-failure junk false 0");
  assert.equal(field(atCap.published, "restart_verdict"), "STOPPED_RETRY_EXHAUSTED");
  for (const key of readings) assert.equal(field(atCap.published, key), undefined, key);
});

test("W1-T13178 criterion 3: one inspect supplies state, running flag, exit code, count, maximum and policy", () => {
  const asked = [
    ".RestartCount",
    ".HostConfig.RestartPolicy.MaximumRetryCount",
    ".HostConfig.RestartPolicy.Name",
    ".State.Status",
    ".State.Running",
    ".State.ExitCode",
  ];
  const beat = budgetBeat("3 5 on-failure exited false 1");
  const reads = beat.dockerCalls.filter((argv) => argv.some((a) => /RestartCount|RestartPolicy|\.State\./.test(a)));
  assert.equal(reads.length, 1, `one runtime call reads the container: ${JSON.stringify(reads)}`);
  assert.equal(reads[0]![0], "inspect");
  assert.equal(reads[0]!.at(-1), asked.map((name) => `{{${name}}}`).join(" "));
  // The one exec the beat already made reads the image's build sha; the verdict adds none.
  assert.deepEqual(beat.dockerCalls.filter(([verb]) => verb === "exec"), [["exec", "remudero-daemon", "cat", "/etc/rmd-build-sha"]]);
  assert.equal(field(beat.published, "restart_count"), "3");
  assert.equal(field(beat.published, "restart_max"), "5");
  assert.equal(field(beat.published, "restart_policy"), "on-failure");
  assert.equal(field(beat.published, "container_state"), "exited");
  assert.equal(field(beat.published, "container_exit_code"), "1");
  assert.equal(field(beat.published, "restart_verdict"), "ok");
});

test("W1-T13178 criterion 4: the subject names AT_LIMIT and STOPPED_RETRY_EXHAUSTED and no other restart verdict", () => {
  const plain = /^heartbeat \S+: daemon live \| build [^|]+ \| rmd [^|]+$/;
  for (const [line, verdict] of [
    ["5 5 on-failure running true 0", "AT_LIMIT"],
    ["5 5 on-failure exited false 134", "STOPPED_RETRY_EXHAUSTED"],
  ] as const) {
    const named = subject(budgetBeat(line));
    assert.ok(named.endsWith(` | restart ${verdict}`), named);
    assert.match(named.slice(0, -` | restart ${verdict}`.length), plain, "the rest of the subject is unchanged");
  }
  for (const [verdict, beat] of [
    ["ok", budgetBeat("0 5 on-failure running true 0")],
    ["unlimited", budgetBeat("9 0 unless-stopped running true 0")],
    ["operator_stopped", budgetBeat("5 5 on-failure exited false 0")],
    ["unknown", budgetBeat("junk")],
    ["skipped", budgetBeat("", { env: { RMD_HEARTBEAT_CONTAINER: "none" } })],
  ] as const) {
    assert.equal(field(beat.published, "restart_verdict"), verdict);
    assert.match(subject(beat), plain, verdict);
  }
});

// ── W1-T483: THE BEAT MUST NAME THE HOST IT RUNS ON ───────────────────────────────────────────
// The live defect was not a missing beat. It was a beat that was ENTIRELY TRUTHFUL about a
// different machine: `beat_host=Craigs-Mac-mini` while the Azure fleet was down for 2h56m. So the
// assertion has to cover both halves — who is speaking, and whose ledger was read.

test("the beat names the host it runs on AND carries that host's own ledger reading", () => {
  const beat = runBeat({
    ledger: timestampRows(FRESH_ROWS),
    hostnameStub: "#!/usr/bin/env bash\nprintf 'test-host-alpha\\n'\n",
    dockerStub: runtimeStub("2 5 on-failure running true 0"),
  });
  assert.equal(field(beat.published, "beat_host"), "test-host-alpha", "the beat must say which machine is speaking");
  // A ledger-DERIVED field, not merely the presence of a beat: this is what separates "a beat
  // exists" from "this host reported on itself".
  assert.equal(field(beat.published, "daemon_last_step"), "daemon.alive");
  assert.equal(field(beat.published, "daemon_verdict"), "live");
  assert.equal(field(beat.published, "restart_count"), "2", "and the budget it read is this host's too");
});

test("MUTANT: a beat_host pinned to a constant is caught — a hard-coded name is the defect in miniature", () => {
  const beat = runBeat({
    ledger: timestampRows(FRESH_ROWS),
    hostnameStub: "#!/usr/bin/env bash\nprintf 'test-host-alpha\\n'\n",
    mutate: ["beat_host=$(hostname 2>/dev/null || printf 'unknown')", "beat_host=Craigs-Mac-mini"],
  });
  assert.notEqual(
    field(beat.published, "beat_host"),
    "test-host-alpha",
    "the mutant must NOT report the real host — if it does, this test proves nothing",
  );
});

test("A DEAD DAEMON STILL PUBLISHES — the beat is the reporter, and a reporter that goes quiet with its subject is useless", () => {
  const beat = runBeat({
    ledger: timestampRows([[8_040_000, { step: "daemon.iteration", task: "W1-T1" }]]),
    hostnameStub: "#!/usr/bin/env bash\nprintf 'test-host-alpha\\n'\n",
    dockerStub: runtimeStub("5 5 on-failure running true 0"),
  });
  assert.equal(beat.status, 0, "a beat reporting a dead daemon is a SUCCESSFUL beat — the verdict rides in the payload");
  assert.ok(
    beat.calls.some((c) => sub(c) === "push"),
    "it must still reach the remote; a silent beat is indistinguishable from a power cut",
  );
  assert.ok(String(field(beat.published, "daemon_verdict")).startsWith("STALE"), "and it must SAY the daemon is gone");
  assert.equal(field(beat.published, "beat_host"), "test-host-alpha");
  // The budget is still readable while the container exists, which is the whole early-warning case:
  // 5 of 5 spent, and the next non-zero exit is the one nothing comes back from.
  assert.equal(field(beat.published, "restart_count"), "5");
  assert.equal(field(beat.published, "restart_max"), "5");
});

// ── W1-T483: THE WATCHER MUST JUDGE EVERY HOST INDEPENDENTLY ──────────────────────────────────
// The subject here is the WORKFLOW's own bash, extracted from the committed YAML and run against a
// stubbed `git` — the same drive-the-real-thing discipline `test/strict-probe.test.ts` uses for
// `tsc`. Asserting on a re-implementation would prove nothing about the file GitHub actually runs.
//
// THE CONDITION THAT FAILED, and the reason this exists: two hosts beat, one dies, and the
// watcher — reading a single branch — saw the survivor and stayed silent. Every test below is a
// variation on "does one host's health hide another host's silence".

const WATCH_WORKFLOW = join(REPO_ROOT, ".github", "workflows", "fleet-heartbeat-watch.yml");
const WATCH_STEP_NAME = "Read every host beat branch and judge each age";

/** The committed step's `run:` body, dedented. Extraction failures are LOUD by design. */
function watchStepScript(): string {
  const lines = readFileSync(WATCH_WORKFLOW, "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === `- name: ${WATCH_STEP_NAME}`);
  assert.notEqual(start, -1, `the workflow has no step named "${WATCH_STEP_NAME}" — rename it here too`);
  const runAt = lines.findIndex((l, i) => i > start && l.trim() === "run: |");
  assert.notEqual(runAt, -1, "the step no longer opens a literal `run: |` block");
  const body: string[] = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "") {
      body.push("");
      continue;
    }
    if (!l.startsWith(" ".repeat(10))) break;
    body.push(l.slice(10));
  }
  const script = body.join("\n");
  // POSITIVE CONTROL ON THE EXTRACTION ITSELF. A rename, a re-indent or a reordering must fail HERE
  // rather than silently hand every test below an empty script that trivially "passes" — which is
  // the vacuous-pass shape this repo keeps re-finding.
  assert.ok(script.includes("for branch in $HEARTBEAT_BRANCHES"), "the extracted block is not the branch loop");
  assert.ok(script.includes('[ "$stale" -eq 0 ] || exit 1'), "the extracted block lost its combined verdict");
  return script;
}

/** A `git` answering the five subcommands the watcher reaches. `STUB_BRANCHES` is `name:ageSeconds`
 *  pairs; a branch absent from that list does not exist on the remote, which is the NOT-INSTALLED
 *  case the watcher must stay silent about. */
function watchGitStub(): string {
  return [
    "#!/usr/bin/env bash",
    'sub="$1"; shift',
    "lookup() {",
    '  for e in $STUB_BRANCHES; do',
    '    if [ "${e%%:*}" = "$1" ]; then printf "%s" "${e#*:}"; return 0; fi',
    "  done",
    "  return 1",
    "}",
    'case "$sub" in',
    "  ls-remote)",
    '    b="${@: -1}"',
    '    if lookup "$b" >/dev/null; then printf "%s\\trefs/heads/%s\\n" "0000000000000000000000000000000000000000" "$b"; fi',
    "    ;;",
    "  fetch) : ;;",
    "  log)",
    '    fmt=""; ref=""',
    '    for a in "$@"; do',
    '      case "$a" in --format=*) fmt="${a#--format=}" ;; origin/*) ref="${a#origin/}" ;; esac',
    "    done",
    '    age="$(lookup "$ref")" || age=0',
    '    if [ "$fmt" = "%ct" ]; then printf "%s\\n" "$(( $(date -u +%s) - age ))"',
    '    else printf "heartbeat: %s reporting\\n" "$ref"; fi',
    "    ;;",
    "  show)",
    '    ref="${1%%:*}"; ref="${ref#origin/}"',
    '    printf "beat_host=%s\\nrestart_count=1\\n" "$ref"',
    // W1-T3367: a branch named in STUB_STALLED beats FRESHLY but reports a stalled build — the
    // exact azure shape (beat fine, dispatch dead) the old single title described wrongly.
    '    for b in ${STUB_STALLED:-}; do',
    '      if [ "$b" = "$ref" ]; then printf "dispatch_verdict=STALLED — last build dispatch 6h25m ago\\n"; fi',
    "    done",
    // 2026-10-11: STUB_SPOOL is `name:verdict-word` pairs; the beat carries that spool verdict.
    '    for e in ${STUB_SPOOL:-}; do',
    '      if [ "${e%%:*}" = "$ref" ]; then printf "escalation_spool_verdict=%s — 1 host-side escalation(s)\\n" "${e#*:}"; fi',
    "    done",
    // 2026-10-11: a branch named in STUB_CRASH carries the launcher's crash-loop marker.
    '    for b in ${STUB_CRASH:-}; do',
    '      if [ "$b" = "$ref" ]; then printf "crash_loop_verdict=CRASH_LOOP — 2026-10-11T07:00:00Z 6 consecutive revivals from exit 1\\n"; fi',
    "    done",
    // 2026-10-23: STUB_REAPER is `name:verdict-word` pairs; the beat carries that reaper verdict.
    '    for e in ${STUB_REAPER:-}; do',
    '      if [ "${e%%:*}" = "$ref" ]; then printf "session_reaper_verdict=%s — REFUSE systemd-logind.service: sessions 3 -> 3 did not drop\\n" "${e#*:}"; fi',
    "    done",
    "    ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
}

interface Watch {
  status: number;
  stdout: string;
  stderr: string;
  report: string;
  /** W1-T3367: the per-host delivery ledger, `<branch>\t<kind>` per watched host. */
  state: string;
  /** W1-T3367: per-branch report bodies, keyed by branch. */
  branchReports: Record<string, string>;
}

function runWatch(opts: {
  branches: string;
  stub: string;
  staleAfterMinutes?: string;
  daemonExpectedBranches?: string;
  /** Branches whose beat is fresh but whose `dispatch_verdict` reports a stalled build. */
  stalledBranches?: string;
  /** `name:verdict` pairs: the escalation spool verdict each branch's beat carries. */
  spool?: string;
  /** Branches whose beat carries the launcher's crash-loop marker. */
  crash?: string;
  /** `name:verdict` pairs: the session reaper verdict each branch's beat carries. */
  reaper?: string;
  mutate?: [string, string];
}): Watch {
  const dir = mkdtempSync(join(tmpdir(), "heartbeat-watch-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "git"), watchGitStub(), { mode: 0o755 });
  chmodSync(join(binDir, "git"), 0o755);

  let script = watchStepScript();
  if (opts.mutate) {
    const [find, replace] = opts.mutate;
    const n = script.split(find).length - 1;
    assert.equal(n, 1, `mutation target must be UNIQUE in the step, found ${n}: ${find}`);
    script = script.replace(find, replace);
  }
  const scriptPath = join(dir, "watch.sh");
  writeFileSync(scriptPath, script, { mode: 0o755 });

  const r = spawnSync("bash", [scriptPath], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      HEARTBEAT_BRANCHES: opts.branches,
      STALE_AFTER_MINUTES: opts.staleAfterMinutes ?? "30",
      // W1-T2876: the committed workflow declares this at the top-level `env:`, so GitHub Actions
      // always hands it to the step; the extracted script alone does not carry that context, and
      // `set -u` turns its absence into an unbound-variable crash rather than a quiet empty string.
      // Default to "" (no branch expects a daemon) so these pre-existing tests, which stub no
      // `daemon_verdict` at all, keep exercising only the beat-age axis they were written for.
      DAEMON_EXPECTED_BRANCHES: opts.daemonExpectedBranches ?? "",
      STUB_BRANCHES: opts.stub,
      STUB_STALLED: opts.stalledBranches ?? "",
      STUB_SPOOL: opts.spool ?? "",
      STUB_CRASH: opts.crash ?? "",
      STUB_REAPER: opts.reaper ?? "",
    },
  });
  const reportPath = join(dir, "heartbeat-report.txt");
  const report = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : "";
  const statePath = join(dir, "heartbeat-state.tsv");
  const state = existsSync(statePath) ? readFileSync(statePath, "utf8") : "";
  const branchReports: Record<string, string> = {};
  for (const line of state.split("\n").filter(Boolean)) {
    const branch = line.split("\t")[0];
    const bp = join(dir, `heartbeat-branch-${branch}.txt`);
    if (existsSync(bp)) branchReports[branch] = readFileSync(bp, "utf8");
  }
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", report, state, branchReports };
}

test("A DEAD HOST IS FOUND WHILE ANOTHER HOST IS HEALTHY — the exact condition that failed on 2026-08-14", () => {
  const w = runWatch({ branches: "heartbeat heartbeat-azure", stub: "heartbeat:60 heartbeat-azure:9000" });
  assert.equal(w.status, 1, "a stale host must fail the job even though its sibling is fresh");
  assert.match(w.stderr, /STALE — 'heartbeat-azure'/, "the stale host must be named");
  assert.match(w.stdout, /fresh — 'heartbeat' is/, "and the healthy one still reported as healthy");
  assert.match(w.report, /── heartbeat ──/, "the report must carry the healthy host's block");
  assert.match(w.report, /── heartbeat-azure ──/, "and the dead one's — an unlabelled payload cannot be attributed");
  assert.match(w.stdout, /2 branch\(es\) watched, 0 not installed, 1 stale\./);
});

test("A HOST THAT NEVER INSTALLED THE BEAT STAYS SILENT — not-installed is not a finding", () => {
  const w = runWatch({ branches: "heartbeat heartbeat-azure", stub: "heartbeat:60" });
  assert.equal(w.status, 0, "an absent branch must not open an issue about a machine nobody has armed");
  assert.match(w.stdout, /'heartbeat-azure' does not exist on origin/);
  assert.match(w.stdout, /NOT INSTALLED/);
  assert.doesNotMatch(w.stderr, /STALE/, "and it must not be reported as stale either");
  assert.match(w.stdout, /1 branch\(es\) watched, 1 not installed, 0 stale\./);
});

test("AN ABSENT HOST DOES NOT SILENCE A STALE SIBLING — the two rules compose rather than cancel", () => {
  const w = runWatch({ branches: "heartbeat heartbeat-azure heartbeat-third", stub: "heartbeat:9000" });
  assert.equal(w.status, 1, "one stale host is still a finding when two others are merely uninstalled");
  assert.match(w.stdout, /1 branch\(es\) watched, 2 not installed, 1 stale\./);
});

test("EVERY BRANCH ABSENT is silent — the window between merging this and installing anything", () => {
  const w = runWatch({ branches: "heartbeat heartbeat-azure", stub: "" });
  assert.equal(w.status, 0, "a watcher armed before any host is cannot be allowed to alarm hourly");
  assert.match(w.stdout, /0 branch\(es\) watched, 2 not installed, 0 stale\./);
  assert.equal(w.report.trim(), "", "and it reads nothing, so there is nothing to report");
});

test("MUTANT: returning on the first FRESH branch is caught — that is the 2026-08-14 defect exactly", () => {
  const w = runWatch({
    branches: "heartbeat heartbeat-azure",
    stub: "heartbeat:60 heartbeat-azure:9000",
    mutate: [
      `echo "heartbeat-watch: fresh — '\${branch}' is \${age_m} minute(s) old."`,
      `echo "heartbeat-watch: fresh — '\${branch}' is \${age_m} minute(s) old."; exit 0`,
    ],
  });
  assert.equal(w.status, 0, "the mutant must MISS the dead host — otherwise this proves nothing");
  assert.doesNotMatch(w.stderr, /STALE/, "a healthy first host swallowing the rest is the whole defect");
});

test("MUTANT: failing INSIDE the loop is caught — one dead host must not hide the hosts after it", () => {
  const w = runWatch({
    branches: "heartbeat-azure heartbeat",
    stub: "heartbeat-azure:9000 heartbeat:9000",
    mutate: [
      `echo "heartbeat-watch: STALE — '\${branch}' has not beaten for \${age_m} minute(s)." >&2`,
      `echo "heartbeat-watch: STALE — '\${branch}' has not beaten for \${age_m} minute(s)." >&2; exit 1`,
    ],
  });
  assert.equal(w.status, 1, "it still fails, which is why the count is what discriminates");
  assert.doesNotMatch(w.report, /── heartbeat ──/, "the mutant must lose the SECOND host's block entirely");
});

// ── W1-T2767: per-device headroom ───────────────────────────────────────────────────────────────
// THE BEAT HAS NEVER MEASURED THE DISK THAT FILLS. On 2026-09-02 the 29G OS disk hit 100% and the
// host ran wedged ~25h while `disk_free_kb` read ~102GB green — correctly, because `RMD_ROOT` is a
// mount of the 126G data disk (dev 66310) and `/` is dev 66306. These guards pin the labelled
// per-device rows that make that split visible in the beat instead of invisible behind one number.

/** A `df -Pk <path>` stub: two distinct devices, so dedupe and min are actually exercised. */
const dfStub = (rootKb: string, stateKb: string): string =>
  [
    "#!/usr/bin/env bash",
    // Mirrors `df -Pk`: a header line, then device / 1k-blocks / used / available / capacity / mount.
    'target="${@: -1}"',
    'if [ "$target" = "/" ]; then',
    '  printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/root 30000000 1000 %s 58%% /\\n" ' + JSON.stringify(rootKb),
    "else",
    '  printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/nvme0n2p1 130000000 1000 %s 14%% /mnt/rmd\\n" ' + JSON.stringify(stateKb),
    "fi",
  ].join("\n") + "\n";

test("W1-T2767: the beat publishes root and state headroom as separate labelled devices, and a minimum across them", () => {
  // Root nearly full, state roomy — the EXACT September 2 shape, which the single `disk_free_kb`
  // number reported as green.
  const beat = runBeat({ dfStub: dfStub("500000", "107000000") });
  assert.equal(beat.status, 0, beat.stderr);

  assert.equal(field(beat.published, "root_fs_free_kb"), "500000", "the OS disk is reported in its own row");
  assert.equal(field(beat.published, "root_fs_device"), "/dev/root");
  assert.equal(field(beat.published, "state_fs_free_kb"), "107000000");
  assert.equal(field(beat.published, "state_fs_device"), "/dev/nvme0n2p1");
  assert.notEqual(
    field(beat.published, "root_fs_device"),
    field(beat.published, "state_fs_device"),
    "the two rows must name DIFFERENT devices — that split is the whole finding",
  );

  // The alarm number is the SMALLEST device, not the state root's.
  assert.equal(field(beat.published, "disk_min_free_kb"), "500000");
  // Back-compat: the pre-existing field keeps its exact meaning and value for existing readers.
  assert.equal(field(beat.published, "disk_free_kb"), "107000000");
});

test("W1-T2767: an unreadable device degrades to `unknown` and never drags the minimum to a fake 0", () => {
  // `df` fails for every path: nothing is readable, so nothing may be claimed.
  const beat = runBeat({ dfStub: "#!/usr/bin/env bash\nexit 1\n" });
  assert.equal(beat.status, 0, beat.stderr);
  assert.equal(field(beat.published, "root_fs_free_kb"), "unknown");
  assert.equal(field(beat.published, "root_fs_device"), "unknown");
  assert.equal(field(beat.published, "disk_min_free_kb"), "unknown", "unreadable is never reported as 0 free");
});

test("W1-T2767: one unreadable device does not erase a readable minimum", () => {
  // `/` answers, `RMD_ROOT` does not. A readable reading must still be published and still drive
  // the minimum — the mirror of the all-unreadable case above.
  const half = [
    "#!/usr/bin/env bash",
    'target="${@: -1}"',
    '[ "$target" = "/" ] || exit 1',
    'printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/root 30000000 1000 400000 58%% /\\n"',
  ].join("\n") + "\n";
  const beat = runBeat({ dfStub: half });
  assert.equal(beat.status, 0, beat.stderr);
  assert.equal(field(beat.published, "root_fs_free_kb"), "400000");
  assert.equal(field(beat.published, "disk_free_kb"), "unknown", "the state root was genuinely unreadable");
  assert.equal(field(beat.published, "disk_min_free_kb"), "400000", "a readable device still yields a minimum");
});

test("W1-T2767: the REAL df leaf runs and reports this host's actual root filesystem", () => {
  // NO dfStub — the default implementation executes. Without this the seam's real leaf is never
  // exercised and only the fakes above are ever proven (CLAUDE.md's all-fakes trap), which is
  // exactly how a reading that measures the wrong device survives a green suite.
  const beat = runBeat({ env: { HIGH_WATER: "85", RMD_CLEANUP_WATCH_FS: "" } });
  assert.equal(beat.status, 0, beat.stderr);

  const rootKb = field(beat.published, "root_fs_free_kb");
  const rootDev = field(beat.published, "root_fs_device");
  const minKb = field(beat.published, "disk_min_free_kb");

  // Falsifiable claims about the REAL reading, not merely that it returned.
  assert.match(String(rootKb), /^[0-9]+$/, `real df must yield a numeric block count, got ${rootKb}`);
  assert.ok(Number(rootKb) > 0, "a mounted root filesystem has non-zero available blocks");
  assert.ok(String(rootDev).length > 0 && rootDev !== "unknown", `real df must name a device, got ${rootDev}`);
  const reserve = field(beat.published, "root_fs_reserve_kb");
  assert.equal(reserve, process.platform === "linux"
    ? String(Math.floor(Number(field(beat.published, "root_fs_total_kb")) * 15 / 100))
    : "unknown", "the native disk reading also supplies its janitor reserve");
  assert.match(String(minKb), /^[0-9]+$/, "the minimum over readable devices is numeric");
  assert.ok(Number(minKb) <= Number(rootKb), "the minimum never exceeds a device it is taken over");
});

test("W1-T2767 mutant: dropping the root-filesystem probe is caught", () => {
  const beat = runBeat({
    dfStub: dfStub("500000", "107000000"),
    mutate: ['ROOT_FS_FREE_KB="$(df_field / 4)"', 'ROOT_FS_FREE_KB=""'],
  });
  assert.notEqual(field(beat.published, "root_fs_free_kb"), "500000", "the guard must not pass on a script that stopped probing /");
});

test("W1-T2767 mutant: taking the minimum over the state root alone is caught", () => {
  // The regression this task exists to prevent: a `min` that only ever sees config.root, which is
  // precisely what reported green through September 2.
  const beat = runBeat({
    dfStub: dfStub("500000", "107000000"),
    mutate: ['for _kb in "$DISK_FREE_KB" "$ROOT_FS_FREE_KB"; do', 'for _kb in "$DISK_FREE_KB"; do'],
  });
  assert.equal(field(beat.published, "disk_min_free_kb"), "107000000", "the mutant reports the roomy device");
  assert.notEqual(field(beat.published, "disk_min_free_kb"), "500000", "and therefore misses the full one");
});

// ── W1-T3227: THE BEAT READ ONE LEDGER FORM AND CALLED A LIVE DAEMON FIVE DAYS DEAD ────────────
//
// The live ledger STRUCTURALLY cannot answer "when did the daemon last poll". rotateLedger keeps
// only DECISION_RELEVANT steps — `daemon.poll` and `daemon.sweep.*` are not among them, so they
// are archived as noise on every rotation — and then bounds the health-windowed ones, `daemon.boot`
// included, to HEALTH_STEP_RETENTION_WINDOW_MS (fifteen minutes). What survives indefinitely is the
// handful of daemon ESCALATION steps, so after any rotation the newest `daemon.*` line left in the
// live file is whichever escalation last fired, however old.
//
// MEASURED 2026-09-09 on heartbeat-azure: the 05:08 beat read "STALE — last poll 2h34m ago" and
// the 10:05 beat read "STALE — last poll 123h34m ago". The last poll moved BACKWARD five days in
// five hours, which no elapsed time can do — a rotation in between had dropped the recent daemon
// lines and left daemon.headroom_reserve.escalated from Sept 4 as the newest survivor. The watch
// workflow escalated issue #4782 on that reading.

const ROTATION_SHAPE = {
  /** What rotation leaves behind: an old escalation, kept because it is decision-relevant. */
  live: ['{"ts":"2026-09-04T06:30:55.030Z","run_id":"d","task_id":"daemon","step":"daemon.headroom_reserve.escalated"}'],
  /** Where the recent liveness evidence actually went. */
  rotated: ['{"ts":"2026-09-09T09:58:00.000Z","run_id":"d","task_id":"daemon","step":"daemon.poll"}'],
};

test("W1-T3227: a daemon that polled minutes ago is LIVE even though rotation moved the evidence out of the live file", () => {
  const beat = runBeat({ ledger: ROTATION_SHAPE.live, rotatedLedger: ROTATION_SHAPE.rotated });
  const step = /^daemon_last_step=(.*)$/m.exec(beat.published)?.[1];
  assert.equal(
    step,
    "daemon.poll",
    `the newest daemon step across the UNION is the poll, not the surviving escalation; got ${step}`,
  );
  assert.match(
    beat.published,
    /^daemon_last_ts=2026-09-09T09:58:00\.000Z$/m,
    "and its timestamp must come from the rotation, which is the only place it exists",
  );
});

test("W1-T3227: the GZIPPED rotation counts too — the form an unadorned grep skips in silence", () => {
  const beat = runBeat({
    ledger: ROTATION_SHAPE.live,
    gzippedLedger: ['{"ts":"2026-09-09T09:59:00.000Z","run_id":"d","task_id":"daemon","step":"daemon.sweep.completed"}'],
  });
  assert.match(
    beat.published,
    /^daemon_last_step=daemon\.sweep\.completed$/m,
    "a .gz rotation is a real form, and reading it is what makes the union three patterns rather than two",
  );
});

test("W1-T3227: with NO rotation the live file still answers — the union never loses what it already read", () => {
  const beat = runBeat({
    ledger: ['{"ts":"2026-09-09T09:57:00.000Z","run_id":"d","task_id":"daemon","step":"daemon.poll"}'],
  });
  assert.match(beat.published, /^daemon_last_step=daemon\.poll$/m);
  assert.match(beat.published, /^daemon_last_ts=2026-09-09T09:57:00\.000Z$/m);
});

test("W1-T3227: an ABSENT daemon line across every form still reads UNKNOWN, never a healthy zero", () => {
  // The one direction the union must NOT change: a genuinely silent daemon is still reported as
  // such. A fix that made every beat read `live` would be worse than the bug it replaced.
  const beat = runBeat({ ledger: ['{"ts":"2026-09-09T09:57:00.000Z","run_id":"x","task_id":"t","step":"pr.opened"}'] });
  assert.match(beat.published, /^daemon_last_step=none$/m, "no daemon line in any form means none, not live");
  assert.match(beat.published, /^daemon_last_age_s=unknown$/m);
});

// ── W1-T3367: ONE DELIVERY OF RECORD PER HOST ───────────────────────────────────────────────────
//
// THE INCIDENT, MEASURED. `needs-human-issue.mjs` dedups on `markerFor(source)` — the source string
// ALONE — so `--source fleet-heartbeat` was one issue for every host this job watches. Issue #4825
// opened 2026-09-09T14:47 for a stale `heartbeat-mini` and was still open 36 hours later with 9
// comments. Inside that window the AZURE fleet OOM-crash-looped for eight hours with zero builds
// dispatched; this job judged it correctly on the BUILD STALLED arm and then filed it as comment #9
// on the mini's thread, titled "the machine has stopped reporting" while azure's beat was FRESH.
//
// This is the same lesson as every test above it, one layer later: the loop was taught not to let
// one host's health hide another's silence, and then handed its per-host verdicts to a single alarm.

const HOST_A = "heartbeat-azure";
const HOST_B = "heartbeat-mini";

test("W1-T3367: every watched host gets its OWN line in the delivery ledger, sick and healthy alike", () => {
  const r = runWatch({ branches: `${HOST_A} ${HOST_B}`, stub: `${HOST_A}:60 ${HOST_B}:99999` });
  const rows = r.state.split("\n").filter(Boolean).map((l) => l.split("\t"));
  // POSITIVE CONTROL: both hosts must appear, or an assertion about "per host" is vacuous.
  assert.equal(rows.length, 2, `expected one row per host; got ${JSON.stringify(r.state)}`);
  assert.deepEqual(
    rows.map(([b, k]) => `${b}=${k}`).sort(),
    [`${HOST_A}=FRESH`, `${HOST_B}=BEAT_STALE`],
    "a healthy host must be recorded as FRESH, not merely omitted — delivery closes its record from this line",
  );
});

test("W1-T3367: a host whose BEAT is fresh but whose BUILD is stalled is classified BUILD_STALLED, not BEAT_STALE", () => {
  // The azure shape exactly: the machine reports, the fleet produces nothing.
  const r = runWatch({
    branches: HOST_A,
    stub: `${HOST_A}:60`,
    daemonExpectedBranches: HOST_A,
    stalledBranches: HOST_A,
  });
  assert.match(r.state, new RegExp(`^${HOST_A}\\tBUILD_STALLED$`, "m"), r.state || "(no state written)");
  // …and the human-readable condition must say so too, since that is what the title is built from.
  assert.match(r.branchReports[HOST_A] ?? "", /BUILD STALLED — the daemon is alive but has dispatched nothing/);
  assert.doesNotMatch(r.branchReports[HOST_A] ?? "", /the machine itself has stopped reporting/);
});

test("W1-T3367: one host's report never carries another host's condition — the bodies are separate", () => {
  const r = runWatch({
    branches: `${HOST_A} ${HOST_B}`,
    stub: `${HOST_A}:60 ${HOST_B}:99999`,
    daemonExpectedBranches: HOST_A,
    stalledBranches: HOST_A,
  });
  const a = r.branchReports[HOST_A] ?? "";
  const b = r.branchReports[HOST_B] ?? "";
  assert.ok(a.length > 0 && b.length > 0, "both per-branch reports must exist");
  assert.match(a, /BUILD STALLED/);
  assert.match(b, /BEAT STALE/);
  // THE ACTUAL DEFECT: azure's incident must not be reachable only through mini's record.
  assert.doesNotMatch(a, /BEAT STALE/, "azure's report carries mini's condition — the bodies are still combined");
  assert.doesNotMatch(b, /BUILD STALLED/, "mini's report carries azure's condition — the bodies are still combined");
});

test("W1-T3367 (falsifier): drop the per-host ledger write and the delivery has nothing to key on", () => {
  const r = runWatch({
    branches: `${HOST_A} ${HOST_B}`,
    stub: `${HOST_A}:60 ${HOST_B}:99999`,
    mutate: [`printf '%s\\t%s\\n' "$branch" "$kind" >> heartbeat-state.tsv`, ":"],
  });
  assert.equal(r.state, "", "the ledger must be empty once its write is removed — otherwise this proves nothing");
  // And the aggregate verdict must STILL redden, so the fallback path in delivery is reached rather
  // than the run going quietly green with no per-host records.
  assert.notEqual(r.status, 0, "a stale host must still fail the combined verdict");
});

test("W1-T3367: the combined verdict is UNCHANGED — per-host delivery is additive, not a replacement", () => {
  // The red run is still a signal, and several other suites assert on it. This change adds a
  // delivery channel; it must not soften the judgement.
  const allFresh = runWatch({ branches: `${HOST_A} ${HOST_B}`, stub: `${HOST_A}:60 ${HOST_B}:120` });
  assert.equal(allFresh.status, 0, allFresh.stderr);
  const oneStale = runWatch({ branches: `${HOST_A} ${HOST_B}`, stub: `${HOST_A}:60 ${HOST_B}:99999` });
  assert.notEqual(oneStale.status, 0, "one stale host must still redden the run");
});

/** The committed DELIVERY step's `run:` body, dedented — the half that turns per-host verdicts into
 *  per-host issues. Extracted separately from the judging step because it is where the combining
 *  used to happen, so a test that never runs it cannot prove the combining is gone. */
function deliverStepScript(): string {
  const lines = readFileSync(WATCH_WORKFLOW, "utf8").split("\n");
  const name = "- name: Deliver or resolve one needs-human issue per host";
  const start = lines.findIndex((l) => l.trim() === name);
  assert.notEqual(start, -1, `the workflow has no step named "${name}" — rename it here too`);
  const runAt = lines.findIndex((l, i) => i > start && l.trim() === "run: |");
  assert.notEqual(runAt, -1, "the delivery step no longer opens a literal `run: |` block");
  const body: string[] = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === "") {
      body.push("");
      continue;
    }
    if (!l.startsWith(" ".repeat(10))) break;
    body.push(l.slice(10));
  }
  const script = body.join("\n");
  // POSITIVE CONTROL ON THE EXTRACTION, same law as watchStepScript above.
  assert.ok(script.includes("heartbeat-state.tsv"), "the extracted delivery block does not read the per-host ledger");
  assert.ok(script.includes("needs-human-issue.mjs"), "the extracted delivery block files no issue");
  return script;
}

/** Run the real delivery step against a ledger, with a fake `node` that records every argv instead
 *  of filing anything. Returns one line per `needs-human-issue.mjs` invocation. */
function runDeliver(stateTsv: string, opts: { branchReports?: Record<string, string> } = {}): {
  status: number;
  calls: string[];
  stdout: string;
} {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}heartbeat-deliver-`));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  // A `node` that logs its arguments, one invocation per line, and succeeds.
  writeFileSync(
    join(binDir, "node"),
    ['#!/usr/bin/env bash', 'printf "%s\n" "$*" >> "$CALLS_FILE"', "exit 0", ""].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(join(binDir, "node"), 0o755);
  writeFileSync(join(dir, "heartbeat-state.tsv"), stateTsv);
  writeFileSync(join(dir, "heartbeat-report.txt"), "combined report\n");
  for (const [branch, body] of Object.entries(opts.branchReports ?? {})) {
    writeFileSync(join(dir, `heartbeat-branch-${branch}.txt`), body);
  }
  const scriptPath = join(dir, "deliver.sh");
  writeFileSync(scriptPath, deliverStepScript(), { mode: 0o755 });
  const callsFile = join(dir, "calls.txt");
  const r = spawnSync("bash", [scriptPath], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, CALLS_FILE: callsFile },
  });
  const calls = existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean)
    : [];
  const stdout = r.stdout ?? "";
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status ?? -1, calls, stdout };
}

test("W1-T3367: delivery files ONE issue per host, each keyed to its OWN source — the defect, directly", () => {
  const { status, calls } = runDeliver(
    `${HOST_A}\tBUILD_STALLED\n${HOST_B}\tBEAT_STALE\n`,
    { branchReports: { [HOST_A]: "azure body\n", [HOST_B]: "mini body\n" } },
  );
  assert.equal(status, 0);
  const scoped = calls.filter((c) => c.includes("--source"));
  // POSITIVE CONTROL: delivery must actually have run.
  assert.ok(scoped.length >= 2, `expected a delivery per host; got ${JSON.stringify(calls)}`);
  assert.ok(
    scoped.some((c) => c.includes(`--source fleet-heartbeat:${HOST_A}`)),
    `azure got no record of its own: ${JSON.stringify(scoped)}`,
  );
  assert.ok(
    scoped.some((c) => c.includes(`--source fleet-heartbeat:${HOST_B}`)),
    `mini got no record of its own: ${JSON.stringify(scoped)}`,
  );
  // THE BUG: neither host may be delivered under the bare source, which is the single shared channel
  // that turned an eight-hour azure outage into comment #9 on the mini's 36-hour-old thread.
  const bare = scoped.filter((c) => /--source fleet-heartbeat(\s|$)/.test(c) && !c.includes("--resolved"));
  assert.deepEqual(bare, [], `a host was delivered under the SHARED source: ${JSON.stringify(bare)}`);
});

test("W1-T3367: each host's title names that host AND its own condition", () => {
  const { calls } = runDeliver(`${HOST_A}\tBUILD_STALLED\n${HOST_B}\tBEAT_STALE\n`, {
    branchReports: { [HOST_A]: "a\n", [HOST_B]: "b\n" },
  });
  const azure = calls.find((c) => c.includes(`fleet-heartbeat:${HOST_A}`)) ?? "";
  const mini = calls.find((c) => c.includes(`fleet-heartbeat:${HOST_B}`)) ?? "";
  assert.match(azure, new RegExp(HOST_A), "azure's title must name azure");
  assert.match(azure, /has dispatched nothing/, "azure's title must name its OWN condition");
  assert.doesNotMatch(
    azure,
    /the machine has stopped reporting/,
    "azure's beat was FRESH — this is the exact wrong title the single channel used",
  );
  assert.match(mini, /the machine has stopped reporting/, "mini's title must name ITS condition");
});

test("W1-T3367: a RECOVERED host closes only its own record, and a sick sibling keeps its own", () => {
  const { calls } = runDeliver(`${HOST_A}\tFRESH\n${HOST_B}\tBEAT_STALE\n`, {
    branchReports: { [HOST_B]: "b\n" },
  });
  assert.ok(
    calls.some((c) => c.includes("--resolved") && c.includes(`fleet-heartbeat:${HOST_A}`)),
    `a fresh host must have its record closed: ${JSON.stringify(calls)}`,
  );
  assert.ok(
    calls.some((c) => !c.includes("--resolved") && c.includes(`fleet-heartbeat:${HOST_B}`)),
    "the still-sick sibling must keep being delivered",
  );
  assert.equal(
    calls.some((c) => c.includes("--resolved") && c.includes(`fleet-heartbeat:${HOST_B}`)),
    false,
    "a recovering host must never close its sibling's escalation",
  );
});

test("W1-T3367: the legacy unscoped record is retired once, so #4825 cannot sit open forever", () => {
  const { calls } = runDeliver(`${HOST_A}\tFRESH\n`);
  const legacy = calls.filter((c) => c.includes("--resolved") && /--source fleet-heartbeat(\s|$)/.test(c));
  assert.equal(legacy.length, 1, `the pre-change marker must be retired exactly once: ${JSON.stringify(calls)}`);
});

test("W1-T3367 (falsifier): an EMPTY ledger falls back to the unscoped delivery rather than going silent", () => {
  // The one thing this job may never do is say nothing. If judging died before writing a verdict,
  // there is no per-host record to file and the old shape must still reach a human.
  const { status, calls, stdout } = runDeliver("");
  assert.equal(status, 0);
  assert.match(stdout, /falling back to the unscoped delivery/);
  assert.ok(
    calls.some((c) => c.includes("--source fleet-heartbeat") && c.includes("--title")),
    `the fallback must still file something: ${JSON.stringify(calls)}`,
  );
});

test("a fresh beat carrying UNDELIVERED host-side escalations raises its own arm; a just-spooled one does not", () => {
  const w = runWatch({ branches: HOST_A, stub: `${HOST_A}:60`, spool: `${HOST_A}:UNDELIVERED` });
  assert.equal(w.status, 1, "host-side alerts the daemon could not post are a finding");
  assert.match(w.stderr, /HOST ESCALATIONS UNDELIVERED — 'heartbeat-azure'/);
  assert.equal(w.state, `${HOST_A}\tSPOOL_UNDELIVERED\n`);
  assert.match(w.branchReports[HOST_A] ?? "", /^Condition: HOST ESCALATIONS UNDELIVERED/m);
  const pending = runWatch({ branches: HOST_A, stub: `${HOST_A}:60`, spool: `${HOST_A}:pending` });
  assert.equal(pending.status, 0, "an entry spooled since the last beat waits for the daemon's next tick");
  assert.equal(pending.state, `${HOST_A}\tFRESH\n`);
  const { calls } = runDeliver(`${HOST_A}\tSPOOL_UNDELIVERED\n`, { branchReports: { [HOST_A]: "a\n" } });
  assert.ok(calls.some((c) => c.includes(`fleet-heartbeat:${HOST_A}`) && c.includes("host-side escalations are not reaching GitHub")), JSON.stringify(calls));
});

test("a fresh beat carrying a refused or unfinished session reaper pass raises its own arm; a clean or running one does not", () => {
  const w = runWatch({ branches: HOST_A, stub: `${HOST_A}:60`, reaper: `${HOST_A}:REFUSED` });
  assert.equal(w.status, 1, "a refused reaper pass is a finding");
  assert.match(w.stderr, /SESSION REAPER ALARM — 'heartbeat-azure': REFUSED — REFUSE systemd-logind\.service/);
  assert.equal(w.state, `${HOST_A}\tREAPER_ALARM\n`);
  assert.match(w.branchReports[HOST_A] ?? "", /^Condition: SESSION REAPER ALARM/m);
  assert.equal(runWatch({ branches: HOST_A, stub: `${HOST_A}:60`, reaper: `${HOST_A}:INCOMPLETE` }).state, `${HOST_A}\tREAPER_ALARM\n`);
  for (const quiet of ["ok", "running", "unknown"]) {
    const q = runWatch({ branches: HOST_A, stub: `${HOST_A}:60`, reaper: `${HOST_A}:${quiet}` });
    assert.equal(q.status, 0, `${quiet} is not a finding`);
    assert.equal(q.state, `${HOST_A}\tFRESH\n`);
  }
  const { calls } = runDeliver(`${HOST_A}\tREAPER_ALARM\n`, { branchReports: { [HOST_A]: "a\n" } });
  assert.ok(calls.some((c) => c.includes(`fleet-heartbeat:${HOST_A}`) && c.includes("the session reaper refused or did not finish a pass")), JSON.stringify(calls));
});

test("a fresh beat carrying the launcher's crash-loop marker raises its own arm on a daemon host, under a stale beat only", () => {
  const w = runWatch({ branches: HOST_A, stub: `${HOST_A}:60`, daemonExpectedBranches: HOST_A, crash: HOST_A, stalledBranches: HOST_A });
  assert.equal(w.status, 1, "a crash-looping daemon is a finding even while its beat is fresh");
  assert.match(w.stderr, /DAEMON CRASH LOOP — 'heartbeat-azure': CRASH_LOOP — .*6 consecutive revivals from exit 1/);
  assert.equal(w.state, `${HOST_A}\tCRASH_LOOP\n`, "it outranks the build stall a crash loop also causes");
  assert.match(w.branchReports[HOST_A] ?? "", /^Condition: DAEMON CRASH LOOP/m);
  const stale = runWatch({ branches: HOST_A, stub: `${HOST_A}:9000`, daemonExpectedBranches: HOST_A, crash: HOST_A });
  assert.equal(stale.state, `${HOST_A}\tBEAT_STALE\n`, "a silent machine still leads");
  const noDaemon = runWatch({ branches: HOST_A, stub: `${HOST_A}:60`, crash: HOST_A });
  assert.equal(noDaemon.state, `${HOST_A}\tFRESH\n`, "only a branch expected to run a daemon is armed");
  const { calls } = runDeliver(`${HOST_A}\tCRASH_LOOP\n`, { branchReports: { [HOST_A]: "a\n" } });
  assert.ok(calls.some((c) => c.includes(`fleet-heartbeat:${HOST_A}`) && c.includes("the daemon is crash-looping")), JSON.stringify(calls));
});

// ── W1-T4804: swap, inodes, total size and the janitor's last result ───────────────────────────
// Every value is a number or `unknown` — an unreadable swap must never read as "0 used".

function w1t4804Scratch(files: Record<string, string>): { dir: string; path: (name: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}fleet-heartbeat-w1t4804-`));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body, { mode: 0o755 });
  return { dir, path: (name) => join(dir, name) };
}

test("W1-T18585 criterion 2: the beat publishes the latest full pass's fleet mode and devices and omits them when no such line exists", () => {
  const scratch = w1t4804Scratch({ "host-cleanup.log": "" });
  const path = scratch.path("host-cleanup.log");
  const retention = "rmd-host-cleanup: retention idle 6 h, scratch 6 h, tsx 6 h (tiered)\n";
  const pass = (ts: string, mode: string) => retention +
    (mode ? `rmd-host-cleanup: fleet-transcripts mode=${mode} transcript_days=7 store_dev=8:1 archive_dev=${mode === "archive" ? "8:2" : "none"} state_dev=8:3 scratch_dev=8:4\n` : "") +
    `${ts} rmd-host-cleanup: / 70% -> 69% (1 MB reclaimed this pass)\n` +
    "rmd-host-cleanup: reclaim-total tsx /tmp/cache: reclaimed 0 MB (123 bytes) in 2 entries\n" +
    "rmd-host-cleanup: decision-report /var/log/receipt\n";
  const read = (log: string) => {
    writeFileSync(path, log);
    const beat = runBeat({ env: { RMD_JANITOR_LOGS: path } });
    assert.equal(beat.status, 0, beat.stderr);
    return beat.published;
  };
  const keys = ["mode", "store_dev", "archive_dev", "state_dev", "scratch_dev"].map(key => `janitor_fleet_${key}`);
  try {
    const older = pass("2026-11-23T10:00:00Z", "archive");
    const latest = pass("2026-11-23T11:00:00Z", "delete");
    const unfinished = retention + "rmd-host-cleanup: fleet-transcripts mode=off transcript_days=0 store_dev=unknown archive_dev=none state_dev=unknown scratch_dev=unknown\n";
    const published = read(older + latest + unfinished);
    assert.deepEqual(keys.map(key => field(published, key)), ["delete", "8:1", "none", "8:3", "8:4"]);
    assert.equal(field(published, "janitor_last_ts"), "2026-11-23T11:00:00Z");
    assert.equal(field(published, "janitor_last_removed"), "2");
    assert.equal(field(published, "janitor_last_freed_bytes"), "123");
    assert.equal(field(published, "janitor_phase_1"), "tsx|/tmp/cache|2|123");
    const absent = read(older + pass("2026-11-23T11:00:00Z", "") + unfinished);
    assert.deepEqual(keys.map(key => field(absent, key)), Array(5).fill(undefined));
    assert.equal(field(absent, "janitor_last_ts"), "2026-11-23T11:00:00Z");
    const other = scratch.path("newer.log");
    writeFileSync(path, older);
    writeFileSync(other, pass("2026-11-23T12:00:00Z", ""));
    const acrossLogs = runBeat({ env: { RMD_JANITOR_LOGS: `${path}:${other}` } });
    assert.equal(acrossLogs.status, 0, acrossLogs.stderr);
    assert.deepEqual(keys.map(key => field(acrossLogs.published, key)), Array(5).fill(undefined));
    assert.equal(field(acrossLogs.published, "janitor_last_ts"), "2026-11-23T12:00:00Z");
  } finally { rmSync(scratch.dir, { recursive: true, force: true }); }
});

test("W1-T4804: the heartbeat publishes swap inode and janitor fields or unknown", () => {
  const scratch = w1t4804Scratch({
    "meminfo": "MemTotal: 8000000 kB\nSwapTotal: 29360120 kB\nSwapFree: 28500000 kB\n",
    "host-cleanup.log": [
      "rmd-host-cleanup: / 55% -> 57% (-1 MB reclaimed this pass)",
      "rmd-host-cleanup: / 57% -> 57% (-4 MB reclaimed this pass)",
      "rmd-host-cleanup: WATCH: /home/x/thread_history_1.sqlite 2398 MB",
      "",
    ].join("\n"),
    "dfstub": [
      "#!/usr/bin/env bash",
      'case "$*" in',
      '  *-Pi*) printf "Filesystem Inodes IUsed IFree IUse%% Mounted on\\n/dev/root 1000000 100000 900000 10%% /\\n" ;;',
      '  *) printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/root 30000000 1000 400000 58%% /\\n" ;;',
      "esac",
      "",
    ].join("\n"),
  });
  try {
    const beat = runBeat({
      dfStub: readFileSync(scratch.path("dfstub"), "utf8"),
      env: { RMD_MEMINFO: scratch.path("meminfo"), RMD_JANITOR_LOGS: scratch.path("host-cleanup.log") },
    });
    assert.equal(beat.status, 0, beat.stderr);
    assert.equal(field(beat.published, "swap_total_kb"), "29360120");
    assert.equal(field(beat.published, "swap_used_kb"), String(29360120 - 28500000));
    assert.equal(field(beat.published, "root_fs_total_kb"), "30000000");
    assert.equal(field(beat.published, "root_fs_inodes_free"), "900000");
    assert.equal(field(beat.published, "janitor_log"), scratch.path("host-cleanup.log"));
    assert.equal(field(beat.published, "janitor_last_before"), "57%");
    assert.equal(field(beat.published, "janitor_last_after"), "57%");
    assert.equal(field(beat.published, "janitor_last_freed"), "4MB", "the WATCH line is not the janitor's result");
    assert.equal(field(beat.published, "janitor_last_removed"), "unknown");
    assert.equal(field(beat.published, "janitor_last_freed_bytes"), "unknown");
    assert.match(String(field(beat.published, "janitor_last_ts")), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.match(String(field(beat.published, "consumer_state_kb")), /^[0-9]+$/, "a readable consumer is sized");

    // The macOS shapes: `sysctl vm.swapusage` for swap and the Mac janitor's own line.
    const mac = w1t4804Scratch({
      "sysctl": '#!/usr/bin/env bash\nprintf "total = 7168.00M  used = 5427.25M  free = 1740.75M  (encrypted)\\n"\n',
      "remudero-janitor-mini.log": "janitor (mini): freed ~0 GB; free space 25 GB -> 10 GB\n",
    });
    try {
      const macBeat = runBeat({
        env: { RMD_MEMINFO: join(mac.dir, "absent"), RMD_SYSCTL: mac.path("sysctl"), RMD_JANITOR_LOGS: join(mac.dir, "remudero-janitor-*.log") },
      });
      assert.equal(macBeat.status, 0, macBeat.stderr);
      assert.equal(field(macBeat.published, "swap_total_kb"), String(7168 * 1024));
      assert.equal(field(macBeat.published, "swap_used_kb"), String(Math.round(5427.25 * 1024)));
      assert.equal(field(macBeat.published, "janitor_last_before"), "25GB");
      assert.equal(field(macBeat.published, "janitor_last_after"), "10GB");
      assert.equal(field(macBeat.published, "janitor_last_freed"), "0GB", "a real zero is published as measured");
    } finally {
      rmSync(mac.dir, { recursive: true, force: true });
    }

    // Unreadable everywhere: `unknown`, never a reassuring 0, and an unparseable janitor line too.
    const junk = w1t4804Scratch({ "host-cleanup.log": "rmd-host-cleanup: something -> else entirely\n" });
    try {
      const blind = runBeat({
        dfStub: "#!/usr/bin/env bash\nexit 1\n",
        env: { RMD_MEMINFO: join(junk.dir, "absent"), RMD_SYSCTL: join(junk.dir, "no-sysctl"), RMD_JANITOR_LOGS: join(junk.dir, "host-cleanup.log") },
      });
      assert.equal(blind.status, 0, blind.stderr);
      for (const key of ["swap_used_kb", "swap_total_kb", "root_fs_total_kb", "root_fs_inodes_free", "janitor_last_ts", "janitor_last_before", "janitor_last_after", "janitor_last_freed", "janitor_last_removed", "janitor_last_freed_bytes"]) {
        assert.equal(field(blind.published, key), "unknown", `${key} must be unknown, not invented`);
      }
    } finally {
      rmSync(junk.dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(scratch.dir, { recursive: true, force: true });
  }
});

test("an untimestamped janitor pass keeps its observed time as the log grows", () => {
  const scratch = w1t4804Scratch({
    "host-cleanup.log": "rmd-host-cleanup: / 72% -> 72% (0 MB reclaimed this pass)\nrmd-host-cleanup: reclaim-total: nothing to reclaim in any root this pass\n",
  });
  try {
    const path = scratch.path("host-cleanup.log");
    const state = scratch.path("state");
    mkdirSync(state);
    writeFileSync(join(state, "heartbeat-count.txt"), "1\n");
    const env = { RMD_ROOT: scratch.dir, RMD_JANITOR_LOGS: path };
    const first = runBeat({ env });
    assert.equal(first.status, 0, first.stderr);
    const pass = field(first.published, "janitor_last_ts");
    assert.match(pass ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(field(first.published, "janitor_last_removed"), "0");

    appendFileSync(path, "WATCH: /tmp/still-present is over 100 MB\n");
    const next = new Date(Date.parse(pass!) + 60_000);
    utimesSync(path, next, next);
    const repeated = runBeat({ env });
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.equal(field(repeated.published, "janitor_last_ts"), pass);
  } finally {
    rmSync(scratch.dir, { recursive: true, force: true });
  }
});
