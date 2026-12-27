// W1-T19416: seven alarms said a required check was cancelled twice on one head while GitHub showed that it was
// cancelled once and that its re-run had already passed. The alarm now reads the check's attempts first.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  buildSweepEffects,
  checkRequeueRequest,
  CHECK_REQUEUE_STEP,
  RERUN_RESULT_WAIT_MS,
  runSweep,
  secondCancellationFinding,
  type OpenPrView,
  type RollupCheckEntry,
  type SweepDeps,
} from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-27T13:09:12Z");
const SHARD = "coverage-shard (7/24)";
const HEAD = "7a5e0c1d".padEnd(40, "0");
const FIRST_JOB = "120000000001";
const SECOND_JOB = "120000000002";
const at = (msBeforeNow: number) => new Date(NOW - msBeforeNow).toISOString();
const MINUTE = 60_000;

/** One attempt of the shard, as the all-attempts listing reports it. */
function attempt(jobId: string, conclusion: string | undefined, startedMsAgo: number): RollupCheckEntry {
  return { name: SHARD, status: conclusion === undefined ? "IN_PROGRESS" : "COMPLETED", ...(conclusion === undefined ? {} : { conclusion }),
    detailsUrl: `https://github.com/craigoley/remudero/actions/runs/900/job/${jobId}`, workflowRunId: 900, workflowId: 5,
    startedAt: at(startedMsAgo) };
}
const firstCancelled = attempt(FIRST_JOB, "CANCELLED", 10 * MINUTE);

/** Both callers of the alarm: the plan-only route and the CI fix route. */
const ROUTES = [{ route: "plan-only", isPlanFiling: true }, { route: "ci", isPlanFiling: false }] as const;

function view(isPlanFiling: boolean): OpenPrView {
  return {
    prNumber: 24742, prUrl: "https://github.com/craigoley/remudero/pull/24742", headSha: HEAD,
    headRefName: isPlanFiling ? "machine-judge-garden-1798370000000" : "run-W1-T19416-1798370000000",
    reviewState: isPlanFiling ? "pending" : "none", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: at(MINUTE), autoMergeArmed: false,
    ...(isPlanFiling ? { isPlanFiling: true, planFilingSource: "github-files" as const } : { taskId: "W1-T19416" }),
    redRequiredChecks: [SHARD],
    cancelledRequiredChecks: [{ name: SHARD, jobId: FIRST_JOB, runAttempt: 1 }],
    ciFailures: [{ name: SHARD, conclusion: "CANCELLED", logTail: "" }],
  };
}

/** One real sweep pass over a check whose one re-run was asked for `requestedMsAgo` before it. */
async function pass(isPlanFiling: boolean, requestedMsAgo: number,
  readCheckAttempts: SweepDeps["readCheckAttempts"],
  over: { view?: Partial<OpenPrView>; unrecorded?: boolean; requeueCheck?: SweepDeps["requeueCheck"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19416-`));
  try {
    const ledgerPath = join(root, "ledger.ndjson");
    const rows: Record<string, unknown>[] = [];
    const issues: Array<{ title: string; body: string }> = [];
    const effects = buildSweepEffects({
      owner: "craigoley", repo: "remudero", config: { root, claudeBin: "/bin/true" }, ledgerPath, runId: "SWEEP-W1-T19416",
      plan: { tasks: [], byId: new Map() }, log: () => {},
      issuesImpl: { create: (title: string, body: string) => {
        issues.push({ title, body });
        return "https://github.com/craigoley/remudero/issues/1";
      } },
    } as unknown as Parameters<typeof buildSweepEffects>[0]);
    const seed = over.unrecorded ? [] : [{ step: CHECK_REQUEUE_STEP, ts: at(requestedMsAgo), pr_number: 24742, head_sha: HEAD, check_name: SHARD, job_id: FIRST_JOB }];
    const deps: SweepDeps = {
      arm: () => {}, close: () => {}, escalate: () => {},
      dispatchFix: () => assert.fail("a cancelled check never spends a fix strike"),
      requeueCheck: over.requeueCheck ?? (() => assert.fail("the one re-run is already spent")),
      escalateCancelledCheck: effects.escalateCancelledCheck,
      ...(readCheckAttempts ? { readCheckAttempts } : {}),
      readLedger: () => [...seed, ...rows], appendLine: (_path, row) => { rows.push(row); },
      ledgerPath, runId: "SWEEP-W1-T19416", now: () => NOW,
    };
    await runSweep([{ ...view(isPlanFiling), ...over.view }], deps);
    const said = rows.filter((row) => row.pr_number === 24742).map((row) => String(row.reason ?? "")).join("\n");
    return { issues, said, blocker: rows.filter((row) => row.step === "sweep.disposed").at(-1)?.blocker };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T19416 criterion 1: no alarm opens when a fresh read shows the second attempt passed or is still running", async () => {
  for (const { route, isPlanFiling } of ROUTES) {
    for (const [conclusion, word] of [["SUCCESS", "SUCCESS"], ["FAILURE", "FAILURE"], [undefined, "IN_PROGRESS"]] as const) {
      const { issues, said, blocker } = await pass(isPlanFiling, 40 * MINUTE,
        async () => [attempt(SECOND_JOB, conclusion, 3 * MINUTE), firstCancelled]); // GitHub lists the newest first
      assert.deepEqual(issues, [], `${route} ${word}`);
      if (isPlanFiling) assert.equal(blocker, "awaiting-ci", "nothing was escalated");
      assert.match(said, new RegExp(`its newest attempt is ${word}, not cancelled`), `${route} ${word}`);
    }
  }
});

test("W1-T19416 criterion 2: two cancelled attempts still open the alarm and the reason names both attempts", async () => {
  for (const { route, isPlanFiling } of ROUTES) {
    const { issues, said } = await pass(isPlanFiling, 4 * MINUTE,
      async () => [firstCancelled, attempt(SECOND_JOB, "CANCELLED", 3 * MINUTE)]);
    assert.equal(issues.length, 1, route);
    assert.match(issues[0]!.title, /cancelled twice on the same head/, route);
    assert.match(issues[0]!.body, new RegExp(`cancelled attempts: job ${FIRST_JOB}, job ${SECOND_JOB}`), route);
    assert.match(said, /escalated "coverage-shard \(7\/24\)"/, route);
  }
});

test("W1-T19416 criterion 3: attempts that stay unreadable open the alarm after the wait and it says so", async () => {
  const unreadable: Array<[NonNullable<SweepDeps["readCheckAttempts"]>, string]> = [
    [async () => undefined, ""],
    [async () => { throw new Error("HTTP 502"); }, " (HTTP 502)"],
    [() => { throw new Error("HTTP 502"); }, " (HTTP 502)"],
  ];
  for (const { route, isPlanFiling } of ROUTES) {
    for (const [read, cause] of unreadable) {
      const early = await pass(isPlanFiling, RERUN_RESULT_WAIT_MS - MINUTE, read);
      assert.deepEqual(early.issues, [], route);
      assert.match(early.said, /the check's attempts could not be read yet/, route);
      const late = await pass(isPlanFiling, RERUN_RESULT_WAIT_MS, read);
      assert.equal(late.issues.length, 1, route);
      assert.ok(late.issues[0]!.body.includes(`the check's attempts could not be read${cause}.`), `${route}: the cause of a failed read is named`);
      assert.doesNotMatch(late.issues[0]!.title, /cancelled twice/, `${route}: nobody saw a second cancellation`);
    }
  }
});

