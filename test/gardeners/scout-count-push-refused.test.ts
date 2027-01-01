import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CoveragePrecheckPorts } from "#src/cli/commands/run-task-verb.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { rowMatchesCause, scoutCauseKey } from "#src/lib/scout-gardener.js";
import { GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import {
  buildRun, cleanIsolationExec, FIXTURE_OWNER, holdingContainmentExec, OFFLINE_GITHUB, readLedger, runTask, TASK_ID, workerResult,
} from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { usePassThroughProofSandbox } from "#test/helpers/pass-through-proof-sandbox.js";

usePassThroughProofSandbox();

const suite = "test/feature.test.ts";
const line = "src/feature.ts:1";
const tapFailure = [
  "not ok 1 - feature returns its value", "  ---", "  duration_ms: 1.2",
  `  location: '/wt/${suite}:3:1'`, "  failureType: 'testCodeFailure'", "  ...",
].join("\n");
const hookRefusal = "ci-control-plane-precheck: REFUSED -- capability snapshot check failed (no exit status, signal SIGTERM, spawnSync bwrap ETIMEDOUT)";

const uncoveredOutput = `diff-coverage: BLOCKED -- this diff adds source line(s) with zero covering tests; cover each line:\n  - ${line}`;
const failedOutput = `${tapFailure}\ndiff-coverage-local: the instrumented suite exited 1 -- lcov was still checked above; this is a real test failure, not necessarily a coverage gap.`;

type Advisory = "uncovered-narrow" | "tests-failed";
type Outcome = Advisory | "uncovered" | "unavailable" | "covered";

/** The supplied ledger window holds 31 rows: 16 `uncovered-narrow` advisories, 14 `tests-failed` ones and one hook refusal. */
const recurring: readonly Advisory[] = ["uncovered-narrow", "tests-failed"];

/** Ports whose precheck ends in `outcome`. `unavailable` is a suite that main already fails. */
function precheckPorts(outcome: Outcome): CoveragePrecheckPorts {
  const gap = outcome === "uncovered-narrow" || outcome === "uncovered";
  return {
    changedFiles: () => ["src/feature.ts"],
    narrow: async () => [suite],
    select: () => ({
      suites: outcome === "uncovered" ? [suite] : Array.from({ length: 2000 }, (_, i) => `test/reach-${i}.test.ts`),
      fullRun: false, reasons: [], recentOnly: { floor: [] },
    }),
    manifest: () => ({ thresholdMs: 5000, files: {} }),
    run: () => outcome === "covered"
      ? { status: 0, timedOut: false, output: "diff-coverage: OK" }
      : { status: 1, timedOut: false, output: gap ? uncoveredOutput : failedOutput },
    rerun: async (_wt, _suites, at) => {
      const fails = at === "head" || outcome === "unavailable";
      return { boundMs: 5000, r: { status: fails ? 1 : 0, output: fails ? tapFailure : "ok 1 - feature returns its value", timedOut: false } };
    },
  };
}

async function drive(t: TestContext, outcome: Outcome, refusePush = false) {
  const fx = buildRun("grep: fixture-change in README.md", { installRoot: REPO_ROOT });
  t.after(fx.cleanup);
  const hooks = join(fx.root, "hooks");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-push"), refusePush
    ? `#!/bin/sh\necho '${hookRefusal}' >&2\nexit 1\n`
    : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const oldHooks = process.env.RMD_HARNESS_HOOKS_DIR;
  process.env.RMD_HARNESS_HOOKS_DIR = hooks;
  t.after(() => {
    if (oldHooks === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR;
    else process.env.RMD_HARNESS_HOOKS_DIR = oldHooks;
  });
  let built = false;
  const repairPrompts: string[] = [];
  const result = await withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true, owner: FIXTURE_OWNER, planPath: fx.planPath, config: { ...fx.config, fixStrikeCap: 1 },
    github: OFFLINE_GITHUB, containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec,
    otherOpenPrReader: async () => [],
    prOpenProofRunner: async () => ({ status: 0, stdout: "verdict:    pass" }),
    prCreateExec: () => "",
    coveragePrecheckPorts: precheckPorts(outcome),
    spawn: async (args) => {
      const prompt = String(args.prompt);
      if (prompt.startsWith("You are a FIX worker")) {
        repairPrompts.push(prompt);
        return workerResult({ text: "REPORT\nRepair attempt finished.\n" });
      }
      if (built) return workerResult({ text: "REPORT\nBuild committed.\n" });
      writeFileSync(join(args.cwd!, "README.md"), "seed\nfixture-change\n");
      execFileSync("git", [
        "-C", args.cwd!,
        "-c", `user.name=${GIT_REPO_FIXTURE_IDENTITY.name}`,
        "-c", `user.email=${GIT_REPO_FIXTURE_IDENTITY.email}`,
        "-c", "commit.gpgsign=false",
        "commit", "-qam", "fix: change the fixture", "-m", `Remudero-Task: ${TASK_ID}`,
      ]);
      built = true;
      return workerResult({ text: "REPORT\nBuild committed.\n" });
    },
  }));
  const branches = execFileSync("git", ["--git-dir", fx.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads/run-*"], { encoding: "utf8" }).trim();
  return { result, branches, repairPrompts, rows: readLedger(fx.root) };
}

test("W1-T20624: census_push.refused no longer recurs", async (t) => {
  for (const outcome of recurring) {
    await t.test(outcome, async (scope) => {
      const { branches, repairPrompts, rows } = await drive(scope, outcome);
      assert.match(branches, new RegExp(`^run-${TASK_ID}-`));
      assert.equal(repairPrompts.length, 1);
      assert.ok(repairPrompts[0]?.includes(outcome === "uncovered-narrow" ? line : suite));
      assert.deepEqual(rows.filter((row) => row.step === "push.coverage_precheck").map((row) => row.outcome), [outcome]);
      assert.deepEqual(rows.filter((row) => row.step === "census_push.refused"), []);
    });
  }
});

test("W1-T20624: the symptom is still recorded when its failure occurs", async (t) => {
  for (const outcome of recurring) {
    await t.test(`the hook refuses the push after a ${outcome} advisory`, async (scope) => {
      const { result, branches, repairPrompts, rows } = await drive(scope, outcome, true);
      assert.equal(branches, "");
      assert.equal(result.verdict, "failed");
      assert.equal(repairPrompts.length, 2);
      assert.ok(repairPrompts[1]?.includes(hookRefusal));
      const refusals = rows.filter((row) => row.step === "census_push.refused");
      assert.deepEqual(refusals.map(({ censuses, refusal, reason }) => ({ censuses, refusal, reason })), [
        { censuses: ["ci-control-plane-precheck"], refusal: hookRefusal, reason: hookRefusal },
      ]);
      assert.ok(rowMatchesCause(refusals[0]!, scoutCauseKey("census_push.refused", hookRefusal)));
    });
  }
});

test("W1-T20624: the advisory path stays within the two recurring outcomes", async (t) => {
  await t.test("uncovered still refuses the push and is recorded", async (scope) => {
    const { result, branches, repairPrompts, rows } = await drive(scope, "uncovered");
    assert.equal(branches, "");
    assert.equal(result.verdict, "failed");
    assert.equal(repairPrompts.length, 1);
    const refusals = rows.filter((row) => row.step === "census_push.refused");
    assert.deepEqual(refusals.map((row) => row.censuses), [["diff-coverage"]]);
    assert.ok(String(refusals[0]?.reason).includes(line));
  });
  for (const outcome of ["unavailable", "covered"] as const) {
    await t.test(`${outcome} pushes with no repair`, async (scope) => {
      const { branches, repairPrompts, rows } = await drive(scope, outcome);
      assert.match(branches, new RegExp(`^run-${TASK_ID}-`));
      assert.deepEqual(repairPrompts, []);
      assert.deepEqual(rows.filter((row) => row.step === "push.coverage_precheck").map((row) => row.outcome), [outcome]);
      assert.deepEqual(rows.filter((row) => row.step === "census_push.refused"), []);
    });
  }
});
