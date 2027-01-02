/**
 * W1-T20788: the installed janitor runs for two accounts. For an account whose home holds no engine checkout it
 * uses the engine beside the installed copy, and a GitHub lookup that got no answer says why, once per reason.
 * Driven as copies of the real deploy/rmd-host-cleanup.sh and its two guards against fixture folders only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { ghShim, type GhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { age, fixture, git, SCRIPT, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

const GITHUB = "https://github.com/craigoley/remudero.git";
const SECRET = "ghp_secretvalue0123456789";

interface Rig { fx: Fixture; shim: GhShim; clone: string; origin: string; installed: string }

function rig(): Rig {
  const fx = fixture();
  const shim = ghShim();
  const origin = join(fx.root, "origin.git");
  git(fx.root, "init", "-q", "--bare", "-b", "main", origin);
  const clone = join(fx.home, "rmd-op");
  git(fx.root, "clone", "-q", origin, clone);
  writeFileSync(join(clone, "README"), "published\n");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "base");
  git(clone, "push", "-q", "origin", "HEAD:main");
  git(clone, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(clone, "remote", "set-url", "origin", GITHUB);
  git(clone, "config", `url.file://${origin}.insteadOf`, GITHUB);
  const installed = join(fx.root, "installed");
  mkdirSync(installed, { recursive: true });
  for (const f of ["rmd-host-cleanup.sh", "dependency-seed-guard.sh", "workspace-retirement-guard.sh"]) copyFileSync(join(REPO_ROOT, "deploy", f), join(installed, f));
  return { fx, shim, clone, origin, installed };
}

/** The engine beside the installed copy: a stand-in that records its arguments (the real one starts too slowly for the pass's 20 s bound). */
function engineBesideCopy(r: Rig, log = join(r.fx.root, "engine.log")): string {
  stubEngine(join(r.installed, "rmd-state2", "daemon-install"), log);
  return log;
}

