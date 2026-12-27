/**
 * The risk judge was asked only once a head's checks AND its review were both done, so the wait for its ruling was added to
 * both. A head whose review passed first is now asked about while its checks run. The ruling is read where it always was:
 * at the arm, on a green head.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { SweepCommandHost } from "#src/cli/commands/sweep.js";
import { parseTasksFromYaml, type Plan } from "#src/lib/plan.js";
import type { RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import type { TickReadFacts } from "#src/lib/tick-read-worker.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { handedOffHeadRiskJudge, sweepCommandHost } from "#test/helpers/run-task-test.js";
import { handedOffHeadJudgmentPool, riskJudgeHandedOffHead, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
type JudgeStub = NonNullable<SweepDeps["judgeHandedOffHead"]>;
const AT = "2026-12-27T12:00:00.000Z";
const LOW: RiskJudgeVerdict = { verdict: "low", confidence: 0.98, reasons: ["a contained change"] };
const HIGH: RiskJudgeVerdict = { verdict: "high", confidence: 0.95, reasons: ["widens a merge gate"] };
const urlOf = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
const headOf = (n: number): string => String(n).padEnd(40, "a");

const running = (n: number, over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: n, prUrl: urlOf(n), taskId: `W1-T${n}`, reviewState: "success", checksState: "pending", unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: AT, headSha: headOf(n), autoMergeArmed: false, ...over,
});
const passedReview = (n: number, over: Row = {}): Row[] => [
  { ts: AT, run_id: `RUN-${n}`, task_id: `W1-T${n}`, step: "verdict", verdict: "handed_off", pr_url: urlOf(n), reason: "pr_open_yield", head_sha: headOf(n) },
  { ts: AT, run_id: `REVIEW-${n}`, task_id: `W1-T${n}`, step: "review.posted", pr_url: urlOf(n), head_sha: headOf(n), state: "success",
    capped: false, plan_only: false, ...over },
];

/** A sweep whose judge is the real one with only the model call replaced. */
function world(t: TestContext, seed: Row[], ruling: (n: number) => Promise<RiskJudgeVerdict> = async () => LOW, over: Partial<SweepDeps> = {}) {
  const lines = [...seed];
  const asked: number[] = [];
  const armed: number[] = [];
  const told: string[] = [];
  const log = (step: string, extra: Row = {}): void => { lines.push({ ts: AT, run_id: "SWEEP", step, ...extra }); };
  const deps: SweepDeps = {
    arm: (pr) => { armed.push(pr.prNumber); }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    ledgerPath: join(ownedFixtureDir(t, "early-judge").dir, "ledger.ndjson"), runId: "SWEEP", now: () => Date.parse(AT) + 60_000,
    readLedger: () => lines, log, judgeBesideChecks: true, handedOffHeadJudgments: handedOffHeadJudgmentPool(),
    judgeHandedOffHead: riskJudgeHandedOffHead((pr) => ({
      input: { change: { description: pr.prUrl }, gatesState: {}, planContext: { taskId: pr.taskId } },
      orchestrator: {
        judge: () => { asked.push(pr.prNumber); return ruling(pr.prNumber); },
        escalate: (_verdict, action) => { told.push(action.reason); return "https://github.com/craigoley/remudero/issues/1"; }, log,
      },
    })),
    ...over,
  };
  const pass = async (...prs: OpenPrView[]) => {
    const summary = await runSweep(prs, deps);
    for (let i = 0; i < 20; i++) await flush();
    return summary;
  };
  return { lines, asked, armed, told, pass, deps };
}

test("a head that passed its review is judged while its checks run, and merges at green on that ruling", async (t) => {
  const w = world(t, passedReview(7001));
  await w.pass(running(7001));
  assert.deepEqual([w.asked, w.armed], [[7001], []], "asked beside the checks, and nothing is armed before they pass");
  assert.equal(w.lines.find((row) => row.step === "risk_judge.decision")?.asked_beside_checks, true, "the ledger can tell such a ruling apart");
  await w.pass(running(7001));
  await w.pass(running(7001, { checksState: "green" }));
  assert.deepEqual([w.asked, w.armed], [[7001], [7001]], "the first green pass arms it, and the judge is not asked again");
});

