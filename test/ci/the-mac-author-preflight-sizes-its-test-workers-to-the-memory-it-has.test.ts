import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-expect-error This JavaScript CLI module has no declaration file; the test covers its runtime exports.
import { capacityVerdict, fittingSubset, hostBudget, main } from "#scripts/preflight-author.mjs";
// @ts-expect-error This JavaScript module has no declaration file; the test covers its runtime exports.
import { judgeMacAuthorMemory, macAuthorMemoryNeed, macAuthorTestSizing } from "#scripts/lib/mac-author-admission.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The 2026-12-11 receipt that refused W1-T13430's affected tests on the 16 GiB Mac mini: hostBudget read 7569227776 bytes
// (free+inactive+purgeable+speculative) and priced 512 MiB a worker; admission read free+inactive 6818594816 and priced
// the measured 1817411584 a worker, so 7 workers needed 12721881088 bytes and the whole stage was refused.
const BUDGET_HEADROOM = 7569227776;
const ADMISSION_HEADROOM = 6818594816;
const CORES = 10;
const LOAD1 = 1.8623046875;
const SUITES = ["test/s1.test.ts", "test/s2.test.ts", "test/s3.test.ts", "test/s4.test.ts", "test/s5.test.ts", "test/s6.test.ts"];
// Each suite is priced at 600 s: all six fit a seven-worker budget, only some fit a three-worker one.
const MANIFEST = { thresholdMs: 5000, files: Object.fromEntries(SUITES.map(suite => [suite, 600_000])) };

type Sample = { freePlusInactiveBytesApprox: number };
type Workload = { selection?: string; workers?: number };

function authorFixture(t: TestContext) {
  const repo = gitRepo({ kind: "w1-t16665-author", seedCommit: false });
  t.after(() => repo.cleanup());
  const root = repo.dir;
  for (const path of ["test/setup", "src", "scripts", "coverage"]) mkdirSync(join(root, path), { recursive: true });
  writeFileSync(join(root, ".nvmrc"), `${process.versions.node}\n`);
  writeFileSync(join(root, ".gitignore"), "node_modules\ncoverage\n");
  const tsxTool = realpathSync(join(REPO_ROOT, "node_modules/.bin/tsx"));
  symlinkSync(dirname(dirname(dirname(tsxTool))), join(root, "node_modules"));
  writeFileSync(join(root, "package-lock.json"), readFileSync(join(REPO_ROOT, "package-lock.json")));
  writeFileSync(join(root, "scripts/census-precheck.mjs"), "console.log('fixture census precheck passed');\n");
  writeFileSync(join(root, "scripts/lint-plan-offline.mjs"), "console.log('fixture plan lint passed');\n");
  writeFileSync(join(root, "scripts/test-tier-manifest.json"), JSON.stringify(MANIFEST));
  writeFileSync(join(root, "test/setup/tmp-hygiene.ts"), "export {};\n");
  writeFileSync(join(root, "src/run-task.ts"), "console.log('baseline');\n");
  for (const suite of SUITES) writeFileSync(join(root, suite), "import { test } from 'node:test'; test('leaf', () => {});\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "test: baseline");
  repo.addRemote("origin", root);
  repo.git("checkout", "-b", "run-unfiled-w1-t16665-fixture");
  writeFileSync(join(root, "src/run-task.ts"), "console.log('changed');\n");
  repo.git("add", ".");
  repo.git("commit", "-m", "fix: exercise author validation");
  return { root, receipt: () => JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8")) };
}

function slotEnvironment(t: TestContext): string {
  const dir = join(mkdtempSync(join(tmpdir(), "rmd-w1-t16665-")), "slots");
  mkdirSync(dir);
  const keys = ["RMD_TEST_SLOT_DIR", "RMD_TEST_SLOTS", "RMD_TEST_SLOT_PARENT"] as const;
  const saved = keys.map(key => [key, process.env[key]] as const);
  process.env.RMD_TEST_SLOT_DIR = dir;
  process.env.RMD_TEST_SLOTS = "1";
  delete process.env.RMD_TEST_SLOT_PARENT;
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });
  return dir;
}

/** One author run on the Mac receipt's inputs; `sizing` is the darwin sampler handed to main, or none. */
function runAuthor(t: TestContext, sizing?: (options: { selection: string }) => unknown) {
  const f = authorFixture(t);
  const dir = slotEnvironment(t);
  const admitted: Workload[] = [];
  const exitCode = main([], {
    root: f.root,
    select: () => ({ fullRun: false, suites: SUITES, narrow: SUITES, reasons: ["W1-T16665 fixture"] }),
    host: () => ({ cores: CORES, load1: LOAD1, headroomBytes: BUDGET_HEADROOM }),
    ...(sizing === undefined ? {} : { macTestSizing: sizing }),
    testSlot: {
      dir, queue: true, slots: 1, waitBoundMs: 0, pollMs: 5,
      // The host-wide slot is its own admission; an idle reading keeps it from binding, so the budget decides the width.
      load: () => ({ cores: CORES, load1: 0 }), memoryHeadroom: () => 32 * 1024 ** 3, log: () => {},
    },
    admitHost: (stage: string, workload: Workload) => {
      if (stage === "affected-tests") admitted.push(workload);
      return undefined;
    },
  });
  return { exitCode, admitted, receipt: f.receipt() };
}

