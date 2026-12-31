/**
 * W1-T19747 — a pull request the fleet App opened from a task's run branch is a run's work, whatever rows that run left. These
 * drive the real arm, the real sweep and the real judge orchestrator; only the model's verdict and GitHub are faked.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withdrawArmIfVerdictRefusesAsync } from "#src/cli/commands/review.js";
import { armAutoMergeDetailed, readOutsideRunModeAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import type { RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { riskJudgmentAtHead, rulingRule, RUN_LEFT_NO_RULING } from "#src/lib/risk-judgment-gate.js";
import { riskJudgeHandedOffHead, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const N = 19747;
const URL = `https://github.com/craigoley/remudero/pull/${N}`;
const HEAD = "a7".repeat(20);
const NEXT = "b8".repeat(20);
const APP = "remudero-fleet[bot]";
const BRANCH = "run-W1-T19000-1798000000000";
const NOW = Date.parse("2026-12-28T15:00:00Z");
const DIGESTS = { own_diff_digest: "one-diff", review_contract_digest: "one-contract" };

const LOW = async (): Promise<RiskJudgeVerdict> => ({ verdict: "low", confidence: 0.95, reasons: ["a contained change"] });
const HIGH = async (): Promise<RiskJudgeVerdict> => ({ verdict: "high", confidence: 0.9, reasons: ["touches the merge gate"] });
const record = () => "record" as const;

const RUN_PR = { prNumber: N, prUrl: URL, taskId: "W1-T19000", reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: new Date(NOW).toISOString(), headSha: HEAD, autoMergeArmed: false, authorLogin: APP, headRefName: BRANCH } as unknown as OpenPrView;

const passed = (pr: OpenPrView): Row =>
  ({ step: "review.posted", task_id: pr.taskId, pr_url: pr.prUrl, head_sha: pr.headSha, state: "success", capped: false, plan_only: false, ...DIGESTS });

/** The real sweep over the real arm and the real judge orchestrator, on one ledger. */
function fleet(t: TestContext, verdict: () => Promise<RiskJudgeVerdict>, rows: Row[] = [passed(RUN_PR)]) {
  const merged: string[] = [];
  let asked = 0;
  const log = (step: string, extra: Row = {}) => { rows.push({ ts: new Date(NOW).toISOString(), run_id: "SWEEP-19747", task_id: "SWEEP", step, ...extra }); };
  const arm = (pr: OpenPrView) => {
    const deps: ArmDeps = {
      ledgerLines: () => rows, headSha: () => pr.headSha, isMerged: () => false, disableAuto: () => {}, say: () => {}, readPlanTouch: () => "untouched",
      armAuto: () => { merged.push(pr.headSha); }, mergeDirect: () => { merged.push(pr.headSha); }, outsideRunMode: () => rulingRule(pr, record),
    };
    return armAutoMergeDetailed(pr.prUrl, pr.taskId, deps);
  };
  const deps = {
    arm: (pr: OpenPrView) => {
      const result = arm(pr);
      log(result.outcome === "armed" ? "automerge.armed" : "automerge.arm_skipped",
        { outcome: result.outcome, task_id: pr.taskId, pr_number: pr.prNumber, pr_url: pr.prUrl, head_sha: pr.headSha });
      return result;
    },
    close: () => {}, dispatchFix: () => {}, escalate: () => {}, depReview: () => "hold", ledgerPath: join(ownedFixtureDir(t, "no-ruling").dir, "ledger.ndjson"),
    runId: "SWEEP-19747", now: () => NOW, readLedger: () => rows, log, outsideRunMode: (pr: OpenPrView) => rulingRule(pr, record),
    judgeHandedOffHead: riskJudgeHandedOffHead((pr) => ({
      input: { change: { description: pr.prUrl }, gatesState: {}, planContext: { taskId: pr.taskId } },
      orchestrator: { judge: async () => { asked += 1; return verdict(); }, escalate: () => "https://github.com/craigoley/remudero-ops/issues/1", log },
    })),
  } as unknown as SweepDeps;
  const sweep = async (pr: OpenPrView = RUN_PR) => { for (let pass = 0; pass < 3 && merged.at(-1) !== pr.headSha; pass += 1) await runSweep([pr], deps); };
  return { rows, merged, asked: () => asked, arm, sweep };
}

