import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { age, fixture, git, repos, run, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

function heldTree(t: TestContext) {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const { main } = repos(fx);
  const root = join(fx.root, "hand");
  const wt = join(root, "held");
  mkdirSync(root);
  git(main, "worktree", "add", "--quiet", "-b", "hand/held", wt, "main");
  writeFileSync(join(wt, "README"), "unsaved payload\n");
  writeFileSync(join(main, ".git", "info", "exclude"), "/node_modules/\n/coverage/\n", { flag: "a" });
  for (const cache of ["node_modules", "coverage"]) {
    mkdirSync(join(wt, cache));
    writeFileSync(join(wt, cache, "generated"), "cache\n");
  }
  age(wt, 10 * 24);
  const env = {
    RMD_CLEANUP_WORKTREE_ROOTS: root,
    RMD_CLEANUP_LIVE_CHECKOUTS: "",
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_DUMP_ROOTS: "",
    RMD_CLEANUP_TMP_ROOTS: "",
  };
  return { fx, main, wt, env };
}

function savedCopies(fx: Fixture): string[] {
  const root = join(fx.root, "preserved");
  return existsSync(root) ? readdirSync(root).filter(n => !n.startsWith(".")).map(n => join(root, n)) : [];
}

test("W1-T15018 criterion 1: root and root-cache changes after the six-hour gate do not restart payload retirement", t => {
  const { fx, main, wt, env } = heldTree(t);
  const probe = join(fx.root, "bin", "find-after-gate");
  writeFileSync(probe, `#!/bin/bash
"$TEST_FIND" "$@"
status=$?
if [ "$status" = 0 ] && [ "$1" = "$TEST_WT" ] && [[ " $* " = *" -mmin -360 "* ]]; then
  touch "$TEST_WT" "$TEST_WT/.git" "$TEST_WT/node_modules" "$TEST_WT/node_modules/generated" "$TEST_WT/coverage" "$TEST_WT/coverage/generated"
fi
exit "$status"
`, { mode: 0o755 });
  const r = run(fx, { ...env, RMD_CLEANUP_FIND: probe, TEST_FIND: fx.env.RMD_CLEANUP_FIND, TEST_WT: wt });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(wt), false, r.stdout);
  const [copy] = savedCopies(fx);
  assert.ok(copy, r.stdout);
  const restore = join(fx.root, "restore");
  git(main, "worktree", "add", "--quiet", restore, "hand/held");
  git(restore, "apply", "--binary", join(copy, "uncommitted.patch"));
  assert.equal(readFileSync(join(restore, "README"), "utf8"), "unsaved payload\n");
});

test("W1-T15018 criterion 2: binary content present only in the index is recoverable from the saved copy", t => {
  const { fx, main, wt, env } = heldTree(t);
  const indexed = Buffer.from([0, 1, 2, 255, 10]);
  writeFileSync(join(wt, "README"), indexed);
  git(wt, "add", "README");
  git(wt, "restore", "--source=HEAD", "--worktree", "README");
  age(wt, 10 * 24);
  const r = run(fx, env);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(wt), false, r.stdout);
  const [copy] = savedCopies(fx);
  assert.ok(copy, r.stdout);
  const restore = join(fx.root, "restore-index");
  git(main, "worktree", "add", "--quiet", restore, "hand/held");
  git(restore, "apply", "--cached", "--binary", join(copy, "staged.patch"));
  const blob = spawnSync("git", ["-C", restore, "show", ":README"]);
  assert.equal(blob.status, 0, blob.stderr.toString());
  assert.deepEqual(blob.stdout, indexed);
  assert.equal(readFileSync(join(restore, "README"), "utf8"), "r\n");
});

test("W1-T15018 criterion 1: an incomplete retirement payload walk holds the worktree", t => {
  const { fx, wt, env } = heldTree(t);
  const probe = join(fx.root, "bin", "find-incomplete");
  writeFileSync(probe, `#!/bin/bash
if [ "$1" = "$TEST_WT" ] && [[ " $* " = *" -mmin -10080 "* ]]; then exit 1; fi
exec "$TEST_FIND" "$@"
`, { mode: 0o755 });
  const r = run(fx, { ...env, RMD_CLEANUP_FIND: probe, TEST_FIND: fx.env.RMD_CLEANUP_FIND, TEST_WT: wt });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(wt), true, r.stdout);
  assert.deepEqual(savedCopies(fx), []);
});