test("a stop the judge gave while the checks ran still holds the head at green", async (t) => {
  const w = world(t, passedReview(7002), async () => HIGH);
  await w.pass(running(7002));
  assert.equal(w.told.length, 1, "the stop is filed while the checks still run");
  await w.pass(running(7002, { checksState: "green" }));
  assert.deepEqual([w.asked, w.armed, w.told.length], [[7002], [], 1]);
});

test("a head that can't merge on the ruling yet, or may never, is not asked about early", async (t) => {
  const quiet: Array<[string, OpenPrView, Row[], Partial<SweepDeps>]> = [
    ["no review yet", running(1, { reviewState: "pending" }), passedReview(1), {}],
    ["a capped pass", running(2), passedReview(2, { capped: true }), {}],
    ["no review row of this head", running(3), passedReview(3, { head_sha: "b".repeat(40) }), {}],
    ["a draft", running(4, { isDraft: true }), passedReview(4), {}],
    ["a conflict with main", running(5, { mergeState: "dirty" }), passedReview(5), {}],
    ["an operator hold", running(6), [...passedReview(6), { ts: AT, step: "automerge.hold_engaged", pr_number: 6, authority: "interactive-cli", by: "someone", reason: "wait" }], {}],
    ["a pass that only reports", running(7), passedReview(7), { dryRun: true }],
    ["a one-shot sweep, which would wait for the answer", running(8), passedReview(8), { judgeBesideChecks: undefined }],
    ["a head already ruled on", running(9), [...passedReview(9),
      { ts: AT, step: "risk_judge.decision", pr_number: 9, head_sha: headOf(9), action: "proceed" }], {}],
  ];
  for (const [why, pr, seed, over] of quiet) {
    const w = world(t, seed, undefined, over);
    await w.pass(pr);
    assert.deepEqual(w.asked, [], why);
  }
});

test("asking early leaves a place free for a head that waits for the judge alone", async (t) => {
  const w = world(t, [7011, 7012, 7013].flatMap((n) => passedReview(n)), () => new Promise<RiskJudgeVerdict>(() => {}));
  await w.pass(running(7011), running(7012));
  assert.deepEqual(w.asked, [7011], "one early question at a time");
  await w.pass(running(7011), running(7012), running(7013, { checksState: "green" }));
  assert.deepEqual(w.asked, [7011, 7013], "the green head is asked about at once");
});

test("the judge is told that the checks still run and that the head merges only if they pass", async (t) => {
  const root = ownedFixtureDir(t, "early-judge").dir;
  const plan: Plan = { tasks: [], byId: new Map() };
  const prompts: string[] = [];
  const judge = handedOffHeadRiskJudge("o", "r", { claudeBin: "/bin/true", root, installRoot: process.cwd() }, plan, join(root, "ledger.ndjson"), "SWEEP", () => {},
    async (args) => {
      prompts.push(String(args.prompt));
      return { text: "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.95\nRISK_REASON: narrow", costUsd: 0.01, numTurns: 1 } as unknown as WorkerResult;
    },
    () => "", () => ({ files: [], truncated: false }));
  await judge(running(7021));
  await judge(running(7022, { checksState: "green" }));
  assert.match(prompts[0]!, /still running; this head merges only if every required check passes/);
  assert.doesNotMatch(prompts.at(-1)!, /still running/);
});

