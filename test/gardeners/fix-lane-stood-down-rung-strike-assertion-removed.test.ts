import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T20604";
const file = "test/proof.test.ts";
const title = "the repair keeps the original assertion";
const original = `test("${title}", () => { assert.equal(value, 1); });\n`;
const weakened = `test("${title}", () => {});\n`;
const restored = original + "// the finding is repaired\n";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function repair(t: TestContext, restores: boolean, otherBlocker = false) {
  const branch = `run-${taskId}-1`;
  const repo = gitRepo({ scope: t, branch });
  repo.git("config", "user.name", "Fix fixture");
  repo.git("config", "user.email", "fix-fixture@example.invalid");
  mkdirSync(join(repo.dir, "test"));
  const put = (text: string) => writeFileSync(join(repo.dir, file), text);
  put(original);
  writeFileSync(join(repo.dir, ".gitignore"), "state/\n");
  repo.git("add", "--", file, ".gitignore");
  repo.git("commit", "-qm", "seed the proof assertion");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const prompts: string[] = [];
  const resumes: Array<string | undefined> = [];
  const pushes: string[] = [];
  const acceptance = [{ claim: "preserve the proof", proof: `unit test: ${title}` }];
  const review = { headSha: base, reviewerOutcome: "failure", state: "failure" as const,
    summary: "answer the finding", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ ...acceptance[0]!, met: false, reason: "finding", proof_exec: "not_executable" as const }] };
  const host = fixCommandHost();
  const result = await runFixRung({
    taskId, runId: "proof-repair", task: { id: taskId, title, acceptance, files: [file] },
    prUrl: "https://github.com/craigoley/remudero/pull/7", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async args => {
        prompts.push(args.prompt);
        resumes.push(args.resumeSessionId);
        assert.ok(prompts.length <= 2, "the refusal gets only one repair turn");
        put(prompts.length === 1 || !restores ? weakened : restored);
        return {
          sessionId: "proof-session", provider: "codex", costUsd: 1, numTurns: 1,
          text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): preserve the proof",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: mount.model, effort: mount.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readLiveState: async () => ({ ok: true, state: otherBlocker && prompts.length === 2 ? "CLOSED" : "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", reviewerOutcome: "pass", headSha: repo.git("rev-parse", "HEAD") }),
      push: (_cwd, _branch, sha) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, run_id: "proof-repair", ...fields }),
      say: () => {}, account: worker => worker,
    },
  }, host);
  return { result, rows, prompts, resumes, pushes };
}

test("W1-T20604: fix-lane-stood-down-rung-strike-assertion-removed clears without a person", async t => {
  const run = await repair(t, true);
  assert.equal(run.result.outcome, "fixed", JSON.stringify(run.rows));
  assert.equal(run.pushes.length, 1);
  assert.deepEqual(run.resumes, ["initial", "proof-session"]);
  assert.match(run.prompts[1]!, /assertion-removed/);
  assert.ok(run.prompts[1]!.includes("assert.equal(value, 1)"));
  assert.deepEqual(run.rows.filter(row => row.step === "fix.rename_dodge_turn").map(row => row.outcome), ["cleared"], JSON.stringify(run.rows));
  assert.equal(run.rows.find(row => row.step === "fix.done")?.cost_usd, 2);
});

test("W1-T20604: fix-lane-stood-down-rung-strike-assertion-removed leaves other blockers held", async t => {
  const run = await repair(t, true, true);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.rename_dodge_turn").map(row => row.outcome), ["cleared"]);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.result.outcome, "stood_down");
  assert.match(run.result.standDownReason!, /closed/i);
});

test("W1-T20604: fix-lane-stood-down-rung-strike-assertion-removed still refuses while its cause is real", async t => {
  const run = await repair(t, false);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.rename_dodge_turn").map(row => row.outcome), ["still_refused"]);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.result.outcome, "stood_down");
  assert.equal(run.result.reason, "assertion-removed");
  assert.ok(run.rows.some(row => row.step === "fix.commit_refused" && row.reason === "assertion-removed"));
});
