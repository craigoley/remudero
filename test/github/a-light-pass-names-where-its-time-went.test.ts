/**
 * W1-T17014 — A LIGHT PASS'S ROWS NAME WHERE ITS TIME WENT, PER STAGE, PER PULL REQUEST AND PER OVERLAPPING PASS.
 *
 * On the fleet host, 28 of 490 light passes on one day ran over 10 minutes (one 52), while their pre-review phases
 * explained seconds. The pre-review row now carries the tick id its batches' `sweep.summary` rows carry, the call's
 * wall time, and the calls already running when it started. Each batch's summary carries its stage wall times, the
 * event-loop time of its own work and of each pull request's action, and the batches it overlapped.
 *
 * The hook tests drive the real `buildSweepLightHook` with a PATH-shim `gh`, as W1-T13831's suite does.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep, setImmediate as tick } from "node:timers/promises";
import { test } from "node:test";
import type { LightPassScope } from "#src/lib/daemon.js";
import { createGhCallPacer } from "#src/lib/github-transport.js";
import { reviewInputDigest } from "#src/lib/review.js";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, LightPassStageTiming, runSweepLightPass,
  type BuildSweepEffectsDeps, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";

const IDLE: LightPassScope = { reviewOnly: true, scope: "idle" };

function view(prNumber: number, headSha: string): OpenPrView {
  return { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha,
    headRefName: `run-W1-T${prNumber}-1`, lastActivityAt: new Date().toISOString(),
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, mergeState: "clean", changedFiles: ["src/subject.ts"],
    reviewInputDigest: reviewInputDigest(headSha, `Remudero-Task: W1-T${prNumber}`) };
}

/** Holds the event loop for `ms`, as a synchronous ledger parse does. */
function block(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* busy on purpose */ }
}

/** Two open PRs, served to the pass after `servedDelayMs`; reviews post at once. */
function fixture(servedDelayMs: number) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}light-time-`));
  const rows: Array<Record<string, unknown>> = [];
  const logs: Array<Record<string, unknown>> = [];
  const gh = ghShim([
    { when: "state=open", stdout: "[]" },
    { when: "state=closed", stdout: "[]" },
    { when: "", stdout: "[]" },
  ], { kind: "light-time" });
  const keys = ["PATH", "RMD_GH_CACHE_HOME", "RMD_GH_TRANSPORT_FLOOR", "RMD_GH_SHARED_READ_GAP_MS"] as const;
  const oldEnv = keys.map((key) => [key, process.env[key]] as const);
  process.env.PATH = `${gh.dir}:${process.env.PATH}`;
  process.env.RMD_GH_CACHE_HOME = join(root, "gh-cache");
  process.env.RMD_GH_TRANSPORT_FLOOR = "advisory";
  process.env.RMD_GH_SHARED_READ_GAP_MS = "0";
  const effects: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "TLIGHT", readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); }, readLedgerUnion: () => ({ complete: true, lines: rows }),
    readActiveWorkerCount: () => 0, arm: async () => "armed" as const,
    postReview: () => {},
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"),
    readLiveState: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    rereadPrAtAct: async (pr) => pr, readMainTip: async () => "main-1",
  };
  const io = {
    effects: (_deps: BuildSweepEffectsDeps) => effects,
    readCompare: async () => ({ ahead_by: 0, files: [] }),
    openPrViews: (_scope?: LightPassScope, read?: "pass" | "refill") => read === "refill" ? undefined
      : Object.assign(sleep(servedDelayMs).then(() => [view(91, "head-91"), view(92, "head-92")]),
        { servedReadStartedAtMs: Date.now() }),
    pacer: createGhCallPacer({ minGapMs: 0, rateLimitGapMs: 0, sleep: async () => {} }),
  };
  const hook = buildSweepLightHook("o", "r", { root } as never, effects.ledgerPath, "TLIGHT", { tasks: [], byId: new Map() },
    (step, extra = {}) => { logs.push({ step, ...extra }); }, undefined, () => false, () => ({ tasks: [], byId: new Map() }),
    undefined, undefined, io);
  return { hook, logs,
    timing: () => logs.filter((row) => row.step === "sweep_light.pre_review_timing"),
    summaries: () => logs.filter((row) => row.step === "sweep.summary"),
    async cleanup() {
      // The pass's detached work (a refill's own open-PR read) may still shell out to gh after the pass returns; the
      // shim stays on PATH until no gh call has started or ended for 40 quiet rounds, as W1-T13831's suite waits.
      for (let quiet = 0, rounds = 0; quiet < 40 && rounds < 600; rounds++) {
        const before = gh.events().length;
        await sleep(50);
        const after = gh.events();
        const open = after.filter((event) => event.phase === "start").length - after.filter((event) => event.phase === "end").length;
        quiet = open === 0 && after.length === before ? quiet + 1 : 0;
      }
      for (const [key, value] of oldEnv) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(gh.dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    } };
}

test("W1-T17014: a light pass's summary names its stages and each pull request's action, joined to its pre-review row by tick", async () => {
  const f = fixture(5);
  try {
    await f.hook(undefined);
    assert.equal(f.logs.filter((row) => row.step === "sweep_light.error").length, 0, JSON.stringify(f.logs));
    const [timing] = f.timing();
    assert.equal(typeof timing?.tick_id, "string", JSON.stringify(timing));
    assert.ok(typeof timing?.elapsed_ms === "number" && timing.elapsed_ms >= 0, "the call names its own wall time");
    const batches = f.summaries().filter((row) => row.tick_id === timing!.tick_id);
    assert.ok(batches.length > 0, `a batch summary carries the call's tick id: ${JSON.stringify(f.summaries())}`);
    for (const batch of batches) {
      const stages = batch.stage_ms as Record<string, number>;
      assert.equal(typeof stages.selection, "number", JSON.stringify(batch));
      const sync = batch.stage_sync_on_loop_ms as Record<string, number>;
      assert.equal(typeof sync.pass, "number");
      assert.equal(typeof sync.pr_actions, "number");
      assert.ok(Array.isArray(batch.overlapping_passes_at_start));
      assert.equal(typeof batch.peak_overlapping_passes, "number");
    }
    const actions = batches.flatMap((batch) => batch.pr_actions as Array<Record<string, unknown>>);
    assert.deepEqual(actions.map((a) => a.pr_number).sort(), [91, 92], JSON.stringify(batches));
    for (const action of actions) {
      assert.equal(typeof action.wall_ms, "number", JSON.stringify(action));
      assert.equal(typeof action.sync_on_loop_ms, "number", JSON.stringify(action));
    }
    for (const batch of batches.filter((b) => (b.pr_actions as unknown[]).length > 0)) {
      assert.equal(typeof (batch.stage_ms as Record<string, number>).fan_out, "number", "a batch with actions times its fan-out");
    }
  } finally { await f.cleanup(); }
});

