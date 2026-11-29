import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { buildFixProgressInput } from "#src/lib/fix-progress-judge.js";
import type { MergedTypecheckPorts } from "#src/lib/merge-probe.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
type RunWithTypecheckPort = Run & { partialRepairTypecheck: MergedTypecheckPorts };
const taskId = "W1-T14818";
const branch = "run-W1-T14818-1795370113977";
const declared = "src/declared.ts";
const refused = "src/refused.ts";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function runRepair(t: TestContext, problem: "changed-type" | "missing-file" | "none") {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ bare: true, scope: t });
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  mkdirSync(join(repo.dir, "src"));
  const write = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  write(".gitignore", "node_modules\n");
  write("tsconfig.json", JSON.stringify({ compilerOptions: { types: [], noEmit: true, strict: true, paths: { "#src/*": ["./src/*"] } }, include: ["src"] }));
  write(declared, "export const version = 1;\n");
  if (problem !== "missing-file") write(refused, 'export const answer = "old";\n');
  repo.git("add", "--", ".gitignore", "src", "tsconfig.json");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  const require = createRequire(import.meta.url);
  const modules = dirname(dirname(realpathSync(require.resolve("typescript/package.json"))));
  symlinkSync(modules, join(repo.dir, "node_modules"));
  repo.git("checkout", "-qb", branch);
  write(declared, "export const version = 2;\n");
  repo.git("commit", "-qam", "build");
  repo.git("push", "-q", "origin", branch);
  const start = repo.git("rev-parse", "HEAD");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  let pushes = 0;
  const shouldNotWrite = () => assert.fail("this fixture refuses the scope amendment before it writes");
  const review = {
    state: "failure", criteria: [{ claim: "declared repair", proof: "unit test: declared repair", met: false,
      reason: "red", proof_exec: "not_executable" }], summary: "red", headSha: start, reviewerOutcome: "failure",
    capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
  } satisfies Run["initialReview"];
  const options: RunWithTypecheckPort = {
    taskId, runId: "partial-typecheck-fixture", task: { id: taskId, title: "fix declared surface", files: [declared, refused] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir, initialSessionId: "initial", mount,
    partialRepairTypecheck: { typecheck: async () => problem === "none"
      ? { status: 0, output: "", timedOut: false }
      : { status: 1, output: problem === "changed-type"
        ? "src/declared.ts(2,7): error TS2322: Type 'string' is not assignable to type 'number'."
        : "src/declared.ts(1,24): error TS2307: Cannot find module '#src/refused.js'.", timedOut: false } },
    settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review, guardRoundHead: true,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async () => {
        write(declared, problem === "none" ? "export const result = 42;\n" :
          'import { answer } from "#src/refused.js";\nexport const result: number = answer;\n');
        write(refused, "export const answer = 42;\n");
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: "FIX_OUTCOME: NEEDS_SCOPE src/refused.ts",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
          childEnvKeys: [], model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => "Remudero-Task: " + taskId,
      fetchPrDiffFiles: async () => [declared],
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => undefined, lookupIdentity: () => undefined, probeExisting: () => undefined,
        worktreePathFor: shouldNotWrite, worktreeAdd: shouldNotWrite, worktreeRemove: shouldNotWrite, writeFile: shouldNotWrite,
        gitAdd: shouldNotWrite, gitCommit: shouldNotWrite, gitPush: shouldNotWrite, createPr: shouldNotWrite,
        recordIdentity: shouldNotWrite, updateBranch: shouldNotWrite,
      },
      push: (_path, ref, head, prior) => {
        pushes++;
        assert.equal(prior, start);
        repo.git("push", "-q", "origin", head + ":refs/heads/" + ref);
      },
      readRemoteBranchHead: async () => remote.git("rev-parse", "refs/heads/" + branch),
      waitForCiGreen: async () => assert.fail("a scope refusal still needs its declared files"),
      runReview: async () => assert.fail("a partial repair still needs scope"),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: (worker) => worker,
    },
  };
  await runFixRung(options);
  return { pushes, rows, start, head: remote.git("rev-parse", "refs/heads/" + branch) };
}

test("W1-T14818 criterion 1: a stripped tree that fails to typecheck is not pushed", async (t) => {
  const result = await runRepair(t, "changed-type");
  assert.equal(result.pushes, 0, JSON.stringify(result.rows.filter(row =>
    row.step === "fix.scope_amendment" || row.step === "fix.partial_repair_refused" || row.step === "fix.commit_refused")
    .map(({ step, outcome, reason, paths }) => ({ step, outcome, reason, paths }))));
  assert.equal(result.head, result.start);
  const receipt = result.rows.find(row => row.step === "fix.partial_repair_refused");
  assert.deepEqual(receipt?.blocked_paths, [refused]);
  assert.match(String(receipt?.typecheck_output), /TS2322/);
  const progress = buildFixProgressInput({ ledger: result.rows, taskId, prNumber: 7, headSha: result.start, currentRed: ["fixture"] });
  assert.match(String(progress.rounds.at(-1)?.partialRepairRefusal), /TS2322/);
});

test("W1-T14818 criterion 2: an in-scope import of a refused new file holds the push", async (t) => {
  const result = await runRepair(t, "missing-file");
  assert.equal(result.pushes, 0, JSON.stringify(result.rows.filter(row =>
    row.step === "fix.scope_amendment" || row.step === "fix.partial_repair_refused" || row.step === "fix.commit_refused")
    .map(({ step, outcome, reason, paths }) => ({ step, outcome, reason, paths }))));
  assert.equal(result.head, result.start);
  assert.match(String(result.rows.find(row => row.step === "fix.partial_repair_refused")?.typecheck_output), /Cannot find module/);
});

test("W1-T14818 criterion 3: a stripped tree that typechecks is still pushed", async (t) => {
  const result = await runRepair(t, "none");
  assert.equal(result.pushes, 1);
  assert.notEqual(result.head, result.start);
  assert.equal(result.rows.some(row => row.step === "fix.partial_repair_refused"), false);
});
