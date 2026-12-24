import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PARK_MIN_WAIT_MS, PARK_RECHECK_MS, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan, type Plan, type Task } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const HOUR = 3_600_000;
const PRECONDITION_READ_GUARD = "RMD_TASK_PRECONDITION_READ";
/** The clock hostIndependentDaemonDeps pins. */
const NOW = hostIndependentDaemonDeps().now().getTime();

function onePlan(t: TestContext, over: Partial<Task> = {}): Plan {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}idle-declined-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, "- id: SITE-T1\n  title: One task\n  repo: remudero-site\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n");
  const plan = loadPlan(file);
  Object.assign(plan.tasks[0]!, over);
  return plan;
}

/** The real loop of an idle product daemon with an empty PR board, for at most `polls` idle polls. */
async function idle(plan: Plan, over: Partial<DaemonDeps> = {}, polls = 4) {
  let slept = 0;
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const wakes: Array<number | undefined> = [];
  const summary = await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async (id) => { throw new Error(`unexpected dispatch of ${id}`); },
    isCreditIndeterminate: () => false,
    readLedgerLines: () => [],
    confirmedOpenPrCount: () => 0,
    idleStarvedSupervised: true,
    targetRepo: "remudero-site",
    recordIdleBoundary: (_since, wakeAtMs) => { wakes.push(wakeAtMs); },
    checkStop: () => slept >= polls ? "test stop" : undefined,
    sleep: async () => { slept++; },
    log: (step, fields) => { rows.push({ step, fields: fields ?? {} }); },
    ...over,
  });
  const of = (step: string) => rows.filter((row) => row.step === step).map((row) => row.fields);
  return { reason: summary.stopReason, slept, wakes, staysUp: of("daemon.idle_starved.stays_up"), enter: of("daemon.idle_starved.enter") };
}

test("W1-T18036: a task whose last build failed parks the daemon until its back-off ends", async (t) => {
  const retryAtMs = NOW + HOUR;
  const run = await idle(onePlan(t), { isIndependentFailureBlocked: () => true, independentFailureRetryAtMs: () => retryAtMs });
  assert.equal(run.reason, "idle_starved");
  assert.deepEqual(run.wakes, [retryAtMs]);
  assert.equal(run.enter[0]!.wake_at, new Date(retryAtMs).toISOString());
});

test("W1-T18036: a back-off about to end keeps the daemon up, and it says so once", async (t) => {
  const run = await idle(onePlan(t), { isIndependentFailureBlocked: () => true, independentFailureRetryAtMs: () => NOW + PARK_MIN_WAIT_MS / 2 });
  assert.equal(run.reason, "stopped");
  assert.deepEqual(run.staysUp, [{ repo: "remudero-site", reason: "work_due_soon" }]);
});

test("W1-T18036: a failed task that waits only for main to move parks the daemon on its second look", async (t) => {
  const run = await idle(onePlan(t), { isIndependentFailureBlocked: () => true, independentFailureRetryAtMs: () => NOW - HOUR });
  assert.equal(run.reason, "idle_starved");
  assert.equal(run.slept, 1, "a merge that this tick's own pass credited is read by the next one");
  assert.deepEqual(run.wakes, [undefined]);
});

test("W1-T18036: a task that a tripped breaker holds parks the daemon", async (t) => {
  assert.equal((await idle(onePlan(t), { isCircuitTripped: () => true })).reason, "idle_starved");
});

test("W1-T18036: a task dated for later parks the daemon until that date", async (t) => {
  // The selector reads the real clock for this date, so the daemon does too.
  const at = new Date(Date.now() + 5 * HOUR).toISOString();
  const run = await idle(onePlan(t, { not_before: at }), { now: () => new Date() });
  assert.equal(run.reason, "idle_starved");
  assert.deepEqual(run.wakes, [Date.parse(at)]);
});

