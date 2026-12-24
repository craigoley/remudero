// @not-a-rule-suite: a unit test of one lease's release while its slot's guard is busy; it walks no repository population
/**
 * W1-T18338 — a living process gives its test slot back although another process holds the slot's guard when its work ends.
 *
 * OBSERVED 2026-12-23: a daemon's proof ended while other waiters polled the slot. The review posted its verdict and its
 * pull request merged, but the slot stayed taken by the living daemon, and no sweep may free a living owner's slot.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireSlotMutation } from "#src/lib/test-slot-mutation.js";
import { acquireTestSlot } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** A held slot whose guard another party has taken, as a polling waiter does for a moment. */
function heldSlotWithBusyGuard(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "slot-busy-guard");
  const record = join(dir, "slot-1.json"), rows: { step: string }[] = [];
  const lease = acquireTestSlot("review-vitest-proof", { dir, slots: 1, log: line => rows.push(JSON.parse(line)) });
  assert.equal(lease.outcome, "acquired", lease.note);
  const guard = acquireSlotMutation(record);
  assert(guard.state === "acquired");
  return { dir, record, lease, guard, steps: () => rows.map(row => row.step) };
}

async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 500 && !done(); turn++) await sleep(20);
}

test("W1-T18338 a slot whose guard is busy when the work ends is given back once the guard is free", async t => {
  const listeners = process.listenerCount("exit");
  const { dir, record, lease, guard, steps } = heldSlotWithBusyGuard(t);
  lease.release();
  lease.release();
  assert.equal(existsSync(record), true, "the guard's holder is never overruled");
  assert.deepEqual(steps(), ["test_slot.cleanup_incomplete"], "the wait is reported once");
  guard.release();
  await until(() => !existsSync(record));
  assert.equal(existsSync(record), false, "no record is left for a waiter to queue behind");
  assert.equal(process.listenerCount("exit"), listeners);
  const next = acquireTestSlot("next", { dir, slots: 1 });
  assert.equal(next.outcome, "acquired", next.note);
  next.release();
});

test("W1-T18338 invariant:another-owners-slot-is-untouched while a release waits", async t => {
  const { record, lease, guard, steps } = heldSlotWithBusyGuard(t);
  lease.release();
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ownerNonce: "another-owner" }));
  guard.release();
  await until(() => steps().includes("test_slot.release_failed"));
  assert.deepEqual(steps(), ["test_slot.cleanup_incomplete", "test_slot.release_failed"]);
  assert.equal(JSON.parse(readFileSync(record, "utf8")).ownerNonce, "another-owner");
});

test("W1-T18338 a process that exits while its release waits still gives the slot back", t => {
  const { dir } = ownedFixtureDir(t, "slot-busy-guard-exit");
  const record = join(dir, "slot-1.json");
  // Another process frees the guard 300 ms after the owner began to exit.
  const script = `
    import { spawn } from "node:child_process";
    import { acquireTestSlotAsync } from "#src/lib/test-slot.js";
    import { acquireSlotMutation } from "#src/lib/test-slot-mutation.js";
    const lease = await acquireTestSlotAsync("review-vitest-proof", { dir: ${JSON.stringify(dir)}, slots: 1 });
    const guard = acquireSlotMutation(${JSON.stringify(record)});
    console.log(lease.outcome, guard.state);
    lease.release();
    spawn("sh", ["-c", 'sleep 0.3; rm "$1"', "sh", ${JSON.stringify(join(dir, ".slot-1.json.mutation"))}], { stdio: "ignore" }).unref();
    process.exit(0);`;
  const ran = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, RMD_TEST_SLOT_PARENT: undefined, NODE_V8_COVERAGE: undefined },
  });
  assert.match(ran.stdout, /^acquired acquired$/m, ran.stderr);
  assert.match(ran.stderr, /test_slot\.cleanup_incomplete/);
  assert.equal(existsSync(record), false, ran.stderr);
});
