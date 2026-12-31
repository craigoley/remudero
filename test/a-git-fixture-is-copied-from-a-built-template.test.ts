import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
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

function recordOriginDirectories(t: TestContext) {
  const create = t.mock.method(fs, "mkdtempSync");
  syncBuiltinESMExports();
  t.after(() => {
    create.mock.restore();
    syncBuiltinESMExports();
  });
  return () => create.mock.calls.flatMap(({ arguments: [prefix], result }) =>
    basename(prefix).startsWith("rmd-origin-") && typeof result === "string" ? [result] : []);
}

function failCopy(t: TestContext, matches: (destination: string | URL) => boolean, failure: Error): void {
  const copy = fs.cpSync;
  const mock = t.mock.method(fs, "cpSync", (...args: Parameters<typeof copy>) => {
    if (matches(args[1])) throw failure;
    copy(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

function assertRemoved(origins: string[], ...clonePaths: string[]): void {
  assert.ok(origins.length > 0, "the failed call allocated an origin");
  assert.deepEqual([...clonePaths, ...origins].filter((path) => fs.existsSync(path)), []);
}

test("W1-T20345 criterion 1: a failed remote set-url leaves no parent directory behind", (t) => {
  const root = ownedFixtureDir(t, "git-template-set-url-failure").dir;
  const outer = join(root, "outer");
  const inner = join(outer, "inner");
  const cloneDir = join(inner, "clone");
  const origins = recordOriginDirectories(t);
  const failure = new Error("remote set-url failed");
  const exec = childProcess.execFileSync;
  const mock = t.mock.method(childProcess, "execFileSync", (...args: Parameters<typeof exec>) => {
    const [file, gitArgs] = args;
    if (file === "git" && Array.isArray(gitArgs) &&
        gitArgs[1] === cloneDir && gitArgs[2] === "remote" && gitArgs[3] === "set-url") throw failure;
    return exec(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  assert.throws(() => originWithClone(cloneDir, { scope: t }), (error) => error === failure);
  assertRemoved(origins(), outer, inner, cloneDir);
});

test("W1-T20345 criterion 2: a failed clone copy leaves neither its parent directories nor its origin directory behind", (t) => {
  const root = ownedFixtureDir(t, "git-template-clone-copy-failure").dir;
  const outer = join(root, "outer");
  const inner = join(outer, "inner");
  const cloneDir = join(inner, "clone");
  const origins = recordOriginDirectories(t);
  const failure = new Error("clone copy failed");
  failCopy(t, (destination) => destination === cloneDir, failure);

  assert.throws(() => originWithClone(cloneDir, { scope: t }), (error) => error === failure);
  assertRemoved(origins(), outer, inner, cloneDir);
});

test("W1-T20345 criterion 3: a successful template-branch clone still matches its seed, remote and maintenance setting", (t) => {
  const root = ownedFixtureDir(t, "git-template-success").dir;
  const count = countGitCalls(t);
  const seed = { "docs/seed.txt": "successful template clone\n" };
  originWithClone(join(root, "first"), { scope: t, seed });
  const { origin, clone } = originWithClone(join(root, "nested", "clone"), { scope: t, seed });

  assert.equal(count("clone"), 1, "the second call copied the built clone");
  assert.equal(fs.readFileSync(join(clone.dir, "docs/seed.txt"), "utf8"), seed["docs/seed.txt"]);
  assert.equal(clone.git("remote", "get-url", "origin"), origin.dir);
  assert.equal(clone.git("rev-parse", "HEAD"), origin.git("rev-parse", "main"));
  assert.equal(clone.git("config", "--get", "maintenance.auto"), "false");
});

test("W1-T20345 criterion 4: a failed clone keeps a pre-existing parent directory and its sibling file", (t) => {
  const parent = ownedFixtureDir(t, "git-template-existing-parent").dir;
  const sibling = join(parent, "sibling.txt");
  fs.writeFileSync(sibling, "keep this file\n");
  const createdParent = join(parent, "nested");
  const cloneDir = join(createdParent, "clone");
  const origins = recordOriginDirectories(t);
  const failure = new Error("clone copy failed");
  failCopy(t, (destination) => destination === cloneDir, failure);

  assert.throws(() => originWithClone(cloneDir, { scope: t }), (error) => error === failure);
  assert.ok(fs.statSync(parent).isDirectory());
  assert.equal(fs.readFileSync(sibling, "utf8"), "keep this file\n");
  assertRemoved(origins(), createdParent, cloneDir);
});

test("W1-T20345 criterion 5: failed template cleanup regression", (t) => {
  const root = ownedFixtureDir(t, "git-template-origin-copy-failure").dir;
  const cloneParent = join(root, "nested");
  const origins = recordOriginDirectories(t);
  const failure = new Error("origin copy failed");
  failCopy(t, (destination) => destination === origins()[0], failure);

  assert.throws(() => originWithClone(join(cloneParent, "clone"), { scope: t }), (error) => error === failure);
  assertRemoved(origins(), cloneParent);
});
