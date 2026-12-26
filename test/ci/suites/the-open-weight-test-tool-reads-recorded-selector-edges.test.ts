/**
 * W1-T17031 — the open-weight unit_test tool's selection reads the worktree's scripts/selector-edges files, so it
 * runs the suites CI and preflight select. FALSIFIER: drop `selectorEdges` from the tool's selector input and the
 * first test's selection no longer holds test/beta.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AFFECTED_LISTING_TIMEOUT_MS } from "#src/lib/affected-suites.js";
import { selectOpenWeightUnitTestSuites } from "#src/lib/worker-provider.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

function selectorTree(): GitRepo {
  const repo = gitRepo({ kind: "ow-edges" });
  const put = (rel: string, text: string) => {
    mkdirSync(join(repo.dir, rel, ".."), { recursive: true });
    writeFileSync(join(repo.dir, rel), text);
  };
  put("scripts/diff-class.mjs", "// the selector marker\n");
  put("src/lib/alpha.ts", "export function alpha(): number {\n  return 1;\n}\n");
  put("test/alpha.test.ts", 'import { alpha } from "#src/lib/alpha.js";\nvoid alpha;\n');
  put("test/beta.test.ts", "export {};\n");
  put("test/setup/tmp-hygiene.ts", "export {};\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return repo;
}

const edit = (repo: GitRepo) =>
  writeFileSync(join(repo.dir, "src", "lib", "alpha.ts"), "export function alpha(): number {\n  return 2;\n}\n");

type SelectorSpawn = NonNullable<Parameters<typeof selectOpenWeightUnitTestSuites>[1]>;

function recordListings(repo: GitRepo) {
  const listings: Array<{ flag: string; options: Parameters<SelectorSpawn>[2]; homeExists: boolean }> = [];
  const spawn: SelectorSpawn = (file, args, options) => {
    if (file === "git") return { status: 0, stdout: repo.git(...args), stderr: "" };
    const flag = args.find(value => value === "--list-census-suites" || value === "--list-plan-reading-suites");
    assert.ok(flag, `unexpected selector child: ${args.join(" ")}`);
    const home = options?.env?.HOME;
    listings.push({ flag, options, homeExists: home !== undefined && existsSync(home) });
    return { status: 0, stdout: "", stderr: "" };
  };
  return { spawn, listings };
}

test("W1-T19124 criterion 1: the open-weight diff-class listing child receives only the allowlisted environment under a throwaway HOME", (t) => {
  const repo = selectorTree();
  t.after(() => repo.cleanup());
  writeFileSync(join(repo.dir, "README.md"), "A prose change also asks the plan listing.\n");
  const { spawn, listings } = recordListings(repo);
  const result = selectOpenWeightUnitTestSuites(repo.dir, spawn);
  assert.equal(result.fullRun, false, result.reasons.join("; "));
  assert.deepEqual(listings.map(listing => listing.flag), ["--list-census-suites", "--list-plan-reading-suites"]);
  const expectedKeys = ["HOME", "PATH", "TMPDIR", ...["LANG", "LC_ALL"].filter(key => process.env[key] !== undefined)].sort();
  for (const { options, homeExists } of listings) {
    const env = options?.env;
    assert.ok(env?.HOME);
    assert.deepEqual(Object.keys(env).sort(), expectedKeys);
    assert.notEqual(env.HOME, process.env.HOME);
    assert.equal(env.TMPDIR, join(env.HOME, "tmp"));
    assert.equal(homeExists, true);
    assert.equal(existsSync(env.HOME), false, "the listing's scratch home is removed after both children exit");
  }
});

test("W1-T19124 criterion 2: the open-weight diff-class listing child carries the affected-listing timeout", (t) => {
  const repo = selectorTree();
  t.after(() => repo.cleanup());
  edit(repo);
  const { spawn, listings } = recordListings(repo);
  const result = selectOpenWeightUnitTestSuites(repo.dir, spawn);
  assert.equal(result.fullRun, false, result.reasons.join("; "));
  assert.deepEqual(listings.map(listing => listing.options?.timeout), [AFFECTED_LISTING_TIMEOUT_MS]);
});

test("W1-T19124 criterion 4: a consumer tree selects by basename and spawns no diff-class listing child", (t) => {
  const repo = selectorTree();
  t.after(() => repo.cleanup());
  rmSync(join(repo.dir, "scripts", "diff-class.mjs"));
  edit(repo);
  const { spawn, listings } = recordListings(repo);
  const result = selectOpenWeightUnitTestSuites(repo.dir, spawn);
  assert.equal(result.fullRun, false, result.reasons.join("; "));
  assert.deepEqual(result.suites, ["test/alpha.test.ts"]);
  assert.deepEqual(listings, []);
});

function recordBetaEdge(repo: GitRepo) {
  mkdirSync(join(repo.dir, "scripts", "selector-edges"), { recursive: true });
  writeFileSync(join(repo.dir, "scripts", "selector-edges", "beta.json"),
    JSON.stringify({ suite: "test/beta.test.ts", edges: [{ path: "src/lib/alpha.ts", recordedBy: "W1-T17031" }] }));
  repo.git("add", "-A");
}

test("W1-T19124 criterion 3: a recorded edge from a changed path still selects its suite once the listing child is allowlisted", (t) => {
  const repo = selectorTree();
  t.after(() => repo.cleanup());
  edit(repo);
  recordBetaEdge(repo);
  const result = selectOpenWeightUnitTestSuites(repo.dir);
  assert.equal(result.fullRun, false, result.reasons.join("; "));
  assert.ok([...(result.narrow ?? []), ...result.suites].includes("test/beta.test.ts"));
});

test("W1-T17031 criterion 1: a recorded edge from a changed path selects its suite", () => {
  const repo = selectorTree();
  try {
    edit(repo);
    const before = selectOpenWeightUnitTestSuites(repo.dir);
    assert.equal(before.fullRun, false, before.reasons.join("; "));
    assert.ok(!(before.narrow ?? []).includes("test/beta.test.ts"), "no edge yet: beta is not selected");

    recordBetaEdge(repo);
    const after = selectOpenWeightUnitTestSuites(repo.dir);
    assert.equal(after.fullRun, false, after.reasons.join("; "));
    const selected = [...(after.narrow ?? []), ...after.suites];
    assert.ok(selected.includes("test/beta.test.ts"), `edge suite selected: ${selected.join(",")}`);
    assert.ok(selected.includes("test/alpha.test.ts"));
  } finally {
    repo.cleanup();
  }
});

test("W1-T17031 criterion 2: no edge files keeps the selection; an invalid edge file is a full run naming it", () => {
  const repo = selectorTree();
  try {
    edit(repo);
    const plain = selectOpenWeightUnitTestSuites(repo.dir);
    assert.equal(plain.fullRun, false);
    assert.deepEqual(plain.narrow, ["test/alpha.test.ts"]);

    mkdirSync(join(repo.dir, "scripts", "selector-edges"), { recursive: true });
    writeFileSync(join(repo.dir, "scripts", "selector-edges", "beta.json"), "{not json");
    const bad = selectOpenWeightUnitTestSuites(repo.dir);
    assert.equal(bad.fullRun, true);
    assert.match(bad.reasons.join("; "), /scripts\/selector-edges\/beta\.json is not valid JSON/);
  } finally {
    repo.cleanup();
  }
});
