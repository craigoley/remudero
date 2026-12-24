import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { NOW_REFRESH_MS, NOW_SLOW_STAGE_MS, createNowView, type NowViewContext, type NowViewOptions } from "#src/lib/now-view.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import { createReadModelTicker, readModelSwitchesPath, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import type { GitHub } from "#src/lib/status.js";
import { closeReadModelFixture, readModelFixtureDir, type ReadModelFixtureScope } from "#test/helpers/read-model-fixture.js";

const T0 = Date.parse("2026-10-01T08:00:00.000Z");
const PASS_MS = 2_500;
/** The falsifier's stage clock: five of the seven stages read a seam that costs this much. */
const STAGE_MS = 600;
const IDS = ["W1-T1", "W1-T2", "W1-T3"];

type TestCtx = ReadModelFixtureScope;

function task(id: string): Task {
  return { id, title: `task ${id}`, repo: "remudero", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0 };
}

const PLAN: Plan = { tasks: IDS.map(task), byId: new Map(IDS.map((id) => [id, task(id)])) };

const GATEWAY = {
  readFailed: () => false, prByRef: () => null, findMergedByTrailer: () => null, findMergedByHeadBranch: () => [], listMergedHeadBranches: () => [],
  listOpenHeadBranches: () => [], headRefName: () => undefined, prBody: () => undefined, issueByUrl: () => ({ state: "OPEN", title: "t" }),
} as unknown as GitHub;

function handClock(): Clock & { advance(ms: number): void } {
  let ms = T0;
  return { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString(), advance: (by) => void (ms += by) };
}

function scratch(t: TestCtx): string {
  return readModelFixtureDir(t, "now-steps");
}

function seededDir(root: string, clock: Clock): string {
  const ledgerDir = join(root, "core", "state");
  mkdirSync(ledgerDir, { recursive: true });
  appendFileSync(join(ledgerDir, "ledger.ndjson"), IDS.map((id) => `${JSON.stringify({ ts: clock.iso(), step: "worker.assignment", task_id: id, run_id: `r-${id}` })}\n`).join(""));
  return ledgerDir;
}

/** Every seam a stage reads costs `costMs` on the clock: plan, github, probe, decisions and the plan source. */
function seams(clock: Clock & { advance(ms: number): void }, costMs: number): Partial<NowViewOptions> {
  const cost = <T>(value: T): T => (clock.advance(costMs), value);
  return {
    readPlan: () => cost(PLAN),
    github: () => cost({ github: GATEWAY, generation: "g", source: { asOf: null, state: "fresh" } }),
    hostProbe: { rateLimit: () => 5_000, diskFree: () => cost(1_000_000), readLive: () => [] },
    listGrilling: () => cost([]),
    planBehind: () => cost({ commits: 0 }),
  };
}

test("W1-T5066: the now view builds an instance across bounded steps within the pass budget", (t) => {
  const root = scratch(t);
  const clock = handClock();
  const ledgerDir = seededDir(root, clock);
  const feedbackRoot = join(root, "checkout");
  mkdirSync(join(feedbackRoot, "plan", "feedback"), { recursive: true });
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { now: "shadow" } }));
  const instance = { name: "core", ledgerDir, repo: "o/r", feedbackRoot };
  const view = createNowView({ instances: [instance], clock, ...seams(clock, STAGE_MS) });
  const calls: number[] = [];
  const timed = {
    ...view,
    prepare: (ctx: NowViewContext, more: () => boolean) => {
      const started = clock.now();
      try {
        return view.prepare(ctx, more);
      } finally {
        calls.push(clock.now() - started);
      }
    },
  };
  const posted: ReadModelWorkerMessage[] = [];
  const ticker = createReadModelTicker({ stateDir, instances: [instance], clock, views: [timed], oracle: "off", passBudgetMs: PASS_MS, post: (m) => void posted.push(m) });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  let ticks = 0;
  while (!posted.some((m) => m.type === "body" && m.entry.view === "now") && ticks < 20) {
    ticker.tick();
    ticks++;
    clock.advance(250);
  }
  const body = posted.find((m) => m.type === "body" && m.entry.view === "now");
  assert.ok(body?.type === "body", "the body was built");
  assert.deepEqual((body.entry.body.data as { board: { counts: unknown } }).board.counts, { running: 0, queued: 3, blocked: 0 });
  const working = calls.filter((ms) => ms > 0);
  assert.ok(working.length >= 2, `the build took ${working.length} prepare steps`);
  assert.ok(Math.max(...working) <= PASS_MS, `no step exceeded the pass: ${working.join(", ")} ms`);
  assert.equal(working.reduce((a, b) => a + b, 0), 5 * STAGE_MS, "every stage ran exactly once");
  assert.deepEqual(posted.filter((m) => m.type === "log" && m.step === "read_model.slow_view"), [], "no unit outgrew the pass");
});

function world(t: TestCtx) {
  const root = scratch(t);
  const clock = handClock();
  const ledgerDir = seededDir(root, clock);
  const db = openProjectorReadModel(join(root, "home"), "core", clock);
  closeReadModelFixture(t, () => db.close());
  const got = acquireLease(db, { clock, ttlMs: 1e12 });
  assert.ok(got.ok);
  createLedgerProjector({ ledgerDir, db, lease: got.lease, clock }).tick();
  const feedbackRoot = join(root, "checkout");
  mkdirSync(join(feedbackRoot, "plan", "feedback"), { recursive: true });
  const ctx: NowViewContext = {
    now: clock.now(), switches: { views: { now: "shadow" } },
    instances: [{ state: { instance: "core", generation: Number(db.meta("generation")), lease: "held", failures: 0, tickedAt: clock.now(), newestTs: null }, db, lease: got.lease }],
  };
  return { clock, ctx, instance: { name: "core", ledgerDir, repo: "o/r", feedbackRoot }, feedbackRoot };
}

