// W1-T18606 — INVARIANT retired-is-never-open: a task record with a `retirement` never starts and never counts as
// waiting work, whatever its status says; and the daemon names each such record once per UTC day.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drainMicrotasks } from "node:timers/promises";
// The daemon and the live analytics cache import each other; the cache loads first (see ops-catalog-shadow-revision).
import "#src/lib/live-analytics-snapshot-cache.js";
import { runDaemon, type DaemonDeps, type NoTaskStartedInfo } from "#src/lib/daemon.js";
import { DISPATCH_FRONTIER_SUMMARY_STEP, RETIRED_STILL_OPEN_REASON } from "#src/lib/dispatch-frontier-summary.js";
import { runnableCandidateIds, runnableCandidates } from "#src/lib/drain.js";
import { loadPlanFromYaml, RETIREMENT_REASONS, TASK_STATUSES, type Plan } from "#src/lib/plan.js";
import { blockedDispositionViolations } from "#src/lib/task-linter.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const record = (id: string, status: string, retirement?: string) => `- id: ${id}
  title: ${id}
  repo: remudero
  type: implement
  verify: auto
  risk: low
  origin: architect
  status: ${status}
${retirement === undefined ? "" : `  retirement: ${retirement}\n`}  depends_on: []
  files: [src/${id}.ts]
  acceptance:
    - claim: a retired task stays closed
      proof: "unit test: W1-T18606"
`;
const load = (...records: string[]): Plan => loadPlanFromYaml(records.join(""), "fixture");

test("W1-T18606: a retired task with an open status reads as blocked for every retirement, and the selector never offers it", () => {
  for (const retirement of RETIREMENT_REASONS) {
    const plan = load(record("W1-T9001", "queued", retirement), record("W1-T9002", "queued"));
    const retired = plan.byId.get("W1-T9001")!;
    assert.deepEqual([retired.status, retired.retired_status, retired.retirement], ["blocked", "queued", retirement]);
    assert.deepEqual(runnableCandidates(plan, () => false, 5).map(t => t.id), ["W1-T9002"]);
    assert.deepEqual([...runnableCandidateIds(plan, () => false)], ["W1-T9002"]);
  }
});

test("W1-T18606: a finished status, a blocked status and a task without a retirement are read as written", () => {
  for (const status of TASK_STATUSES) {
    const open = load(record("W1-T9001", status)).tasks[0]!;
    assert.equal(open.status, status);
    assert.equal("retired_status" in open, false);
  }
  for (const status of ["blocked", "merged", "done"]) {
    const closed = load(record("W1-T9001", status, "withdrawn")).tasks[0]!;
    assert.equal(closed.status, status);
    assert.equal("retired_status" in closed, false);
  }
});

test("W1-T18606: the linter still names the status the record carries on disk", () => {
  const messages = (status: string) =>
    blockedDispositionViolations(load(record("W1-T9001", status, "withdrawn")).tasks[0]!, { blockedDisposition: {} }).map(v => v.message);
  assert.equal(messages("queued").length, 1);
  assert.match(messages("queued")[0]!, /carries retirement: withdrawn at status: queued/);
  assert.deepEqual(messages("blocked"), []);
});

/** Drives the real daemon for twelve five-minute ticks. The last task started long ago, so waiting work would page. */
async function quietFleet(plan: Plan) {
  const ledger = Array.from({ length: 11 }, (_, i) => [
    { ts: iso(NOW - (10 - i) * 20 * MIN), run_id: `old-${i}`, task_id: `OLD-${i}`, step: "run.start" },
    { ts: iso(NOW - (10 - i) * 20 * MIN), run_id: `old-${i}`, task_id: `OLD-${i}`, step: "dispatch.claim", outcome: "created", proceed: true },
  ]).flat().map(row => JSON.stringify(row));
  const rows: { step: string; extra?: Record<string, unknown> }[] = [];
  const pages: NoTaskStartedInfo[] = [];
  const started: string[] = [];
  let tick = 0;
  let nowMs = NOW;
  await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    sleep: async () => { await drainMicrotasks(); },
    refreshMerged: () => () => false,
    checkFreshness: () => ({ stale: false }),
    targetRepo: "remudero",
    checkStop: () => tick > 12 ? "fixture complete" : undefined,
    readLedgerLines: () => ledger,
    // Every task is held back from starting, so only a counted one can make the daemon page.
    isIndependentFailureBlocked: () => true,
    log: (step, extra) => {
      if (step === "daemon.tick") nowMs = NOW + tick++ * 5 * MIN;
      rows.push({ step, extra });
    },
    runOne: async id => { started.push(id); throw new Error(`nothing should start: ${id}`); },
    onNoTaskStarted: info => { pages.push(info); },
    onNoTaskStartedCleared: () => {},
  } as DaemonDeps, { laneCount: 2, max: 5, pollIntervalMs: 1000 });
  const named = rows.filter(r => r.step === DISPATCH_FRONTIER_SUMMARY_STEP && r.extra?.reason === RETIRED_STILL_OPEN_REASON);
  return { pages, started, named: named.map(r => r.extra?.ids) };
}

test("W1-T18606: a daemon whose only open record is retired starts nothing, pages nobody and names the record once that day", async () => {
  const retired = await quietFleet(load(record("W1-T9001", "queued", "withdrawn"), record("W1-T9003", "blocked", "withdrawn")));
  assert.deepEqual(retired, { pages: [], started: [], named: [["W1-T9001"]] });

  // The control: the same fleet with a task that really waits does page, so the silence above is the retirement's.
  const waiting = await quietFleet(load(record("W1-T9001", "queued")));
  assert.deepEqual([waiting.pages.length, waiting.pages[0]?.dispatchable, waiting.named], [1, 1, []]);
});