test("both of the daemon's sweeps ask the judge early", async (t) => {
  const argvLength = process.argv.length;
  process.argv.push("--repo-root", REPO_ROOT);
  const { buildSweepHook, buildSweepLightHook } = await import("#src/cli/commands/sweep.js");
  process.argv.length = argvLength;
  const root = ownedFixtureDir(t, "early-judge").dir;
  const tasks = parseTasksFromYaml(JSON.stringify([]), "fixture.yaml");
  const plan: Plan = { tasks, byId: new Map() };
  for (const [name, n] of [["full", 7031], ["light", 7032]] as const) {
    const rows: Row[] = passedReview(n);
    const asked: number[] = [];
    const judge: JudgeStub = async (pr) => { asked.push(pr.prNumber); return { action: "proceed", reason: "narrow" }; };
    const prs = [{ ...running(n, { lastActivityAt: new Date().toISOString() }), headRefName: `run-W1-T${n}-1798039664548`, mergeState: "clean", planFilingSource: "not-plan-only" }] as OpenPrView[];
    const effects = {
      readLiveState: (pr: OpenPrView) => ({ ok: true, state: "OPEN", headSha: pr.headSha }), readLedger: () => rows,
      readLedgerUnion: () => ({ complete: true, lines: rows }), appendLine: (_path: string, row: Row) => { rows.push(row); },
      arm: () => assert.fail("nothing is armed while checks run"), close: () => assert.fail("closed"), dispatchFix: () => assert.fail("fixed"),
      escalate: () => assert.fail("escalated"), reviewerCodeStaleThisPass: () => undefined,
    };
    const nothing = () => {};
    const host = {
      ...sweepCommandHost(), buildSweepEffects: () => effects, buildInboxDraftHook: () => nothing, createPlanFilingClassificationTelemetry: () => nothing,
      buildEscalationTriageRuntime: nothing, sweepPostFixReverification: () => ({ results: [] }), tickReadReverificationDeps: () => ({}),
      updatedForWorkflowFromLedger: () => () => false, buildRereadPrAtAct: nothing, handedOffHeadRiskJudge: () => judge,
      checkMergedRiskStops: nothing, codeScanningJudgeDeps: () => ({}), sweepEscalationReconcile: nothing, sweepPrTerminalRung: nothing,
      runTmpSweepRung: nothing, runWorkerTailSweepRung: nothing, runInflightLockSweepRung: nothing, runWorkerStallDetectorRung: nothing,
      runMountRecommenderRung: nothing,
    } as unknown as SweepCommandHost;
    const log = (step: string, fields?: Row): void => { rows.push({ step, ...fields }); };
    const config = { root, claudeBin: "/bin/true" };
    const ledgerPath = join(root, `${name}.ndjson`);
    if (name === "full") {
      const facts = { plan, openPrViews: prs, openPrRows: [], openBranches: [], projection: [], openPrError: undefined, escalationIntake: undefined,
        projectionPhases: undefined, creditUpdates: [], creditCandidates: [], escalationCandidates: [], boardItems: [], readStageMs: {},
        staleGateWorkflowsByPr: new Map(), behindMainByPr: new Map(), baseChangedFilesByPr: new Map(), mergedFixPrNumbers: [],
        postFixCiFailuresByPr: new Map(), closedPrs: [], servedPublishedAtMs: Date.now() } as unknown as TickReadFacts;
      const tickRead = Object.assign(async () => facts, { lastServe: () => ({ source: "served" as const, publishedAtMs: Date.now() }) });
      await buildSweepHook(host, "o", "r", config, ledgerPath, "SWEEP", plan, log, undefined, {} as never, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, () => plan, undefined, undefined, tickRead as never)();
    } else {
      await buildSweepLightHook(host, "o", "r", config, ledgerPath, "SWEEP", plan, log, undefined, undefined, undefined, undefined, undefined,
        { openPrViews: () => Promise.resolve(prs), effects: () => effects as never, readCompare: async () => ({ ahead_by: 0, files: [] }) })();
    }
    for (let i = 0; i < 20; i++) await flush();
    assert.deepEqual(asked, [n], `the ${name} sweep`);
  }
});
