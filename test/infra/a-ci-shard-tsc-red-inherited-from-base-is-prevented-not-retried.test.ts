import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import * as fix from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { PartialRepairTypecheck } from "#src/lib/merge-probe.js";
import type { CiFailure } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const { ciShardInheritedTscPrevention, runFixRung } = fix;
const FILE = "inherited.ts";
const DIAGNOSTIC = `${FILE}(1,14): error TS2322: Type 'string' is not assignable to type 'number'.`;
const FAILURE = { name: "ci-shard (1/8)", logTail: DIAGNOSTIC };
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function round(t: TestContext, options: {
  changed?: boolean; missingBase?: boolean; realCompiler?: boolean; failures?: CiFailure[];
} = {}) {
  const taskId = "W1-T15133";
  const branch = `run-${taskId}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "inherited-tsc" });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  writeFileSync(join(repo.dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, types: [], skipLibCheck: true }, include: ["*.ts"],
  }));
  writeFileSync(join(repo.dir, FILE), 'export const value: number = "bad";\n');
  repo.git("add", "tsconfig.json", FILE);
  repo.git("commit", "-qm", "base has a type error");
  const main = repo.git("rev-parse", "HEAD");
  if (!options.missingBase) repo.git("update-ref", "refs/remotes/origin/main", main);
  const changed = options.changed ? FILE : "repair.txt";
  writeFileSync(join(repo.dir, changed), options.changed ? 'export const value: number = "changed";\n' : "repair\n");
  repo.git("add", changed);
  repo.git("commit", "-qm", "the PR changes its file");
  const head = repo.git("rev-parse", "HEAD");
  const review = {
    state: "failure" as const, criteria: [], summary: "required checks red", headSha: head,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    reviewerOutcome: "sweep-reconstructed-ci-log",
  };
  const rows: Array<Record<string, unknown>> = [];
  let spawns = 0;
  let probes = 0;
  const outcome = await runFixRung({
    taskId, task: { id: taskId, title: "repair the red", files: [changed] }, runId: "inherited-tsc",
    prUrl: "https://github.com/acme/remudero/pull/15133", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 5, strikeCap: 1, initialReview: review,
    ciFailures: options.failures ?? [FAILURE],
    ...(options.realCompiler ? {} : { partialRepairTypecheck: { typecheck: async () => {
      probes++;
      return { status: 1, output: DIAGNOSTIC, timedOut: false };
    } } }),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        spawns++;
        return {
          sessionId: "fixed", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: mount.model, effort: mount.effort,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        };
      },
      commitsAhead: () => 1, worktreeHasUncommittedChanges: () => false, harnessCommitForShellLessWorker: () => 1,
      push: () => ({ fixRoundPushedHead: head }), readRemoteBranchHead: async () => head,
      readHeadShaForProvenance: () => head, readLiveState: async () => ({ ok: true, state: "OPEN", headSha: head }),
      waitForCiGreen: async () => "green", fetchPrBody: async () => "Fix round fixture",
      fetchPrDiffFiles: async () => [changed], runReview: async () => ({ ...review, state: "success", reviewerOutcome: "success" }),
      fixProgressJudge: async () => ({ verdict: "escalate", loop: "fixture ceiling", reason: "fixture stops after one worker" }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => [],
      log: (step, extra) => rows.push({ step, ...extra }), say: () => {}, account: (result) => result,
    },
  }, fixCommandHost());
  return { outcome, rows, spawns, probes, main };
}

function dispatched(run: Awaited<ReturnType<typeof round>>) {
  assert.equal(run.spawns, 1);
  assert.equal(run.outcome.strikes, 1);
  assert.equal(run.rows.filter((row) => row.step === "fix.dispatch").length, 1);
  assert.equal(run.rows.some((row) => row.site === "rung.ci_shard_inherited_tsc" && row.step === "fix.stood_down"), false);
}

async function dispatchDecision(failures: CiFailure[], changed: string[] = []) {
  assert.deepEqual(await ciShardInheritedTscPrevention(failures, async () => changed,
    async () => ({ outcome: "fails", text: DIAGNOSTIC })), { prevent: false });
}

test("a ci-shard tsc red inherited from base is prevented, not retried", async (t) => {
  // The production probe archives origin/main and shells out to the installed compiler.
  const run = await round(t, { realCompiler: true });
  assert.equal(run.outcome.outcome, "stood_down");
  assert.equal(run.outcome.strikes, 0);
  assert.equal(run.spawns, 0);
  assert.equal(run.rows.some((row) => row.step === "fix.dispatch"), false);
  const held = run.rows.find((row) => row.step === "fix.stood_down");
  assert.equal(held?.site, "rung.ci_shard_inherited_tsc");
  assert.deepEqual(held?.files, [FILE]);
  assert.equal(held?.main_sha, run.main);
  assert.ok(String(held?.reason).includes(FILE));
  assert.equal(run.outcome.reason, held?.reason);
});

test("a ci-shard tsc red in a file the PR changes still dispatches", async (t) => {
  const run = await round(t, { changed: true });
  dispatched(run);
  assert.equal(run.probes, 0);
  await dispatchDecision([FAILURE], [FILE]);
});

test("a ci-shard tsc red with no base probe still dispatches", async (t) => {
  const run = await round(t, { missingBase: true });
  dispatched(run);
  assert.equal(run.probes, 0);
  assert.ok(run.rows.some((row) => row.step === "fix.gate_read_error" && row.site === "rung.ci_shard_inherited_tsc"));
});

test("a ci-shard red with no tsc diagnostic is never prevented", async (t) => {
  const failures = [{ ...FAILURE, logTail: "Error: build failed" }];
  const run = await round(t, { failures });
  dispatched(run);
  assert.equal(run.probes, 0);
  await dispatchDecision(failures);
});

test("a ci-shard red that also fails a node test is never prevented", async (t) => {
  const failures = [{ ...FAILURE, logTail: `${DIAGNOSTIC}\nnot ok 1 - the node test\n# fail 1` }];
  const run = await round(t, { failures });
  dispatched(run);
  assert.equal(run.probes, 0);
  await dispatchDecision(failures);
});

