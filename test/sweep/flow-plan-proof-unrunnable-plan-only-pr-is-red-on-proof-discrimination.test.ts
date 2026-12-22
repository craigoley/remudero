import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { Plan } from "#src/lib/plan.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type BuildSweepEffectsDeps,
  type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const HEAD = "a".repeat(40);
const BRANCH = "run-PLAN-expand-1797939807006";
const PATH = "plan/tasks.d/W1-T16582.yaml";
const BODY = "## Acceptance\n- the task is filed | grep: W1-T16582 in plan/tasks.d\n";
const FAILURE = { name: "proof-discrimination", logTail:
  "proof-discrimination: FAIL — 1 proof(s) pass at both PR head and merge base (abc123):\n  proof: grep: W1-T16582 in plan/tasks.d\n" };

function filing(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: 16582, prUrl: "https://github.com/acme/remudero/pull/16582", headSha: HEAD,
    headRefName: BRANCH, body: BODY, isPlanFiling: true, planFilingSource: "github-files",
    checksState: "red", reviewState: "none", mergeState: "clean", unmetCriteria: [],
    autoMergeArmed: false, priorStrikes: 0, lastActivityAt: new Date().toISOString(),
    ciFailures: [FAILURE], ...over };
}

async function pass(pr: OpenPrView, authorLogin = "remudero-fleet[bot]", over: Partial<SweepDeps> = {}) {
  const rows: Record<string, unknown>[] = [];
  const rounds: OpenPrView[] = [], questions: number[] = [], arms: number[] = [];
  const deps: SweepDeps = { ledgerPath: "/unused/w1-t16582", runId: "W1-T16582", readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); }, arm: p => { arms.push(p.prNumber); }, close: () => {},
    dispatchFix: () => { assert.fail("a plan filing never enters the code fix lane"); },
    escalate: p => { questions.push(p.prNumber); }, readPlanRepairFacts: () => ({ authorLogin }),
    repairPlanPr: () => ({ outcome: "unwired" }),
    dispatchPlanGateRound: async p => { rounds.push(p); return { outcome: "metadata-repaired", headSha: HEAD }; },
    ...over };
  await runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
  return { rows, rounds, questions, arms, disposed: rows.findLast(row => row.step === "sweep.disposed") };
}

