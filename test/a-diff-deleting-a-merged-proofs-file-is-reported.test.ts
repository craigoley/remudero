import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error The executable precheck has no declaration file.
import * as precheck from "#scripts/proof-resolve-precheck.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OLD = "test/old-census.test.ts";
const ADDED = "test/new-census.test.ts";
const PATTERN = "^test(\"census [0-9]";
const CLAIM = "the census population is named";
const AMENDMENT = "a builder may not edit a merged criterion (Standing rule 15): name this in your PR body so the operator files the amendment";

function task(status: "merged" | "queued", path = OLD, id = "W1-T2644") {
  return { id, title: CLAIM, repo: "remudero", type: "implement", verify: "auto", status, files: [path],
    acceptance: [{ claim: CLAIM, proof: `grep: ${PATTERN} in ${path}` }] };
}

const { mergedProofOrphans } = precheck as {
  mergedProofOrphans(input: {
    plan: { tasks: ReturnType<typeof task>[] };
    removedPaths: ReadonlyMap<string, string>;
    addedFiles: ReadonlyMap<string, string>;
  }): { taskId: string; removedPath: string; candidates: string[] }[];
};

function fixture(t: TestContext, record: ReturnType<typeof task>) {
  const repo = gitRepo({ scope: t, kind: "merged-proof-orphans" });
  function put(path: string, source: string) {
    const file = join(repo.dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  function commit() {
    repo.git("add", "-A");
    repo.git("commit", "-qm", "test: record proof evidence");
  }
  put("plan/tasks.yaml", JSON.stringify([record]));
  put(record.files[0], 'test("census 1 old", () => {});\n'.repeat(8));
  commit();
  repo.git("checkout", "-qb", "topic");
  function run(args: string[] = [], base = "main") {
    return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
      join(REPO_ROOT, "scripts/proof-resolve-precheck.mjs"), "--base", base, ...args], {
      cwd: repo.dir, encoding: "utf8", timeout: 60_000,
    });
  }
  return { repo, put, commit, run, remove: (path: string) => rmSync(join(repo.dir, path)) };
}

test("W1-T8001: a deleted file a merged proof names is reported", t => {
  const f = fixture(t, task("merged"));
  f.remove(OLD);
  f.put(ADDED, 'test("census 2 moved", () => {});\n');
  f.commit();
  f.repo.git("checkout", "-q", "main");
  f.put("plan/tasks.yaml", JSON.stringify([task("merged"), task("merged", OLD, "W1-T2643")]));
  f.commit();
  f.repo.git("checkout", "-q", "topic");
  const run = f.run();
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stderr.includes(`W1-T2644: ${CLAIM}`), run.stderr);
  assert.ok(run.stderr.includes(`W1-T2643: ${CLAIM}`), run.stderr);
  assert.ok(run.stderr.includes(OLD), run.stderr);

  const renamed = fixture(t, task("merged", "old-census"));
  renamed.repo.git("mv", "old-census", "new-census");
  renamed.commit();
  const sha = renamed.repo.git("rev-parse", "HEAD");
  renamed.repo.git("checkout", "-q", "main");
  renamed.put("new-census", "worktree-only content\n");
  const pushed = renamed.run(["--head-sha", sha]);
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.ok(pushed.stderr.includes("old-census"), pushed.stderr);
  assert.ok(pushed.stderr.includes("candidate: new-census"), pushed.stderr);
});

test("W1-T8001: the added file carrying the pattern is named as the re-point candidate", () => {
  const unitPath = "test/old-roster.test.ts";
  const unitTarget = "test/new-roster.test.ts";
  const record = task("merged");
  record.acceptance.push({ claim: "all roster tests run", proof: `unit test: ${unitPath}` });
  const rows = mergedProofOrphans({
    plan: { tasks: [record] },
    removedPaths: new Map([[OLD, ""], [unitPath, 'test("roster [1]", () => {});']]),
    addedFiles: new Map([
      [ADDED, 'test("census 2 moved", () => {});\n'],
      [unitTarget, 'test("roster [1] survives", () => {});\n'],
      ["test/decoy.test.ts", '// test("roster [1]", () => {});\n test("census 2", () => {});\n'],
    ]),
  });
  assert.deepEqual(rows.map(row => [row.removedPath, row.candidates]), [[OLD, [ADDED]], [unitPath, [unitTarget]]]);
});

test("W1-T8001: the orphan report runs on every push and never blocks", t => {
  for (const [path, target, skip] of [
    [OLD, ADDED, "no task resolved"],
    ["plan/old.md", "plan/replacement.md", "plan-only filing"],
  ]) {
    const f = fixture(t, task("merged", path));
    f.remove(path);
    f.put(target, 'test("census 2 moved", () => {});\n');
    f.commit();
    const run = f.run();
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes(skip), run.stdout);
    assert.ok(run.stderr.includes(`candidate: ${target}`), run.stderr);
    assert.ok(run.stderr.trimEnd().endsWith(AMENDMENT), run.stderr);
  }
});

test("W1-T8001: only merged tasks are reported", () => {
  const rows = mergedProofOrphans({
    plan: { tasks: [task("queued", OLD, "W1-T900099"), task("merged")] },
    removedPaths: new Map([[OLD, ""]]),
    addedFiles: new Map(),
  });
  assert.deepEqual(rows.map(row => row.taskId), ["W1-T2644"]);
});

test("an unreadable orphan diff or base plan exits 2", t => {
  const f = fixture(t, task("merged"));
  f.remove(OLD);
  f.commit();
  const badDiff = f.run([], "missing-base");
  assert.equal(badDiff.status, 2, badDiff.stderr);

  f.repo.git("checkout", "-q", "main");
  f.remove("plan/tasks.yaml");
  f.commit();
  f.repo.git("checkout", "-qb", "missing-plan");
  f.remove(OLD);
  f.commit();
  const badPlan = f.run();
  assert.equal(badPlan.status, 2, badPlan.stderr);
  assert.match(badPlan.stderr, /cannot read plan file/);
});
