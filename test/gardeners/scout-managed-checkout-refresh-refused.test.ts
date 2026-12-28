import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { waitForManagedCheckout } from "#src/cli/commands/run-task-verb.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { CHECKOUT_LOCK_HOLDER_PATIENCE_MS } from "#src/lib/lock-busy-retry.js";
import { readLedgerLines } from "#src/lib/status.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function checkout(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "scout-checkout-refresh");
  const repo = gitRepo({ scope: t });
  repo.addRemote("origin", repo.dir);
  mkdirSync(join(repo.dir, "node_modules"));
  const lockPath = join(dir, "managed-checkout-remudero.lock");
  const ledgerPath = join(dir, "ledger.ndjson");
  return {
    lockPath,
    refresh: (sleep: (ms: number) => Promise<void>) => waitForManagedCheckout(
      { execFilePromise: promisify(execFile) }, repo.dir, lockPath,
      (step, fields) => appendLedger(ledgerPath, { run_id: "test-run", task_id: "test-task", step, ...fields }),
      () => {}, undefined, sleep,
    ),
    rows: () => readLedgerLines(ledgerPath), // ledger-read-intent: live
  };
}

test("W1-T19610: managed_checkout.refresh_refused no longer recurs", async (t) => {
  const { lockPath, refresh, rows } = checkout(t);
  const peer = acquireDrainLock(lockPath, { info: { pid: process.ppid } });
  t.after(() => peer.release());
  let waitedMs = 0;
  const refreshed = await refresh(async (ms) => {
    waitedMs += ms;
    if (waitedMs >= 198_000) peer.release();
  });
  try {
    assert.equal(refreshed.kind, "current");
    assert.ok(waitedMs >= 198_000);
    assert.ok(existsSync(lockPath), "the successful dispatch holds the lock for worktree setup");
    assert.deepEqual(rows().map((row) => row.step), ["lock.busy_wait"]);
  } finally {
    refreshed.release();
  }
});

test("W1-T19610: the symptom is still recorded when its failure occurs", async (t) => {
  const { lockPath, refresh, rows } = checkout(t);
  const peer = acquireDrainLock(lockPath, { info: { pid: process.ppid } });
  t.after(() => peer.release());
  let waitedMs = 0;
  await assert.rejects(refresh(async (ms) => { waitedMs += ms; }), /another dispatch holds/);
  assert.equal(waitedMs, CHECKOUT_LOCK_HOLDER_PATIENCE_MS);
  assert.ok(existsSync(lockPath), "the refused dispatch leaves the live holder's lock in place");

  peer.release();
  mkdirSync(lockPath);
  await assert.rejects(refresh(async () => assert.fail("no live holder to wait for")), /could not acquire.*EISDIR/);
  const recorded = rows();
  assert.deepEqual(recorded.map((row) => row.step), ["lock.busy_wait", "managed_checkout.refresh_refused", "managed_checkout.refresh_refused"]);
  assert.match(String(recorded[1]?.reason), /another dispatch holds/);
  assert.match(String(recorded[2]?.reason), /could not acquire.*EISDIR/);
});
