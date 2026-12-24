import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { acquireDrainLock, type DrainLockHandle } from "#src/lib/drain-lock.js";
import { CHECKOUT_LOCK_HOLDER_PATIENCE_MS, CHECKOUT_LOCK_POLL_MS, waitOutLockHolders } from "#src/lib/lock-busy-retry.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { isManagedCheckoutLockBusy, ManagedCheckoutRefreshRefusedError, refreshManagedCheckout } from "#src/run-task.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T18779: on 2026-12-24 at 20:16Z one build held the checkout lock for 198 s while it cut its worktree. The builds behind it
// waited 75 s each, and four of them were thrown away within 15 s of each other.

const holderOf = (error: unknown) => (error as ManagedCheckoutRefreshRefusedError).reason;

/** A real checkout and lock file. `hold` takes the lock as another live process of this host, as a build beside this one does. */
function checkout(t: TestContext) {
  const repo = gitRepo({ kind: "checkout-lock-holders", scope: t });
  mkdirSync(join(repo.dir, "node_modules"), { recursive: true });
  const state = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}checkout-lock-`));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const lockPath = join(state, "managed-checkout-remudero.lock");
  let turn = 0;
  return {
    hold: (): DrainLockHandle => acquireDrainLock(lockPath, { info: { pid: process.ppid, startedAt: new Date(Date.now() + turn++).toISOString() } }),
    refresh: () => refreshManagedCheckout(repo.dir, lockPath, () => {}, () => {}),
  };
}

test("W1-T18779 criterion 1: a build waits through one hold of more than three minutes and then gets the checkout", async (t) => {
  const { hold, refresh } = checkout(t);
  const peer = hold();
  let waited = 0;
  const out = await waitOutLockHolders(refresh, isManagedCheckoutLockBusy, holderOf, {
    sleep: async (ms) => { waited += ms; if (waited >= 200_000) peer.release(); },
  });
  out.release();
  assert.equal(waited, 200_000);
});

test("W1-T18779 criterion 2: a queue of builds that each hold the lock in turn is waited out, however long it is altogether", async (t) => {
  const { hold, refresh } = checkout(t);
  let peer = hold(), left = 5, waited = 0, held = 0;
  const rows: Array<Record<string, unknown> | undefined> = [];
  const out = await waitOutLockHolders(refresh, isManagedCheckoutLockBusy, holderOf, {
    log: (step, extra) => { assert.equal(step, "lock.busy_wait"); rows.push(extra); },
    sleep: async (ms) => {
      waited += ms;
      held += ms;
      if (held < 198_000) return;
      held = 0;
      peer.release();
      if (--left > 0) peer = hold();
    },
  });
  out.release();
  assert.ok(waited > CHECKOUT_LOCK_HOLDER_PATIENCE_MS, `the whole queue took ${waited} ms`);
  assert.equal(rows.length, 5, "one row for each holder waited for");
  assert.equal(new Set(rows.map((row) => row?.holder)).size, 5);
});

test("W1-T18779 criterion 3: a holder that never finishes is refused after the patience for one holder, with the same error", async (t) => {
  const { hold, refresh } = checkout(t);
  const peer = hold();
  t.after(() => peer.release());
  let waited = 0;
  await assert.rejects(waitOutLockHolders(refresh, isManagedCheckoutLockBusy, holderOf, { sleep: async (ms) => { waited += ms; } }),
    (error) => error instanceof ManagedCheckoutRefreshRefusedError && isManagedCheckoutLockBusy(error) && error.reasonClass === "blocked_toolchain");
  assert.equal(waited, CHECKOUT_LOCK_HOLDER_PATIENCE_MS);
  assert.equal(waited % CHECKOUT_LOCK_POLL_MS, 0);
});

test("W1-T18779 criterion 3: any other refusal is not waited on", async () => {
  let calls = 0;
  await assert.rejects(waitOutLockHolders(() => { calls += 1; throw new ManagedCheckoutRefreshRefusedError("checkout is dirty"); },
    isManagedCheckoutLockBusy, holderOf, { sleep: async () => assert.fail("no wait") }), /checkout is dirty/);
  assert.equal(calls, 1);
});

test("W1-T18779 criterion 1: the build path waits for the checkout this way", () => {
  const verb = readFileSync(join(REPO_ROOT, "src/cli/commands/run-task-verb.ts"), "utf8");
  assert.match(verb, /checkoutRefresh = await waitOutLockHolders\(\s*\(\) => refreshManagedCheckout\(repoDir, /);
});
