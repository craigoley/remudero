// W1-T18880: a `failed`/`no_pr` latch freed only by a later merge or a changed record held its task for as long as main stood
// still. The latch now also lets the clock alone re-offer it once a quiet wait (24 h, doubled for each earlier failure in a
// row) has passed. These cases drive the real `deriveStatus` over ledger rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
import { EXTERNAL_DATA_VERDICT } from "#src/lib/block-reason.js";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { preDispatchContractRevision } from "#src/lib/dispatch-repair.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { deriveStatus, INDEPENDENT_BLOCK_QUIET_WAIT_MS, type GitHub, type StatusProjection } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Row = Record<string, unknown>;

const TASK_ID = "W1-T9918880";
const PROOF = "grep: Rows examined: 31 in docs/audits/count.md";
const T0 = Date.parse("2026-12-20T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (ms: number): string => new Date(T0 + ms).toISOString();

const task = (title = "a fixture task"): Task => ({
  id: TASK_ID, title, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "high", status: "queued", attempts: 0,
}) as unknown as Task;
const REVISION = preDispatchContractRevision(task());

const NO_GITHUB: GitHub = {
  prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined,
};

/** One run of the task that ends in `verdict`, with the block row the daemon writes for it; its block lands at `ms + 2000`. */
function failedRun(ms: number, run: string, verdict = "failed", revision = REVISION): Row[] {
  return [
    { ts: at(ms), task_id: TASK_ID, run_id: run, step: "run.start" },
    { ts: at(ms + 1000), task_id: TASK_ID, run_id: run, step: "verdict", verdict, stage: "implement", pre_dispatch_contract_revision: revision },
    { ts: at(ms + 2000), task_id: "DAEMON", task: TASK_ID, run_id: run, step: "dispatch.blocked_independent", verdict },
  ];
}
/** A run whose PR open was refused on `PROOF`: two of them in a row are an identical refusal. */
function refusedRun(ms: number, run: string): Row[] {
  const common = { task_id: TASK_ID, run_id: run };
  return [
    { ts: at(ms), ...common, step: "run.start" },
    { ts: at(ms + 1000), ...common, step: "pr.open_refused", refusal_class: "branch-gap", proof: PROOF, pre_dispatch_contract_revision: REVISION },
    { ts: at(ms + 2000), ...common, step: "verdict", verdict: "failed", stage: "pr_open.refused", pre_dispatch_contract_revision: REVISION },
    { ts: at(ms + 3000), task_id: "DAEMON", task: TASK_ID, run_id: run, step: "dispatch.blocked_independent", verdict: "failed" },
  ];
}
const mergedElsewhere = (ms: number): Row =>
  ({ ts: at(ms), task_id: "W1-T8000", step: "verdict.merged", pr_url: "https://github.com/o/r/pull/1" });

const project = (rows: Row[], nowMs: number, t = task()): StatusProjection => deriveStatus(t, {
  ledgerPath: "/tmp/does-not-exist/ledger.ndjson", github: NO_GITHUB, readLedger: () => rows,
  readCreditStore: () => ({}), writeCreditStore: () => {}, now: () => T0 + nowMs,
});

test("quiet-hold criterion 1: a failed task with no later merge is offered again after a day", () => {
  for (const verdict of ["failed", "no_pr"]) {
    const rows = failedRun(0, "r1", verdict);
    const held = project(rows, DAY);
    assert.equal(held.independentFailureBlocked, true, `${verdict}: a day after the run started, the block (2 s later) is not yet a day old`);
    assert.equal(held.independentBlockRelease, undefined);

    const freed = project(rows, DAY + 2000);
    assert.equal(freed.independentFailureBlocked, undefined, `${verdict}: a day after the block it is offered again`);
    assert.notEqual(freed.status, "blocked");
    assert.deepEqual(freed.independentBlockRelease, {
      blockingRunId: "r1", blockedAt: at(2000), evidence: "waited_alone", latchCount: 1, backoffMs: INDEPENDENT_BLOCK_QUIET_WAIT_MS,
      receiptRecorded: false,
    });
  }
  assert.equal(INDEPENDENT_BLOCK_QUIET_WAIT_MS, DAY);
});

test("quiet-hold criterion 1: a daemon that stays up starts the task again after the day, once per block", async () => {
  const ledger: Row[] = [];
  const starts: number[] = [];
  let hours = 0;
  const plan = loadPlanFromYaml(JSON.stringify([{
    id: TASK_ID, title: "a fixture task", repo: "remudero", type: "implement", verify: "auto", origin: "architect", status: "queued",
    files: ["docs/note.md"], acceptance: [{ claim: "Says it", proof: "grep: new in docs/note.md" }],
  }]), "quiet-hold fixture");
  const read = () => project(ledger, hours * HOUR, plan.tasks[0]!);
  await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    now: () => new Date(T0 + hours * HOUR),
    isIndependentFailureBlocked: () => read().independentFailureBlocked === true,
    independentBlockReleases: () => {
      const release = read().independentBlockRelease;
      return new Map(release ? [[TASK_ID, release]] : []);
    },
    log: (step: string, extra?: Row) => void ledger.push({ ts: at(hours * HOUR), step, ...extra }),
    runOne: async () => {
      starts.push(hours);
      const runId = `${TASK_ID}-${1798143156403 + starts.length}`;
      ledger.push(...failedRun(hours * HOUR - 2000, runId, "failed", preDispatchContractRevision(plan.tasks[0]!)).slice(0, 2));
      return { taskId: TASK_ID, runId, merged: false, verdict: "failed", costUsd: 0 };
    },
    checkStop: () => (hours >= 80 ? "test done" : undefined),
    sleep: async () => { hours += 1; await drainMicrotasks(); },
  } as unknown as DaemonDeps, { laneCount: 1, max: 200 });
  assert.deepEqual(starts, [0, 24, 72], "after one day, then after two");
});

