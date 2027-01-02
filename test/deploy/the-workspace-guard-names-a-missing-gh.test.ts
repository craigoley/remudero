import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const guard = join(REPO_ROOT, "deploy/workspace-retirement-guard.sh");
const commit = "a".repeat(40);
const fallbacks = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"];
const quiet = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

function tools(...names: string[]) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t20801-`));
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of names) {
    const found = ["/usr/bin", "/bin"].map((d) => join(d, name)).find((p) => existsSync(p));
    assert.ok(found, `${name} is needed on the host`);
    symlinkSync(found, join(bin, name));
  }
  return { root, bin };
}

function repo(root: string, origin: string) {
  const dir = join(root, "repo");
  for (const args of [["init", "-q", dir], ["-C", dir, "remote", "add", "origin", origin]]) {
    const r = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, ...quiet } });
    assert.equal(r.status, 0, r.stderr);
  }
  return dir;
}

// The guard falls back to a gh at a fixed host path, and a host may have one, so
// the missing-gh tests source a copy whose fallback paths name nothing.
function guardWithoutFallbacks(root: string) {
  let text = readFileSync(guard, "utf8");
  for (const p of fallbacks) {
    assert.ok(text.includes(p), `the guard no longer names ${p}`);
    text = text.split(p).join(join(root, "no-such-gh"));
  }
  const copy = join(root, "guard.sh");
  writeFileSync(copy, text);
  return copy;
}

// Sources the guard with a PATH holding only git and date, then runs `body`.
function run(t: TestContext, origin: string, body: (dir: string) => string, noGh = false) {
  const { root, bin } = tools("git", "date");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = repo(root, origin);
  const bash = ["/usr/bin/bash", "/bin/bash"].find((p) => existsSync(p)) ?? "bash";
  const r = spawnSync(bash, ["-c", `source "${noGh ? guardWithoutFallbacks(root) : guard}"; ${body(dir)}`], {
    encoding: "utf8", timeout: 30_000,
    env: { PATH: bin, HOME: root, ...quiet },
  });
  assert.equal(r.error, undefined, String(r.error));
  return r;
}

const github = "https://github.com/craigoley/remudero.git";

test("W1-T20801 criterion 1: a missing gh is named on stderr and prints nothing to stdout", (t) => {
  const r = run(t, github, (d) => `rmd_gh_commit_pulls "${d}" ${commit} length`, true);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "rmd: gh not found; GitHub cannot say which pull requests hold this commit\n");
});

test("W1-T20801 criterion 2: with gh absent both publication answers are nonzero", (t) => {
  const r = run(t, github, (d) =>
    `rmd_commit_pulls_finished "${d}" ${commit}; echo "finished=$?"; rmd_commit_on_github "${d}" ${commit}; echo "on-github=$?"`, true);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^finished=[1-9][0-9]*$/m);
  assert.match(r.stdout, /^on-github=[1-9][0-9]*$/m);
});

test("W1-T20801 criterion 3: a non-GitHub origin returns 1 with empty stdout", (t) => {
  const r = run(t, "https://example.com/craigoley/remudero.git", (d) => `rmd_gh_commit_pulls "${d}" ${commit} length`);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "");
});
