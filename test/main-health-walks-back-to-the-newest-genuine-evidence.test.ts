// Main health derives from the NEWEST main commit with genuine evidence, not from main's head alone.
//
// 2026-10-10: `main.health.observed` read `undetermined` on nearly every pass since ~14:40Z. Merges
// land every few minutes and main's push runs share one concurrency group, so the head's own CI has
// usually not registered yet, was cancelled by the next merge, or (a plan-only merge) skipped every
// required job. Two gaps kept the existing fallback from ever answering:
//   - an all-skipped/vacuous head was never walked past at all;
//   - the fallback read at most five completed runs, and CodeQL, Semgrep, Scorecard and main-tripwire
//     finish minutes before CI, so those five were almost never a CI run.
// A run whose own required jobs were skipped or cancelled must be walked past too, never decide.
// And an old green is reported `stale` once the oldest merge since it has waited longer than main's
// own runs have ever taken to deliver evidence.
//
// The fixtures are routed at the `fetch` level, so the rung's production readers run for real.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fetchCiFailures } from "#src/lib/tick-read-worker.js";
import { buildMainHealthRung, type MainHealthRungDeps } from "../src/lib/main-health-rung.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import { BASE_RED_STOOD_DOWN_STEP, mainLatestRunFromLedger, runSweep, type OpenPrView, type RollupCheckEntry } from "./helpers/sweep-test.js";

