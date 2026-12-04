// @source-text-subject: one test below parses src/lib/daemon.ts's dispatch loop to prove no wait it makes goes unnamed;
// its subject IS that text. The operator allowed this exemption from the W1-T2905 census on 2026-12-04.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "acorn";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

import { createCycleStageCursor, CYCLE_STAGE_HELD_STEP, cycleStageHeldTick, livenessPulseTick, noteDaemonRow, type CycleStageHeldMemo,
  type LivenessPulseState } from "#src/lib/liveness-pulse.js";

const INTERVAL = 1_000;
type Row = { step: string; extra: Record<string, unknown> };

test("cycle stage held criterion 1: an iteration awaiting a stage past one poll interval writes that stage and its age", () => {
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => void rows.push({ step, extra });
  const memo: CycleStageHeldMemo = {};
  const held = { stage: "tick_sweeps", stageEnteredAtMs: 10_000, iterationStartedAtMs: 9_000 };
  cycleStageHeldTick(memo, held, 9_000 + INTERVAL, INTERVAL, log);
  assert.equal(rows.length, 0, "an iteration exactly one interval past its tick is not yet past it");
  cycleStageHeldTick(memo, undefined, 99_000, INTERVAL, log);
  assert.equal(rows.length, 0, "no iteration under way writes nothing");
  cycleStageHeldTick(memo, held, 9_000 + INTERVAL + 1, INTERVAL, log);
  assert.deepEqual(rows, [{ step: CYCLE_STAGE_HELD_STEP, extra: { stage: "tick_sweeps", stage_age_ms: 1,
    iteration_age_ms: INTERVAL + 1, poll_interval_ms: INTERVAL } }]);
  // Short stages that each stay under one interval but together pass it are still named: eligibility is the time since
  // the tick, not the stage's own age (a 60 s poll with a 45 s refresh_merged at 90 s past the tick).
  const chained: Row[] = [];
  const chainedMemo: CycleStageHeldMemo = {};
  const chainLog = (step: string, extra: Record<string, unknown> = {}) => void chained.push({ step, extra });
  cycleStageHeldTick(chainedMemo, { stage: "tick_head", stageEnteredAtMs: 0, iterationStartedAtMs: 0 }, 600, INTERVAL, chainLog);
  cycleStageHeldTick(chainedMemo, { stage: "refresh_merged", stageEnteredAtMs: 750, iterationStartedAtMs: 0 }, 1_500, INTERVAL, chainLog);
  assert.deepEqual(chained.map(r => [r.extra.stage, r.extra.stage_age_ms, r.extra.iteration_age_ms]), [["refresh_merged", 750, 1_500]]);
  // The cursor the pulse reads restarts at daemon.tick, before the new iteration awaits anything: a pulse 300 ms into
  // the next tick head names tick_head with that iteration's age, never the previous iteration's settle stage.
  const cursor = createCycleStageCursor();
  assert.equal(cursor.read(), undefined, "nothing is read before the first tick");
  cursor.enter("settle", 1);
  assert.equal(cursor.read(), undefined, "a stage before any tick is not an iteration");
  cursor.tick(0); cursor.enter("settle", 500);
  cursor.tick(5_000);
  const atTick: Row[] = [];
  cycleStageHeldTick({}, cursor.read(), 5_300, INTERVAL, (step, extra = {}) => void atTick.push({ step, extra }));
  assert.deepEqual(atTick, [], "300 ms after a tick nothing is held");
  assert.deepEqual(cursor.read(), { stage: "tick_head", stageEnteredAtMs: 5_000, iterationStartedAtMs: 5_000 });
  cursor.enter("selection", 5_400);
  assert.deepEqual(cursor.read(), { stage: "selection", stageEnteredAtMs: 5_400, iterationStartedAtMs: 5_000 });
});