test("W1-T15018 criterion 2: an unsuccessful staged diff holds the worktree instead of publishing an incomplete copy", t => {
  const { fx, wt, env } = heldTree(t);
  git(wt, "add", "README");
  age(wt, 10 * 24);
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" });
  assert.equal(realGit.status, 0, realGit.stderr);
  const bin = join(fx.root, "git-probe");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/bash
if [[ " $* " = *" diff --cached --binary "* ]]; then printf 'incomplete diff'; exit 1; fi
exec "$TEST_REAL_GIT" "$@"
`, { mode: 0o755 });
  const r = run(fx, { ...env, PATH: `${bin}:${process.env.PATH}`, TEST_REAL_GIT: realGit.stdout.trim() });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(wt), true, r.stdout);
  assert.match(r.stdout, /save failed: staged-diff-failed/);
  assert.deepEqual(savedCopies(fx), []);
  assert.match(git(wt, "show", ":README"), /unsaved payload/);
});

test("W1-T15018 criterion 3: a bare repository directly inside the held worktree prevents retirement", t => {
  const { fx, wt, env } = heldTree(t);
  const bare = join(wt, "history.git");
  git(fx.root, "init", "--quiet", "--bare", bare);
  age(wt, 10 * 24);
  const r = run(fx, env);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(wt), true, r.stdout);
  assert.equal(git(bare, "rev-parse", "--is-bare-repository").trim(), "true");
  assert.match(r.stdout, /nested repository or bundle found/);
  assert.deepEqual(savedCopies(fx), []);
});

test("W1-T15018 criterion 3: zero and non-positive-integer held-worktree retention values are refused", t => {
  const { fx, wt, env } = heldTree(t);
  for (const value of ["0", "-1", "1.5", "abc", "01"]) {
    const r = run(fx, { ...env, RMD_CLEANUP_HELD_WORKTREE_DAYS: value });
    assert.equal(r.status, 2, `${value}: ${r.stderr}${r.stdout}`);
    assert.match(r.stderr, /retention days must be positive integers/);
    assert.equal(existsSync(wt), true);
    assert.deepEqual(savedCopies(fx), []);
  }
});

test("W1-T15018 criterion 4: invariant:payload-writes-still-count — payload written within the retirement window holds the worktree", t => {
  const { fx, main, wt, env } = heldTree(t);
  const nested = join(wt, "src", "coverage");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "payload"), "work inside a non-root cache name\n");
  age(wt, 10 * 24);
  age(join(nested, "payload"), 13);
  const idle = join(env.RMD_CLEANUP_WORKTREE_ROOTS, "idle-control");
  git(main, "worktree", "add", "--quiet", "-b", "hand/idle-control", idle, "main");
  writeFileSync(join(idle, "README"), "old payload\n");
  age(idle, 10 * 24);
  const rootTime = new Date(Date.now() - 13 * 3600_000);
  for (const root of [wt, idle]) utimesSync(root, rootTime, rootTime);
  const r = run(fx, env);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(wt), true, r.stdout);
  assert.equal(readFileSync(join(nested, "payload"), "utf8"), "work inside a non-root cache name\n");
  assert.equal(existsSync(idle), false, "an equally aged root with idle payload is retired");
  const copies = savedCopies(fx);
  assert.equal(copies.length, 1, r.stdout);
  assert.ok(readFileSync(join(copies[0], "MANIFEST.txt"), "utf8").includes(`path:   ${idle}\n`));
});

test("W1-T15018 criterion 4: a payload write during preservation holds the worktree at the final retirement check", t => {
  const { fx, wt, env } = heldTree(t);
  const rootTime = new Date(Date.now() - 13 * 3600_000);
  utimesSync(wt, rootTime, rootTime);
  const probe = join(fx.root, "bin", "lsof-after-save");
  writeFileSync(probe, `#!/bin/bash
for manifest in "$TEST_PRESERVED"/*/MANIFEST.txt; do
  [ -f "$manifest" ] && printf 'new payload\\n' > "$TEST_WT/README"
done
exec "$TEST_LSOF" "$@"
`, { mode: 0o755 });
  const r = run(fx, { ...env, RMD_CLEANUP_LSOF: probe, TEST_WT: wt,
    TEST_PRESERVED: join(fx.root, "preserved"), TEST_LSOF: fx.env.RMD_CLEANUP_LSOF });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(wt), true, r.stdout);
  assert.equal(readFileSync(join(wt, "README"), "utf8"), "new payload\n");
  assert.match(r.stdout, /changed or active before retire/);
  assert.equal(savedCopies(fx).length, 1);
});
