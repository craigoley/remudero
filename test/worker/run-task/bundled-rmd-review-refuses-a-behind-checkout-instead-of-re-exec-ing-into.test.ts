/**
 * W1-T15748: a bundled main has no tsx loader, so a self-sync re-exec of its `.ts` entry cannot start. A bundled
 * `rmd review` therefore assesses its checkout and never syncs it; a tsx review keeps syncing. Every checkout here is a
 * real clone of a real origin, so "nothing moved" is read off HEAD.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { checkCliFreshness, SELF_SYNC_GUARD_ENV, type SelfSyncDeps } from "#src/lib/self-sync.js";
import { readLedgerLines } from "#src/lib/status.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// A namespace import: the tsx-review invariant must still load and pass where the bundled gate does not exist.
import * as runTask from "#test/helpers/run-task-test.js";

class Exited extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

/** A clone of a real origin, on `main`; `behind` publishes one more commit the clone does not have. */
function checkout(t: TestContext, behind: boolean): string {
  const dir = join(makeTempDir("t15748"), "clone");
  const { origin } = originWithClone(dir, { seed: { "plan/tasks.yaml": "seed\n" } });
  if (behind) {
    const publisher = gitRepo({ cloneFrom: origin.dir });
    writeFileSync(join(publisher.dir, "plan", "tasks.yaml"), "newer\n");
    publisher.git("commit", "--quiet", "-am", "newer");
    publisher.git("push", "--quiet", "origin", "main");
  }
  // The re-entrancy guard is read off the real process environment: an inherited one would skip the whole check.
  const guard = process.env[SELF_SYNC_GUARD_ENV];
  delete process.env[SELF_SYNC_GUARD_ENV];
  t.after(() => {
    if (guard !== undefined) process.env[SELF_SYNC_GUARD_ENV] = guard;
  });
  return dir;
}

