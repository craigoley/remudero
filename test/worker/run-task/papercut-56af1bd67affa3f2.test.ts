import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type GitRunner } from "#src/lib/git-fetch-retry.js";
import { checkCliFreshness, checkServiceFreshness } from "#src/lib/self-sync.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";

/** A checkout one commit behind its origin, in which git's automatic cleanup is due after every fetch and always fails on
 *  a ref lock, as it does in a worker sandbox that mounts the shared store read-only. */
function arrangeFailingCleanup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19241-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { origin, clone } = originWithClone(join(root, "checkout"));
  const writer = gitRepo({ cloneFrom: origin.dir });
  t.after(() => { origin.cleanup(); writer.cleanup(); });
  writer.git("commit", "--quiet", "--allow-empty", "-m", "chore: second");
  writer.git("push", "--quiet", "origin", "main");
  const tip = writer.git("rev-parse", "HEAD");
  const { dir, git } = clone;
  for (const [key, value] of [["maintenance.auto", "true"], ["gc.auto", "1"], ["gc.autoDetach", "false"],
    ["maintenance.autoDetach", "false"], ["gc.packRefs", "true"], ["maintenance.strategy", "gc"], ["core.packedRefsTimeout", "0"]]) git("config", key!, value!);
  // Git samples one object directory, 17, to decide that cleanup is due. The held lock then stops it at its first step.
  mkdirSync(join(dir, ".git", "objects", "17"), { recursive: true });
  for (const digit of "123") writeFileSync(join(dir, ".git", "objects", "17", digit.repeat(38)), "");
  writeFileSync(join(dir, ".git", "packed-refs.lock"), "");
  const calls: string[][] = [];
  let printed = "";
  // The checkout's own settings decide: none that the test process inherits.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_CONFIG_")));
  const runner: GitRunner = (args) => {
    calls.push(args);
    // Both streams of the fetch, since the worker reads them mixed; every other call keeps its stdout alone.
    if (!args.includes("fetch")) return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env, stdio: "pipe" });
    const run = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
    printed += run.stdout + run.stderr;
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  return { git, tip, calls, runner, printed: () => printed };
}

test("W1-T19241: reproduces and resolves the recurring rmd test-place problem (unclear-message)", (t) => {
  // The reader that keeps cleanup shows the complaint, so the quiet result below is not a fixture that never cleans.
  const noisy = arrangeFailingCleanup(t);
  checkServiceFreshness("/unused", {}, { git: noisy.runner, ignoreReentrancyGuard: true });
  assert.match(noisy.printed(), /^error: /m);

  const c = arrangeFailingCleanup(t);
  checkCliFreshness("/unused", {}, { git: c.runner, warn: () => {}, say: () => {}, reexec: () => {} });
  const fetches = c.calls.filter((args) => args.includes("fetch"));
  assert.deepEqual(fetches, [["-c", "gc.auto=0", "-c", "maintenance.auto=false",
    "fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]]);
  assert.equal(c.printed(), "", "the freshness fetch prints nothing into the command's output");
});

test("W1-T19241: existing successful use of rmd test-place is preserved", (t) => {
  const c = arrangeFailingCleanup(t);
  assert.notEqual(c.git("rev-parse", "origin/main").trim(), c.tip, "the checkout starts behind");
  const result = checkCliFreshness("/unused", {}, { git: c.runner, warn: () => {}, say: () => {}, reexec: () => {} });
  assert.equal(c.git("rev-parse", "origin/main").trim(), c.tip, "the fetch still moves origin/main to the remote tip");
  assert.notEqual(result.status, "degraded");
});
