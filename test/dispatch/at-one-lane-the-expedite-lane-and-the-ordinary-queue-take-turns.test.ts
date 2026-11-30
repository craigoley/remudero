import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { readRestartHistoryLines, runDaemon } from "#src/lib/daemon.js";
import type { DispatchScoreInputs, DispatchValueContext } from "#src/lib/dispatch-value.js";
import { runnableCandidates, type NextRunnableOpts } from "#src/lib/drain.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { assertLintClean } from "#src/lib/task-linter.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 29, 10);
const EXPEDITE = "operator asked for the next lane";

function task(id: string, overrides: Partial<Task> = {}): Task {
  const value: Task = {
    id, title: id, repo: "remudero", type: "implement", verify: "auto", risk: "low",
    status: "queued", attempts: 0, origin: "architect", depends_on: [],
    files: [`src/${id}.ts`], priority: 1,
    acceptance: [{ claim: "the selector returns runnable tasks", proof: "grep: runnableCandidates in src/lib/drain.ts" }],
    ...overrides,
  };
  assertLintClean(value);
  return value;
}

const expedited = task("W1-T9001", { expedite: EXPEDITE });
const ordinary = task("W1-T9002");
const nextOrdinary = task("W1-T9003");
const plan = (tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map(task => [task.id, task])) });
const readyTimes = (expeditedMs: number, ordinaryMs: number) =>
  new Map([[expedited.id, NOW - expeditedMs], [ordinary.id, NOW - ordinaryMs]]);
const yielded = {
  expedited: expedited.id, ordinary: ordinary.id, expedited_wait_ms: 2 * HOUR, ordinary_wait_ms: 30 * HOUR, lanes: 1,
};

function select(opts: NextRunnableOpts, limit = 1, tasks = [expedited, ordinary]) {
  const starts: unknown[] = [];
  const yields: unknown[] = [];
  const picked = runnableCandidates(plan(tasks), () => false, limit, {
    clock: fixedClock(NOW), ...opts,
    onExpedited: (task, start) => starts.push({ task: task.id, ...start }),
    onExpediteYielded: row => yields.push(row),
  });
  return { picked: picked.map(task => task.id), starts, yields };
}

test("W1-T15196 criterion 1: one lane yields a second expedited start to an older ordinary head", () => {
  const opts = { previousStartExpedited: true, readySinceById: readyTimes(2 * HOUR, 30 * HOUR) };
  assert.deepEqual(select(opts), { picked: [ordinary.id], starts: [], yields: [yielded] });
  assert.deepEqual(select({ ...opts, expediteLanes: 1 }, 2).picked, [ordinary.id, expedited.id],
    "a refill pool can be wider than its effective lane target");
});

test("W1-T15196 criterion 2: expedite starts after an ordinary turn or when its wait is at least as long", () => {
  const start = { task: expedited.id, reason: EXPEDITE, lanes: 1, share: 1, expedited_in_flight: 0 };
  for (const [previousStartExpedited, expediteHours, ordinaryHours] of [
    [false, 2, 30], [true, 30, 2], [true, 2, 2],
  ] as const) {
    assert.deepEqual(select({ previousStartExpedited, readySinceById: readyTimes(expediteHours * HOUR, ordinaryHours * HOUR) }),
      { picked: [expedited.id], starts: [start], yields: [] });
  }
});

test("W1-T15196 criterion 3: an unreadable wait gives the ordinary queue its turn", () => {
  assert.deepEqual(select({ previousStartExpedited: true, readySinceById: new Map([[ordinary.id, NOW - 30 * HOUR]]) }),
    { picked: [ordinary.id], starts: [], yields: [{ ...yielded, expedited_wait_ms: null }] });
  assert.deepEqual(select({ previousStartExpedited: true, readySinceById: readyTimes(2 * HOUR, NaN) }),
    { picked: [ordinary.id], starts: [], yields: [{ ...yielded, ordinary_wait_ms: null }] });
});