test("W1-T19416 criterion 4: a second attempt that never started opens the alarm after the wait and it says so", async () => {
  for (const { route, isPlanFiling } of ROUTES) {
    const early = await pass(isPlanFiling, RERUN_RESULT_WAIT_MS - MINUTE, async () => [firstCancelled]);
    assert.deepEqual(early.issues, [], route);
    assert.match(early.said, /a second attempt never started yet/, route);
    const late = await pass(isPlanFiling, RERUN_RESULT_WAIT_MS, async () => [firstCancelled]);
    assert.equal(late.issues.length, 1, route);
    assert.match(late.issues[0]!.body, /a second attempt never started/, route);
    assert.doesNotMatch(late.issues[0]!.title, /cancelled twice/, route);
  }
});

test("W1-T19416: a run cancelled before the re-run was asked for is not the re-run's own cancellation", () => {
  const request = { atMs: NOW - MINUTE, jobId: FIRST_JOB };
  const older = attempt("119999999999", "CANCELLED", 20 * MINUTE);
  assert.equal(secondCancellationFinding(SHARD, [older, firstCancelled], request, NOW).alarm, false,
    "the newest cancelled attempt is the job the re-run was asked for");
  assert.equal(secondCancellationFinding(SHARD, [older, firstCancelled], undefined, NOW).alarm, true,
    "a re-run nobody recorded is a wait that is over");
  assert.deepEqual(secondCancellationFinding(SHARD, [], request, NOW).alarm, false);
  const gone = secondCancellationFinding(SHARD, [], { ...request, atMs: NOW - RERUN_RESULT_WAIT_MS }, NOW);
  assert.ok(gone.alarm && gone.kind === "rerun-unconfirmed" && /lists no attempt/.test(gone.reason));
});

test("W1-T19416: a re-run that was itself cancelled is named as cancelled, not as never started", async () => {
  for (const { route, isPlanFiling } of ROUTES) {
    const { issues } = await pass(isPlanFiling, 4 * MINUTE,
      async () => [attempt(FIRST_JOB, "FAILURE", 10 * MINUTE), attempt(SECOND_JOB, "CANCELLED", 3 * MINUTE)]);
    assert.equal(issues.length, 1, `${route}: the re-run has ended, so there is nothing to wait for`);
    assert.match(issues[0]!.body, new RegExp(`the re-run, job ${SECOND_JOB}, was cancelled; before it, job ${FIRST_JOB} was FAILURE`), route);
    assert.doesNotMatch(issues[0]!.title, /cancelled twice/, route);
  }
});

