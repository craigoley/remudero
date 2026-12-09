import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { economicsGaps } from "#src/lib/fix-round-economics.js";
import { withTempDir } from "#src/lib/tmp.js";
import { runFixRung, type ReviewRunResult } from "#test/helpers/run-task-test.js";

// W1-T16416: the sweep judges most fix rounds before dispatch and hands the rung its verdict. The rung priced only the
// rounds it judged itself, so a sweep-judged round wrote neither fix.round_economics nor fix.round_economics_unmeasured.

const MIN = 60_000;
let n = 0;
const ts = () => new Date(Date.parse("2026-12-09T00:00:00.000Z") + ++n * 1000).toISOString();
const taskId = "W1-T16416";
const prNumber = 21929;
const prUrl = `https://github.com/acme/remudero/pull/${prNumber}`;
const claims = ["claim-0", "claim-1"];
/** Two build runs, one merged, plus one review: enough for the lane costs. */
const builds = () => [
  ...[0, 1].flatMap(i => [
    { ts: ts(), step: "run.start", run_id: `b${i}`, task_id: `W1-T${i}` },
    { ts: ts(), step: "verdict", run_id: `b${i}`, task_id: `W1-T${i}`, worker_duration_ms: 40 * MIN },
    ...(i === 0 ? [{ ts: ts(), step: "verdict.merged", task_id: `W1-T${i}` }] : []),
  ]),
  { ts: ts(), step: "review.reviewer", run_id: "rv", worker_duration_ms: 10 * MIN },
];
/** A merged lane PR, then this PR's two completed review rounds, then the sweep's judgment of the next one. */
const history = () => [
  { ts: ts(), step: "fix.dispatch", pr_number: 10, round_id: "p10r1", ci_failures: [{ check: "a" }] },
  { ts: ts(), step: "fix.done", pr_number: 10, round_id: "p10r1", worker_duration_ms: 6 * MIN },
  { ts: ts(), step: "pr.terminal", pr_number: 10, state: "merged" },
  ...["r1", "r2"].flatMap(round_id => [
    { ts: ts(), step: "fix.dispatch", task_id: taskId, pr_number: prNumber, round_id, head_sha: "head-0", mode: "reviewer-unmet", unmet_claims: claims },
    { ts: ts(), step: "fix.done", task_id: taskId, pr_number: prNumber, round_id, head_sha: "head-0", worker_duration_ms: MIN },
  ]),
];
const sweepJudgment = { ts: "2026-12-09T08:54:31.000Z", step: "fix.progress_judged", run_id: "DAEMON-1", pr_number: prNumber,
  head_sha: "head-0", site: "fix-strike", verdict: "continue", reason: "the sweep admitted this round",
  input_key: "sweep-input-key", judged_at: "2026-12-09T08:54:31.000Z" };

/** A sweep-judged rung on two unmet claims: each worker clears one, and the rung judges the second round itself. */
async function rung(ledger: Record<string, unknown>[]) {
  return withTempDir("w1-t16416", async root => {
    const rows: Record<string, unknown>[] = [];
    const mount = { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 };
    let workers = 0;
    const review = (remaining: number): ReviewRunResult => ({
      state: remaining ? "failure" : "success", headSha: `head-${2 - remaining}`,
      criteria: claims.slice(0, remaining).map(claim => ({ claim, proof: "unit test: claim", met: false, reason: "unmet",
        proof_exec: "executed_fail" })),
      testTheater: false, summary: "review", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      reviewerOutcome: "success",
    });
    const outcome = await runFixRung({ taskId, runId: "rung-priced", task: { id: taskId, title: "priced" },
      prUrl, branch: `run-${taskId}-1`, worktreePath: root, initialSessionId: "session", mount,
      settingsFile: "settings/worker.json", config: {} as never, budgetUsd: 1, strikeCap: 5, initialReview: review(2),
      progressDecision: { verdict: "continue", reason: "the sweep admitted this round" },
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: root, reviewerMount: mount },
      escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
      deps: {
        fixProgressJudge: async () => ({ verdict: "continue", reason: "one fewer unmet criterion" }),
        spawn: async () => {
          workers++;
          return { sessionId: "session", costUsd: 0, numTurns: 1, text: "fixed", blocks: [], stderr: "",
            subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false };
        },
        waitForCiGreen: async () => "green", runReview: async () => review(2 - workers),
        fetchPrBody: async () => `Remudero-Task: ${taskId}`, fetchPrDiffFiles: async () => [], push: () => {},
        issues: { create: () => "https://github.com/acme/remudero/issues/1" },
        ledgerPath: join(root, "ledger.ndjson"), ledgerLines: () => [...ledger, ...rows],
        log: (step, fields) => { rows.push({ ...fields, step }); }, say: () => {}, account: r => r,
      },
    });
    return { outcome, rows, workers };
  });
}
const priced = (rows: Record<string, unknown>[]) =>
  rows.filter(row => row.step === "fix.round_economics" || row.step === "fix.round_economics_unmeasured");