test("W1-T5066: a stepped now body equals an unstepped build", (t) => {
  const w = world(t);
  const stepped = createNowView({ instances: [w.instance], clock: w.clock, ...seams(w.clock, 0) });
  let steps = 0;
  const oneStage = (): (() => boolean) => {
    let first = true;
    return () => {
      const allowed = first;
      first = false;
      return allowed;
    };
  };
  while (!stepped.prepare(w.ctx, oneStage())) steps++;
  assert.equal(steps, 6, "seven stages, one per step");
  assert.equal(stepped.prepare(w.ctx, oneStage()), true, "a finished build waits for materialize");
  const fromSteps = stepped.materialize(w.ctx);
  const unstepped = createNowView({ instances: [w.instance], clock: w.clock, ...seams(w.clock, 0) }).materialize(w.ctx);
  assert.equal(fromSteps.length, 1);
  assert.deepEqual(fromSteps, unstepped);
  assert.deepEqual(stepped.materialize(w.ctx), [], "nothing is due again until something moves");
});

test("W1-T5066: a stage slower than the pass is named in its own row", (t) => {
  const w = world(t);
  const logged: Array<Record<string, unknown>> = [];
  const view = createNowView({
    instances: [w.instance], clock: w.clock, log: (step, extra) => void logged.push({ step, ...extra }),
    ...seams(w.clock, 0), readPlan: () => (w.clock.advance(NOW_SLOW_STAGE_MS + 1), PLAN),
  });
  assert.equal(view.materialize(w.ctx).length, 1);
  const slow = logged.filter((row) => row.step === "read_model.now_slow_stage");
  assert.deepEqual(slow, [{ step: "read_model.now_slow_stage", instance: "core", stage: "plan", ms: NOW_SLOW_STAGE_MS + 1 }]);
});

test("W1-T5066: a failed stage discards its partial build and retries cleanly", (t) => {
  const w = world(t);
  const logged: Array<Record<string, unknown>> = [];
  let reads = 0;
  const view = createNowView({
    instances: [w.instance], clock: w.clock, ...seams(w.clock, 0),
    readPlan: () => {
      if (++reads === 1) throw new Error("synthetic plan read failure");
      return PLAN;
    },
    log: (step, extra) => void logged.push({ step, ...extra }),
  });
  assert.deepEqual(view.materialize(w.ctx), []);
  assert.deepEqual(logged, [{ step: "read_model.now_view_failed", instance: "core", error: "synthetic plan read failure", class: "plan-unreadable", retryAfterMs: NOW_REFRESH_MS }]);
  assert.equal(view.materialize({ ...w.ctx, now: w.ctx.now + NOW_REFRESH_MS }).length, 1);
  assert.equal(reads, 2);
});

/** A ticker over one core instance whose plan read costs 900 ms and GitHub read 1,700 ms: the first call outgrows the pass. */
function slowFirstCall(t: TestCtx) {
  const root = scratch(t);
  const cpu = mock.method(process, "threadCpuUsage", () => ({ user: 0, system: 0 }));
  closeReadModelFixture(t, () => cpu.mock.restore());
  const clock = handClock();
  const ledgerDir = seededDir(root, clock);
  const feedbackRoot = join(root, "checkout");
  mkdirSync(join(feedbackRoot, "plan", "feedback"), { recursive: true });
  const stateDir = join(root, "state");
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { now: "shadow" } }));
  const instance = { name: "core", ledgerDir, repo: "o/r", feedbackRoot };
  const view = createNowView({
    instances: [instance], clock, ...seams(clock, 0),
    readPlan: () => (clock.advance(900), PLAN),
    github: () => (clock.advance(1_700), { github: GATEWAY, generation: "g", source: { asOf: null, state: "fresh" } }),
  });
  const posted: ReadModelWorkerMessage[] = [];
  const ticker = createReadModelTicker({ stateDir, instances: [instance], clock, views: [view], oracle: "off", passBudgetMs: PASS_MS, post: (m) => void posted.push(m) });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  for (let ticks = 0; !posted.some((m) => m.type === "body" && m.entry.view === "now") && ticks < 20; ticks++) {
    ticker.tick();
    clock.advance(250);
  }
  return { clock, posted };
}

test("a slow now build's read_model.slow_view row names each stage's ms", (t) => {
  const { posted } = slowFirstCall(t);
  const slow = posted.flatMap((m) => (m.type === "log" && m.step === "read_model.slow_view" ? [m.extra] : []));
  assert.deepEqual(slow, [{ view: "now", instance: "core", ms: 2_600, cpuMs: 0, passMs: PASS_MS, thread: "projector", stages: { plan: 900, github: 1_700 } }]);
});

test("a now body built across bounded steps carries the start of its first step as buildStartedMs", (t) => {
  const { posted } = slowFirstCall(t);
  const body = posted.find((m) => m.type === "body" && m.entry.view === "now");
  assert.ok(body?.type === "body", "the body was built");
  assert.ok(Date.parse(body.entry.body.generatedAt) > T0 + 2_600, `control: the body was finished in a later call, at ${body.entry.body.generatedAt}`);
  assert.equal(body.entry.buildStartedMs, T0);
});
