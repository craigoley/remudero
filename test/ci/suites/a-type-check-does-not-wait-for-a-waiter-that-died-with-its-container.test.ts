// W1-T20178: a type check does not wait for a waiter that died with its container.
// OBSERVED 2026-12-30: three waiting records of a replaced container stayed for five hours. The container root judges only its
// own container's records, so each later type check counted 9,984 MiB that nothing used and waited out its whole bound.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { admitStaticWork, publishStaticWorkProjection, readLiveStaticWork, TEST_SLOT_WAIT_BOUND_MS, type TestSlotHolder } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const GiB = 1024 ** 3, MINUTE = 60_000;
const ROOT = { pidNs: "pid:[4026532544]", bootId: "boot", host: "new-container" };
const DEAD = "static-00000000-0000-4000-8000-000000000001.json";

/** A slot folder with one record of a replaced container on the same boot, which this container cannot see into. */
function fixture(t: TestContext, ageMs: number, extra: Partial<TestSlotHolder & { admittedAt: string }> = {}) {
  const { dir } = ownedFixtureDir(t, "overdue-waiter");
  const startedAt = new Date(Date.now() - ageMs).toISOString(), path = join(dir, DEAD);
  publishStaticWorkProjection(2048, Date.now() - 1_000, dir, ROOT);
  writeFileSync(path, JSON.stringify({ pid: 2, host: "replaced-container", bootId: "boot", pidNs: "pid:[4026532612]", processStart: "proc:100",
    startedAt, heartbeatAt: startedAt, label: "typecheck:preflight", memoryBytes: 4 * GiB, ...extra }));
  const scanner = { dir, platform: "linux" as const, hostname: () => ROOT.host, bootId: () => ROOT.bootId, pidNamespace: () => ROOT.pidNs,
    isPidAlive: () => true, processStartScan: () => ({ complete: false as const, reason: "not the initial pid namespace" }),
    pidNamespaceListing: () => ({ complete: true as const, namespaces: new Set([ROOT.pidNs]) }) };
  const rows: Record<string, unknown>[] = [];
  const admit = () => {
    const admission = admitStaticWork("typecheck:merge-probe", { ...scanner, memoryBytes: GiB, memoryHeadroom: () => 2 * GiB, waitBoundMs: 0,
      sleep: () => assert.fail("a zero wait bound never sleeps"), log: (line) => { rows.push(JSON.parse(line)); } });
    t.after(() => admission.release());
    return admission;
  };
  return { path, text: readFileSync(path, "utf8"), scanner, rows, admit };
}

test("W1-T20178 criterion 1: a type check does not wait for a waiter that outlived its own wait bound", (t) => {
  const f = fixture(t, TEST_SLOT_WAIT_BOUND_MS + 6 * MINUTE);
  const admission = f.admit();
  assert.equal(admission.outcome, "admitted", admission.note);
  assert.equal(existsSync(f.path), false);
  assert.deepEqual(f.rows.map(({ step, name, rung }) => ({ step, name, rung })),
    [{ step: "test_slot.static_record_removed", name: DEAD, rung: "wait-bound" }]);
});

test("W1-T20178 criterion 2: the daemon's memory reading drops the same record", (t) => {
  const f = fixture(t, TEST_SLOT_WAIT_BOUND_MS + 6 * MINUTE);
  assert.deepEqual(readLiveStaticWork(f.scanner), { records: [] });
  assert.equal(existsSync(f.path), false);
});

test("W1-T20178 criterion 3: a waiter inside its bound and a check that was admitted keep their records", (t) => {
  const long = TEST_SLOT_WAIT_BOUND_MS + 6 * MINUTE;
  for (const [ageMs, extra] of [[TEST_SLOT_WAIT_BOUND_MS - MINUTE, {}], [long, { admittedAt: new Date().toISOString() }]] as const) {
    const f = fixture(t, ageMs, extra);
    const read = readLiveStaticWork(f.scanner);
    assert.equal("records" in read && read.records.length, 1);
    assert.equal(f.admit().outcome, "wait_bound_exceeded");
    assert.equal(readFileSync(f.path, "utf8"), f.text);
  }
});
