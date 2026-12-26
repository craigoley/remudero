import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { buildSweepEffects, type SweepCommandHost } from "#src/cli/commands/sweep.js";
import { headReadOrStandDown } from "#src/lib/light-pass-open-pr-list.js";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, runSweep, runSweepLightPass,
  type LiveStateResult, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function pr(prNumber = 15877): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/fixture/revalidation/pull/${prNumber}`,
    taskId: `W1-T${prNumber}`, headSha: `snapshot-${prNumber}`,
    reviewState: "success", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    ciFailures: [{ name: "unit", logTail: "AssertionError: expected 1 to equal 2" }],
    lastActivityAt: new Date(Date.now() - 60_000).toISOString(), autoMergeArmed: false,
  };
}

function sweepDeps(ledgerPath: string) {
  const rows: Array<Record<string, unknown>> = [];
  const fixed: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "forced-revalidation", readLedger: () => [],
    readLedgerUnion: () => ({ complete: true, lines: [] }),
    appendLine: (_path, row) => { rows.push(row); }, readActiveWorkerCount: () => 0,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    escalate: () => assert.fail("unexpected escalation"),
    dispatchFix: (p) => { fixed.push(p.prNumber); },
  };
  return { deps, rows, fixed };
}

test("the act-time head guard requests forced revalidation of the live PR", async (t) => {
  const { dir } = ownedFixtureDir(t, "spend-revalidation-guard");
  const f = sweepDeps(join(dir, "ledger.ndjson"));
  const candidate = pr();
  const reads: Array<[number, true | undefined]> = [];
  f.deps.readLiveStateAtAct = (p, fresh) => {
    reads.push([p.prNumber, fresh]);
    return { ok: true, state: "OPEN", headSha: fresh === true ? "moved-head" : p.headSha };
  };
  await runSweep([candidate], f.deps);
  assert.deepEqual(reads, [[candidate.prNumber, true]]);
  assert.deepEqual(f.fixed, []);
  assert.equal(f.rows.find(row => row.step === "sweep.head_moved")?.live_head_sha, "moved-head");
});

test("the fix-rung reader wired in the sweep requests forced revalidation", async (t) => {
  const { dir } = ownedFixtureDir(t, "spend-revalidation-wiring");
  const reads: Array<[string, true | undefined]> = [];
  const live: LiveStateResult = { ok: true, state: "OPEN", headSha: "live-head" };
  const unused = () => assert.fail("unexpected review or worktree operation");
  const host = {
    freshTreeGit: unused,
    realDeps: () => ({ reviewWorktree: { addWorktree: unused } }),
    buildFreshTreeReviewRunner: () => unused,
    buildReviewerCodeFreshnessGate: () => ({ call: unused, staleThisPass: () => undefined }),
    buildBaseReproductionProbe: () => unused, buildImportClosureRead: () => unused,
    buildRequiredFixReviewRunner: () => unused, readyDraftViaGh: () => unused,
    ghLiveStateAsync: async (url: string, fresh?: true) => { reads.push([url, fresh]); return live; },
  } as unknown as SweepCommandHost & Required<Pick<SweepCommandHost, "freshTreeGit">>;
  const effects = buildSweepEffects(host, {
    owner: "fixture", repo: "revalidation", localRepoName: "revalidation", config: { root: dir } as never,
    ledgerPath: join(dir, "ledger.ndjson"), runId: "forced-revalidation",
    plan: { tasks: [], byId: new Map() }, log: () => {}, instanceRegistryTextImpl: () => undefined,
  });
  assert.equal(await effects.readLiveState!(pr()), live);
  assert.deepEqual(reads, [[pr().prUrl, true]], "the production adapter supplies freshness even when its caller omits it");
});

test("a head-or-stand-down read on a last good list requests forced revalidation", async () => {
  const candidate = pr();
  const reads: Array<[OpenPrView, true | undefined]> = [];
  const live: LiveStateResult = { ok: true, state: "OPEN", headSha: "moved-head" };
  const read = headReadOrStandDown((p, fresh) => { reads.push([p, fresh]); return live; });
  assert.equal(await read(candidate), live);
  assert.deepEqual(reads, [[candidate, true]]);
  for (const unreadable of [{ ok: false }, { ok: true, state: "OPEN" }] as LiveStateResult[]) {
    await assert.rejects(async () => headReadOrStandDown(() => unreadable)(candidate), /standing down/);
  }
  await assert.rejects(async () => headReadOrStandDown(undefined)(candidate), /standing down/);
  await assert.rejects(async () => headReadOrStandDown(() => { throw new Error("REST unavailable"); })(candidate), /REST unavailable/);
});

test("the act-time review refill requests forced revalidation before starting a deferred review", async (t) => {
  const { dir } = ownedFixtureDir(t, "spend-revalidation-refill");
  const f = sweepDeps(join(dir, "ledger.ndjson"));
  const candidates = [pr(15878), pr(15879)].map(p => ({ ...p, reviewState: "none" as const, checksState: "green" as const }));
  const started: number[] = [];
  const reads: Array<[number, true | undefined]> = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.deps.postReview = async (p) => { started.push(p.prNumber); await held; };
  f.deps.readLiveStateAtAct = (p, fresh) => {
    reads.push([p.prNumber, fresh]);
    return { ok: true, state: "OPEN", headSha: fresh === true ? "moved-head" : p.headSha };
  };
  const policy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };
  try {
    await runSweepLightPass(candidates, f.deps, policy);
    assert.deepEqual(started, [candidates[0]!.prNumber]);
    release();
    for (let i = 0; i < 100 && !f.rows.some(row => row.step === "sweep.review_refill.skipped") && started.length < 2; i++) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.deepEqual(reads, [[candidates[1]!.prNumber, true]]);
    assert.deepEqual(started, [candidates[0]!.prNumber]);
    assert.match(String(f.rows.find(row => row.step === "sweep.review_refill.skipped")?.reason), /head moved/);
  } finally {
    release();
    await drainInFlightReviews({ boundMs: 1000 });
  }
});
