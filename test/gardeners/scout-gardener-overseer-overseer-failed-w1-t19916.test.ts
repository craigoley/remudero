import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { overseerStatePath } from "#src/lib/gardener-overseer.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runRegisteredGardenPass, type GardenBuildContext } from "#test/helpers/run-task-test.js";

const FAILED = "gardener_overseer.overseer_failed";

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "overseer-ledger").dir;
  const at = new Date().toISOString();
  const archived = { step: "garden.pass", name: "queue-judge", exit: 0, ts: at };
  const stateDir = join(root, "state");
  const ledger = writeLedger([], { dir: stateDir, rotations: [{ at, gz: true, rows: [archived] }] });
  const archive = readdirSync(stateDir).find(name => name.endsWith(".ndjson.gz"));
  assert.ok(archive);
  const context: GardenBuildContext = {
    config: { root, claudeBin: "/bin/true" } as GardenBuildContext["config"],
    repoRoot: root,
    owner: "acme",
    repo: "remudero",
    log: (step, extra) => appendLedger(ledger.path, { run_id: "GARDEN-overseer-fixture", task_id: "DAEMON", lane: "daemon", step, ...extra }),
    raiseDuplicate: () => assert.fail("a single fixture pass should not escalate"),
  };
  return {
    stateDir,
    archive: join(stateDir, archive),
    run: () => runRegisteredGardenPass("overseer", [], context),
    rows() {
      const read = readLedgerUnionRecordsSync(stateDir, { refuseIncomplete: true });
      assert.ok(read.ok);
      return read.rows;
    },
  };
}

test("W1-T19916: gardener_overseer.overseer_failed no longer recurs", async (t) => {
  const garden = fixture(t);
  const read = realLedgerFs.readFileSync;
  let reads = 0;
  t.mock.method(realLedgerFs, "readFileSync", (path: string) => {
    if (path === garden.archive && ++reads === 1) throw Object.assign(new Error("temporary I/O error"), { code: "EIO" });
    return read(path);
  });

  assert.equal(await garden.run(), 0, "a transient ledger read failure does not fail the pass");
  assert.equal(reads, 2, "the overseer reopens the archive on its fresh read");
  const rows = garden.rows();
  assert.equal(rows.some(row => row.step === FAILED), false);
  const cards = rows.filter(row => row.step === "gardener_overseer.scorecard");
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.rows_read, 1, "the scorecard used the recovered archive's row");
});

test("W1-T19916: the symptom is still recorded when its failure occurs", async (t) => {
  const garden = fixture(t);
  const read = realLedgerFs.readFileSync;
  const original = read(garden.archive);
  writeFileSync(garden.archive, "invalid gzip");
  const spy = t.mock.method(realLedgerFs, "readFileSync", read);

  assert.equal(await garden.run(), 1);
  assert.equal(spy.mock.calls.filter(call => call.arguments[0] === garden.archive).length, 2, "a persistent failure exhausts one retry");
  assert.equal(existsSync(overseerStatePath(garden.stateDir)), false, "an incomplete read cannot advance overseer state");
  writeFileSync(garden.archive, original);
  assert.deepEqual(garden.rows().filter(row => row.step === FAILED).map(row => row.error), [
    "overseer ledger union incomplete: 1 file(s) unread",
  ]);
});
