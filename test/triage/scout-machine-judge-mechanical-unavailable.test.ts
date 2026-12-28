import assert from "node:assert/strict";
import { readFileSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readCiFrictionLedgerRecords } from "#src/lib/ci-friction-gardener.js";
import { mechanicalDecisions, type MechanicalPort } from "#src/lib/machine-filing-judge.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T19612: the symptom is still recorded when its failure occurs", (t) => {
  const fixture = writeLedger([], { scope: t, rotations: [{
    at: "2026-12-27T12:00:00.000Z", gz: true,
    rows: [{ step: "fix.dispatch", run_id: "run-a", pr_number: 1, mode: "ci-log" }],
  }] });
  assert.equal(readCiFrictionLedgerRecords(fixture.dir).length, 1);
  const task: Task = {
    id: "W1-T19612", title: "repair recurring friction", status: "queued", verify: "human",
    origin: "ci-friction:check:ci-log", author_class: "machine", depends_on: [],
    repo: "remudero", type: "implement", risk: "low", attempts: 0,
  };
  // A new unreadable rotation must be refused even after the earlier archive was cached.
  const broken = writeLedger([], { dir: fixture.dir, rotations: [{
    at: "2026-12-28T12:00:00.000Z", gz: true, rows: [],
  }] });
  const archive = "ledger.2026-12-28T12-00-00-000Z.ndjson.gz";
  truncateSync(join(broken.dir, archive), 4);
  const port: MechanicalPort = {
    read: () => ({
      symptom: () => { readCiFrictionLedgerRecords(broken.dir); assert.fail("accepted unreadable history"); },
      declined: () => false,
    }),
    release: () => assert.fail("released on unreadable history"),
  };
  const decisions = mechanicalDecisions({
    port, plan: { tasks: [task], byId: new Map([[task.id, task]]) } as Plan,
    candidates: [task], released: new Set(), isMerged: () => false,
    log: (step, extra) => fixture.append([{ step, ...extra }]),
  });
  assert.equal(decisions.size, 0);
  const recorded = readFileSync(fixture.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(recorded, [{
    step: "machine_judge.mechanical_unavailable", task_id: task.id,
    reason: `its symptom is unreadable: ci-friction ledger union unreadable: unread ledger file(s): ${archive}`,
  }]);
});