async function effect(pr: OpenPrView, paths = [PATH], login = "remudero-fleet[bot]", liveRef = BRANCH,
  freshFailures = pr.ciFailures ?? []) {
  const root = mkdtempSync(join(tmpdir(), "rmd-t16582-"));
  mkdirSync(join(root, "state", "inflight"), { recursive: true });
  const inputs: Array<{ pr: { ciFailures: unknown }; task: { files: string[] }; body: string }> = [];
  try {
    const deps = { owner: "acme", repo: "remudero", config: { root } as Config,
      ledgerPath: join(root, "state", "ledger.ndjson"), runId: "W1-T16582", repoRoot: REPO_ROOT,
      plan: { tasks: [], byId: new Map() } as unknown as Plan, log: () => {},
      dispatchFixPreflightStandDownImpl: async () => false,
      ghJsonImpl: () => ({ head: { ref: liveRef, sha: HEAD }, user: { login }, title: "chore(plan): file task", body: pr.body }),
      fetchPrDiffFilesImpl: async () => paths,
      fixRungTaskForImpl: () => ({ task: { id: "PR-16582", title: "file task", risk: "high", acceptance: [], files: paths }, synthetic: true }),
      fixBranchClaimKeyImpl: () => "t16582-claim", materializePlanRoundWorktreeImpl: () => ({ worktreePath: root }),
      restRollupForImpl: async () => [], fetchCiFailuresImpl: async () => freshFailures,
      worktreeRemoveImpl: () => {}, runPlanScopedFixRoundImpl: async (input: typeof inputs[number]) => {
        inputs.push(input); return { outcome: "metadata-repaired", headSha: HEAD };
      } } as unknown as BuildSweepEffectsDeps;
    const result = await withLiveWritesAllowed(() => buildSweepEffects(deps).dispatchPlanGateRound!(pr));
    return { result, inputs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T16582: flow-plan-proof-unrunnable-plan-only-pr-is-red-on-proof-discrimination clears without a person", async () => {
  const pr = filing();
  const r = await pass(pr);
  assert.deepEqual(r.rounds.map(p => p.prNumber), [pr.prNumber], "the expand planner's filing reaches its plan repair owner");
  assert.deepEqual(r.questions, []);
  assert.deepEqual(r.arms, [], "fresh CI and review must judge the repaired body");
  assert.equal(r.disposed?.disposition, "wait");
  assert.equal(r.disposed?.reason, "plan-scoped round metadata-repaired");
  assert.equal(r.rows.filter(row => row.step === "sweep.plan_round.dispatched").length, 1);
  const live = await effect(pr);
  assert.equal(live.result.outcome, "metadata-repaired", JSON.stringify(live.result));
  assert.equal(live.inputs.length, 1);
  assert.deepEqual(live.inputs[0]?.pr.ciFailures, [FAILURE], "fresh gate evidence reaches the repair worker");
  assert.deepEqual(live.inputs[0]?.task.files, [PATH]);
  assert.equal(live.inputs[0]?.body, BODY);
  assert.equal((await pass(filing({ ciFailures: [FAILURE, { name: "ci-gate", logTail: "upstream failed" }] }))).rounds.length, 1,
    "the downstream aggregate is no second blocker");
  const handled = { ...r.rows.find(row => row.step === "sweep.plan_round.pushed")! };
  assert.equal(handled.outcome, "metadata-repaired");
  const repeated = await pass(filing(), undefined, { readLedger: () => [handled] });
  assert.deepEqual(repeated.rounds, [], "the bounded round never repairs the same head twice");
});

test("W1-T16582: flow-plan-proof-unrunnable-plan-only-pr-is-red-on-proof-discrimination leaves other blockers held", async () => {
  for (const pr of [
    filing({ ciFailures: [{ name: "typecheck", logTail: "TS2322" }] }),
    filing({ ciFailures: [FAILURE, { name: "typecheck", logTail: "TS2322" }] }),
    filing({ redRequiredChecks: ["proof-discrimination", "typecheck"] }),
    filing({ ciFailures: [{ name: "proof-discrimination", logTail: "REFUSED — unreadable base" }] }),
    filing({ body: `${BODY}\nRemudero-Task: W1-T16582\n`, taskId: "W1-T16582" }),
  ]) {
    const r = await pass(pr);
    assert.deepEqual(r.rounds, []);
    assert.equal(r.disposed?.disposition, "refused-escalate");
    assert.equal((await effect(pr)).inputs.length, 0);
  }
  const foreign = await pass(filing(), "contributor");
  assert.deepEqual(foreign.rounds, []);
  assert.equal(foreign.disposed?.disposition, "refused-escalate");
  for (const over of [{ dryRun: true }, { actionable: () => false }]) {
    assert.deepEqual((await pass(filing(), undefined, over)).rounds, []);
  }
  for (const args of [
    [[], "remudero-fleet[bot]", BRANCH],
    [[PATH, "src/lib/sweep.ts"], "remudero-fleet[bot]", BRANCH],
    [[PATH], "contributor", BRANCH],
    [[PATH], "remudero-fleet[bot]", "run-PLAN-expand-2"],
  ] as const) {
    const r = await effect(filing(), [...args[0]], args[1], args[2]);
    assert.equal(r.result.outcome, "refused");
    assert.deepEqual(r.inputs, []);
  }
  const fresh = await effect(filing(), [PATH], undefined, undefined, [{ name: "typecheck", logTail: "TS2322" }]);
  assert.deepEqual(fresh.inputs, [], "a fresh different failure cannot spend a stale-proof repair round");
  assert.match(fresh.result.reason ?? "", /stale-proof failure is no longer current/);
});
