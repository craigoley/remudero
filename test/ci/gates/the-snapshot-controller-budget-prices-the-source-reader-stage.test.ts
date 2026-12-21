import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkFixCensusSnapshotAsync } from "#test/helpers/run-task-test.js";
import { CENSUS_READS_MARKER, SOURCE_TEXT_SUBJECT_MARKER } from "#src/lib/source-text-readers.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { finishJudgedRun } from "#test/helpers/judged-pool-run.js";
// @ts-ignore executable census module
import { CENSUS_SNAPSHOT_ENV, listAdmittedCensusMembers, snapshotControllerBudget } from "#scripts/census-precheck.mjs";

// @census-reads: none — admission reads the private round fixture.
type Budget = { version: number; childTimeBoundMs: number; stages: Record<string, number>; timeoutMs: number };

function round(t: TestContext, readers: number) {
  const root = mkdtempSync(join(tmpdir(), "rmd-snapshot-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src/lib"), { recursive: true });
  mkdirSync(join(root, "test"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  symlinkSync(join(REPO_ROOT, "src/lib/source-text-readers.ts"), join(root, "src/lib/source-text-readers.ts"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "src/lib/ci-parity.ts"), `
    export const CENSUS_ADMITTED_MEMBERS = [{ testFile: "test/ordinary.test.ts", script: "", walks: ["src/"] }];
    export const FAST_GATE_CENSUS_REFERENCE_FLOOR_MS = 1000;
    export const FAST_GATE_CENSUS_RUNAWAY_MULTIPLE = 3;
    export const FAST_GATE_CENSUS_REMEASURE_MARGIN = 2;
  `);
  const headPaths = ["src/lib/ci-parity.ts", "src/lib/source-text-readers.ts", "test/ordinary.test.ts"];
  writeFileSync(join(root, "test/ordinary.test.ts"), 'import { test } from "node:test"; test("ordinary", () => {});');
  for (let i = 0; i < readers; i++) {
    const file = `test/reader-${i}.test.ts`;
    headPaths.push(file);
    writeFileSync(join(root, file), `
      // ${SOURCE_TEXT_SUBJECT_MARKER}
      // ${CENSUS_READS_MARKER} src/
    `);
  }
  const path = join(root, "snapshot.json");
  writeFileSync(path, JSON.stringify({ version: 1, root, mergeBase: "base", headPaths,
    basePaths: [], baseBlobs: {}, mainBlobs: {} }));
  const prior = process.env[CENSUS_SNAPSHOT_ENV];
  process.env[CENSUS_SNAPSHOT_ENV] = path;
  t.after(() => {
    if (prior === undefined) delete process.env[CENSUS_SNAPSHOT_ENV];
    else process.env[CENSUS_SNAPSHOT_ENV] = prior;
  });
  return { root, path, headPaths };
}

test("the snapshot controller budget prices two children per admitted source reader", (t) => {
  const { root, path, headPaths } = round(t, 2);
  const members = listAdmittedCensusMembers(root, undefined, { snapshotPaths: headPaths });
  assert.equal(members.length, 3, "the real admission child sees the ordinary member and both discovered readers");
  assert.equal(members.filter((m: { readerRuntimePolicy?: unknown }) => m.readerRuntimePolicy !== undefined).length, 2);
  const before = snapshotControllerBudget() as Budget;
  const budget = snapshotControllerBudget({ root }) as Budget;
  assert.equal(budget.stages.readers, 4);
  assert.deepEqual(budget.stages, { ...before.stages, readers: 4 });
  assert.equal(budget.timeoutMs, before.timeoutMs + 4 * before.childTimeBoundMs);
  writeFileSync(path, JSON.stringify({ version: 1, root: join(root, "another-round"), mergeBase: "base", headPaths,
    basePaths: [], baseBlobs: {}, mainBlobs: {} }));
  assert.throws(() => snapshotControllerBudget({ root }), /census snapshot belongs to another worktree/);
});

test("the controller deadline is the sum of its stage counts times the child bound", async (t) => {
  const { root, path } = round(t, 2);
  const budget = snapshotControllerBudget({ root }) as Budget;
  let controllerTimeout: number | undefined;
  let inspected: Budget | undefined;
  const checked = await checkFixCensusSnapshotAsync(root, path, () => {}, async (file, args, options) => {
    if (args.includes("--snapshot-budget")) {
      assert.equal(args[args.indexOf("--root") + 1], root, "the production caller supplies this round's root");
      const result = spawnSync(file, args, options);
      assert.equal(result.status, 0, result.stderr);
      inspected = JSON.parse(result.stdout) as Budget;
      return result;
    }
    if (args[0]?.endsWith("census-precheck.mjs")) controllerTimeout = options.timeout;
    return { ...finishJudgedRun(args, options), signal: null, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "" };
  });
  assert.deepEqual(inspected, budget, "the real CLI inspector discovers the same readers as the budget API");
  assert.equal(budget.stages.readers, 4);
  assert.equal(controllerTimeout, Object.values(budget.stages).reduce((sum, count) => sum + count, 0) * budget.childTimeBoundMs);
  assert.equal(checked?.refusal, undefined);
  assert.equal(checked?.unmeasured, undefined);
  for (const stages of [{ ...budget.stages, readers: 3 }, { ...budget.stages, reach: 4 },
    { ...budget.stages, structuralGitFree: 1 }, { ...budget.stages, unknown: 2 }]) {
    let calls = 0;
    const refused = await checkFixCensusSnapshotAsync(root, path, () => {}, async () => {
      calls++;
      return { status: 0, signal: null, stdout: JSON.stringify({ ...budget, stages,
        timeoutMs: Object.values(stages).reduce((sum, count) => sum + count, 0) * budget.childTimeBoundMs }), stderr: "" };
    });
    assert.match(refused?.refusal?.text ?? "", /unsupported controller stage inventory/);
    assert.equal(calls, 1);
  }
});

test("a round with no source reader keeps the snapshot stage inventory unchanged", async (t) => {
  const { root, path } = round(t, 0);
  const budget = snapshotControllerBudget({ root }) as Budget;
  assert.deepEqual(budget, { version: 1, childTimeBoundMs: 120_000,
    stages: { setup: 1, admission: 1, reach: 2, joinedGitFree: 2, structuralGitFree: 4 }, timeoutMs: 1_200_000 });
  assert.deepEqual(budget, snapshotControllerBudget());
  let controllerTimeout: number | undefined;
  const checked = await checkFixCensusSnapshotAsync(root, path, () => {}, async (file, args, options) => {
    if (args.includes("--snapshot-budget")) return spawnSync(file, args, options);
    if (args[0]?.endsWith("census-precheck.mjs")) controllerTimeout = options.timeout;
    return { ...finishJudgedRun(args, options), signal: null, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "" };
  });
  assert.equal(controllerTimeout, budget.timeoutMs);
  assert.equal(checked?.refusal, undefined);
  assert.equal(checked?.unmeasured, undefined);
  unlinkSync(join(root, "src/lib/source-text-readers.ts"));
  delete process.env[CENSUS_SNAPSHOT_ENV];
  assert.deepEqual(snapshotControllerBudget({ root }), budget, "an admission table without readers needs no snapshot");
});