const HEAD = "a".repeat(40);
const PARENT = "b".repeat(40);
const GRANDPARENT = "c".repeat(40);
const ELDER = "d".repeat(40);
const NOW = Date.parse("2026-10-10T17:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

type Check = { name: string; status: string; conclusion: string | null; id?: number; details_url?: string };
const check = (name: string, conclusion: string | null): Check => ({ name, conclusion, status: conclusion ? "completed" : "in_progress" });

interface Run {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  run_started_at?: string;
  updated_at?: string;
  run_attempt?: number;
}
const run = (id: number, name: string, head_sha: string, conclusion: string | null, times: Partial<Run> = {}): Run => ({
  id, name, head_sha, status: conclusion ? "completed" : "in_progress", conclusion, ...times,
});

/** GitHub's `commits?sha=` page, newest first, each naming its first parent and its committer time. */
const commitsPage = (commits: ReadonlyArray<[string, number]>) =>
  commits.map(([sha, minutesAgo], i) => ({
    sha,
    parents: commits[i + 1] ? [{ sha: commits[i + 1]![0] }] : [],
    commit: { committer: { date: ago(minutesAgo) } },
  }));

const REQUIRED = ["ci", "test-slow", "coverage-ratchet", "lint-plan"];

interface World {
  head: string;
  headChecks: Check[];
  runs: Run[];
  jobs: Record<number, Check[]>;
  commits: ReadonlyArray<[string, number]>;
  /** Each red shard's log, by name or by `job:<id>`; a shard left out could not be read. */
  logs?: Record<string, string>;
  /** Replaces the fake reader that answers from {@link logs}. */
  readCiFailures?: MainHealthRungDeps["readCiFailures"];
  /** Set when the read of the shard logs throws. */
  logReadError?: string;
  /** The attempt that GitHub names when a run is read by its id. */
  attemptOf?: Record<number, number>;
  /** Set when GitHub's list of runs cannot be read. */
  historyError?: string;
  /** Replaces {@link REQUIRED}. */
  required?: string[];
}

function harness(world: World) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}main-walk-`));
  const rows: Record<string, unknown>[] = [];
  const jobsRead: number[] = [];
  const rung = buildMainHealthRung("o", "r", {
    fetch: async (args) => {
      const path = args[1]!;
      if (path === "repos/o/r") return { default_branch: "main" };
      if (path === "repos/o/r/commits/main") return { sha: world.head };
      if (path.includes("/check-runs?")) return { check_runs: world.headChecks };
      if (path.endsWith("/status")) return { statuses: [] };
      if (path.includes("/actions/runs?")) {
        if (world.historyError !== undefined) throw new Error(world.historyError);
        return { workflow_runs: world.runs };
      }
      const attempt = world.attemptOf?.[Number(/actions\/runs\/(\d+)$/.exec(path)?.[1])];
      if (attempt !== undefined) return { run_attempt: attempt };
      if (path.startsWith("repos/o/r/commits?")) return commitsPage(world.commits);
      const jobsOf = /actions\/runs\/(\d+)\/jobs\?/.exec(path)?.[1];
      if (jobsOf) {
        jobsRead.push(Number(jobsOf));
        return { jobs: (world.jobs[Number(jobsOf)] ?? []).map((job, i) => ({ id: Number(jobsOf) * 100 + i, ...job })) };
      }
      throw new Error(`unrouted: ${path}`);
    },
    issues: { create: () => "https://github.com/o/r/issues/1", listOpen: () => [], closeWithComment: () => {} },
    ledgerPath: join(root, "ledger.ndjson"),
    runId: "MAIN-WALK",
    now: () => NOW,
    log: (step, extra) => {
      rows.push({ step, ...extra });
    },
    readRequiredChecks: () => world.required ?? REQUIRED,
    ...(world.readCiFailures ? { readCiFailures: world.readCiFailures } : world.logs ? { readCiFailures: (rollup: readonly RollupCheckEntry[] | undefined) => {
      if (world.logReadError !== undefined) throw new Error(world.logReadError);
      // As the production reader answers: one entry a check, and a log it could not read is an empty tail with its cause.
      return (rollup ?? []).map(({ name = "", conclusion, externalId }) => {
        const logTail = world.logs![externalId ?? name] ?? world.logs![name] ?? "";
        return { name, conclusion, logTail, ...(logTail === "" ? { logUnavailable: { kind: "fetch-failed" as const, detail: "HTTP 502" } } : { tailSource: "log" as const }) };
      });
    } } : {}),
  });
  return {
    rows,
    jobsRead,
    observe: async () => {
      await rung();
      const observed = rows.filter((r) => r.step === "main.health.observed").at(-1);
      assert.ok(observed, "the observation writes its main.health.observed row");
      return observed;
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** A plan-only merge: every required check on it concluded, but skipped or known-vacuous. */
const VACUOUS_HEAD = [check("ci", "skipped"), check("test-slow", "skipped"), check("coverage-ratchet", "success"), check("lint-plan", "skipped")];
const GREEN_CI = [check("ci", "success"), check("test-slow", "success"), check("coverage-ratchet", "success")];
const RED_CI = [check("ci", "success"), check("test-slow", "failure"), check("coverage-ratchet", "success")];
/** The fast push workflows: complete, but carrying none of ci-gate's required checks. */
const FAST = ["CodeQL", "Semgrep", "OpenSSF Scorecard", "main-tripwire", "Build image (ACR)", "CodeQL"];
const fastRuns = (head: string, firstId: number) => FAST.map((name, i) => run(firstId + i, name, head, "success"));
const fastJobs = (firstId: number) =>
  Object.fromEntries(FAST.map((name, i) => [firstId + i, [check(name === "main-tripwire" ? "main-tripwire" : `${name} scan`, "success")]]));

test("main health: an all-skipped plan-only head walks back to the newest main commit with genuine evidence", async () => {
  const h = harness({
    head: HEAD,
    headChecks: VACUOUS_HEAD,
    runs: [run(3, "CI", HEAD, "success"), run(2, "CI", PARENT, "cancelled"), run(1, "CI", GRANDPARENT, "success")],
    jobs: { 3: VACUOUS_HEAD, 1: GREEN_CI },
    commits: [[HEAD, 2], [PARENT, 4], [GRANDPARENT, 6], [ELDER, 8]],
  });
  try {
    const observed = await h.observe();
    assert.equal(observed.state, "green");
    assert.equal(observed.sha, HEAD);
    assert.equal(observed.decided_by_sha, GRANDPARENT);
    assert.equal(observed.evidence_depth, 2, "the deciding commit is named with how far back it is");
    assert.equal(observed.walked_past_runs, 1, "the head's own all-skipped CI run was walked past, never allowed to decide");
    assert.match(String(observed.reason), new RegExp(`skipped or a known vacuous pass.*latest completed main run \\(${GRANDPARENT}\\) decides`));
  } finally {
    h.cleanup();
  }
});

test("main health: fast workflows crowding the newest completed history never hide main's CI evidence", async () => {
  const world: World = {
    head: HEAD,
    headChecks: [],
    runs: [...fastRuns(HEAD, 20), ...fastRuns(PARENT, 30), run(2, "CI", PARENT, "cancelled"), run(1, "CI", GRANDPARENT, "failure")],
    jobs: { ...fastJobs(20), ...fastJobs(30), 1: RED_CI },
    commits: [[HEAD, 2], [PARENT, 4], [GRANDPARENT, 6], [ELDER, 8]],
  };
  const h = harness(world);
  try {
    const observed = await h.observe();
    assert.equal(observed.state, "red", "a red at the newest-evidence sha is red, though twelve newer runs completed first");
    assert.equal(observed.decided_by_sha, GRANDPARENT);
    assert.equal(observed.evidence_depth, 2);
    assert.deepEqual(observed.failing_checks, ["test-slow"]);
    // A new head: the workflows learned to carry no required check are passed over without a jobs read.
    const QUEUED = "e".repeat(40);
    world.head = QUEUED;
    world.runs = [...fastRuns(QUEUED, 40), ...world.runs];
    world.jobs = { ...world.jobs, ...fastJobs(40) };
    world.commits = [[QUEUED, 1], ...world.commits];
    h.jobsRead.length = 0;
    const next = await h.observe();
    assert.equal(next.state, "red");
    assert.equal(next.evidence_depth, 3);
    assert.deepEqual(h.jobsRead, [1], "only the CI run is read once CodeQL, Semgrep and the rest are known to carry no required check");
  } finally {
    h.cleanup();
  }
});

test("main health: a newer run whose required jobs were skipped or cancelled is walked past, and an older red decides", async () => {
  const h = harness({
    head: HEAD,
    headChecks: [check("ci", null)],
    runs: [
      run(3, "CI", PARENT, "success"),
      run(2, "CI", GRANDPARENT, "failure"),
      run(1, "CI", ELDER, "success"),
    ],
    jobs: {
      3: [check("ci", "skipped"), check("test-slow", "cancelled"), check("coverage-ratchet", "success")],
      2: RED_CI,
      1: GREEN_CI,
    },
    commits: [[HEAD, 1], [PARENT, 3], [GRANDPARENT, 5], [ELDER, 7]],
  });
  try {
    const observed = await h.observe();
    assert.equal(observed.state, "red", "newer pending and vacuous heads never mask the newest genuine red");
    assert.equal(observed.decided_by_sha, GRANDPARENT);
    assert.equal(observed.evidence_depth, 2);
    assert.equal(observed.walked_past_runs, 1);
    assert.deepEqual(observed.failing_checks, ["test-slow"]);
  } finally {
    h.cleanup();
  }
});

test("main health: a green older than main's observed evidence latency reads stale, not green", async () => {
  // The deciding CI run took 20 minutes (bound: twice that, or the longest merge-to-verdict wait).
  const deciding = run(1, "CI", GRANDPARENT, "success", { run_started_at: ago(115), updated_at: ago(95) });
  const world = (parentMinutesAgo: number): World => ({
    head: HEAD,
    headChecks: [],
    runs: [run(3, "CI", HEAD, null), run(2, "CI", PARENT, "cancelled"), deciding],
    jobs: { 1: GREEN_CI },
    commits: [[HEAD, 5], [PARENT, parentMinutesAgo], [GRANDPARENT, 118], [ELDER, 130]],
  });
  const stale = harness(world(100));
  try {
    const observed = await stale.observe();
    assert.equal(observed.state, "stale", "100 minutes unverified is past every wait main's runs have shown");
    assert.equal(observed.decided_by_sha, GRANDPARENT);
    assert.equal(observed.evidence_freshness, "stale");
    assert.equal(observed.evidence_lag_ms, 100 * 60_000);
    assert.equal(observed.evidence_latency_bound_ms, 40 * 60_000);
    assert.equal(typeof observed.merge_cadence_ms, "number");
    assert.match(String(observed.reason), /stale, not green/);
  } finally {
    stale.cleanup();
  }
  const fresh = harness(world(30));
  try {
    const observed = await fresh.observe();
    assert.equal(observed.state, "green", "30 minutes unverified is within main's own observed evidence latency");
    assert.equal(observed.evidence_freshness, "fresh");
  } finally {
    fresh.cleanup();
  }
});

test("base red reads the deciding sha: a PR failing the check main fails at that sha stands down naming it", async () => {
  const pr: OpenPrView = {
    prNumber: 10700, prUrl: "https://github.com/o/r/pull/10700", taskId: "MAIN-WALK",
    headSha: "f".repeat(40), headRefName: "run-unfiled-1", checksState: "red", reviewState: "pending",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(NOW - 60_000).toISOString(),
    ciFailures: [{ name: "test-slow", conclusion: "FAILURE", logTail: "not ok 1 - inherited" }],
  };
  const h = harness({
    head: HEAD,
    headChecks: VACUOUS_HEAD,
    runs: [run(2, "CI", PARENT, "cancelled"), run(1, "CI", GRANDPARENT, "failure")],
    jobs: { 1: RED_CI },
    commits: [[HEAD, 2], [PARENT, 4], [GRANDPARENT, 6]],
  });
  try {
    const observed = await h.observe();
    const rows: Record<string, unknown>[] = [observed];
    const main = mainLatestRunFromLedger(rows);
    assert.equal(main?.sha, HEAD);
    assert.equal(main?.decidedBySha, GRANDPARENT);
    const dispatched: number[] = [];
    await runSweep([pr], {
      ledgerPath: "/dev/null/main-walk", runId: "MAIN-WALK", now: () => NOW,
      readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
      arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
      dispatchFix: (p) => { dispatched.push(p.prNumber); }, updateBranch: () => "updated",
    });
    assert.deepEqual(dispatched, [], "a check main fails at the deciding sha is base red, never a fix");
    const stood = rows.find((r) => r.step === BASE_RED_STOOD_DOWN_STEP);
    assert.equal(stood?.main_sha, HEAD);
    assert.equal(stood?.main_decided_by_sha, GRANDPARENT);
    const reason = String(rows.filter((r) => r.step === "sweep.disposed" && r.pr_number === 10700).at(-1)?.stand_down_reason);
    assert.match(reason, new RegExp(`test-slow also fails on main's latest run \\(${GRANDPARENT}\\)`));
  } finally {
    h.cleanup();
  }
});

