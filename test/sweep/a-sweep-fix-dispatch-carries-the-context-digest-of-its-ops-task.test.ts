import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SweepCommandHost } from "#src/cli/commands/sweep.js";
import { servedAsLastGood, type OpsCatalogShadowInput } from "#src/lib/ops-catalog-source.js";
import { parseTasksFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { riskJudgePlanContextDigestFor } from "#src/lib/risk-judge.js";
import {
  drainDetachedSweepActions, installDetachedWorkHost, recheckFixDispatch, resetChildWork, withSweepTaskReaders,
  type FixDispatchEnvelope, type SweepDeps,
} from "#src/lib/sweep.js";
import { composeSecondaryPlan, findReleasePlanInCatalogs, opsFixTaskContextDigest } from "#src/lib/task-lookup.js";
import type { TickReadFacts } from "#src/lib/tick-read-worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const argvLength = process.argv.length;
process.argv.push("--repo-root", REPO_ROOT);
const { buildSweepHook } = await import("#src/cli/commands/sweep.js");
process.argv.length = argvLength;

const REPOSITORY = "fixture-owner/fixture-ops";
const PUBLIC = "W1-T16065";
const OPS = "W1-T16066";
const HEAD = "a".repeat(40);
type Row = Record<string, unknown>;
type RecheckPorts = Parameters<typeof recheckFixDispatch>[1];
type TickPrView = NonNullable<TickReadFacts["openPrViews"]>[number];

function planFor(id: string, fields: Partial<Task> = {}): Plan {
  const tasks = parseTasksFromYaml(JSON.stringify([{
    id, title: `task ${id}`, repo: "fixture", type: "implement", risk: "low", verify: "auto",
    depends_on: [], status: "queued", files: ["src/lib/sweep.ts"], design: "fixture context",
    acceptance: [{ claim: "the fixture contract", proof: "unit test: fixture" }], ...fields,
  }]), "fixture.yaml", undefined, {}, "preserve-external");
  return { tasks, byId: new Map(tasks.map((task) => [task.id, task])) };
}

function prFor(taskId: string, prNumber: number): TickPrView {
  return {
    taskId, prNumber, prUrl: `https://github.com/fixture-owner/fixture/pull/${prNumber}`, headSha: HEAD,
    headRefName: `run-${taskId}-1796439818703`, reviewState: "failure", checksState: "green",
    unmetCriteria: [{ claim: "fixture", proof: "unit test: fixture", met: false, reason: "needs repair", proof_exec: "not_executable" }],
    priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date().toISOString(), mergeState: "clean",
    planFilingSource: "not-plan-only",
  };
}

function fixture(t: TestContext, { source = "served", publicSibling = false }: {
  source?: "served" | "joined"; publicSibling?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "rmd-t16066-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const destinationPath = join(stateDir, "plan-destination.json");
  writeFileSync(destinationPath, JSON.stringify({ repository: REPOSITORY, kinds: [] }));
  const publicPlan = planFor(PUBLIC);
  const opsPlan = planFor(OPS);
  const composed = composeSecondaryPlan(publicPlan, opsPlan);
  assert.equal(composed.outcome, "ok");
  assert.equal(composed.plan.byId.get(OPS), opsPlan.byId.get(OPS));
  const opsPr = prFor(OPS, 81);
  const prs = publicSibling ? [opsPr, prFor(PUBLIC, 82)] : [opsPr];
  const facts = {
    plan: composed.plan, openPrViews: prs, openPrRows: [], openBranches: [], projection: [],
    openPrError: undefined, escalationIntake: undefined, projectionPhases: undefined,
    creditUpdates: [], creditCandidates: [], escalationCandidates: [], boardItems: [], readStageMs: {},
    staleGateWorkflowsByPr: new Map(), behindMainByPr: new Map(), baseChangedFilesByPr: new Map(),
    mergedFixPrNumbers: [], postFixCiFailuresByPr: new Map(), closedPrs: [], servedPublishedAtMs: Date.now() - 60_000,
  } satisfies TickReadFacts & { servedPublishedAtMs: number };
  const tickRead = Object.assign(async () => facts, {
    lastServe: () => ({ source, publishedAtMs: facts.servedPublishedAtMs }),
  });
  const rows: Row[] = [];
  const log = (step: string, fields?: Row) => { rows.push({ step, ...fields }); };
  const envelopes: FixDispatchEnvelope[] = [];
  const admitted: number[] = [];
  const unexpected = () => assert.fail("unexpected sweep effect");
  const effects = {
    readLiveState: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    readLedger: () => rows, readLedgerUnion: () => ({ complete: true, lines: rows }),
    appendLine: (_path, row) => { rows.push(row); },
    claimFixAdmission: (pr) => { admitted.push(pr.prNumber); return { admitted: true }; },
    arm: unexpected, close: unexpected, dispatchFix: unexpected, escalate: unexpected,
    reviewerCodeStaleThisPass: () => undefined,
  } satisfies Partial<SweepDeps> & { reviewerCodeStaleThisPass: () => undefined };
  const noop = () => {};
  const host = {
    buildSweepEffects: () => effects, buildInboxDraftHook: () => noop,
    createPlanFilingClassificationTelemetry: () => noop, buildEscalationTriageRuntime: noop,
    sweepPostFixReverification: () => ({ results: [] }), tickReadReverificationDeps: () => ({}),
    updatedForWorkflowFromLedger: () => () => false, buildRereadPrAtAct: noop,
    handedOffHeadRiskJudge: noop, checkMergedRiskStops: noop, codeScanningJudgeDeps: () => ({}),
    sweepEscalationReconcile: noop, sweepPrTerminalRung: noop,
    runTmpSweepRung: noop, runWorkerTailSweepRung: noop, runInflightLockSweepRung: noop,
    runWorkerStallDetectorRung: noop, runMountRecommenderRung: noop,
  } as unknown as SweepCommandHost;
  const hook = buildSweepHook(host, "fixture-owner", "fixture", { root, claudeBin: "/bin/true" }, join(stateDir, "ledger.ndjson"),
    "sweep-t16066", publicPlan, log, undefined, {} as NonNullable<Parameters<typeof buildSweepHook>[9]>,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    () => publicPlan, undefined, undefined, tickRead);
  const catalog: { repository: string; snapshot: OpsCatalogShadowInput | undefined } = {
    repository: REPOSITORY, snapshot: { outcome: "ok", plan: opsPlan },
  };
  const pass = withSweepTaskReaders({
    reloadPlanForFixImpl: () => publicPlan,
    opsCatalogForContract: { get repository() { return catalog.repository; }, current: () => catalog.snapshot },
  }, hook);
  installDetachedWorkHost({
    hosts: new Set(["fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
    spawnFix: async ({ envelope }) => {
      envelopes.push(envelope);
      return { runId: `t16066-child-${envelopes.length}`, settled: Promise.resolve({ status: "succeeded" }) };
    },
  });
  t.after(async () => {
    await drainDetachedSweepActions();
    installDetachedWorkHost(undefined);
    resetChildWork();
    rmSync(root, { recursive: true, force: true });
  });
  async function sweep() {
    await pass();
    await drainDetachedSweepActions();
    assert.deepEqual(rows.filter((row) => row.step === "sweep.error"), []);
    assert.equal(rows.findLast((row) => row.step === "sweep.full_prelude")?.tick_read_source, source);
  }
  function canonicalRead(plan: Plan): RecheckPorts["readTask"] {
    return async (taskId) => {
      const read = await findReleasePlanInCatalogs(taskId, publicPlan, {
        stateDir, opsSnapshot: { outcome: "ok", plan, counts: {
          treeEntries: 1, shards: 1, bytes: 64, passes: 1, fetchedObjects: [1], cachedObjects: 0,
        } },
      }, "fix-dispatch");
      if (read.outcome === "absent") return { found: false };
      assert.equal(read.outcome, "found");
      const contextDigest = read.catalog === "ops" ? opsFixTaskContextDigest(read.plan.byId.get(taskId)!) :
        riskJudgePlanContextDigestFor(read.plan)({ taskId });
      return { found: true, merged: false, retired: false, contextDigest,
        ...(read.catalog === "ops" ? { requiresContextDigest: true } : {}) };
    };
  }
  return { sweep, catalog, rows, admitted, envelopes, opsPr, publicPlan, opsPlan, canonicalRead, prs, destinationPath };
}

function childPorts(readTask: RecheckPorts["readTask"]): RecheckPorts {
  return {
    hold: () => undefined, readTask, log: () => {},
    readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
  };
}

test("a full pass served the tick's composed plan sends an ops fix child the ops record's context digest", async (t) => {
  for (const source of ["served", "joined"] as const) await t.test(source, async (t) => {
    const f = fixture(t, { source });
    await f.sweep();
    assert.equal(f.envelopes.length, 1);
    const envelope = f.envelopes[0]!;
    assert.deepEqual(await recheckFixDispatch(envelope, childPorts(f.canonicalRead(f.opsPlan))), { ok: true });
    assert.equal(envelope.planContextDigest, opsFixTaskContextDigest(f.opsPlan.byId.get(OPS)!));
  });
});

test("a last-good ops snapshot still binds the fix digest", async (t) => {
  const f = fixture(t);
  f.catalog.snapshot = servedAsLastGood({ outcome: "ok", plan: f.opsPlan }, { refusal: "stale", snapshotAgeMs: 400 });
  await f.sweep();
  assert.equal(f.envelopes.length, 1);
  const envelope = f.envelopes[0]!;
  const changed = planFor(OPS, { title: "changed canonical record" });
  assert.deepEqual(await recheckFixDispatch(envelope, childPorts(f.canonicalRead(changed))), {
    ok: false, reason: `task ${OPS}'s canonical context changed since the sweep decided`,
  });
  assert.equal(envelope.planContextDigest, opsFixTaskContextDigest(f.opsPlan.byId.get(OPS)!));
});

test("an unbindable ops fix is deferred without a child", async (t) => {
  const cases = [
    ["ops_snapshot_missing", (f: ReturnType<typeof fixture>) => { f.catalog.snapshot = undefined; }],
    ["ops_destination_mismatch", (f: ReturnType<typeof fixture>) => { f.catalog.repository = "fixture-owner/different"; }],
    ["ops_composition_malformed", (f: ReturnType<typeof fixture>) => {
      f.catalog.snapshot = { outcome: "ok", plan: { tasks: f.opsPlan.tasks, byId: new Map() } };
    }],
    ["ops_task_held", (f: ReturnType<typeof fixture>) => {
      f.catalog.snapshot = { outcome: "ok", plan: planFor(OPS, { depends_on: ["W1-T99999"] }) };
    }],
  ] as const;
  for (const [reason, change] of cases) await t.test(reason, async (t) => {
    const f = fixture(t);
    change(f);
    await f.sweep();
    assert.equal(f.admitted.length, 0);
    assert.equal(f.envelopes.length, 0);
    assert.deepEqual(f.rows.filter((row) => row.step === "sweep.fix.context_unbound")
      .map(({ pr_number, head_sha, reason }) => ({ pr_number, head_sha, reason })),
    [{ pr_number: f.opsPr.prNumber, head_sha: HEAD, reason }]);
    assert.equal(f.rows.findLast((row) => row.step === "sweep.full_tail")?.fix_context_unbound, 1);
    assert.equal(f.rows.findLast((row) => row.step === "sweep.disposed")?.acted, false);
    assert.equal(f.rows.some((row) => row.step === "sweep.fix.claim_released_at_pass_end"), false);
    f.catalog.repository = REPOSITORY;
    f.catalog.snapshot = { outcome: "ok", plan: f.opsPlan };
    await f.sweep();
    assert.equal(f.rows.findLast((row) => row.step === "sweep.full_tail")?.fix_context_unbound, 0);
    assert.deepEqual(f.admitted, [f.opsPr.prNumber]);
    assert.deepEqual(f.envelopes.map((envelope) => envelope.planContextDigest), [opsFixTaskContextDigest(f.opsPlan.byId.get(OPS)!)]);
  });
});

test("generated lane and hand-fix PRs still dispatch without a plan record", async (t) => {
  for (const reason of ["ops_task_missing", "ops_destination_off"]) await t.test(reason, async (t) => {
    const f = fixture(t);
    const otherOpsPlan = planFor("W1-T16067");
    f.catalog.snapshot = { outcome: "ok", plan: otherOpsPlan };
    if (reason === "ops_destination_off") rmSync(f.destinationPath);
    const triage = prFor("TRIAGE-fb-1796439700000-755f93", 83);
    const retro = { ...prFor("RETRO-1796439700000", 84), headRefName: "run-RETRO-1796439700000" };
    const handFix = prFor("PR-85", 85);
    f.prs.push(triage, retro, handFix);

    await f.sweep();

    assert.deepEqual(f.admitted, [83, 84, 85]);
    assert.deepEqual(f.envelopes.map(({ pr }) => pr.taskId), [triage.taskId, retro.taskId, handFix.taskId]);
    for (const envelope of f.envelopes) {
      assert.equal(envelope.planContextDigest, undefined);
      assert.deepEqual(await recheckFixDispatch(envelope, childPorts(f.canonicalRead(otherOpsPlan))), { ok: true });
    }
    assert.deepEqual(f.rows.filter((row) => row.step === "sweep.fix.context_unbound")
      .map(({ pr_number, head_sha, reason }) => ({ pr_number, head_sha, reason })),
    [{ pr_number: f.opsPr.prNumber, head_sha: HEAD, reason }]);
  });
});

test("a public task keeps its fix digest", async (t) => {
  const f = fixture(t, { publicSibling: true });
  await f.sweep();
  const envelope = f.envelopes.find(({ pr }) => pr.taskId === PUBLIC);
  assert.ok(envelope);
  const contextDigest = riskJudgePlanContextDigestFor(f.publicPlan)({ taskId: PUBLIC });
  assert.ok(contextDigest);
  assert.equal(envelope.planContextDigest, contextDigest);
  const ports = childPorts(f.canonicalRead(f.opsPlan));
  assert.deepEqual(await recheckFixDispatch(envelope, ports), { ok: true });
  const task = { found: true, merged: false, retired: false, contextDigest } as const;
  const refusals: Array<[Partial<RecheckPorts>, string]> = [
    [{ readLivePr: async () => ({ state: "OPEN", headSha: "b".repeat(40) }) }, `the PR head moved from ${HEAD} to ${"b".repeat(40)}`],
    [{ readTask: () => ({ ...task, merged: true }) }, `task ${PUBLIC} is already merged`],
    [{ readTask: () => ({ ...task, retired: true }) }, `task ${PUBLIC} is retired`],
    [{ readTask: () => ({ ...task, contextDigest: "changed" }) }, `task ${PUBLIC}'s canonical context changed since the sweep decided`],
  ];
  for (const [overrides, reason] of refusals) {
    assert.deepEqual(await recheckFixDispatch(envelope, { ...ports, ...overrides }), { ok: false, reason });
  }
  assert.equal(f.envelopes.find(({ pr }) => pr.taskId === OPS)?.planContextDigest, opsFixTaskContextDigest(f.opsPlan.byId.get(OPS)!),
    "the same pass selects the ops digest for the ops task");
});
