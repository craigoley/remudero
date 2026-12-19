/**
 * W1-T17031 — the open-weight unit_test tool's selection reads the worktree's scripts/selector-edges files, so it
 * runs the suites CI and preflight select. FALSIFIER: drop `selectorEdges` from the tool's selector input and the
 * first test's selection no longer holds test/beta.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  put("test/alpha.test.ts", 'import { alpha } from "../src/lib/alpha.js";\nvoid alpha;\n');
  put("test/beta.test.ts", "export {};\n");
  put("test/setup/tmp-hygiene.ts", "export {};\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return repo;
}

const edit = (repo: GitRepo) =>
  writeFileSync(join(repo.dir, "src", "lib", "alpha.ts"), "export function alpha(): number {\n  return 2;\n}\n");

test("W1-T17031 criterion 1: a recorded edge from a changed path selects its suite", () => {
  const repo = selectorTree();
  try {
    edit(repo);
    const before = selectOpenWeightUnitTestSuites(repo.dir);
    assert.equal(before.fullRun, false, before.reasons.join("; "));
    assert.ok(!(before.narrow ?? []).includes("test/beta.test.ts"), "no edge yet: beta is not selected");

    mkdirSync(join(repo.dir, "scripts", "selector-edges"), { recursive: true });
    writeFileSync(join(repo.dir, "scripts", "selector-edges", "beta.json"),
      JSON.stringify({ suite: "test/beta.test.ts", edges: [{ path: "src/lib/alpha.ts", recordedBy: "W1-T17031" }] }));
    repo.git("add", "-A");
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