const STALLED = ["The action 'Run actions/checkout@3d3c42e' has timed out after 3 minutes.",
  "The action 'Retry the checkout once after a stalled fetch (W1-T13825)' has timed out after 5 minutes."].join("\n");
/** Today's shape: one shard's checkout stalled twice, so the gate that waits for it is red and no test failed. */
const STALLED_CI = [check("ci", "success"), check("test-slow", "success"), check("coverage-ratchet", "failure"), check("coverage-shard (7/24)", "failure")];
const stalledWorld = (over: Partial<World> = {}): World => ({
  head: HEAD, headChecks: STALLED_CI,
  runs: [run(3, "CI", HEAD, "failure"), run(2, "CI", PARENT, "failure"), run(1, "CI", GRANDPARENT, "success")],
  jobs: { 3: STALLED_CI, 2: STALLED_CI, 1: GREEN_CI },
  commits: [[HEAD, 2], [PARENT, 4], [GRANDPARENT, 6], [ELDER, 8]],
  logs: { "coverage-shard (7/24)": STALLED }, ...over,
});
const observeOnce = async (world: World) => { const h = harness(world); try { return await h.observe(); } finally { h.cleanup(); } };

test("main stalled checkout criterion 1: a main run red only because a shard's checkout stalled is walked past and older evidence decides", async () => {
  const observed = await observeOnce(stalledWorld());
  assert.deepEqual([observed.state, observed.decided_by_sha, observed.failing_checks], ["green", GRANDPARENT, []]);
  assert.equal(observed.stalled_checkout_runs, 2, "the head's run and its parent's are both counted");
});