test("W1-T19747: a run's pull request with no ruling is judged by the sweep first, and merges once it is let go", async (t: TestContext) => {
  const f = fleet(t, LOW);
  assert.equal(f.arm(RUN_PR).outcome, "risk-refused");
  await f.sweep();
  assert.deepEqual([f.asked(), f.merged], [1, [HEAD]]);
  assert.equal(f.rows.find((row) => row.step === "risk_judge.decision")?.handoff, RUN_LEFT_NO_RULING);
  const stopped = fleet(t, HIGH);
  await stopped.sweep();
  assert.deepEqual([stopped.asked(), stopped.merged], [1, []]);
});

test("W1-T19747: a head that only took main in keeps the go-ahead, and the judge is not asked a second time", async (t: TestContext) => {
  const f = fleet(t, LOW);
  await f.sweep();
  const next = { ...RUN_PR, headSha: NEXT } as OpenPrView;
  f.rows.push(passed(next));
  await f.sweep(next);
  assert.deepEqual([f.asked(), f.merged], [1, [HEAD, NEXT]]);
});

test("W1-T19747: a judge that was asked and could not answer leaves policy's choice as it is", async (t: TestContext) => {
  const unavailable = { step: "risk_judge.decision", pr_number: N, head_sha: HEAD, action: "proceed", availability: "unavailable" };
  assert.equal(fleet(t, HIGH, [passed(RUN_PR), unavailable]).arm(RUN_PR).outcome, "armed");
  // One that was asked about an earlier head only was never asked about this one.
  assert.deepEqual(riskJudgmentAtHead([{ ...unavailable, head_sha: NEXT }], RUN_PR, () => "run"), { state: "unjudged", handoff: RUN_LEFT_NO_RULING });
  const down = fleet(t, async () => { throw new Error("mount offline"); });
  await down.sweep();
  assert.deepEqual([down.asked(), down.merged], [1, [HEAD]], "it is asked once, then the fixed rules decide");
});

test("W1-T19747: invariant:only-a-run-branch-of-the-app — hand-made, Dependabot, plan and garden pull requests merge as before", async (t: TestContext) => {
  for (const [authorLogin, headRefName] of [["a-person", BRANCH], ["dependabot[bot]", "dependabot/npm/left-pad"], [APP, "run-unfiled-1798000000000"],
    [APP, "plan-garden-1798000000000"], [APP, "run-RETRO-1798454851268"], [APP, "run-main-repair-9744a62e5981-1798457983496"], [APP, undefined], [undefined, BRANCH]] as const) {
    const pr = { ...RUN_PR, authorLogin, headRefName } as OpenPrView;
    assert.equal(rulingRule(pr, record), "record");
    const f = fleet(t, HIGH);
    assert.equal(f.arm(pr).outcome, "armed", String(headRefName));
  }
  assert.equal(rulingRule({ prUrl: "https://github.com/craigoley/wreckterra/pull/1", authorLogin: APP, headRefName: BRANCH }, () => undefined), "run");
});

test("W1-T19747: an author GitHub does not give makes this one attempt wait, and a live log that cannot be read withdraws the arm", async (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  const read = (row: () => unknown) => readOutsideRunModeAsync(URL, async () => row(), record);
  assert.equal(await read(() => { throw new Error("HTTP 502"); }), "run");
  assert.equal(await read(() => ({ user: { login: APP }, head: { ref: BRANCH, sha: HEAD } })), "run");
  assert.equal(await read(() => ({ user: { login: "a-person" }, head: { ref: BRANCH, sha: HEAD } })), "record");

  // A directory in the log's place cannot be read as a file.
  const dir = ownedFixtureDir(t, "no-ruling-unread").dir;
  mkdirSync(join(dir, "ledger.ndjson"));
  const steps: string[] = [];
  const result = await withdrawArmIfVerdictRefusesAsync({ state: "success", capped: false, planOnly: false },
    { prUrl: URL, taskId: "W1-T19000", headSha: HEAD, ledgerPath: join(dir, "ledger.ndjson"), log: (step: string) => { steps.push(step); } } as never,
    { disarm: () => undefined, outsideRunMode: record } as never);
  assert.equal(result.withdrawn, true);
});