test("W1-T19416: two checks of one name, each cancelled once, open no alarm in the pass that re-runs them", async () => {
  const other = { ...attempt("120000000007", "CANCELLED", 9 * MINUTE), workflowRunId: 901, workflowId: 6,
    detailsUrl: "https://github.com/craigoley/remudero/actions/runs/901/job/120000000007" };
  for (const { route, isPlanFiling } of ROUTES) {
    const rerun: Array<string | undefined> = [];
    let reads = 0;
    const { issues } = await pass(isPlanFiling, 0, async () => { reads += 1; return [firstCancelled, other]; }, {
      unrecorded: true, requeueCheck: (_pr, check) => { rerun.push(check.jobId); return true; },
      view: { cancelledRequiredChecks: [{ name: SHARD, jobId: FIRST_JOB, runAttempt: 1 }, { name: SHARD, jobId: "120000000007", runAttempt: 1 }] },
    });
    assert.ok(rerun.length > 0, route);
    assert.deepEqual(issues, [], route);
    assert.ok(reads <= 1, route);
  }
});

test("W1-T19416: one pass reads a head's attempts once, whatever number of its checks read as cancelled again", async () => {
  const names = [SHARD, "coverage-shard (8/24)", "coverage-shard (9/24)"];
  for (const { route, isPlanFiling } of ROUTES) {
    let reads = 0;
    const { issues } = await pass(isPlanFiling, 0, async () => {
      reads += 1;
      return names.map((name) => ({ ...attempt(SECOND_JOB, "SUCCESS", MINUTE), name }));
    }, { unrecorded: true, view: { redRequiredChecks: names,
      cancelledRequiredChecks: names.map((name) => ({ name, jobId: FIRST_JOB, runAttempt: 2 })),
      ciFailures: names.map((name) => ({ name, conclusion: "CANCELLED", logTail: "" })) } });
    assert.equal(reads, 1, route);
    assert.deepEqual(issues, [], route);
  }
});

test("W1-T19416: cancellations of two producers, or one attempt listed under two job ids, are not a second cancellation", () => {
  const request = { atMs: NOW - MINUTE, jobId: FIRST_JOB };
  const otherWorkflow = { ...attempt("120000000007", "CANCELLED", 9 * MINUTE), workflowRunId: 901, workflowId: 6 };
  assert.equal(secondCancellationFinding(SHARD, [firstCancelled, otherWorkflow], request, NOW).alarm, false);
  assert.equal(secondCancellationFinding(SHARD, [firstCancelled, attempt(SECOND_JOB, "CANCELLED", 10 * MINUTE)], request, NOW).alarm, false);
});

test("W1-T19416: the newest re-run row of the check dates the wait, and an unreadable time ends it", () => {
  const row = (over: Record<string, unknown>) => ({ step: CHECK_REQUEUE_STEP, head_sha: HEAD, check_name: SHARD, ...over });
  assert.deepEqual(checkRequeueRequest([row({ ts: at(9), job_id: "1" }), row({ ts: at(5), job_id: "2" }), row({ ts: at(1), check_name: "other" })],
    HEAD, SHARD), { atMs: NOW - 5, jobId: "2" });
  assert.deepEqual(checkRequeueRequest([row({ ts: "not a time" })], HEAD, SHARD), {});
  assert.equal(checkRequeueRequest([], HEAD, SHARD), undefined);
  assert.equal(secondCancellationFinding(SHARD, [firstCancelled], {}, NOW).alarm, true);
});

test("W1-T19416: the production reader lists every attempt and asks past the stored copy", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19416-read-`));
  try {
    const asked: Array<{ path: string; fresh: unknown }> = [];
    const effects = buildSweepEffects({
      owner: "craigoley", repo: "remudero", config: { root, claudeBin: "/bin/true" }, ledgerPath: join(root, "ledger.ndjson"),
      runId: "SWEEP-W1-T19416", plan: { tasks: [], byId: new Map() }, log: () => {},
      // The rollup reader asks for the newest-only listing; the effect answers that request from every attempt.
      restRollupForImpl: async (owner: string, repo: string, sha: string, read: (args: string[]) => Promise<unknown>) => {
        const listing = await read(["api", `repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`]) as
          { check_runs: Array<{ name: string; conclusion: string }> };
        return listing.check_runs.map(({ name, conclusion }) => ({ name, conclusion: conclusion.toUpperCase() }));
      },
      readJsonImpl: async (args: string[], opts?: { fresh?: boolean }) => {
        asked.push({ path: args[1]!, fresh: opts?.fresh });
        return { total_count: 2, check_runs: [
          { id: 1, name: SHARD, status: "completed", conclusion: "cancelled", started_at: at(10 * MINUTE) },
          { id: 2, name: SHARD, status: "completed", conclusion: "success", started_at: at(3 * MINUTE) }] };
      },
    } as unknown as Parameters<typeof buildSweepEffects>[0]);
    const attempts = await effects.readCheckAttempts!(view(false));
    assert.deepEqual(attempts?.map((entry) => entry.conclusion), ["CANCELLED", "SUCCESS"]);
    assert.deepEqual(asked.map(({ path, fresh }) => [path.includes("filter=all"), fresh]), [[true, true]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