/** A stand-in engine that records its arguments, then runs the command after `--`. */
function stubEngine(dir: string, log: string): void {
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "rmd"), `#!/bin/sh\necho "$*" >> '${log}'\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  chmodSync(join(dir, "bin", "rmd"), 0o755);
}

function tree(r: Rig, name: string): string {
  const wt = join(r.clone, ".worktrees", name);
  mkdirSync(join(r.clone, ".worktrees"), { recursive: true });
  git(r.clone, "worktree", "add", "-q", "-b", `hand/${name}`, wt, "main");
  writeFileSync(join(wt, "feature.txt"), `unpublished ${name}\n`);
  git(wt, "add", "feature.txt");
  git(wt, "commit", "-q", "-m", "unpublished commit");
  age(wt, 10 * 24);
  return wt;
}

function pass(r: Rig, extra: Record<string, string> = {}) {
  const script = join(r.installed, "rmd-host-cleanup.sh");
  void SCRIPT;
  return spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      ...process.env, ...r.fx.env,
      HOME: join(r.fx.root, "other-account"),
      RMD_CLEANUP_LIVE_CHECKOUTS: r.clone, RMD_CLEANUP_WORKTREE_ROOTS: "", RMD_CLEANUP_PRESERVE_ROOTS: "",
      RMD_CLEANUP_DUMP_ROOTS: "", RMD_CLEANUP_AGENT_SCRATCH: "", RMD_CLEANUP_TMP_ROOTS: "",
      RMD_CLEANUP_GH_TOKEN_FILE: join(r.fx.root, "no-token"), GH_TOKEN: SECRET,
      PATH: `${r.shim.dir}:${process.env.PATH}`, ...extra,
    },
  });
}

const drop = (r: Rig) => { rmSync(r.fx.root, { recursive: true, force: true }); rmSync(r.shim.dir, { recursive: true, force: true }); };
const count = (text: string, needle: string) => text.split("\n").filter(l => l.includes(needle)).length;

test("W1-T20788 criterion 1: a pass for another account uses the engine beside the installed copy", () => {
  const r = rig();
  try {
    const log = engineBesideCopy(r);
    const wt = tree(r, "wt-one");
    const head = git(wt, "rev-parse", "HEAD").trim();
    r.shim.addRoute({ when: `commits/${head}/pulls`, stderr: `gh: No commit found for SHA: ${head} (HTTP 422)`, exit: 1 });
    const out = pass(r);
    assert.equal(out.status, 0, out.stderr + out.stdout);
    assert.ok(r.shim.calls().some(c => c.includes(`commits/${head}/pulls`)), `gh was reached: ${r.shim.calls().join("|")}`);
    assert.doesNotMatch(out.stderr + out.stdout, /credential command unavailable/);
    assert.ok(readFileSync(log, "utf8").includes(`--state-dir=${join(r.installed, "rmd-state2", "state")}`), "the references beside the copy are named");
  } finally { drop(r); }
});

test("W1-T20788 criterion 2: a lookup without an answer is logged once per reason", () => {
  const r = rig();
  try {
    const log = join(r.fx.root, "engine.log");
    stubEngine(join(r.installed, "rmd-state2", "daemon-install"), log);
    tree(r, "wt-a");
    tree(r, "wt-b");
    r.shim.addRoute({ when: "/pulls", stderr: `gh: Server Error (HTTP 500) token ${SECRET}`, exit: 1 });
    const failed = pass(r);
    const all = failed.stderr + failed.stdout;
    assert.equal(count(all, "GitHub lookup failed (HTTP 500)"), 1, all);
    assert.ok(!all.includes(SECRET), "no credential value is logged");
    assert.ok(count(readFileSync(log, "utf8"), "gh with-credential") >= 2, "both trees were looked up");

    const bare = rig();
    try {
      stubEngine(join(bare.installed, "rmd-state2", "daemon-install"), join(bare.fx.root, "engine.log"));
      tree(bare, "wt-c");
      tree(bare, "wt-d");
      bare.shim.addRoute({ when: "/pulls", stderr: "boom", exit: 1 });
      const none = pass(bare);
      assert.equal(count(none.stderr + none.stdout, "GitHub lookup failed (no status)"), 1, none.stderr);

      const clock = join(bare.fx.root, "clock");
      mkdirSync(clock);
      writeFileSync(join(clock, "timeout"), "#!/bin/sh\nexit 124\n", { mode: 0o755 });
      const slow = pass(bare, { PATH: `${clock}:${bare.shim.dir}:${process.env.PATH}` });
      assert.equal(count(slow.stderr + slow.stdout, "GitHub lookup timed out"), 1, slow.stderr);
    } finally { drop(bare); }
  } finally { drop(r); }
});

test("W1-T20788 criterion 3: a named, containing or own engine is used first", () => {
  const shaped = (setup: (r: Rig, log: string) => Record<string, string>) => {
    const r = rig();
    try {
      engineBesideCopy(r);
      const log = join(r.fx.root, "engine.log");
      const extra = setup(r, log);
      const wt = tree(r, "wt-first");
      const head = git(wt, "rev-parse", "HEAD").trim();
      r.shim.addRoute({ when: `commits/${head}/pulls`, stderr: `gh: No commit found for SHA: ${head} (HTTP 422)`, exit: 1 });
      const out = pass(r, extra);
      assert.equal(out.status, 0, out.stderr + out.stdout);
      return existsSync(log) ? readFileSync(log, "utf8") : "";
    } finally { drop(r); }
  };
  const named = shaped((r, log) => {
    const state = join(r.fx.root, "named-state");
    stubEngine(join(state, "daemon-install"), log);
    return { RMD_STATE_DIR: state };
  });
  assert.match(named, /gh with-credential/);
  assert.doesNotMatch(named, /--state-dir=/);
  const own = shaped((r, log) => { stubEngine(join(r.fx.home, "rmd-state2", "daemon-install"), log); return {}; });
  assert.match(own, /gh with-credential/);
  assert.doesNotMatch(own, /--state-dir=/);
  const containing = shaped((r, log) => {
    // The installed copy sits in <checkout>/deploy, so <checkout>/bin/rmd holds the engine.
    const checkout = join(r.fx.root, "checkout");
    mkdirSync(join(checkout, "deploy"), { recursive: true });
    for (const f of ["rmd-host-cleanup.sh", "dependency-seed-guard.sh", "workspace-retirement-guard.sh"]) copyFileSync(join(r.installed, f), join(checkout, "deploy", f));
    stubEngine(checkout, log);
    r.installed = join(checkout, "deploy");
    return {};
  });
  assert.match(containing, /gh with-credential/);
  assert.doesNotMatch(containing, /--state-dir=/);
});

test("W1-T20788 criterion 4: a lookup without an answer keeps the tree", () => {
  const r = rig();
  try {
    engineBesideCopy(r);
    const wt = tree(r, "wt-kept");
    assert.ok(existsSync(join(r.installed, "rmd-state2", "daemon-install", "bin", "rmd")));
    r.shim.addRoute({ when: "/pulls", stderr: "gh: Server Error (HTTP 500)", exit: 1 });
    const out = pass(r);
    assert.equal(out.status, 0, out.stderr + out.stdout);
    assert.equal(existsSync(wt), true, "the tree stays");
    assert.match(out.stdout, /KEEP .*wt-kept/);
  } finally { drop(r); }
});
