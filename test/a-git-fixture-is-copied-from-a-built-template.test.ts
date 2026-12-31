import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const INIT_VERB = "init";

function countGitCalls(t: TestContext) {
  const exec = t.mock.method(childProcess, "execFileSync");
  syncBuiltinESMExports();
  t.after(() => {
    exec.mock.restore();
    syncBuiltinESMExports();
  });
  return (verb: string) => exec.mock.calls.filter(({ arguments: [file, args] }) =>
    file === "git" && Array.isArray(args) && args[args[0] === "-C" ? 2 : 0] === verb).length;
}

test("W1-T6086 criterion 1: test/a-git-fixture-is-copied-from-a-built-template.test.ts copies independent fixtures", (t) => {
  const count = countGitCalls(t);
  const opts = { scope: t, branch: "w1-t6086-seeded" };
  const first = gitRepo(opts);
  const initial = first.git("rev-parse", "HEAD");
  first.git("commit", "--quiet", "--allow-empty", "-m", "only in the first copy");

  const second = gitRepo(opts);
  assert.equal(second.git("rev-parse", "HEAD"), initial);
  assert.notEqual(first.dir, second.dir);
  assert.equal(count(INIT_VERB), 1, "both fixtures should use the same Git initialization");

  const root = ownedFixtureDir(t, "git-template-proof").dir;
  const seed = { "docs/seed.txt": "template proof\n" };
  const pair = originWithClone(join(root, "first"), { scope: t, seed });
  assert.equal(pair.clone.git("remote", "get-url", "origin"), pair.origin.dir);
  const pairInitial = pair.origin.git("rev-parse", "main");
  pair.clone.git("commit", "--quiet", "--allow-empty", "-m", "only in the first origin");
  pair.clone.git("push", "--quiet", "origin", "main");
  assert.equal(pair.origin.git("rev-parse", "main"), pair.clone.git("rev-parse", "HEAD"));

  const next = originWithClone(join(root, "second"), { scope: t, seed });
  assert.notEqual(pair.origin.dir, next.origin.dir);
  assert.equal(next.clone.git("remote", "get-url", "origin"), next.origin.dir);
  assert.equal(next.origin.git("rev-parse", "main"), pairInitial);
  assert.equal(next.clone.git("rev-parse", "HEAD"), pairInitial);
  assert.equal(next.clone.git("show", "HEAD:docs/seed.txt"), "template proof");
  assert.equal(count("clone"), 1, "both pairs should use the same built clone");
});

test("git fixture templates distinguish initial state and fresh builds bypass the cache", (t) => {
  const count = countGitCalls(t);
  const opts = { scope: t, branch: "w1-t6086-shapes" };
  const empty = gitRepo({ ...opts, seedCommit: false });
  const bare = gitRepo({ ...opts, bare: true });
  const seeded = gitRepo(opts);
  assert.equal(empty.git("for-each-ref"), "");
  assert.equal(bare.git("rev-parse", "--is-bare-repository"), "true");
  assert.equal(bare.git("symbolic-ref", "--short", "HEAD"), opts.branch);
  assert.equal(seeded.git("log", "-1", "--format=%s"), "initial commit");
  assert.equal(count(INIT_VERB), 3);

  assert.equal(gitRepo({ ...opts, fresh: true }).git("log", "-1", "--format=%s"), "initial commit");
  assert.equal(count(INIT_VERB), 4);
  assert.equal(gitRepo({ ...opts, bare: true }).git("for-each-ref"), "");
  assert.equal(count(INIT_VERB), 4);

  const root = ownedFixtureDir(t, "git-template-shapes").dir;
  const seed = { "seed.txt": "fresh pair\n" };
  originWithClone(join(root, "template-copy"), { scope: t, seed });
  const fresh = originWithClone(join(root, "fresh"), { scope: t, seed, fresh: true });
  assert.equal(count("clone"), 2);
  assert.equal(fresh.clone.git("remote", "get-url", "origin"), fresh.origin.dir);
  assert.equal(fresh.clone.git("show", "HEAD:seed.txt"), "fresh pair");
});