const darwinSizing = (sample: () => Sample) => (options: { selection: string }) =>
  macAuthorTestSizing({ ...options, platform: "darwin", sample });

/** The admission's own judgement of a workload against one normal-pressure sample with swap to spare. */
function admits(workload: Workload, freePlusInactiveBytesApprox: number) {
  const need = macAuthorMemoryNeed({ stage: "affected-tests", ...workload });
  return judgeMacAuthorMemory(need, [{ pressure: "normal", freePlusInactiveBytesApprox, swapFreeBytes: 8 * 1024 ** 3 }]);
}

test("W1-T16665 criterion 1: a Mac with room for three measured workers asks for three and is admitted, not refused for seven", (t) => {
  const run = runAuthor(t, darwinSizing(() => ({ freePlusInactiveBytesApprox: ADMISSION_HEADROOM })));
  assert.equal(run.admitted.length, 1, "the affected-tests stage asked for admission once");
  const [workload] = run.admitted;
  assert.equal(run.receipt.capacity.inputs.cpuWorkers, 7, "the CPU bound alone would ask for seven workers");
  assert.equal(workload.workers, 3);
  assert.equal(run.receipt.executionWorkers, 3);
  assert.deepEqual(admits(workload, ADMISSION_HEADROOM).reasons, [], "admission grants the width it was asked for");
  assert.deepEqual(admits({ ...workload, workers: 7 }, ADMISSION_HEADROOM).reasons, ["memory:below-measured-peak"],
    "the width the CPU bound would ask for is the one admission refused");
  assert.equal(run.receipt.macTestSizing.headroomBytes, ADMISSION_HEADROOM);
  assert.equal(run.receipt.macTestSizing.perWorkerBytes, 1817411584);
  assert.ok(run.receipt.tiered.ran.length > 0, "suites ran");
});

test("W1-T16665 criterion 2: below one worker's peak it still refuses, and other hosts and selections are unchanged", async (t) => {
  await t.test("headroom below one measured peak asks for one worker, which admission still refuses", (t) => {
    const run = runAuthor(t, darwinSizing(() => ({ freePlusInactiveBytesApprox: 1024 ** 3 })));
    const [workload] = run.admitted;
    assert.equal(workload.workers, 1);
    assert.deepEqual(admits(workload, 1024 ** 3).reasons, ["memory:below-measured-peak"]);
  });
  await t.test("off darwin, and for a selection with no measured row, nothing is sized", () => {
    const sample = () => { throw new Error("must not sample"); };
    assert.equal(macAuthorTestSizing({ selection: "affected-narrow", platform: "linux", sample }), undefined);
    assert.equal(macAuthorTestSizing({ selection: "full-fallback", platform: "darwin", sample }), undefined);
  });
  await t.test("an unreadable or invalid sample says so and leaves the width as origin/main prices it", (t) => {
    const unsized = runAuthor(t);
    assert.equal(unsized.receipt.macTestSizing, undefined, "an injected host with no sampler sizes nothing");
    for (const sample of [() => { throw new Error("vm_stat unavailable"); }, () => ({ freePlusInactiveBytesApprox: -1 })]) {
      const run = runAuthor(t, darwinSizing(sample as () => Sample));
      assert.match(run.receipt.macTestSizing.unavailable, /vm_stat unavailable|invalid VM headroom/);
      assert.equal(run.receipt.executionWorkers, unsized.receipt.executionWorkers);
      assert.equal(run.admitted[0].workers, unsized.admitted[0].workers);
    }
    const linux = hostBudget({ cores: CORES, load1: LOAD1, headroomBytes: BUDGET_HEADROOM });
    assert.equal(unsized.receipt.executionWorkers, linux.workers);
  });
});

test("W1-T16665 criterion 3: the over-capacity subset is cut for the memory-bound width and the receipt names memory", (t) => {
  const run = runAuthor(t, darwinSizing(() => ({ freePlusInactiveBytesApprox: ADMISSION_HEADROOM })));
  const capacity = run.receipt.capacity;
  assert.equal(capacity.workers, 3);
  assert.equal(capacity.inputs.boundBy, "memory");
  assert.equal(capacity.inputs.perFileBytes, 1817411584);
  const sevenWide = { budgetMs: 7 * capacity.wallMs };
  assert.equal(capacityVerdict(SUITES, MANIFEST, sevenWide).fits, true, "at the CPU width every suite would fit");
  const expected = fittingSubset(SUITES, MANIFEST, { budgetMs: capacity.budgetMs }, { changed: [], narrow: SUITES }).ran;
  assert.ok(expected.length > 0 && expected.length < SUITES.length, "three workers fit some suites, not all");
  assert.deepEqual(run.receipt.tiered.planned, expected);
});
