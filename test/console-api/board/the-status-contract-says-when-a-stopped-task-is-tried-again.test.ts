import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { computeBoardSnapshot, type BoardRow } from "#src/lib/board.js";
import { preDispatchContractRevision } from "#src/lib/dispatch-repair.js";
import type { Task } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { resolve, SPEC, violations, type Schema } from "#test/helpers/openapi-strict.js";

const NOW = Date.parse("2027-01-02T18:00:00.000Z");
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const itemSchema = () => resolve(((SPEC.components.schemas.StatusSnapshot.properties as Record<string, Schema>).tasks.items) as Schema);

const task = (id: string): Task => ({
  id, title: `Build ${id}`, repo: "craigoley/remudero", type: "implement", verify: "auto",
  risk: "medium", depends_on: [], files: ["src/example.ts"], status: "queued", attempts: 0,
  acceptance: [{ claim: "fixture", proof: "grep: fixture in src/example.ts" }],
}) as Task;

const CONTAINED = task("W1-T1");
const REFUSED = task("W1-T2");

/** A run the containment check refused, and the block row the daemon writes for it. */
const containmentRows = [
  { ts: ago(1), task_id: CONTAINED.id, run_id: "c1", step: "run.start" },
  { ts: ago(1), task_id: CONTAINED.id, run_id: "c1", step: "verdict", verdict: "blocked_containment" },
  { ts: ago(1), task_id: "DAEMON", task: CONTAINED.id, run_id: "c1", step: "dispatch.blocked_independent", verdict: "blocked_containment" },
];

/** A run whose PR open was refused on one proof, against an unchanged task. */
function refusedRows(hoursAgo: number, run: string) {
  const common = { ts: ago(hoursAgo), task_id: REFUSED.id, run_id: run };
  const pre_dispatch_contract_revision = preDispatchContractRevision(REFUSED);
  return [
    { ...common, step: "run.start" },
    { ...common, step: "pr.open_refused", refusal_class: "branch-gap", proof: "grep: fixture in src/example.ts", pre_dispatch_contract_revision },
    { ...common, step: "verdict", verdict: "failed", stage: "pr_open.refused", pre_dispatch_contract_revision },
    { ...common, task_id: "DAEMON", task: REFUSED.id, step: "dispatch.blocked_independent", verdict: "failed" },
  ];
}

function stoppedRows(t: TestContext): [BoardRow, BoardRow] {
  const root = makeTempDir("status-retry-contract");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tasks = [CONTAINED, REFUSED];
  const rows = [...refusedRows(60, "r1"), ...refusedRows(50, "r2"), ...containmentRows];
  const snapshot = computeBoardSnapshot({ plan: { tasks, byId: new Map(tasks.map((row) => [row.id, row])) },
    ledgerPath: join(root, "ledger.ndjson"), readLedger: () => rows, github: fakeGitHub(), now: () => NOW });
  const byId = new Map(snapshot.tasks.map((row) => [row.taskId, row]));
  return [byId.get(CONTAINED.id)!, byId.get(REFUSED.id)!];
}

test("W1-T20837 criterion 1: a stopped task's retry time is in the status contract", (t) => {
  const [row] = stoppedRows(t);
  assert.equal(row.status, "blocked");
  assert.equal(row.independentFailureBlocked, true);
  assert.ok(row.independentFailureRetryAtMs! > NOW);
  assert.equal(row.independentFailureHold, undefined);
  assert.deepEqual(violations(row, itemSchema()), []);
});

test("W1-T20837 criterion 2: a task held by an identical refusal has no retry time", (t) => {
  const [, row] = stoppedRows(t);
  assert.equal(row.status, "blocked");
  assert.equal(row.independentFailureBlocked, true);
  assert.equal(row.independentFailureHold, "identical-refusal");
  assert.equal("independentFailureRetryAtMs" in row, false);
  assert.deepEqual(violations(row, itemSchema()), []);
});
