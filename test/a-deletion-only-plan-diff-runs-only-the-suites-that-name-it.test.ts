import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const script = join(REPO_ROOT, "scripts", "diff-class.mjs");
const deleted = [
  "plan/tasks.d/W1-T9999991-moved.yaml",
  "plan/tasks.d/W1-T9999992-moved.yaml",
];
const present = "plan/tasks.d/W1-T9999993-present.yaml";
const narrowed = [
  "test/census.test.ts",
  "test/id-reader.test.ts",
  "test/integrity.test.ts",
  "test/overlap.test.ts",
  "test/path-reader.test.ts",
];
const broad = [...narrowed, "test/whole-plan.test.ts"];

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-deletion-only-plan-diff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "test"));
  const suites = {
    "census": 'readdirSync(join(REPO_ROOT, "plan", "tasks.d"));',
    "id-reader": 'const id = "W1-T9999991";',
    "integrity": 'import { lintPlan } from "#src/lib/task-linter.js"; lintPlan(loadPlan("plan/tasks.yaml"));',
    "overlap": `readFileSync("${deleted[1]}");`,
    "path-reader": `const shard = "${deleted[1]}";`,
    "whole-plan": 'loadPlan("plan/tasks.yaml");',
  };
  for (const [name, content] of Object.entries(suites)) {
    writeFileSync(join(root, "test", `${name}.test.ts`), content);
  }
  return root;
}

function cli(args: string[], files: string[] = []) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO_ROOT,
    input: files.join("\n"),
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function planReaders(root: string, files: string[]) {
  const result = cli(["--list-plan-reading-suites", "--plan-reading-root", root, "--changed-files", "-"], files);
  assert.equal(result.status, 0, result.stderr);
  return { suites: result.stdout.trim().split("\n"), stderr: result.stderr };
}

test("W1-T14406 criterion 1: deleting only shards selects the sorted union of shard, integrity and census suites", (t) => {
  const root = fixture(t);
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  const result = planReaders(root, deleted);
  assert.deepEqual(result.suites, narrowed);
  assert.match(result.stderr, /deletion-only/);
});

test("W1-T14406 criterion 2: ineligible lists retain broad selection and classification still fails closed", (t) => {
  const root = fixture(t);
  assert.deepEqual(planReaders(root, deleted).suites, broad);
  mkdirSync(join(root, "plan"));
  writeFileSync(join(root, "plan", "tasks.d"), "not a directory");
  assert.deepEqual(planReaders(root, deleted).suites, broad);
  rmSync(join(root, "plan", "tasks.d"));
  mkdirSync(join(root, "plan", "tasks.d"));
  for (const files of [
    [...deleted, "docs/moved.yaml"],
    [...deleted, "plan/policy.yaml"],
    [...deleted, "plan/tasks.d/README.md"],
    [...deleted, "plan/tasks.d/archive/moved.yaml"],
  ]) {
    assert.deepEqual(planReaders(root, files).suites, broad, files.join(", "));
  }
  assert.deepEqual(planReaders(root, []).suites, broad.filter((path) => path !== "test/id-reader.test.ts"));

  const classified = cli(["--changed-files", "-"], deleted);
  assert.equal(classified.status, 0, classified.stderr);
  assert.equal(classified.stdout.trim(), "PLAN_ONLY");

  const missingList = join(root, "missing-changed-files.txt");
  const fallback = cli(["--changed-files", missingList]);
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(fallback.stdout.trim(), "SOURCE");

  const unreadable = cli(["--list-plan-reading-suites", "--changed-files", missingList]);
  assert.equal(unreadable.status, 1);
  assert.equal(unreadable.stdout, "");
  assert.match(unreadable.stderr, /fail closed and run the full suite/);
});

test("W1-T14406 criterion 3: the narrowed set includes suites naming a deleted shard by id or path", (t) => {
  const root = fixture(t);
  mkdirSync(join(root, "plan"));
  const { suites } = planReaders(root, deleted);
  assert.ok(suites.includes("test/id-reader.test.ts"));
  assert.ok(suites.includes("test/path-reader.test.ts"));
  assert.ok(!suites.includes("test/whole-plan.test.ts"));
});

test("W1-T14406 criterion 4: a present shard keeps the original suite list", (t) => {
  const root = fixture(t);
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, present), "id: W1-T9999993\n");
  assert.deepEqual(planReaders(root, [present]).suites, [
    "test/census.test.ts", "test/integrity.test.ts", "test/whole-plan.test.ts",
  ]);
  assert.deepEqual(planReaders(root, [...deleted, present]).suites, broad);
  rmSync(join(root, present));
  symlinkSync("missing.yaml", join(root, present));
  assert.deepEqual(planReaders(root, [...deleted, present]).suites, broad);
});
