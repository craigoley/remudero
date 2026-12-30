/** One pass of the daemon's own full or light sweep, built by its production hook, over given pull requests and ledger rows. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";
import type { SweepCommandHost } from "#src/cli/commands/sweep.js";
import type { Plan } from "#src/lib/plan.js";
import type { TickReadFacts } from "#src/lib/tick-read-worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { sweepCommandHost } from "#test/helpers/run-task-test.js";
import type { OpenPrView, SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;

export interface DaemonSweepWorld {
  /** The instance root: its ledger and clones live here. */
  root: string;
  rows: Row[];
  prs: OpenPrView[];
  judge: NonNullable<SweepDeps["judgeHandedOffHead"]>;
  mainTip?: string;
  /** The second model's settler and the fix lane; without them a settled stop is ignored and a fix round fails the test. */
  settleStop?: NonNullable<SweepDeps["settleStandingStop"]>;
  dispatchFix?: SweepDeps["dispatchFix"];
}

/** Runs the pass and lets what it started without waiting take a few turns. Arming, closing, an unexpected fix or escalating fails the test. */
export async function runDaemonSweep(name: "full" | "light", world: DaemonSweepWorld): Promise<void> {
  const { root, rows, prs, judge, mainTip, settleStop, dispatchFix } = world;
  const argvLength = process.argv.length;
  process.argv.push("--repo-root", REPO_ROOT);
  const { buildSweepHook, buildSweepLightHook } = await import("#src/cli/commands/sweep.js");
  process.argv.length = argvLength;
  const plan: Plan = { tasks: [], byId: new Map() };
  const effects = {
    readLiveState: (pr: OpenPrView) => ({ ok: true, state: "OPEN", headSha: pr.headSha }), readLedger: () => rows,
    readLedgerUnion: () => ({ complete: true, lines: rows }), appendLine: (_path: string, row: Row) => { rows.push(row); },
    arm: () => assert.fail("nothing is armed while checks run"), close: () => assert.fail("closed"), dispatchFix: dispatchFix ?? (() => assert.fail("fixed")),
    escalate: () => assert.fail("escalated"), reviewerCodeStaleThisPass: () => undefined,
    ...(mainTip === undefined ? {} : { readMainTip: () => mainTip }),
  };
  const nothing = () => {};
  const host = {
    ...sweepCommandHost(), buildSweepEffects: () => effects, buildInboxDraftHook: () => nothing, createPlanFilingClassificationTelemetry: () => nothing,
    buildEscalationTriageRuntime: nothing, sweepPostFixReverification: () => ({ results: [] }), tickReadReverificationDeps: () => ({}),
    updatedForWorkflowFromLedger: () => () => false, buildRereadPrAtAct: nothing, handedOffHeadRiskJudge: () => judge,
    ...(settleStop === undefined ? {} : { standingRiskStopSettler: () => settleStop }),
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
}