const gitIn = (dir: string) => (args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
const head = (dir: string): string => gitIn(dir)(["rev-parse", "HEAD"]).trim();

/** Silences and records the process boundary: exit becomes a throw, and every printed line is kept. */
function boundary(t: TestContext): { errors: string[] } {
  const errors: string[] = [];
  t.mock.method(process, "exit", ((code?: number): never => {
    throw new Exited(code);
  }) as typeof process.exit);
  t.mock.method(console, "error", (...parts: unknown[]) => void errors.push(parts.map(String).join(" ")));
  t.mock.method(console, "log", () => {});
  return { errors };
}

/** The real check, with a reexec spy in place of whatever reexec the caller handed it. */
function spied(): { check: typeof checkCliFreshness; reexecs: () => number } {
  let reexecs = 0;
  return {
    check: (repoDir, env, deps) => checkCliFreshness(repoDir, env, { ...deps, say: () => {}, reexec: () => void reexecs++ }),
    reexecs: () => reexecs,
  };
}

/** Runs the real `main()` on `rmd review`, with the check pointed at `dir` and the entry `bin/rmd` would name. */
async function mainReview(t: TestContext, entry: string, dir: string) {
  const saved = { argv: process.argv, entry: process.env.RMD_MAIN_ENTRY, home: process.env.HOME };
  const home = makeTempDir("t15748-home");
  process.argv = ["node", "run-task.js", "review", "1"];
  process.env.RMD_MAIN_ENTRY = entry;
  process.env.HOME = home; // a refusal row goes to this home's ledger, never the host's
  t.after(() => {
    process.argv = saved.argv;
    if (saved.entry === undefined) delete process.env.RMD_MAIN_ENTRY;
    else process.env.RMD_MAIN_ENTRY = saved.entry;
    process.env.HOME = saved.home;
  });
  let reexecs = 0;
  let dispatches = 0;
  let code: number | undefined;
  try {
    await runTask.main({
      checkFreshness: (_repoDir, _env, deps: SelfSyncDeps = {}) =>
        checkCliFreshness(dir, {}, {
          ...deps,
          // A merge goes to the caller's own runner when it has one. The unknown flag means a runner that did not
          // stop it would still move nothing.
          git: (args) => (args[0] === "merge" && deps.git ? deps.git(["merge", "--rmd-test-never-runs"]) : gitIn(dir)(args)),
          say: () => {},
          reexec: () => void reexecs++,
        }),
      dispatch: async () => {
        dispatches++;
        return 0;
      },
    });
  } catch (err) {
    if (!(err instanceof Exited)) throw err;
    code = err.code;
  }
  return { code, reexecs, dispatches, ledger: join(home, "Remudero", "state", "ledger.ndjson") };
}

test("bundled review on a checkout behind origin/main refuses and never re-execs", async (t) => {
  const { errors } = boundary(t);
  const dir = checkout(t, true);
  const before = head(dir);
  const ledger = join(makeTempDir("t15748-ledger"), "ledger.ndjson");
  const spy = spied();

  assert.throws(() => runTask.bundledReviewFreshnessGate([], dir, {}, spy.check, () => ledger), { code: 1 });

  assert.equal(spy.reexecs(), 0);
  assert.equal(head(dir), before, "nothing was fast-forwarded");
  assert.match(errors.join("\n"), /`rmd sync` \(or `git pull --ff-only origin main`\)/);
  assert.deepEqual(
    readLedgerLines(ledger).map((row) => [row.step, row.verb, row.reason]),
    [["self_sync.refused", "review", "bundled-behind"]],
  );

  // The default check, no seam injected: same refusal, same unmoved checkout.
  assert.throws(() => runTask.bundledReviewFreshnessGate([], dir, {}, undefined, () => ledger), { code: 1 });
  assert.equal(head(dir), before);

  // And through main(): a bundle entry reaches this gate, so the verb is never dispatched.
  const viaMain = await mainReview(t, "bundle:source-hash-match", dir);
  assert.deepEqual([viaMain.code, viaMain.reexecs, viaMain.dispatches], [1, 0, 0]);
  assert.equal(head(dir), before);
  assert.deepEqual(readLedgerLines(viaMain.ledger).filter((row) => row.step === "self_sync.refused").map((row) => row.reason), ["bundled-behind"]);
});

test("bundled review on an up-to-date checkout proceeds without refusing", async (t) => {
  const { errors } = boundary(t);
  const dir = checkout(t, false);
  const spy = spied();

  runTask.bundledReviewFreshnessGate([], dir, {}, spy.check);
  runTask.bundledReviewFreshnessGate([], dir, {});
  const viaMain = await mainReview(t, "bundle:source-hash-match", dir);

  assert.deepEqual([viaMain.code, viaMain.reexecs, viaMain.dispatches], [0, 0, 1]);
  assert.equal(spy.reexecs(), 0);
  assert.deepEqual(errors, []);
});

test("bundled review on a dirty checkout keeps the existing refusal message", (t) => {
  const { errors } = boundary(t);
  const dir = checkout(t, true);
  writeFileSync(join(dir, "plan", "tasks.yaml"), "uncommitted\n");
  let existing = "";
  checkCliFreshness(dir, {}, { git: gitIn(dir), warn: (message) => void (existing = message), reexec: () => {} });
  assert.match(existing, /uncommitted changes .* refusing to auto-sync/);
  const ledger = join(makeTempDir("t15748-ledger"), "ledger.ndjson");

  assert.throws(() => runTask.bundledReviewFreshnessGate([], dir, {}, undefined, () => ledger), { code: 1 });

  assert.ok(errors.includes(existing), errors.join("\n"));
  assert.deepEqual(readLedgerLines(ledger).map((row) => [row.step, row.reason]), [["self_sync.refused", "dirty"]]);
});

test("tsx review on a checkout behind origin/main still fast-forwards and re-execs once", async (t) => {
  boundary(t);
  const dir = checkout(t, true);
  const before = head(dir);

  const run = await mainReview(t, "tsx:map-missing", dir);

  assert.deepEqual([run.code, run.reexecs, run.dispatches], [undefined, 1, 0]);
  assert.notEqual(head(dir), before);
  assert.equal(head(dir), gitIn(dir)(["rev-parse", "origin/main"]).trim());
});

test("the bundled gate hands the check a reexec that throws, and lets any other failure through", () => {
  assert.throws(
    () => runTask.bundledReviewFreshnessGate([], "/unused", {}, (_repoDir, _env, deps) => {
      deps?.reexec?.();
      return { status: "up-to-date" };
    }),
    /a bundled review never re-execs/,
  );
});

test("the bundled gate leaves a test run's own checkout alone", () => {
  assert.doesNotThrow(() => runTask.bundledReviewFreshnessGate([], REPO_ROOT, process.env));
});
