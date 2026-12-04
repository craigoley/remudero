import assert from "node:assert/strict";
import { test } from "node:test";
import type { Plan, Task } from "#src/lib/plan.js";
import { runSweep, withSweepTaskReaders, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const MIN = 60_000, NOW = Date.parse("2026-12-02T12:00:00Z");
const at = (ago: number): string => new Date(NOW - ago * MIN).toISOString();
const HEAD = "c".repeat(40), URL = "https://github.com/acme/remudero/pull/15773", TASK = "W1-T915773";
const pr = (over: Partial<OpenPrView> = {}): OpenPrView => ({ prNumber: 15773, prUrl: URL, taskId: TASK, headSha: HEAD,
  headRefName: `run-${TASK}-1`, reviewInputDigest: "v2:fixture-input", checksState: "green", reviewState: "none",
  unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, createdAt: at(90), lastActivityAt: at(90), ciFailures: [],
  ...over });
const plan = (expedite?: string): Plan => {
  const task = { id: TASK, title: "fixture", repo: "remudero", ...(expedite === undefined ? {} : { expedite }) } as unknown as Task;
  return { tasks: [task], byId: new Map([[TASK, task]]) } as unknown as Plan;
};

/** One sweep pass over one first-review head; returns the `sweep.review_admitted` row it wrote. */
async function admit(view: OpenPrView, rows: Record<string, unknown>[], expedite?: string): Promise<Record<string, unknown>> {
  const deps: SweepDeps = { ledgerPath: "/unused/w1-t15773", runId: "fixture-pass", now: () => NOW,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: at(0), ...row }); },
    postReview: async () => {},
    dispatchFix: () => { throw Error("a first review dispatches no fix"); },
    arm: () => {}, close: () => {}, escalate: () => {},
  };
  await withSweepTaskReaders({
    reloadPlanForFixImpl: () => plan(expedite),
    opsCatalogForContract: { repository: "fixture/ops", current: () => undefined },
  }, () => runSweep([view], deps))();
  const row = rows.find((r) => r.step === "sweep.review_admitted");
  assert.ok(row, `the pass admitted the review: ${JSON.stringify(rows.filter((r) => r.step === "sweep.disposed"))}`);
  return row;
}

test("W1-T15773 criterion 1: the admission row records the key the order ranked on, its wait and its expedite flag", async () => {
  const eligibleKey = `${URL}@${HEAD}`;
  // The head became eligible 40 minutes ago at this review key: the order keys a re-entered input there (W1-T14073).
  const rows: Record<string, unknown>[] = [{ ts: at(40), step: "sweep.review_eligible", run_id: "earlier-pass",
    task_id: TASK, pr_number: 15773, pr_url: URL, head_sha: HEAD, review_key: eligibleKey, observation_version: 1 }];
  const ordinary = await admit(pr(), rows);
  assert.equal(ordinary.expedited, false);
  assert.equal(typeof ordinary.queued_at, "string");
  assert.equal(ordinary.wait_ms, NOW - Date.parse(String(ordinary.queued_at)));
  assert.ok(Number(ordinary.wait_ms) > 0, "a head that waited records a positive wait");

  const expedited = await admit(pr(), [], "operator ruling");
  assert.equal(expedited.expedited, true, "the expedite flag is the one the order weighted");
  assert.equal(expedited.queued_at, at(90), "a first head keys on its createdAt");
  assert.equal(expedited.wait_ms, 90 * MIN);
});

test("W1-T15773 criterion 2: an unkeyed head records no wait, and every earlier field is unchanged", async () => {
  const row = await admit(pr({ createdAt: "not a time" }), []);
  assert.equal("queued_at" in row, false);
  assert.equal("wait_ms" in row, false);
  assert.equal(row.expedited, false);
  for (const field of ["run_id", "task_id", "pr_number", "pr_url", "head_sha", "review_key", "review_input_digest",
    "review_mode", "review_attempt_id", "host_gap_rereview", "surface", "observation_version"]) {
    assert.ok(field in row, `the row still carries ${field}`);
  }
  assert.equal(row.pr_number, 15773);
  assert.equal(row.head_sha, HEAD);
  assert.equal(row.observation_version, 1);
});
