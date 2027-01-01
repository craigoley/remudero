import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { fixLaneClassKey } from "#src/lib/fix-lane-gardener.js";
import { workerExecutionForProvider, type WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T20514";
const branch = `run-${taskId}-1`;
const source = "src/publish.ts";
const reader = "test/status-census.test.ts";
const oldName = "publishReviewStatusLocked";
const newName = "publishReviewStatusImpl";
const invariant = "// INVARIANT published-status-is-visible: callers must see the published status.\n";
const before = `${invariant}function ${oldName}() { return false; }\nexport function call() { return ${oldName}(); }\n`;
const repaired = before.replace("return false", "return true");
const renamed = repaired.replaceAll(oldName, newName);
const readerText = Array.from({ length: 300 }, (_, index) => `const check${index} = /\\b${oldName}\\(/;\n`).join("");
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function runRound(t: TestContext, initial: string, answer: (prompt: string, base: string) => string) {
  const repo = gitRepo({ scope: t, branch });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  mkdirSync(join(repo.dir, "src"));
  mkdirSync(join(repo.dir, "test"));
  const writeSource = (contents: string) => writeFileSync(join(repo.dir, source), contents);
  writeSource(before);
  writeFileSync(join(repo.dir, reader), readerText);
  repo.git("add", "--", source, reader);
  repo.git("commit", "-qm", "seed the source and census");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  const prompts: string[] = [];
  const pushes: string[] = [];
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const review = { state: "failure" as const, summary: "wrong published status", testTheater: false,
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: base, reviewerOutcome: "failure",
    criteria: [{ claim: "the caller returns the published status", met: false, reason: "caller returns false",
      proof: "grep: fixture", proof_exec: "not_executable" as const }] };
  const result = await runFixRung({
    taskId, task: { id: taskId, title: "return the published status", files: [source] },
    runId: "census-rename-round", branch, worktreePath: repo.dir, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    prUrl: "https://github.com/craigoley/remudero/pull/1", mount, initialSessionId: "initial",
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async (args) => {
        const execution = workerExecutionForProvider(args, "codex");
        prompts.push(execution.prompt);
        writeSource(prompts.length === 1 ? initial : answer(execution.prompt, base));
        return {
          sessionId: "fix-session", provider: "codex", text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): return the published status",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, costUsd: 1, numTurns: 1,
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      push: (_cwd, _branch, sha) => { pushes.push(String(sha)); },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, headSha: repo.git("rev-parse", "HEAD"), reviewerOutcome: "pass", state: "success",
        criteria: review.criteria.map(criterion => ({ ...criterion, met: true })) }),
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => [],
      log: (step, fields) => rows.push({ step, ...fields }), say: () => {}, account: worker => worker,
    },
  });
  return { result, prompts, pushes, rows, base, repo };
}

test("W1-T20514: fix-lane-commit-refused-census-rename-dodge clears without a person", async (t) => {
  const run = await runRound(t, renamed, (prompt, base) =>
    prompt.includes(`Compare your edits with ${base}. Restore the original names or expressions`) ? repaired : renamed);
  assert.equal(run.result.outcome, "fixed");
  assert.equal(run.prompts.length, 2);
  const handoff = run.prompts[1]!;
  assert.ok(handoff.split("\n\nPending action:\n").at(-1)?.startsWith(
    `THIS ROUND'S CHANGE WAS REFUSED — census-rename-dodge: ${oldName} → ${newName} leaves an unchanged reader at ${reader}:1`));
  assert.ok(handoff.includes("more reader locations recorded"));
  assert.equal(run.rows.find(row => row.step === "fix.rename_dodge_turn")?.outcome, "cleared");
  assert.equal(run.pushes.length, 1);
  assert.equal(run.repo.git("show", `${run.pushes[0]}:${source}`), repaired.trimEnd());
  assert.equal(run.repo.git("show", `${run.pushes[0]}:${reader}`), readerText.trimEnd());
});

test("W1-T20514: fix-lane-commit-refused-census-rename-dodge leaves other blockers held", async (t) => {
  const run = await runRound(t, renamed.replace(invariant, ""), () => repaired.replace(invariant, ""));
  assert.equal(run.prompts.length, 2);
  assert.equal(run.rows.find(row => row.step === "fix.rename_dodge_turn")?.outcome, "still_refused");
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(fixLaneClassKey(`commit-refused:${refusal?.reason}`), "commit-refused:fix-round-invariant-drop");
  assert.deepEqual(run.pushes, []);
  assert.equal(run.repo.git("rev-parse", "HEAD"), run.base);
});

test("W1-T20514: fix-lane-commit-refused-census-rename-dodge still refuses while its cause is real", async (t) => {
  const run = await runRound(t, renamed, () => renamed);
  assert.equal(run.prompts.length, 2);
  assert.equal(run.rows.find(row => row.step === "fix.rename_dodge_turn")?.outcome, "still_refused");
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(fixLaneClassKey(`commit-refused:${refusal?.reason}`), "commit-refused:census-rename-dodge");
  assert.ok(String(refusal?.reason).includes(`${reader}:300`), "the refusal retains the full evidence");
  assert.deepEqual(run.pushes, []);
  assert.equal(run.repo.git("rev-parse", "HEAD"), run.base);
});