test("W1-T15196 criterion 4: wider lanes and queues with only one eligible kind keep their order and expedited callbacks", () => {
  const opts = { previousStartExpedited: true, readySinceById: readyTimes(2 * HOUR, 30 * HOUR) };
  const start = { task: expedited.id, reason: EXPEDITE, lanes: 1, share: 1, expedited_in_flight: 0 };
  assert.deepEqual(select(opts, 2, [expedited, ordinary, nextOrdinary]),
    { picked: [expedited.id, ordinary.id], starts: [{ ...start, lanes: 2 }], yields: [] });
  assert.deepEqual(select(opts, 3, [expedited, ordinary, nextOrdinary]),
    { picked: [expedited.id, ordinary.id, nextOrdinary.id], starts: [{ ...start, lanes: 3, share: 2 }], yields: [] });
  assert.deepEqual(select(opts, 1, [nextOrdinary, ordinary]),
    { picked: [ordinary.id], starts: [], yields: [] });
  assert.deepEqual(select(opts, 1, [expedited, { ...ordinary, depends_on: [nextOrdinary.id] }, { ...nextOrdinary, dispatch_hold: true }]),
    { picked: [expedited.id], starts: [start], yields: [] });
});

function dispatchContext(ages: ReadonlyMap<string, number>): DispatchValueContext {
  return {
    scoreByClass: new Map(), openDependentFanoutByTaskId: new Map(),
    costOfDelayInputsByTaskId: new Map([...ages].map(([id, filing_age_ms]): [string, DispatchScoreInputs] => [
      id, { filing_age_ms, priority_head_start: 1, median_wait_ms: HOUR, urgency: 1, dependent_value: 0, starts: 0 },
    ])),
  };
}

test("W1-T15196 criterion 5: the daemon uses dependency-ready waits and keeps the previous start across a restart", async t => {
  const dependency = task("W1-T9004");
  const previous = task("W1-T9005", { expedite: EXPEDITE });
  const ledger: Record<string, unknown>[] = [];
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}expedite-turn-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const merged = new Set([dependency.id]);
  const started: string[] = [];
  let now = NOW;
  const record = (step: string, fields: Record<string, unknown>) => ledger.push({ ts: fixedClock(now).iso(), step, ...fields });
  const drive = (tasks: Task[], max: number) => runDaemon(plan(tasks), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(now),
    refreshMerged: () => id => merged.has(id),
    readLedgerLines: () => ledger.map(row => JSON.stringify(row)),
    readRestartHistory: () => readRestartHistoryLines(stateDir, now),
    buildDispatchValueContext: () => dispatchContext(new Map([[expedited.id, 60 * HOUR], [ordinary.id, 30 * HOUR]])),
    log: (step, fields) => { record(step, fields ?? {}); },
    sleep: async () => { assert.fail("fixture must dispatch without idling"); },
    runOne: async id => {
      started.push(id);
      const runId = `run-${id}`;
      await Promise.resolve();
      record("run.start", { task_id: id, run_id: runId, ts: fixedClock(now + 37).iso() });
      merged.add(id);
      return { taskId: id, runId, merged: true, verdict: "merged", costUsd: 0 };
    },
  }, { laneCount: 1, max });

  await drive([previous], 1);
  now += HOUR;
  record("verdict.merged", { task_id: dependency.id, ts: fixedClock(now - 2 * HOUR).iso() });
  const rotationStamp = fixedClock(now - 1).iso().replace(/[:.]/g, "-");
  const rotation = join(stateDir, `ledger.${rotationStamp}.ndjson.gz`);
  writeFileSync(rotation, gzipSync(ledger.splice(0).map(row => JSON.stringify(row)).join("\n") + "\n"));
  record("run.start", { task_id: "W1-T9006", run_id: "manual-run" });
  await drive([{ ...expedited, depends_on: [dependency.id] }, ordinary, dependency], 1);
  assert.deepEqual(started, [previous.id, ordinary.id]);
  assert.deepEqual(ledger.filter(row => row.step === "dispatch.expedite_yielded").map(({ ts, step, ...row }) => row), [yielded]);
  assert.deepEqual(ledger.filter(row => row.step === "daemon.iteration").map(row => row.expedited), [false]);

  // The newer ordinary admission supersedes the archived expedited turn at the next boot.
  now += HOUR;
  await drive([{ ...expedited, depends_on: [dependency.id] }, nextOrdinary, dependency], 1);
  assert.deepEqual(started, [previous.id, ordinary.id, expedited.id]);

  started.length = 0;
  ledger.length = 0;
  rmSync(rotation);
  merged.delete(expedited.id);
  merged.delete(ordinary.id);
  record("dispatch.expedited", { task: previous.id });
  record("run.start", { task_id: previous.id, run_id: "legacy" });
  record("verdict.merged", { task_id: dependency.id, ts: fixedClock(now - 2 * HOUR).iso() });
  await drive([{ ...expedited, depends_on: [dependency.id] }, ordinary, dependency], 1);
  assert.deepEqual(started, [ordinary.id], "a legacy marker can match its start by task and timestamp");
});
