import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const STEP = "gardener_overseer.escalated";
const GARDENER = "fix-lane";
const ISSUE_URL = "https://github.com/o/r/issues/1";

function failureEpisode(t: TestContext) {
  const ledger = writeLedger([], { scope: t });
  let now = Date.parse("2026-12-25T00:00:00Z");
  const clock = clockFromMillisFn(() => now);
  const writerFrames: string[] = [];
  const ports = productionGardenerOverseerPorts({
    stateDir: ledger.dir, repoRoot: ledger.dir, owner: "o", repo: "r", clock,
    registeredGardenNames: () => [GARDENER],
    fetch: () => assert.fail("a failed pass has no PR to look up"),
    escalate: () => ISSUE_URL,
    log: (step, extra) => {
      if (step === STEP) writerFrames.push(new Error().stack?.split("\n")[2] ?? "");
      // Use the same ledger sink as gardenRunCommand, scoped to this fixture.
      appendLedger(ledger.path, {
        run_id: "GARDEN-overseer-fixture", task_id: "DAEMON", lane: "daemon", step, ...extra,
      }, { clock });
    },
  });
  return {
    writerFrames,
    failPass() {
      now += 3_600_000;
      // startGardenOffLoop records the child exit in garden.pass.
      appendLedger(ledger.path, {
        run_id: "garden-fixture", task_id: "DAEMON", lane: "daemon",
        step: "garden.pass", name: GARDENER, exit: 1,
      }, { clock });
    },
    run: () => runGardenerOverseer(ports),
    rows() {
      const result = readLedgerUnionRecordsSync(ledger.dir, { refuseIncomplete: true });
      assert.ok(result.ok);
      return result.rows;
    },
  };
}

test("W1-T19808: the writer of gardener_overseer.escalated is located and named", (t) => {
  const fixture = failureEpisode(t);
  fixture.failPass();
  fixture.run();
  fixture.run();
  fixture.failPass();
  fixture.run();

  assert.equal(fixture.writerFrames.length, 1, "one call to the escalation event logger");
  assert.match(fixture.writerFrames[0]!, /\bat runGardenerOverseer \([^\n]*\/src\/lib\/gardener-overseer\.ts:\d+:\d+\)$/);
});

test("W1-T19808: the symptom is still recorded when its failure occurs", (t) => {
  const fixture = failureEpisode(t);
  const escalations = () => fixture.rows()
    .filter(row => row.step === STEP)
    .map(({ gardener, kind, issue_url, last_error }) => ({ gardener, kind, issue_url, last_error }));
  fixture.failPass();
  fixture.run();
  fixture.run();
  fixture.run();
  assert.ok(fixture.rows().some(row =>
    row.step === "gardener_overseer.healed" && row.gardener === GARDENER && row.kind === "failure"),
  "the overseer attempted to heal the failure episode");
  assert.deepEqual(escalations(), [], "healing without a further failure does not escalate");

  fixture.failPass();
  fixture.run();
  const expected = [{ gardener: GARDENER, kind: "failure", issue_url: ISSUE_URL, last_error: "garden.pass exited 1" }];
  assert.deepEqual(escalations(), expected, "a failed pass after healing is recorded in the ledger");

  fixture.failPass();
  fixture.run();
  assert.deepEqual(escalations(), expected, "the same episode does not create another escalation row");
});
