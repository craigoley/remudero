// @not-a-rule-suite: a unit test of one lease's release when its process exits; it walks no repository population
/**
 * W1-T18340 — a test slot is given back when the process that holds it exits.
 *
 * OBSERVED 2026-12-23: a finished `rmd review` left the host's only test slot held. Its command returned while a proof
 * still ran, so the process ended before the `finally` that releases the slot. Nine waiters queued behind the record.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { acquireTestSlot } from "#src/lib/test-slot.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** Runs `body` in a real process that holds slot 1, then calls process.exit, as a returned command does. */
function exitHolding(t: TestContext, body = ""): { record: string; output: string } {
  const { dir } = ownedFixtureDir(t, "slot-exit");
  const record = join(dir, "slot-1.json");
  const script = `
    import { readFileSync, writeFileSync } from "node:fs";
    import { acquireTestSlotAsync } from "#src/lib/test-slot.js";
    const record = ${JSON.stringify(record)};
    const lease = await acquireTestSlotAsync("review-vitest-proof", { dir: ${JSON.stringify(dir)}, slots: 1 });
    console.log(lease.outcome, JSON.parse(readFileSync(record, "utf8")).pid === process.pid);
    ${body}
    process.exit(1);`;
  const ran = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, RMD_TEST_SLOT_PARENT: undefined, NODE_V8_COVERAGE: undefined },
  });
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stdout, /^acquired true$/m, "the process held the slot when it exited");
  return { record, output: ran.stdout + ran.stderr };
}

test("W1-T18340 criterion 1: a process that exits while it holds a slot gives the slot back", t => {
  const { record } = exitHolding(t);
  assert.equal(existsSync(record), false, "no record is left for a waiter to queue behind");
});

test("W1-T18340 criterion 2: one exit listener serves every slot and goes with the last one", t => {
  const { dir } = ownedFixtureDir(t, "slot-exit-listeners");
  const before = process.listenerCount("exit");
  const take = (name: string) => {
    const lease = acquireTestSlot(name, { dir: join(dir, name), slots: 1 });
    assert.equal(lease.outcome, "acquired", lease.note);
    return lease;
  };
  for (let turn = 0; turn < 3; turn++) {
    const first = take("a"), second = take("b");
    assert.equal(process.listenerCount("exit"), before + 1);
    first.release();
    assert.equal(process.listenerCount("exit"), before + 1, "the slot still held keeps the listener");
    second.release();
    assert.equal(process.listenerCount("exit"), before);
  }
});

test("W1-T18340 criterion 3: invariant:marked-work-keeps-its-slot", t => {
  const { record } = exitHolding(t, `
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), workIdentity: "reservation-marker-v1" }));`);
  assert.equal(existsSync(record), true, "work that can outlive its owner keeps the slot");
  assert.equal(JSON.parse(readFileSync(record, "utf8")).workIdentity, "reservation-marker-v1");
});

test("W1-T18340 criterion 4: invariant:another-owners-slot-is-untouched", t => {
  const { record } = exitHolding(t, `
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ownerNonce: "another-owner" }));`);
  assert.equal(existsSync(record), true, "the record another owner wrote is not removed");
  assert.equal(JSON.parse(readFileSync(record, "utf8")).ownerNonce, "another-owner");
});