/** A check of the head as GitHub lists it: it names the run that it belongs to. */
const ofRun = (id: number, checks: readonly Check[]) => checks.map((entry, i) =>
  ({ ...entry, details_url: `https://github.com/o/r/actions/runs/${id}/job/${id * 100 + i}` }));
const walked = (observed: Record<string, unknown>) => [observed.state, observed.decided_by_sha, observed.failing_checks, observed.stalled_checkout_runs];

test("main stalled checkout criterion 1: another workflow's check or re-run on the same commit does not keep a stalled run red", async () => {
  const head = (...others: Check[]) => ({ headChecks: [...ofRun(3, STALLED_CI), ...ofRun(9, others)] });
  const other = (attempt: number) => ({ ...run(9, "CodeQL", HEAD, "success"), run_attempt: attempt });
  const runs = stalledWorld().runs;
  for (const [why, over] of [
    ["control: the stalled run alone", head()],
    ["an hourly watch failed", head(check("heartbeat-watch", "failure"))],
    ["a newer push cancelled another workflow", head(check("security-policy-producer", "cancelled"))],
    ["another workflow was re-run", { ...head(check("Analyze (python)", "success")), runs: [other(2), ...runs] }],
  ] as Array<[string, Partial<World>]>) {
    assert.deepEqual(walked(await observeOnce(stalledWorld(over))), ["green", GRANDPARENT, [], 2], why);
  }
  for (const [why, over] of [
    ["another gate's shard failed in the same run", { headChecks: ofRun(3, [...STALLED_CI, check("test-slow-shard (2/9)", "failure")]) }],
    ["a failed shard that names no run", { headChecks: [...ofRun(3, STALLED_CI), check("test-slow-shard (2/9)", "failure")] }],
    ["the stalled run itself was re-run", { ...head(), runs: [{ ...runs[0]!, run_attempt: 2 }, ...runs.slice(1)] }],
  ] as Array<[string, Partial<World>]>) {
    const observed = await observeOnce(stalledWorld(over));
    assert.deepEqual([observed.state, observed.decided_by_sha], ["red", HEAD], why);
  }
  assert.equal((await observeOnce(stalledWorld(head(check("main-tripwire", "failure"))))).state, "red", "the tripwire still turns main red");
});

