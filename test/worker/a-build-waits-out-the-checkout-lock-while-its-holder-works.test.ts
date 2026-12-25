import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { acquireDrainLock, type DrainLockHandle } from "#src/lib/drain-lock.js";
import { CHECKOUT_LOCK_HOLDER_PATIENCE_MS, CHECKOUT_LOCK_POLL_MS, waitOutLockHolders } from "#src/lib/lock-busy-retry.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { isManagedCheckoutLockBusy, ManagedCheckoutRefreshRefusedError, refreshManagedCheckout, runTask } from "#src/run-task.js";
import { gitRepo } from "#test/helpers/git-repo.js";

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

test("W1-T18779 criterion 1: a real build that finds the checkout held waits for that holder and then refreshes the checkout", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}checkout-lock-build-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, ["- id: T-LOCK-WAIT", "  title: a build waits for the checkout", "  repo: remudero", "  type: implement", "  verify: auto",
    "  risk: high", "  files: [src/lib/daemon.ts]", "  origin: test", "  status: queued", ""].join("\n"));
  const origin = gitRepo({ bare: true, kind: "checkout-lock-origin", scope: t });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "checkout-lock-seed", scope: t });
  const pkg = (version: string) => writeFileSync(join(seed.dir, "package.json"), JSON.stringify({ name: "checkout-lock", version }));
  writeFileSync(join(seed.dir, ".gitignore"), "node_modules/\n");
  pkg("0.0.0");
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(join(root, "repos"));
  seed.git("clone", "-q", origin.dir, repoDir);
  mkdirSync(join(repoDir, "node_modules"));
  // The checkout is behind main, so the refresh installs. The install stops the build there, once the lock was had.
  pkg("0.0.1");
  seed.git("commit", "-q", "-am", "next");
  seed.git("push", "-q", "origin", "main");
  const lockPath = join(root, "state", "managed-checkout-remudero.lock");
  const peer = acquireDrainLock(lockPath, { info: { pid: process.ppid, startedAt: new Date().toISOString() } });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const rows = () => (existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  const freed = setInterval(() => { if (rows().some((row) => row.step === "lock.busy_wait")) { clearInterval(freed); peer.release(); } }, 100);
  t.after(() => clearInterval(freed));
  let installs = 0;
  await assert.rejects(withLiveWritesAllowed(() => runTask("T-LOCK-WAIT", {
    skipGitSync: true, planPath, config: { claudeBin: "/bin/true", root, installRoot: process.cwd() },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    spawn: async () => assert.fail("no worker starts in this test"),
    containmentExec: async (token: string) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    claimReserver: { mintAnchor: () => "anchor", attempt: () => "created" as const, holder: () => undefined, drop: () => true },
    managedCheckoutInstall: () => { installs += 1; throw new Error("the install stops the build here"); },
  })), /the install stops the build here/);
  assert.equal(installs, 1, "the build got the checkout after its holder let go");
  const waits = rows().filter((row) => row.step === "lock.busy_wait");
  assert.equal(waits.length, 1);
  assert.match(String(waits[0]!.holder), new RegExp(`${process.ppid}`), "the wait names the holder it waited for");
});