test("W1-T17014: a light pass that starts while another runs names it, and the first records the overlap", async () => {
  const f = fixture(150);
  try {
    const first = f.hook(undefined);
    await sleep(30);
    const second = f.hook(IDLE);
    await Promise.all([first, second]);
    const rows = f.timing();
    assert.equal(rows.length, 2, JSON.stringify(f.logs));
    const ordinary = rows.find((row) => row.pass_scope === "ordinary")!;
    const idle = rows.find((row) => row.pass_scope === "idle")!;
    const seen = idle.overlapping_calls_at_start as Array<Record<string, unknown>>;
    assert.deepEqual(seen.map((c) => [c.tick_id, c.pass_scope]), [[ordinary.tick_id, "ordinary"]]);
    assert.ok((seen[0]!.running_ms as number) >= 0);
    assert.deepEqual(ordinary.overlapping_calls_at_start, [], "nothing ran before the first call");
    assert.equal(ordinary.peak_overlapping_calls, 1, "the first call saw one other call start beside it");
  } finally { await f.cleanup(); }
});

test("W1-T18222: a light pass that throws leaves no timing hook enabled", async (t) => {
  // The hook calls `push` before every async callback of the process, so a call after the pass ended means it is still on.
  const push = t.mock.method(LightPassStageTiming.prototype as unknown as { push: (key?: string) => void }, "push");
  const failure = new Error("the ledger cannot be read");
  const deps = { ledgerPath: "/unused/ledger.ndjson", runId: "TLIGHT", log: () => {}, appendLine: () => {},
    readLedger: () => { throw failure; } } as unknown as SweepDeps;
  await assert.rejects(runSweepLightPass([view(91, "head-91")], deps, DEFAULT_SWEEP_POLICY), (error) => error === failure);
  assert.ok(push.mock.callCount() > 0, "the pass was timed");
  push.mock.resetCalls();
  await tick();
  await sleep(1);
  assert.equal(push.mock.callCount(), 0, "no callback after the failed pass is timed");
});

