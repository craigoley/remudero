/**
 * A GATE KEEPS ITS ANSWER WHEN ITS TEMPORARY FOLDER CANNOT BE DELETED.
 *
 * OBSERVED 2026-12-29: two finished builds ended on `EACCES, Permission denied: '/tmp/rmd-prepush-home-…'`. The removal
 * in the gate's `finally` threw, and its error took the place of the gate's own answer.
 *
 * FIXTURES ONLY: every repository, hook and temporary folder below is under this suite's own folder. The refused removal
 * is a mock, because mode bits do not bind root.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import * as gitPush from "#src/lib/git-push.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { defaultRunGate } from "#src/lib/preopen-gate.js";
import { worktreeAdd } from "#src/lib/worker.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** Every removal of a gate's folder fails as it did on the host. Names each folder it refused, and each warning. */
function refuseRemoval(t: TestContext): { refused: string[]; warnings: string[] } {
  const refused: string[] = [];
  const warnings: string[] = [];
  const real = fs.rmSync;
  const removal = t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (!/rmd-(prepush|preopen-gate)[a-z-]*home-[^/]+$/.test(String(path))) return real(path, options);
    refused.push(String(path));
    throw Object.assign(new Error(`EACCES, Permission denied: '${String(path)}'`), { code: "EACCES" });
  });
  t.mock.method(process, "emitWarning", (warning: unknown) => { warnings.push(String(warning)); });
  syncBuiltinESMExports();
  t.after(() => {
    removal.mock.restore();
    syncBuiltinESMExports();
  });
  return { refused, warnings };
}

/** A run worktree with one commit to push, whose harness hook is `body`. Its temporary folders land in the fixture. */
function lane(t: TestContext, body: string): { wt: string; branch: string; remote: ReturnType<typeof gitRepo> } {
  const root = ownedFixtureDir(t, "gate-home").dir;
  const hooks = join(root, "hooks");
  const temp = join(root, "tmp");
  fs.mkdirSync(hooks);
  fs.mkdirSync(temp);
  fs.writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const remote = gitRepo({ scope: t, bare: true, kind: "gate-home-remote" });
  const seed = gitRepo({ scope: t, kind: "gate-home-seed" });
  seed.addRemote("origin", remote.dir);
  seed.git("push", "-q", "origin", "main");
  const wt = join(root, "wt");
  const branch = "run-gate-home-1";
  worktreeAdd(seed.dir, wt, branch, "origin/main", { readRemoteHead: () => seed.git("rev-parse", "HEAD"), warn: () => {} });
  fs.writeFileSync(join(wt, "a.txt"), "a\n");
  const git = (...args: string[]) => seed.git("-C", wt, "-c", `user.email=${GIT_REPO_FIXTURE_IDENTITY.email}`,
    "-c", `user.name=${GIT_REPO_FIXTURE_IDENTITY.name}`, ...args);
  git("add", "a.txt");
  git("commit", "-q", "-m", "feat: a");
  const saved = { TMPDIR: process.env.TMPDIR, RMD_HARNESS_HOOKS_DIR: process.env.RMD_HARNESS_HOOKS_DIR };
  Object.assign(process.env, { TMPDIR: temp, RMD_HARNESS_HOOKS_DIR: hooks });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  return { wt, branch, remote };
}

test("a push whose checks passed goes out although their temporary folder cannot be deleted", async (t) => {
  const { wt, branch, remote } = lane(t, "exit 0");
  const seen = refuseRemoval(t);
  await withLiveWritesAllowed(() => gitPush.gitPushRunBranchAsync(wt, { stdio: "ignore" }));
  assert.match(remote.git("rev-parse", `refs/heads/${branch}`), /^[a-f0-9]{40}$/);
  assert.ok(seen.refused.length > 0, "control: the removal was refused");
  assert.match(seen.warnings.join("\n"), /temporary folder stays behind: .*rmd-prepush-home-.*EACCES/);
});

test("a push whose checks refused still says so when their temporary folder cannot be deleted", (t) => {
  const { wt } = lane(t, "echo the check that failed >&2; exit 7");
  const seen = refuseRemoval(t);
  assert.throws(() => withLiveWritesAllowed(() => gitPush.gitPushRunBranch(wt, { stdio: "ignore" })),
    (error: unknown) => error instanceof gitPush.PushFailedError && /\(exit 7\).*the check that failed/s.test(error.message));
  assert.ok(seen.refused.length > 0, "control: the removal was refused");
});

test("a check in the push sandbox keeps its result when the sandbox folder cannot be deleted", (t) => {
  const { wt } = lane(t, "exit 0");
  const seen = refuseRemoval(t);
  const run = gitPush.createPrePushSandboxRunner(wt, {
    probe: () => ({ mode: "bwrap", binary: "/fixture/bwrap" }),
    run: () => ({ pid: 1, output: [], stdout: "the answer", stderr: "", status: 0, signal: null }),
  });
  assert.equal(run("node", ["check.mjs"]).stdout, "the answer");
  assert.ok(seen.refused.length > 0, "control: the removal was refused");
});

test("the pre-open gate keeps its result when its temporary folder cannot be deleted", async (t) => {
  const { wt } = lane(t, "exit 0");
  const seen = refuseRemoval(t);
  const measured = await defaultRunGate(wt, undefined, undefined, {}, {
    contain: () => ({ mode: "unavailable", reason: "fixture: no sandbox" }), parentEnv: {},
  });
  assert.match(String(measured.error), /could not be contained: fixture: no sandbox/);
  const thrown = await defaultRunGate(wt, undefined, undefined, {}, {
    contain: () => { throw new Error("fixture: no launch"); }, parentEnv: {},
  });
  assert.match(String(thrown.error), /could not start: fixture: no launch/);
  assert.equal(new Set(seen.refused).size, 2, "control: both removals were refused");
});