test("cycle stage held criterion 1: an idle wait the iteration makes after its last marked stage is named as itself while pending", async () => {
  const cursor = createCycleStageCursor();
  assert.equal(await cursor.during("idle_wait", 0, async () => "before any tick"), "before any tick");
  assert.equal(cursor.read(), undefined);
  cursor.tick(0); cursor.enter("selection", 10);
  let release!: () => void;
  const pending = cursor.during("idle_wait", 100, () => new Promise<void>((r) => { release = r; }));
  assert.deepEqual(cursor.read(), { stage: "idle_wait", stageEnteredAtMs: 100, iterationStartedAtMs: 0 });
  const rows: Row[] = [];
  cycleStageHeldTick({}, cursor.read(), 1_102, INTERVAL, (step, extra = {}) => void rows.push({ step, extra }));
  assert.deepEqual(rows.map(r => [r.extra.stage, r.extra.stage_age_ms]), [["idle_wait", 1_002]],
    "the pulse names the wait and its own age, not the finished selection aged by it");
  // A nested wait (an idle light pass inside the idle sleep) names itself, then gives the outer wait back.
  let inner!: () => void;
  const nested = cursor.during("idle_light_pass", 200, () => new Promise<void>((r) => { inner = r; }));
  assert.equal(cursor.read()?.stage, "idle_light_pass");
  inner(); await nested;
  assert.equal(cursor.read()?.stage, "idle_wait");
  release(); await pending;
  assert.deepEqual(cursor.read(), { stage: "selection", stageEnteredAtMs: 10, iterationStartedAtMs: 0 });
  // A wait still pending when the next tick lands never overrides that tick's stages.
  let late!: () => void;
  const stale = cursor.during("idle_wait", 300, () => new Promise<void>((r) => { late = r; }));
  cursor.tick(2_000);
  assert.equal(cursor.read()?.stage, "tick_head");
  late(); await stale;
  assert.deepEqual(cursor.read(), { stage: "tick_head", stageEnteredAtMs: 2_000, iterationStartedAtMs: 2_000 });
  // A rejected wait gives the stage back too.
  cursor.enter("lanes", 2_100);
  await assert.rejects(cursor.during("idle_wait", 2_200, async () => { throw new Error("sleep failed"); }));
  assert.equal(cursor.read()?.stage, "lanes");
  // The row reports on the loop, not on work, so the quiet clock the pulse keeps is not reset by it.
  const pulse: LivenessPulseState = { lastWorkRowAtMs: 0, lastTickAtMs: 0 };
  noteDaemonRow(pulse, CYCLE_STAGE_HELD_STEP, 50_000);
  assert.equal(pulse.lastWorkRowAtMs, 0);
  const pulses: Row[] = [];
  livenessPulseTick(pulse, 50_000, INTERVAL, (step, extra = {}) => void pulses.push({ step, extra }), () => undefined);
  assert.equal(pulses.at(-1)?.extra.quiet_ms, 50_000);
});

test("cycle stage held criterion 2: a held stage is written again only when its age doubles", () => {
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => void rows.push({ step, extra });
  const memo: CycleStageHeldMemo = {};
  const held = { stage: "settle", stageEnteredAtMs: 0, iterationStartedAtMs: 0 };
  for (let now = 0; now <= 20_000; now += INTERVAL / 2) cycleStageHeldTick(memo, held, now, INTERVAL, log);
  assert.deepEqual(rows.map(r => r.extra.stage_age_ms), [1_500, 3_000, 6_000, 12_000]);
  // A new stage, or the same stage entered again, starts its own series at once.
  cycleStageHeldTick(memo, { stage: "selection", stageEnteredAtMs: 18_000, iterationStartedAtMs: 0 }, 20_000, INTERVAL, log);
  cycleStageHeldTick(memo, { stage: "settle", stageEnteredAtMs: 18_500, iterationStartedAtMs: 0 }, 20_000, INTERVAL, log);
  assert.deepEqual(rows.slice(4).map(r => [r.extra.stage, r.extra.stage_age_ms]), [["selection", 2_000], ["settle", 1_500]]);
  // The age a row names is the next row's doubling baseline, even when the stage was young: named at 750 ms, it is
  // named again at the first pulse past 1,500 ms, not held back to twice the poll interval.
  const young: Row[] = [];
  const youngMemo: CycleStageHeldMemo = {};
  const youngLog = (step: string, extra: Record<string, unknown> = {}) => void young.push({ step, extra });
  for (const now of [1_500, 2_000, 2_250, 2_500, 3_000]) {
    cycleStageHeldTick(youngMemo, { stage: "lanes", stageEnteredAtMs: 750, iterationStartedAtMs: 0 }, now, INTERVAL, youngLog);
  }
  assert.deepEqual(young.map(r => r.extra.stage_age_ms), [750, 1_500]);
});