test("quiet-hold criterion 2: a quiet hold names the time it ends", () => {
  const rows = failedRun(0, "r1");
  const blockMs = T0 + 2000;
  // After the short back-off and before the day is over, the hold names when the day ends, so a parked daemon wakes for it.
  const quiet = project(rows, 3 * HOUR);
  assert.equal(quiet.independentFailureBlocked, true);
  assert.equal(quiet.independentFailureRetryAtMs, blockMs + DAY);
  // Inside the short back-off it still names the back-off's end: the clock moves on from there to the quiet wait.
  assert.equal(project(rows, 10 * 60_000).independentFailureRetryAtMs, blockMs + HOUR);
  // A freed task has no hold, hence no retry time.
  assert.equal(project(rows, DAY + 5000).independentFailureRetryAtMs, undefined);
});

test("quiet-hold criterion 3: each failure in a row doubles the quiet wait", () => {
  const second = 3 * DAY;
  const twice = [...failedRun(0, "r1"), ...failedRun(second, "r2")];
  const blockMs = second + 2000;
  const inside = project(twice, blockMs + DAY + HOUR);
  assert.equal(inside.independentFailureBlocked, true, "a day after the second block the wait is still running: it is two days");
  assert.equal(inside.independentFailureRetryAtMs, T0 + blockMs + 2 * DAY);

  const after = project(twice, blockMs + 2 * DAY);
  assert.equal(after.independentFailureBlocked, undefined);
  assert.equal(after.independentBlockRelease?.evidence, "waited_alone");
  assert.equal(after.independentBlockRelease?.blockingRunId, "r2");
  assert.equal(after.independentBlockRelease?.latchCount, 2);
  assert.equal(after.independentBlockRelease?.backoffMs, 2 * DAY);

  const thrice = [...twice, ...failedRun(second + 10 * DAY, "r3")];
  assert.equal(project(thrice, second + 10 * DAY + 2000 + 3 * DAY).independentFailureBlocked, true);
  assert.equal(project(thrice, second + 10 * DAY + 2000 + 4 * DAY).independentBlockRelease?.backoffMs, 4 * DAY);
});

test("quiet-hold criterion 5: invariant: an identical refusal is never released by the clock", () => {
  const rows = [...refusedRun(0, "r1"), ...refusedRun(5 * HOUR, "r2")];
  for (const days of [2, 30, 1000]) {
    const held = project(rows, days * DAY);
    assert.equal(held.status, "blocked", `${days} days on`);
    assert.equal(held.independentFailureBlocked, true);
    assert.equal(held.independentFailureHold, "identical-refusal");
    assert.equal(held.independentBlockRelease, undefined);
    assert.equal(held.independentFailureRetryAtMs, undefined, "an identical refusal names no time");
  }
});

test("quiet-hold: a stop for data a build cannot fetch and an unknown verdict keep waiting for evidence", () => {
  const unknown = failedRun(0, "r1", "mystery");
  assert.equal(project(unknown, 100 * DAY).independentFailureBlocked, true);
  assert.equal(project(unknown, 100 * DAY).independentBlockRelease, undefined);

  const data = failedRun(0, "r1", EXTERNAL_DATA_VERDICT);
  assert.equal(project(data, 100 * DAY).independentFailureBlocked, true, "no clock frees a stop for missing data");
  assert.equal(project(data, 100 * DAY).independentFailureRetryAtMs, undefined);
  assert.equal(project([...data, mergedElsewhere(HOUR)], 100 * DAY).independentBlockRelease?.evidence, "main_moved");
});