test("W1-T16416 criterion 1: a round entered with a sweep progressDecision is priced and linked to the sweep's judgment", async () => {
  const { rows } = await rung([...history(), ...builds(), sweepJudgment]);
  const sweepPriced = priced(rows).filter(row => row.input_key === "sweep-input-key");
  assert.equal(sweepPriced.length, 1, rows.map(row => row.step).join(", "));
  assert.equal(sweepPriced[0]!.step, "fix.round_economics");
  assert.equal(sweepPriced[0]!.judged_verdict, "continue");
  assert.equal(sweepPriced[0]!.judged_at, sweepJudgment.judged_at);
  assert.equal(sweepPriced[0]!.site, "fix-strike");
  assert.equal(sweepPriced[0]!.head_sha, "head-0");
  assert.equal(sweepPriced[0]!.stall_depth, 2);
  // A ledger the economics cannot price still says so for the sweep's judgment.
  const unpriced = await rung([sweepJudgment]);
  const unmeasured = priced(unpriced.rows).filter(row => row.input_key === "sweep-input-key");
  assert.equal(unmeasured.length, 1);
  assert.equal(unmeasured[0]!.step, "fix.round_economics_unmeasured");
  assert.equal(unmeasured[0]!.judged_verdict, "continue");
  assert.deepEqual(unmeasured[0]!.missing, economicsGaps([sweepJudgment]));
});

test("W1-T16416 criterion 2: a later round in the same rung writes no second economics row for that sweep judgment", async () => {
  const { rows, workers } = await rung([...history(), ...builds(), sweepJudgment]);
  assert.equal(workers, 2);
  assert.equal(priced(rows).filter(row => row.input_key === "sweep-input-key").length, 1);
  // The second round is the rung's own judgment, priced under its own key.
  const own = rows.filter(row => row.step === "fix.progress_judged");
  assert.equal(own.length, 1);
  const ownPriced = priced(rows).filter(row => row.input_key !== "sweep-input-key");
  assert.equal(ownPriced.length, 1);
  assert.equal(ownPriced[0]!.input_key, own[0]!.input_key);
});

test("W1-T16416 criterion 3: invariant:outcome-unchanged — a sweep-judged round's dispatch and outcome are as before", async () => {
  const pricedRun = await rung([...history(), ...builds(), sweepJudgment]);
  const unpricedRun = await rung([sweepJudgment]);
  assert.equal(pricedRun.outcome.outcome, "fixed");
  assert.equal(unpricedRun.outcome.outcome, pricedRun.outcome.outcome);
  assert.equal(unpricedRun.workers, pricedRun.workers);
  const steps = (rows: Record<string, unknown>[]) => rows.map(row => row.step).filter(step => !String(step).startsWith("fix.round_economics"));
  assert.deepEqual(steps(unpricedRun.rows), steps(pricedRun.rows));
  assert.equal(pricedRun.rows.filter(row => row.step === "fix.dispatch").length, 2);
});
