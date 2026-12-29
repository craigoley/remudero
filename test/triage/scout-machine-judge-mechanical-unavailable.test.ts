import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { readCiFrictionLedgerRecords } from "#src/lib/ci-friction-gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { mechanicalDecisions } from "#src/lib/machine-filing-judge.js";
import type { Task } from "#src/lib/plan.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T19612: machine_judge.mechanical_unavailable no longer recurs", (t) => {
  const row = { step: "fix.dispatch", run_id: "compacted", pr_number: 42 };
  const ledger = writeLedger([], { scope: t, rotations: [
    { at: "2026-12-27T02:00:00.000Z", gz: true, rows: [row] },
  ] });
  const vanished = ["00", "01"].map(hour => join(ledger.dir, `ledger.2026-12-27T${hour}-00-00-000Z.ndjson.gz`));
  let calls = 0;
  const rows = readCiFrictionLedgerRecords(ledger.dir, (dir, options) => {
    const read = readLedgerUnionRecordsSync(dir, options);
    // The union may have streamed rows before discovering compacted sources are gone.
    return ++calls === 1 ? { ...read, ok: false, archiveCount: 2, unread: vanished, rows: [] } : read;
  });
  assert.equal(calls, 2);
  assert.deepEqual(rows, [row]);
});

test("an unread archive still on disk is refused without retry", (t) => {
  const ledger = writeLedger([], { scope: t, rotations: [
    { at: "2026-12-27T00:00:00.000Z", gz: true, rows: [] },
  ] });
  const archive = "ledger.2026-12-27T00-00-00-000Z.ndjson.gz";
  writeFileSync(join(ledger.dir, archive), "damaged gzip");
  let calls = 0;
  assert.throws(() => readCiFrictionLedgerRecords(ledger.dir, (dir, options) => {
    calls++;
    return readLedgerUnionRecordsSync(dir, options);
  }), { message: `ci-friction ledger union unreadable: unread ledger file(s): ${archive}` });
  assert.equal(calls, 1);
});

test("a second incomplete read is refused even when its unread archive is gone", (t) => {
  const ledger = writeLedger([], { scope: t, rotations: [
    { at: "2026-12-27T02:00:00.000Z", gz: true, rows: [] },
  ] });
  let calls = 0;
  assert.throws(() => readCiFrictionLedgerRecords(ledger.dir, (dir, options) => {
    const read = readLedgerUnionRecordsSync(dir, options);
    calls++;
    return { ...read, ok: false, unread: [join(dir, `ledger.2026-12-27T0${calls - 1}-00-00-000Z.ndjson.gz`)] };
  }), { message: "ci-friction ledger union unreadable: unread ledger file(s): ledger.2026-12-27T01-00-00-000Z.ndjson.gz" });
  assert.equal(calls, 2);
});

test("a ledger with no archives is refused without retry", (t) => {
  const ledger = writeLedger([], { scope: t });
  let calls = 0;
  assert.throws(() => readCiFrictionLedgerRecords(ledger.dir, (dir, options) => {
    calls++;
    return readLedgerUnionRecordsSync(dir, options);
  }), { message: "ci-friction ledger union unreadable: no ledger rotations" });
  assert.equal(calls, 1);
});

test("W1-T19612: the symptom is still recorded when its failure occurs", (t) => {
  const archive = "ledger.2026-12-27T00-00-00-000Z.ndjson.gz";
  const ledger = writeLedger([], { scope: t, rotations: [
    { at: "2026-12-27T00:00:00.000Z", gz: true, rows: [] },
  ] });
  // Exercise the same strict CI-friction reader used by productionMechanicalPort.
  // An unreadable archive must remain unknown rather than become a zero symptom count.
  writeFileSync(join(ledger.dir, archive), "damaged gzip");
  const task = {
    id: "W1-T19612", title: "repair a recurring CI failure", origin: "ci-friction:check:ci-log:slow",
    status: "queued", verify: "human", author_class: "machine", files: ["src/lib/example.ts"],
  } as Task;
  const decisions = mechanicalDecisions({
    port: {
      read: () => ({
        symptom: () => {
          readCiFrictionLedgerRecords(ledger.dir);
          assert.fail("the damaged archive must not yield a symptom reading");
        },
        declined: () => false,
      }),
      release: () => assert.fail("unreadable evidence cannot release a task"),
    },
    plan: { tasks: [task], byId: new Map([[task.id, task]]) },
    candidates: [task], released: new Set(), isMerged: () => false,
    log: (step, extra) => appendLedger(ledger.path, { ...extra, step, run_id: "judge-archive-failure", task_id: task.id }),
  });
  assert.equal(decisions.size, 0);
  const rows = readFileSync(ledger.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 1, "one failure is recorded despite multiple requests for the reading");
  assert.equal(rows[0].step, "machine_judge.mechanical_unavailable");
  assert.equal(rows[0].task_id, task.id);
  assert.equal(rows[0].reason, `its symptom is unreadable: ci-friction ledger union unreadable: unread ledger file(s): ${archive}`);
});