test("inherited TypeScript prevention requires every shard, diagnostic file and readable input", async () => {
  const base: PartialRepairTypecheck = { outcome: "fails", text: DIAGNOSTIC };
  const decide = (failures = [FAILURE], diff: readonly string[] | undefined = [], probe: PartialRepairTypecheck | undefined = base) =>
    ciShardInheritedTscPrevention(failures, async () => diff, async () => probe);
  assert.deepEqual(await decide(), { prevent: true, files: [FILE] });
  for (const failures of [[], [{ ...FAILURE, name: "build" }], [FAILURE, { name: "build", logTail: "red" }],
    [FAILURE, { ...FAILURE, name: "ci-shard (2/8)", logTail: "red" }],
    [{ ...FAILURE, logTail: `${DIAGNOSTIC}\nother.ts(1,1): error TS2300: Duplicate identifier.` }],
    [{ ...FAILURE, logTail: `${DIAGNOSTIC}\nerror TS5023: Unknown compiler option.` }]]) {
    assert.equal((await decide(failures)).prevent, false);
  }
  for (const probe of [{ outcome: "passes" }, { outcome: "skipped", reason: "no compiler" },
    { outcome: "fails", text: "other.ts(1,1): error TS2300: Duplicate identifier." }] as const) {
    assert.equal((await decide([FAILURE], [], probe)).prevent, false);
  }
  assert.equal((await ciShardInheritedTscPrevention([FAILURE], async () => undefined, async () => base)).prevent, false);
  assert.equal((await ciShardInheritedTscPrevention([FAILURE], async () => [], async () => undefined)).prevent, false);
  for (const read of ["diff", "base"]) {
    const fail = async (): Promise<never> => { throw new Error(`${read} unavailable`); };
    const result = await ciShardInheritedTscPrevention([FAILURE], read === "diff" ? fail : async () => [], read === "base" ? fail : async () => base);
    assert.equal(result.prevent, false);
    assert.match(result.prevent ? "" : result.reason ?? "", new RegExp(`${read} unavailable`));
  }
  const wrapped = [{ ...FAILURE, logTail: `2026-12-20T12:00:00.0000000Z # ${DIAGNOSTIC}` }];
  assert.deepEqual(await decide(wrapped), { prevent: true, files: [FILE] });
  assert.deepEqual(await decide([{ ...FAILURE, logTail: `ci-shard\tRun tests\t2026-12-20T12:00:00Z ${DIAGNOSTIC}` }]),
    { prevent: true, files: [FILE] });
});
