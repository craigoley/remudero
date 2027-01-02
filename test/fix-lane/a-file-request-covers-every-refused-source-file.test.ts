import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import type { FixRungOptions } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { restoreScopeAmendmentWork, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T20699X";
const kept = "src/kept.ts";
const sources = ["src/first.ts", "src/second.ts", "src/third.ts"] as const;
const untouched = "src/untouched.ts";
const instruments = [".github/workflows/ci.yml", "scripts/scope-fixture-baseline.json", "stryker.conf.json"];
const baseContent = "// merge base\n";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function round(t: TestContext, options: {
  requested?: readonly string[];
  restore?: string;
  refused?: readonly string[];
  missingMain?: true;
  noRequest?: true;
} = {}) {
  const repo = gitRepo({ scope: t, fresh: true, seedCommit: false, kind: "refused-source-scope" });
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const refused = options.refused ?? sources;
  const changed = [kept, ...refused];
  for (const path of [...changed, untouched]) put(path, baseContent);
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const path of changed) put(path, "// reviewed change\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "reviewed changes");
  const headSha = repo.git("rev-parse", "HEAD");
  const review: FixRungOptions["initialReview"] = {
    state: "failure", summary: "scope", headSha, reviewerOutcome: "failure", capped: false,
    floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
    criteria: [{
      claim: "the diff stays inside the task's declared files", proof: "", met: false, proof_exec: "not_executable",
      reason: `canonical-task-scope-exceeded: ${taskId} changes paths outside its merge-base scope: ` +
        `${refused.map((path) => JSON.stringify(path)).join(", ")}. Merge a separate scope amendment before changing those paths.`,
    }],
  };
  const opened: string[][] = [];
  let amendmentFiles: string[] | undefined;
  const ports: ProofAmendmentWritePorts = {
    repoDir: repo.dir,
    findShard: () => ({ path: `plan/tasks.d/${taskId}.yaml`, text: `- id: ${taskId}\n  files: [${kept}]\n  acceptance: []\n` }),
    worktreeAdd: () => {}, worktreeRemove: () => {},
    writeFile: (_path, text) => { amendmentFiles = parse(text)[0].files; },
    gitAdd: () => {}, gitCommit: () => "amendment-sha", gitPush: () => {}, probeExisting: () => undefined,
    createPr: () => {
      assert.ok(amendmentFiles);
      opened.push(amendmentFiles);
      return { prUrl: "https://github.com/acme/remudero/pull/99", prNumber: 99 };
    },
    worktreePathFor: () => "/amendment", lookupIdentity: () => undefined, recordIdentity: () => {},
    updateBranch: () => ({ ok: true }),
  };
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const result = await runFixRung({
    taskId, runId: "refused-source-scope", task: { id: taskId, title: "repair the source", files: [kept] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch: `run-${taskId}-1791469669000`,
    worktreePath: repo.dir, initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: join(repo.dir, ".git"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        if (options.restore) put(options.restore, baseContent);
        if (options.missingMain) {
          put(sources[0], "// repair edit\n");
          repo.git("update-ref", "-d", "refs/remotes/origin/main");
        }
        const text = options.noRequest ? "FIX_OUTCOME: NEEDS_DESIGN no scope requested"
          : `FIX_OUTCOME: NEEDS_SCOPE ${(options.requested ?? [sources[0]]).join(",")}`;
        return {
          sessionId: "fix", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
          qualitySuspect: false,
        } satisfies WorkerResult;
      },
      scopeDeclaredAtCatalogMain: async (_id, paths) => ({ declared: [], undeclared: [...paths], commit: "main" }),
      scopeAmendmentWritePorts: ports,
      fetchPrBody: async () => `Remudero-Task: ${taskId}`, fetchPrDiffFiles: async () => changed,
      readHeadShaForProvenance: () => headSha, readRemoteBranchHead: async () => headSha,
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green", runReview: async () => review,
      push: () => assert.fail("the round must not push the repair"),
      issues: { create: () => assert.fail("the round must not escalate a scope request"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: (result) => result,
    },
  });
  return { opened, result, rows, repo };
}

test("W1-T20699 criterion 1: one request holds every refused source file", async (t) => {
  const { opened, result, rows } = await round(t);
  assert.equal(result.reason, "awaiting scope amendment merge", JSON.stringify(rows));
  assert.deepEqual(opened, [[kept, ...sources]]);
});

test("W1-T20699 criterion 2: a restored file is not asked for", async (t) => {
  const { opened, rows, repo } = await round(t, { requested: [sources[0], sources[1]], restore: sources[1] });
  assert.deepEqual(opened, [[kept, sources[0], sources[2]]]);
  const amendment = rows.find((row) => row.step === "fix.scope_amendment");
  assert.equal(amendment?.recovery_status, "saved");
  assert.ok(Array.isArray(amendment?.saved_paths));
  repo.git("restore", "--", sources[1]);
  await restoreScopeAmendmentWork({ root: join(repo.dir, ".git"), worktreePath: repo.dir,
    taskId, prNumber: 7, amendmentNumber: 99, paths: amendment.saved_paths });
  assert.equal(readFileSync(join(repo.dir, sources[1]), "utf8"), baseContent);
});

test("W1-T20699 criterion 3: an untouched path nobody refused is still dropped", async (t) => {
  const { opened, rows } = await round(t, { requested: [sources[0], untouched] });
  assert.deepEqual(opened, [[kept, ...sources]]);
  assert.deepEqual(rows.find((row) => row.step === "fix.scope_amendment")?.dropped_paths, [untouched]);
});

test("W1-T20699 criterion 4: a refused instrument path is never added", async (t) => {
  const { opened } = await round(t, { refused: [...sources, ...instruments] });
  assert.deepEqual(opened, [[kept, ...sources]]);
});

test("an unreadable merge base leaves the worker's own scope request", async (t) => {
  const { opened } = await round(t, { missingMain: true });
  assert.deepEqual(opened, [[kept, sources[0]]]);
});

test("a round that requests no files opens no amendment", async (t) => {
  const { opened, result } = await round(t, { noRequest: true });
  assert.equal(result.outcome, "needs_design");
  assert.deepEqual(opened, []);
});