test("W1-T18036: a task that waits for an outside fact is looked at again within hours", async (t) => {
  // The reader refuses to nest, so the real read answers "not met" without starting a command.
  const guard = process.env[PRECONDITION_READ_GUARD];
  process.env[PRECONDITION_READ_GUARD] = "1";
  t.after(() => { if (guard === undefined) delete process.env[PRECONDITION_READ_GUARD]; else process.env[PRECONDITION_READ_GUARD] = guard; });
  const run = await idle(onePlan(t, { precondition: { read: ["status"], expect: "ready" } }));
  assert.equal(run.reason, "idle_starved");
  assert.deepEqual(run.wakes, [NOW + PARK_RECHECK_MS]);
});

test("W1-T18036: a task the ledger does not hold keeps the daemon up and is named", async (t) => {
  const run = await idle(onePlan(t), { isOpenPr: () => 7 });
  assert.equal(run.reason, "stopped");
  assert.deepEqual(run.staysUp, [{ repo: "remudero-site", reason: "task_can_start", task: "SITE-T1" }]);
});

test("W1-T18036: whatever this process still runs or was asked for is the reason it stays up", async (t) => {
  const done: Partial<DaemonDeps> = { refreshMerged: () => () => true };
  const cases: Array<[string, Partial<DaemonDeps>]> = [
    ["running:garden-child", { pauseInFlight: () => [{ kind: "garden-child", name: "flow" }] }],
    ["approval_waiting", { approvalJobsWaiting: () => true }],
  ];
  for (const [reason, over] of cases) {
    const run = await idle(onePlan(t), { ...done, ...over });
    assert.equal(run.reason, "stopped", reason);
    assert.deepEqual(run.staysUp, [{ repo: "remudero-site", reason }]);
  }
});

test("W1-T18036: a run branch left on the remote parks the daemon, which looks again within hours", async (t) => {
  const run = await idle(onePlan(t), { readPushedRunBranches: () => `${"a".repeat(40)}\trefs/heads/run-SITE-T1-1791800000000\n` });
  assert.equal(run.reason, "idle_starved");
  assert.deepEqual(run.wakes, [NOW + PARK_RECHECK_MS]);
});

test("W1-T18036: a failure that only this process still remembers ends in a park and an early fresh start", async (t) => {
  let runs = 0;
  const run = await idle(onePlan(t), { runOne: async (taskId) => { runs++; return { taskId, runId: `run-${taskId}-1`, merged: false, costUsd: 0, verdict: "failed" }; } }, 8);
  assert.equal(runs, 1);
  assert.equal(run.reason, "idle_starved");
  assert.deepEqual(run.wakes, [NOW + 2 * PARK_MIN_WAIT_MS]);
});

test("W1-T18628 criterion 4: a daemon held only by a leftover run branch looks once more before it parks", async (t) => {
  // The clean-up that proves "no pull request" for the branch may finish in the very pass the daemon waits for before it parks.
  const [ref, sha] = ["run-SITE-T1-1791800000000", "a".repeat(40)];
  const held = (proven: () => boolean, ran: string[]) => idle(onePlan(t), {
    readPushedRunBranches: () => `${sha}\trefs/heads/${ref}\n`,
    readOrphanRunBranchEvidence: () => ({ noPrHeadShas: { [ref]: proven() ? sha : "an-earlier-tip" }, nowMs: Date.UTC(2030, 0), liveTaskIds: new Set(), graceMs: 0 }),
    runOne: async (taskId) => { ran.push(taskId); return { taskId, runId: `run-${taskId}-1`, merged: false, costUsd: 0, verdict: "failed" }; },
  });
  let reads = 0;
  const freed: string[] = [];
  await held(() => ++reads > 1, freed);
  assert.deepEqual(freed, ["SITE-T1"], "the proof this tick's own pass recorded is read by the next one");
  const never: string[] = [];
  const parked = await held(() => false, never);
  assert.deepEqual([never, parked.reason, parked.slept], [[], "idle_starved", 1], "with no proof it parks on the second look");
});