test("main stalled checkout criterion 1: a stalled run that GitHub's list of runs leaves out is read by its id", async () => {
  const late = { headChecks: ofRun(3, STALLED_CI), runs: stalledWorld().runs.slice(1) };
  assert.deepEqual(walked(await observeOnce(stalledWorld({ ...late, attemptOf: { 3: 1 } }))), ["green", GRANDPARENT, [], 2], "the list is late");
  for (const [why, over] of [["a second attempt", { attemptOf: { 3: 2 } }], ["the run cannot be read", {}]] as Array<[string, Partial<World>]>) {
    assert.deepEqual((await observeOnce(stalledWorld({ ...late, ...over }))).state, "red", why);
  }
  const unlisted = await observeOnce(stalledWorld({ ...late, attemptOf: { 3: 1 }, historyError: "gh: HTTP 502" }));
  assert.deepEqual([unlisted.state, unlisted.failing_checks, unlisted.stalled_checkout_runs], ["undetermined", [], 1], "no older run can be read to decide");
});

test("main stalled checkout criterion 1: a stalled head is counted and walked past when its own jobs cannot be read", async () => {
  const jobs = { 2: STALLED_CI, 1: GREEN_CI } as World["jobs"];
  Object.defineProperty(jobs, 3, { get: () => { throw new Error("gh: HTTP 502"); } });
  assert.deepEqual(walked(await observeOnce(stalledWorld({ headChecks: ofRun(3, STALLED_CI), jobs }))), ["green", GRANDPARENT, [], 2]);
});

test("main stalled checkout criterion 1: a stalled run is walked past when the list of required checks cannot be read", async () => {
  const observed = await observeOnce(stalledWorld({ headChecks: ofRun(3, STALLED_CI), required: [] }));
  assert.deepEqual([observed.state, observed.decided_by_sha, observed.stalled_checkout_runs], ["green", GRANDPARENT, 2]);
});

