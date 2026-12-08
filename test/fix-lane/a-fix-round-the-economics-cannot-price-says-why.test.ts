import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { economicsGaps } from "#src/lib/fix-round-economics.js";
import { withTempDir } from "#src/lib/tmp.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

// W1-T16369: a sweep fix child's output is discarded, so a fix round the shadow economics cannot price writes a ledger
// row naming the missing measure or the error instead of saying it where nobody reads it.

const MIN = 60_000;
let n = 0;
const ts = () => new Date(Date.parse("2026-12-08T00:00:00.000Z") + ++n * 1000).toISOString();
const taskId = "W1-T16369";
const headSha = "branch-head";
const prNumber = 21909;
const claim = "the changed behavior works";
/** `runs` build runs, `merged` of which merged, plus one review. */
const builds = (runs: number, merged: number) => [
  ...Array.from({ length: runs }, (_, i) => [
    { ts: ts(), step: "run.start", run_id: `b${i}`, task_id: `W1-T${i}` },
    { ts: ts(), step: "verdict", run_id: `b${i}`, task_id: `W1-T${i}`, worker_duration_ms: 40 * MIN },
    ...(i < merged ? [{ ts: ts(), step: "verdict.merged", task_id: `W1-T${i}` }] : []),
  ]).flat(),
  { ts: ts(), step: "review.reviewer", run_id: "rv", worker_duration_ms: 10 * MIN },
];
/** A merged lane PR, then this PR's two completed review rounds on one claim. */
const rounds = () => [
  { ts: ts(), step: "fix.dispatch", pr_number: 10, round_id: "p10r1", ci_failures: [{ check: "a" }] },
  { ts: ts(), step: "fix.done", pr_number: 10, round_id: "p10r1", worker_duration_ms: 6 * MIN },
  { ts: ts(), step: "pr.terminal", pr_number: 10, state: "merged" },
  ...["r1", "r2"].flatMap(round_id => [
    { ts: ts(), step: "fix.dispatch", task_id: taskId, pr_number: prNumber, round_id, head_sha: headSha, mode: "reviewer-unmet", unmet_claims: [claim] },
    { ts: ts(), step: "fix.done", task_id: taskId, pr_number: prNumber, round_id, head_sha: headSha, worker_duration_ms: MIN },
  ]),
];

/** One fix-strike consultation over `history`; the judge stands aside, so the rung hands the round off after it. */
async function consult(history: Record<string, unknown>[], log?: (step: string) => void) {
  return withTempDir("w1-t16369", async root => {
    const rows: Record<string, unknown>[] = [];
    const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
    const outcome = await runFixRung({
      taskId, runId: "test-run", task: { id: taskId, title: "say why", files: ["a.ts"] },
      prUrl: `https://github.com/acme/remudero/pull/${prNumber}`, branch: `run-${taskId}-1`, worktreePath: root,
      initialSessionId: "initial", mount, settingsFile: join(root, "settings.json"), config: { root } as Config,
      budgetUsd: 10, strikeCap: 5,
      initialReview: {
        state: "failure", criteria: [{ claim, proof: "proof", met: false, reason: "red", proof_exec: "not_executable" }],
        summary: "red", headSha, testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
        reviewerOutcome: "success",
      },
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: root, reviewerMount: mount },
      escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
      deps: {
        fixProgressJudge: async () => undefined,
        spawn: async () => assert.fail("the judgment stops the worker"),
        runReview: async () => assert.fail("the judgment stops review"),
        waitForCiGreen: async () => assert.fail("the judgment stops CI"),
        push: () => assert.fail("the judgment stops pushes"),
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        ledgerPath: join(root, "ledger.ndjson"), ledgerLines: () => history,
        log: (step, fields) => {
          rows.push({ step, ...fields });
          log?.(step);
        },
        say: () => {}, account: result => result,
        readLiveState: async () => ({ ok: true, state: "OPEN" }),
      },
    });
    return { outcome, rows };
  });
}

test("W1-T16369 criterion 1: an unpriced round writes fix.round_economics_unmeasured naming each missing measure and the rows it read", async () => {
  assert.deepEqual(economicsGaps([]), ["no-red-round", "round-ms", "build-ms", "build-merge-rate"]);
  assert.deepEqual(economicsGaps([...rounds(), ...builds(2, 0)]), ["build-merge-rate"]);
  const history = rounds();
  const { rows } = await consult(history);
  assert.equal(rows.filter(row => row.step === "fix.round_economics").length, 0, "no-measure-no-row still holds for the priced step");
  const unmeasured = rows.filter(row => row.step === "fix.round_economics_unmeasured");
  assert.equal(unmeasured.length, 1, rows.map(row => row.step).join(", "));
  assert.deepEqual(unmeasured[0]!.missing, ["build-ms", "build-merge-rate"]);
  assert.equal(unmeasured[0]!.ledger_rows, history.length);
  assert.equal(unmeasured[0]!.site, "fix-strike");
  assert.equal(unmeasured[0]!.head_sha, headSha);
  assert.equal(unmeasured[0]!.judged_verdict, "unavailable");
});

test("W1-T16369 criterion 2: a throw in the economics writes fix.round_economics_unmeasured with the error text", async () => {
  const { rows } = await consult([...rounds(), ...builds(2, 1)], step => {
    if (step === "fix.round_economics") throw new Error("economics write failed: EIO");
  });
  const unmeasured = rows.filter(row => row.step === "fix.round_economics_unmeasured");
  assert.equal(unmeasured.length, 1, rows.map(row => row.step).join(", "));
  assert.match(String(unmeasured[0]!.error), /economics write failed: EIO/);
  // A ledger that refuses every write still leaves the round's judgment standing.
  const refused = await consult([...rounds(), ...builds(2, 1)], step => {
    if (step.startsWith("fix.round_economics")) throw new Error("ENOSPC");
  });
  assert.equal(refused.outcome.outcome, "handed_off");
});

test("W1-T16369 criterion 3: invariant:judgment-unchanged — a priced round writes its fix.round_economics row and the same outcome as before", async () => {
  const priced = await consult([...rounds(), ...builds(2, 1)]);
  const unpriced = await consult(rounds());
  assert.equal(priced.outcome.outcome, "handed_off");
  assert.equal(unpriced.outcome.outcome, priced.outcome.outcome);
  const economics = priced.rows.filter(row => row.step === "fix.round_economics");
  assert.equal(economics.length, 1);
  assert.equal(economics[0]!.decision, "continue");
  assert.equal(economics[0]!.stall_depth, 2);
  assert.equal(priced.rows.some(row => row.step === "fix.round_economics_unmeasured"), false);
  const judged = (rows: Record<string, unknown>[]) => rows.find(row => row.step === "fix.progress_judged")?.verdict;
  assert.equal(judged(unpriced.rows), judged(priced.rows));
});
