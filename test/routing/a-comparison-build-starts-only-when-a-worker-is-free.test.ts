/**
 * W1-T18702 — a build's comparison copies start only when a worker is free beside the running work and the reviews that want one.
 * On 2026-12-24 core's 22 pairs worked 1,219 minutes in 15 hours, on workers no rule counted, while green pull requests waited.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { buildingTrial, runTrialBuildPair } from "#src/lib/model-trial-builds.js";
import type { ModelTrial } from "#src/lib/model-trial.js";
import { loadPlan } from "#src/lib/plan.js";
// A namespace import: the new export does not exist at the merge base, and a named import would fail the file at load.
import * as precedence from "#src/lib/review-precedence.js";
import { parseSpec } from "#src/lib/run-child-contract.js";
import { DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-24T15:45:00Z");
const BUDGET = DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
const LANES = DEFAULT_SWEEP_POLICY.reviewLanes;

/** One sweep pass's reading of the whole queue: `count` green pull requests wait for review. */
function queue(count: number): void {
  const prs = Array.from({ length: count }, (_, i) => 100 + i);
  const since = new Date(NOW - 10 * MINUTE).toISOString();
  precedence.recordChildAdmissionReading(NOW,
    prs.map((pr) => ({ step: "sweep.disposed", pr_number: pr, blocker: "awaiting-review", blocker_since: since, head_sha: `h${pr}` })),
    prs.map((pr) => ({ prNumber: pr, headSha: `h${pr}`, checksState: "green" })), [], { reason: "healthy-window" });
}

const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "balanced", pairedBuilds: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2026-04-11" },
};

const hold = (over: Partial<precedence.WorkerPlaces>): string | undefined => precedence.comparisonBuildHold(NOW, MINUTE, undefined,
  { budget: BUDGET, reviewLanes: LANES, active: 0, reviewWorkers: 0, reviewRuns: 0, startingBuilds: 0, ...over }, 0);

test("W1-T18702 criterion 1: a copy needs a free worker beside its build, the other work and every review that wants one", (t) => {
  t.after(() => precedence.resetPrecedenceReadings());
  precedence.resetPrecedenceReadings();
  queue(0);
  assert.equal(hold({ active: BUDGET - 2 }), undefined, "the build and its copy take the last two places");
  assert.equal(hold({ active: BUDGET - 1 }), "no worker is free for a copy: 0 review(s) want one, and 8 of 8 do other work",
    "a pair counts the places also while no head waits: it still runs when the next ones do");
  assert.equal(hold({ active: BUDGET - 2, reviewWorkers: 2, reviewRuns: 2 }), undefined, "a running review is counted once");
  assert.notEqual(hold({ active: BUDGET - 2, reviewRuns: 1 }), undefined, "a review with no worker yet wants one");
  queue(16);
  assert.equal(hold({ active: BUDGET - LANES - 2 }), undefined);
  assert.match(hold({ active: BUDGET - LANES - 1 })!, /4 review\(s\) want one, and 4 of 8/);
  // A build passes at this count and its copy does not, so a pair never costs the build its start.
  assert.equal(precedence.reviewRoomHold("dispatch", NOW, MINUTE, undefined, () => ({ budget: BUDGET, reviewLanes: LANES,
    active: BUDGET - LANES - 1, reviewWorkers: 0, reviewRuns: 0, startingBuilds: 0 })), undefined);
});

const BUILDS = ["A", "B", "C", "D", "E"];

/** A daemon that starts five builds at once; returns the reason each build's copies were held for. */
async function copyHolds(readWorkerPlaces: (running: ReadonlySet<string>) => ReturnType<NonNullable<DaemonDeps["readWorkerPlaces"]>>, wired = true) {
  precedence.resetPrecedenceReadings();
  queue(0);
  const path = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}comparison-room-`)), "tasks.yaml");
  writeFileSync(path, BUILDS.map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const running = new Set<string>(), finished = new Set<string>();
  const holds: (string | undefined)[] = [];
  let sleeps = 0;
  await runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id) => finished.has(id),
    runOne: async (taskId, options) => {
      holds.push(options?.comparisonHold);
      running.add(taskId);
      await new Promise((done) => setTimeout(done, 80));
      running.delete(taskId);
      finished.add(taskId);
      return { taskId, runId: `${taskId}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
    now: () => new Date(NOW), sleep: async () => { sleeps++; await new Promise((done) => setTimeout(done, 5)); }, sweep: async () => ({}),
    checkStop: () => (finished.size === BUILDS.length || sleeps > 60 ? "replayed" : undefined), readLedgerLines: () => [], log: () => {},
    ...(wired ? { readWorkerPlaces: () => readWorkerPlaces(running) } : {}),
  }, { laneCount: BUILDS.length, pollIntervalMs: MINUTE });
  precedence.resetPrecedenceReadings();
  assert.equal(finished.size, BUILDS.length, "every build runs, whatever its copies do");
  return holds;
}