test("main stalled checkout criterion 2: an older real red still stands behind a stalled run", async () => {
  const observed = await observeOnce(stalledWorld({ jobs: { 3: STALLED_CI, 2: RED_CI, 1: GREEN_CI } }));
  assert.deepEqual([observed.state, observed.decided_by_sha, observed.failing_checks], ["red", PARENT, ["test-slow"]]);
});

test("main stalled checkout criterion 3: a run with any other cause or an unread shard log is red as before", async () => {
  const second = [...STALLED_CI, check("coverage-shard (9/24)", "failure")];
  const both = { "coverage-shard (7/24)": STALLED, "coverage-shard (9/24)": STALLED };
  const ciShard = check("ci-shard (3/8)", "failure");
  const without = (name: string) => STALLED_CI.filter((entry) => entry.name !== name);
  for (const [why, over] of [
    ["another shard failed a test", { headChecks: second, logs: { "coverage-shard (7/24)": STALLED, "coverage-shard (9/24)": "not ok 1 - real" } }],
    ["another shard's log could not be read", { headChecks: second, logs: { "coverage-shard (7/24)": STALLED } }],
    ["another gate is red", { headChecks: [...STALLED_CI, check("lint-plan", "failure")] }],
    ["another shard timed out", { headChecks: [...STALLED_CI, check("coverage-shard (9/24)", "timed_out")], logs: both }],
    ["no shard is named", { headChecks: STALLED_CI.slice(0, 3) }],
    ["another gate's shard failed while that gate is queued", { headChecks: [...without("ci"), check("ci", null), ciShard] }],
    ["another gate's shard failed before that gate registered", { headChecks: [...without("ci"), ciShard] }],
    ["another gate's shard failed and that gate was cancelled", { headChecks: [...without("ci"), check("ci", "cancelled"), ciShard] }],
    ["a check that is not required failed", { headChecks: [...STALLED_CI, check("test-slow-plan", "failure")] }],
    ["a sibling shard still runs", { headChecks: [...STALLED_CI, check("coverage-shard (9/24)", null)] }],
    ["the gate itself timed out", { headChecks: [...without("coverage-ratchet"), check("coverage-ratchet", "timed_out")] }],
    ["an earlier attempt of the run is hidden", { runs: [{ ...run(3, "CI", HEAD, "failure"), run_attempt: 2 }, run(1, "CI", GRANDPARENT, "success")] }],
    ["the head's second attempt has unreadable jobs", { jobs: { 1: GREEN_CI }, runs: [{ ...run(3, "CI", HEAD, "failure"), run_attempt: 2 }, run(1, "CI", GRANDPARENT, "success")] }],
    ["the reader answers nothing", { readCiFailures: () => undefined }],
    ["the head's run is not in the history", { runs: [run(1, "CI", GRANDPARENT, "success")] }],
  ] as Array<[string, Partial<World>]>) {
    const observed = await observeOnce(stalledWorld(over));
    assert.deepEqual([observed.state, observed.decided_by_sha], ["red", HEAD], why);
  }
});

test("main stalled checkout criterion 3: an older run that a re-run or a full page of jobs leaves unclear stays red", async () => {
  const page = [...STALLED_CI, ...Array.from({ length: 100 - STALLED_CI.length }, (_, i) => check(`job ${i}`, "success"))];
  const again = { runs: [run(3, "CI", HEAD, "failure"), { ...run(2, "CI", PARENT, "failure"), run_attempt: 2 }, run(1, "CI", GRANDPARENT, "success")] };
  for (const [why, over, state] of [
    ["a second attempt", again, "red"],
    ["a full page of jobs", { jobs: { 3: STALLED_CI, 2: page, 1: GREEN_CI } }, "red"],
    ["control: one job fewer than a page", { jobs: { 3: STALLED_CI, 2: page.slice(0, 99), 1: GREEN_CI } }, "green"],
  ] as Array<[string, Partial<World>, string]>) {
    const observed = await observeOnce(stalledWorld(over));
    assert.deepEqual([observed.state, observed.decided_by_sha], [state, state === "red" ? PARENT : GRANDPARENT], why);
  }
});