test("cycle stage held criterion 3: the daemon's pulse names the stage a long dispatch holds the iteration in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-held-stage-"));
  const rows: Row[] = [];
  try {
    const file = join(dir, "tasks.yaml");
    writeFileSync(file, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
    const merged = new Set<string>();
    await runDaemon(loadPlan(file), {
      refreshMerged: () => (id) => merged.has(id),
      runOne: async (id) => {
        await new Promise((r) => setTimeout(r, 300));
        merged.add(id);
        return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" as const };
      },
      sleep: async () => {},
      log: (step, extra = {}) => void rows.push({ step, extra }),
      livenessPulse: true,
    } satisfies DaemonDeps, { max: 1, pollIntervalMs: 20 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const held = rows.filter(r => r.step === CYCLE_STAGE_HELD_STEP);
  assert.ok(held.length > 0, "a 300 ms dispatch at a 20 ms interval is held past one interval");
  const stages = held.filter(r => r.extra.stage === held[0].extra.stage).map(r => r.extra.stage_age_ms as number);
  assert.ok(stages.every((age, i) => i === 0 || age >= 2 * stages[i - 1]), `ages double: ${stages.join(",")}`);
  assert.ok(held.some(r => r.extra.stage === "lanes:admitted_work"), JSON.stringify(held.map(r => r.extra.stage)));
});

/** One daemon pass over task A whose `slow` dependency answers 300 ms late; the stages its pulse named. */
async function heldStagesWhenSlow(slow: (late: <T>(value: T) => Promise<T>) => Partial<DaemonDeps>): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "rmd-held-await-"));
  const rows: Row[] = [];
  const late = <T>(value: T): Promise<T> => new Promise((r) => setTimeout(() => r(value), 300));
  try {
    const file = join(dir, "tasks.yaml");
    writeFileSync(file, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
    const merged = new Set<string>();
    await runDaemon(loadPlan(file), {
      refreshMerged: () => (id) => merged.has(id),
      runOne: async (id) => {
        merged.add(id);
        return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" as const };
      },
      sleep: async () => {},
      log: (step, extra = {}) => void rows.push({ step, extra }),
      livenessPulse: true,
      ...slow(late),
    } satisfies DaemonDeps, { max: 1, pollIntervalMs: 20 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return [...new Set(rows.filter(r => r.step === CYCLE_STAGE_HELD_STEP).map(r => String(r.extra.stage)))];
}

test("cycle stage held criterion 1: every await the iteration makes is named while pending, never the finished stage before it", async () => {
  // Round 4 (2026-12-03): the pre-admission freshness re-check, awaited after selection had finished, read as `selection`.
  let freshnessReads = 0;
  const recheck = await heldStagesWhenSlow((late) => ({
    checkFreshness: () => (++freshnessReads === 2 ? late({ stale: false }) : { stale: false }),
  }));
  assert.ok(recheck.includes("selection:self_freshness_read"), JSON.stringify(recheck));
  assert.ok(!recheck.includes("selection"), `the finished selection is never named: ${JSON.stringify(recheck)}`);
  // The same holds for an await at the top of the tick and for one in the merged-set read: each names itself.
  const top = await heldStagesWhenSlow((late) => ({ checkFreshness: () => late({ stale: false }) }));
  assert.ok(top.includes("tick_head:freshness_read"), JSON.stringify(top));
  const mergedRead = await heldStagesWhenSlow((late) => ({ refreshMergedAsync: () => late(() => false) }));
  assert.ok(mergedRead.includes("refresh_merged:refresh_merged_async"), JSON.stringify(mergedRead));
});

test("cycle stage held criterion 2: a nested wait that displaces an outer one leaves the outer wait's doubling baseline in place", async () => {
  // Round 5 (2026-12-04): a light pass nested in the idle wait reset the outer wait's baseline, so with a 60 s poll the
  // same outer entry was written at 169 s and again at 289 s, before its 338 s doubling.
  const cursor = createCycleStageCursor();
  const rows: Row[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => void rows.push({ step, extra });
  const memo: CycleStageHeldMemo = {};
  const poll = 60_000;
  cursor.tick(0);
  let releaseOuter!: () => void;
  const outer = cursor.during("idle_wait", 0, () => new Promise<void>((r) => { releaseOuter = r; }));
  cycleStageHeldTick(memo, cursor.read(), 169_000, poll, log);
  let releaseInner!: () => void;
  const inner = cursor.during("light_pass", 170_000, () => new Promise<void>((r) => { releaseInner = r; }));
  cycleStageHeldTick(memo, cursor.read(), 250_000, poll, log);
  releaseInner();
  await inner;
  cycleStageHeldTick(memo, cursor.read(), 289_000, poll, log);
  cycleStageHeldTick(memo, cursor.read(), 338_000, poll, log);
  releaseOuter();
  await outer;
  assert.deepEqual(rows.map((r) => [r.extra.stage, r.extra.stage_age_ms]),
    [["idle_wait", 169_000], ["light_pass", 80_000], ["idle_wait", 338_000]], "the restored outer wait doubles on its own baseline");
  // A new iteration starts its own series, even for a stage of the same name entered at the same time.
  cycleStageHeldTick(memo, { stage: "idle_wait", stageEnteredAtMs: 0, iterationStartedAtMs: 1 }, 169_001, poll, log);
  assert.equal(rows.length, 4);
});

test("cycle stage held criterion 1: no await the iteration makes, and no wait it returns, is left unnamed", () => {
  // Round 5 (2026-12-04): a restart requested at the top of the cycle returned its freshness exit unnamed, so the pulse
  // named `tick_head` while the exit awaited the in-flight sweep. Every wait the loop body makes goes through `held`.
  const source = stripTypeScriptTypes(readFileSync(join(REPO_ROOT, "src/lib/daemon.ts"), "utf8"));
  type Node = { type: string; start: number; end: number; [key: string]: unknown };
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" }) as unknown as Node;
  const children = (node: Node): Node[] => Object.entries(node).flatMap(([key, value]) => key === "loc" ? [] :
    (Array.isArray(value) ? value : [value]).filter((v): v is Node => typeof (v as Node | null)?.type === "string"));
  const find = (node: Node, match: (n: Node) => boolean): Node | undefined =>
    match(node) ? node : children(node).map((c) => find(c, match)).find(Boolean);
  const loop = find(ast, (n) => n.type === "LabeledStatement" && (n.label as Node & { name: string }).name === "dispatchCycle");
  assert.ok(loop, "positive control: the dispatch loop is found");
  const isHeld = (n: Node | undefined) => n?.type === "CallExpression" && (n.callee as Node & { name?: string }).name === "held";
  // A yield of one turn and a returnless flush hold nothing pending, so they are not waits to name.
  const notWaits = [/^await new Promise\s*\(\(resolve\) => setImmediate\(resolve\)\)$/, /^await flushLifetimePressure\(\)$/];
  const unnamed: string[] = [];
  let named = 0;
  const visit = (node: Node): void => {
    if (/Function/.test(node.type)) return; // a nested function's awaits are its own, not the iteration's
    const wait = node.type === "AwaitExpression" ? node.argument as Node
      : node.type === "ReturnStatement" && (node.argument as Node | null)?.type === "CallExpression" ? node.argument as Node : undefined;
    if (wait) {
      const text = source.slice(node.start, node.end).replace(/\s+/g, " ");
      if (isHeld(wait)) named++;
      else if (!notWaits.some((re) => re.test(text))) unnamed.push(text.slice(0, 100));
    }
    for (const child of children(node)) visit(child);
  };
  visit(loop!);
  assert.deepEqual(unnamed, []);
  assert.ok(named > 100, `positive control: the scan reached the loop's named waits (${named})`);
});


test("cycle stage held criterion 1: a restart exit waiting for an in-flight sweep names that wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-held-restart-exit-"));
  const rows: Row[] = [];
  let finishSweep!: () => void;
  let markSweepStarted!: () => void;
  const sweepStarted = new Promise<void>((resolve) => { markSweepStarted = resolve; });
  const pendingSweep = new Promise<void>((resolve) => { finishSweep = resolve; });
  let restartArmed = false;
  const run = async (): Promise<void> => {
    try {
      const file = join(dir, "tasks.yaml");
      writeFileSync(file, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
      await runDaemon(loadPlan(file), {
        refreshMerged: () => () => true,
        sweep: async () => { markSweepStarted(); await pendingSweep; },
        consumeRestartRequest: () => {
          if (!restartArmed) return null;
          restartArmed = false;
          return { origin: "test", requestedAt: new Date(Date.now()).toISOString(), codeSha: "c".repeat(40) };
        },
        sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
        runOne: async (id) => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" }),
        log: (step, extra = {}) => void rows.push({ step, extra }),
        livenessPulse: true,
      } satisfies DaemonDeps, { pollIntervalMs: 20 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const daemon = run();
  try {
    await sweepStarted;
    restartArmed = true;
    for (let i = 0; i < 100 && !rows.some((r) => r.step === "daemon.restart_request_consumed"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(rows.some((r) => r.step === "daemon.restart_request_consumed"), "the cycle-top request was consumed");
    // Under load an earlier stage can be held past the 20 ms poll too, so wait for the exit's own row, not the first one.
    const namesExit = (r: Row) => r.step === CYCLE_STAGE_HELD_STEP && String(r.extra.stage).includes("stop_for_freshness");
    for (let i = 0; i < 100 && !rows.some(namesExit); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const held = rows.filter((r) => r.step === CYCLE_STAGE_HELD_STEP);
    assert.ok(held.length > 0, "the freshness exit remains held beyond one poll interval");
    assert.ok(held.some((r) => String(r.extra.stage).includes("stop_for_freshness")),
      `the pending freshness exit is named: ${JSON.stringify(held.map((r) => r.extra.stage))}`);
  } finally {
    finishSweep();
    await daemon;
  }
});

test("cycle stage held criterion 1: an operator stop draining an in-flight sweep names that wait", async () => {
  // Round 6 (2026-12-04): a STOP's summary closed the pulse with the owned services, then awaited the in-flight sweep,
  // so a stop held for minutes wrote no held row. The pulse now stops only once the stop drain settles.
  const dir = mkdtempSync(join(tmpdir(), "rmd-held-stop-drain-"));
  const rows: Row[] = [];
  let finishSweep!: () => void;
  let markSweepStarted!: () => void;
  const sweepStarted = new Promise<void>((resolve) => { markSweepStarted = resolve; });
  const pendingSweep = new Promise<void>((resolve) => { finishSweep = resolve; });
  let stopArmed = false;
  const run = async (): Promise<void> => {
    try {
      const file = join(dir, "tasks.yaml");
      writeFileSync(file, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
      await runDaemon(loadPlan(file), {
        refreshMerged: () => () => true,
        sweep: async () => { markSweepStarted(); await pendingSweep; },
        checkStop: () => (stopArmed ? "operator STOP" : undefined),
        sleep: async () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
        runOne: async (id) => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" }),
        log: (step, extra = {}) => void rows.push({ step, extra }),
        livenessPulse: true,
      } satisfies DaemonDeps, { pollIntervalMs: 20 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const daemon = run();
  let settled = false;
  void daemon.then(() => { settled = true; }, () => { settled = true; });
  try {
    await sweepStarted;
    stopArmed = true;
    for (let i = 0; i < 100 && !rows.some((r) => r.step === "daemon.stop"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(rows.some((r) => r.step === "daemon.stop"), "positive control: the STOP was read");
    const stopAt = rows.findIndex((r) => r.step === "daemon.stop");
    const namesDrain = (r: Row, i: number) => i > stopAt && r.step === CYCLE_STAGE_HELD_STEP && String(r.extra.stage).includes("summary");
    for (let i = 0; i < 200 && !rows.some(namesDrain); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(settled, false, "the stop is still draining the sweep");
    assert.ok(rows.some(namesDrain), `the draining stop is named: ${JSON.stringify(rows.slice(stopAt).filter((r) => r.step === CYCLE_STAGE_HELD_STEP).map((r) => r.extra.stage))}`);
  } finally {
    finishSweep();
    await daemon;
  }
});