test("W1-T18702 criterion 2: the daemon counts each copy it let start, and every build still starts", { timeout: 60_000 }, async () => {
  const none = { active: 0, reviewWorkers: 0, reviewRuns: 0 };
  const holds = await copyHolds((running) => ({ ...none, active: running.size, workerTasks: running }));
  // Builds before it plus their copies, plus itself and its own copy: 2, 4, 6 and 8 of 8 places, and then none is left.
  assert.deepEqual(holds.map((reason) => reason !== undefined), [false, false, false, false, true]);
  assert.match(holds[4]!, /9 of 8 do other work/);
  const unread = await copyHolds(() => { throw new Error("no such directory"); });
  assert.deepEqual(new Set(unread), new Set(["the worker places could not be counted: no such directory"]), "an unread count is not a free place");
  assert.deepEqual(new Set(await copyHolds(() => { throw new Error("unused"); }, false)), new Set([undefined]), "a daemon that counts no workers holds nothing");
});

test("W1-T18702 criterion 3: a held pair starts no copy, names its reason on one row, and keeps the task's pair for later", async () => {
  const stateDir = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}comparison-held-`)), "state");
  const rows: Record<string, unknown>[] = [];
  let copies = 0;
  const run = (noPlace?: string) => withLiveWritesAllowed(() => runTrialBuildPair({
    task: { id: "W1-T7", type: "implement", acceptance: [{ claim: "it ships", proof: "grep: BUILT in notes.txt" }] }, stateDir,
    ...(noPlace === undefined ? {} : { noPlace }),
    capacity: async () => ({ provider: "claude", readable: true, windows: [{ name: "weekly", usedPercent: 10 }] }),
    settings: () => ({ effort: "high", reservePercent: 5, memoryFloorMib: 1000 }), availableMib: () => 2000, clock: fixedClock(Date.parse("2026-03-01T01:00:00Z")),
    trials: () => [TRIAL],
    log: (step, fields) => { rows.push({ step, ...fields }); }, grade: async () => ({ verdict: "pass", reasons: [] }) as never,
    dispatchAttempt: async (request) => {
      copies += 1;
      return { headDir: "/head", headSha: "a".repeat(40), servedModel: request.pin.model, billingMode: "subscription", costUsd: 1,
        pushedRef: null, prUrl: null, breach: null, cleanup: () => {} } as never;
    },
  }));
  assert.equal(await run("no worker is free for a copy"), "refused");
  assert.equal(copies, 0);
  assert.deepEqual(rows, [{ step: "model_trial.build_pair", trial_id: "new-vs-old", outcome: "skipped", kind: "review", reason: "no worker is free for a copy" }]);
  assert.equal(await run(), "paired", "the next dispatch still builds the pair");
  assert.equal(copies, 2);
});

test("W1-T18702 criterion 4: a build in its own process reads the hold from its spec", () => {
  const spec = (options: unknown) => parseSpec({ schema: { major: 1, minor: 3 }, taskId: "T-1", runId: "run-1", instance: "core",
    engine: { sourceHash: "h", sha: "s" }, planSnapshotPath: "/p", reservationId: "r", options });
  const read = spec({ pairedTrialHost: "daemon", comparisonHold: "no worker is free" });
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal(read.value.options.comparisonHold, "no worker is free");
  assert.equal(spec({ comparisonHold: 7 }).ok, false, "a mistyped hold is a broken contract, never a missing one");
});

test("W1-T18702 criterion 5: the trial with the fewest pairs takes the next task, and a task stays with the trial that has it", () => {
  const stateDir = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}trial-turn-`)), "state");
  const trials = [TRIAL, { ...TRIAL, id: "other", capability: "frontier" as const }];
  const folder = (id: string): string => join(stateDir, "model-trials", id, "builds");
  const take = (id: string, tasks: readonly string[]): void => {
    mkdirSync(folder(id), { recursive: true });
    for (const task of tasks) writeFileSync(join(folder(id), `${task}.json`), "{}");
  };
  const next = (task: string): string | undefined => buildingTrial(task, stateDir, "2026-03-05", trials)?.id;
  const tasks = Array.from({ length: 50 }, (_, i) => `W1-T${i}`);
  assert.equal(new Set(tasks.map(next)).size, 2, "with no pairs yet the task draws the trial");
  take(TRIAL.id, ["W1-T900", "W1-T901"]);
  assert.deepEqual(new Set(tasks.map(next)), new Set(["other"]), "a trial with no folder has no pairs");
  take("other", ["W1-T902", "W1-T903", "W1-T904"]);
  assert.deepEqual(new Set(tasks.map(next)), new Set([TRIAL.id]));
  assert.equal(next("W1-T902"), "other", "a second dispatch still finds the task's pair");
  writeFileSync(join(stateDir, "model-trials", "bad"), "");
  assert.throws(() => buildingTrial("W1-T1", stateDir, "2026-03-05", [TRIAL, { ...TRIAL, id: "bad" }]), { code: "ENOTDIR" }, "an unread count is not zero");
});