test("main stalled checkout criterion 3: one run's stall does not answer for another run of the same commit", async () => {
  const jobs = (id: number) => STALLED_CI.map((entry) => entry.name.startsWith("coverage-shard") ? { ...entry, id } : entry);
  const observed = await observeOnce(stalledWorld({
    runs: [run(3, "CI", HEAD, "failure"), run(4, "CI", PARENT, "failure"), run(2, "CI", PARENT, "failure"), run(1, "CI", GRANDPARENT, "success")],
    jobs: { 3: STALLED_CI, 4: jobs(74), 2: jobs(72), 1: GREEN_CI },
    logs: { "coverage-shard (7/24)": STALLED, "job:72": "not ok 1 - real" },
  }));
  assert.deepEqual([observed.state, observed.decided_by_sha], ["red", PARENT]);
});

test("main stalled checkout criterion 3: a second cause that only the shard's annotations name keeps the run red", async () => {
  const lost = "The hosted runner lost communication with the server.";
  const world = (annotations: string[], logTail = STALLED) => stalledWorld({ readCiFailures: (rollup) => (rollup ?? []).map(({ name = "", conclusion }) =>
    ({ name, conclusion, logTail, tailSource: "log" as const, annotations: annotations.map((message) => ({ message, from_passing_test: false })) })) });
  assert.equal((await observeOnce(world([...STALLED.split("\n"), lost]))).state, "red");
  assert.equal((await observeOnce(world(STALLED.split("\n")))).state, "green", "control: the stall's own annotations");
  assert.equal((await observeOnce(world(STALLED.split("\n"), STALLED.split("\n")[0]))).state, "red", "a log cut short is not completed from the annotations");
});

test("main stalled checkout criterion 3: a stalled shard whose log could not be read is red only until the log is read", async () => {
  const world = stalledWorld({ logs: { "coverage-shard (7/24)": "" } });
  const h = harness(world);
  try {
    const unread = await h.observe();
    assert.deepEqual([unread.state, unread.decided_by_sha], ["red", HEAD], "an unread log is never taken for a stall");
    world.logs = { "coverage-shard (7/24)": STALLED };
    const read = await h.observe();
    assert.deepEqual([read.state, read.decided_by_sha], ["green", GRANDPARENT], "one failed read does not decide the later passes");
  } finally {
    h.cleanup();
  }
});

test("main stalled checkout criterion 3: annotations that name the stall do not stand in for a shard log that could not be read", async () => {
  // The production reader over one shard: GitHub annotates both timeouts, and the job log answers only once it is readable.
  let readable = false;
  const h = harness(stalledWorld({ readCiFailures: (rollup) =>
    fetchCiFailures("o", "r", (rollup ?? []).map((entry) => ({ ...entry, detailsUrl: "https://github.com/o/r/actions/runs/3/job/77" })), 60, {
      fetchAnnotations: () => STALLED.split("\n"),
      fetchJobLog: () => {
        if (!readable) throw new Error("gh: HTTP 502");
        return ["[command]/usr/bin/git version", ...STALLED.split("\n").map((line) => `##[error]${line}`)].join("\n");
      },
    }) }));
  try {
    const unread = await h.observe();
    assert.deepEqual([unread.state, unread.decided_by_sha], ["red", HEAD], "the log may name another cause");
    readable = true;
    const read = await h.observe();
    assert.deepEqual([read.state, read.decided_by_sha], ["green", GRANDPARENT], "the shard's own log shows the stall");
  } finally {
    h.cleanup();
  }
});

test("main stalled checkout criterion 3: a shard log read that throws is logged and leaves the run red", async () => {
  const h = harness(stalledWorld({ logReadError: "gh: HTTP 502" }));
  try {
    const observed = await h.observe();
    assert.deepEqual([observed.state, observed.decided_by_sha], ["red", HEAD]);
    const unread = h.rows.filter((row) => row.step === "main.health.ci_evidence_unreadable" && row.sha === HEAD);
    assert.ok(unread.length > 0 && unread.every((row) => String(row.error).includes("gh: HTTP 502")), "the unread log is named");
  } finally {
    h.cleanup();
  }
});