test("W1-T17014: the stage timing counts each pull request's loop time to that pull request, exclusive of the pass", async (t) => {
  await t.test("a refilled review lane's action counts to its own pull request", refillCountsToItsPullRequest);
  const timing = new LightPassStageTiming();
  await timing.run("pass", async () => {
    block(20);
    timing.mark("fan_out_start");
    await Promise.all([
      timing.run("pr:1", async () => { block(40); }),
      timing.run("pr:2", async () => { await tick(); block(60); }),
    ]);
    timing.prSettled(1, 40);
    timing.prSettled(2, 60);
    timing.mark("fan_out_end");
    await tick();
    block(10);
  });
  const out = timing.finish() as { stage_ms: Record<string, number>; stage_sync_on_loop_ms: Record<string, number>;
    pr_actions: Array<{ pr_number: number; wall_ms?: number; sync_on_loop_ms: number }> };
  const pr = new Map(out.pr_actions.map((a) => [a.pr_number, a]));
  assert.ok(pr.get(1)!.sync_on_loop_ms >= 39, JSON.stringify(out));
  assert.ok(pr.get(2)!.sync_on_loop_ms >= 59, "an action's async continuation still counts to it");
  assert.ok(out.stage_sync_on_loop_ms.pass! >= 29, "the pass's own work counts to the pass");
  assert.ok(out.stage_sync_on_loop_ms.pass! < 29 + 39, "a nested action's time is not counted twice");
  assert.deepEqual(out.pr_actions.map((a) => a.pr_number), [2, 1], "the slowest action is named first");
  assert.ok(out.stage_ms.fan_out! >= 99 && out.stage_ms.selection! >= 19 && out.stage_ms.after_fan_out! >= 9, JSON.stringify(out));
});

/** One review lane and three waiting heads: the second and third start as refills of the lane the first frees. Each
 *  review holds the loop for 60 ms, and the pass stays open until all three have run, so its row must name each. */
async function refillCountsToItsPullRequest(): Promise<void> {
  const now = Date.now();
  const rows: Array<Record<string, unknown>> = [];
  const logs: Array<Record<string, unknown>> = [];
  const started: number[] = [];
  let allReviewed!: () => void;
  const reviewed = { promise: new Promise<void>((done) => { allReviewed = done; }), resolve: () => allReviewed() };
  const head = (n: number): OpenPrView => ({ ...view(n, `head-${n}`), reviewInputDigest: `input-${n}`,
    createdAt: new Date(now - (10 - n) * 60_000).toISOString(), lastActivityAt: new Date(now - 60_000 * n).toISOString() });
  const deps: SweepDeps = {
    ledgerPath: "/unused", runId: "refill-timing", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row as Record<string, unknown>); },
    readActiveWorkerCount: () => 0, readLiveHeadSha: async (pr) => pr.headSha,
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    log: (step, extra = {}) => { logs.push({ step, ...extra }); },
    postReview: async (pr) => {
      started.push(pr.prNumber);
      block(60);
      rows.push({ run_id: "review", task_id: pr.taskId!, step: "review.posted", state: "success",
        pr_url: pr.prUrl, head_sha: pr.headSha, review_input_digest: pr.reviewInputDigest });
      if (started.length === 3) reviewed.resolve();
    },
  };
  try {
    // The pass stays open until the refills have run, as a batch held by its other work does on the host.
    const stayOpen: SweepDeps = { ...deps, reconcilePrimaryShadowAlert: async () => { await reviewed.promise; } };
    await runSweepLightPass([head(1), head(2), head(3)], stayOpen, { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1 });
    await reviewed.promise;
    const refilled = rows.filter((row) => row.step === "sweep.review_refilled").map((row) => row.pr_number);
    assert.deepEqual(refilled, [2, 3], `the second and third heads start as refills: ${JSON.stringify(started)}`);
    const summary = logs.find((row) => row.step === "sweep.summary");
    const actions = new Map((summary?.pr_actions as Array<{ pr_number: number; sync_on_loop_ms: number }> ?? [])
      .map((a) => [a.pr_number, a]));
    for (const n of [2, 3]) {
      assert.ok((actions.get(n)?.sync_on_loop_ms ?? 0) >= 55, `refill ${n} counts its 60 ms to its own key: ${JSON.stringify(summary)}`);
    }
  } finally {
    reviewed.resolve();
    await drainInFlightReviews({ boundMs: 1000 });
  }
}
