/** @not-a-rule-suite: drives protected-path briefing and observes the fix rung's outcome and ledger. */
// The simulated worker below (args.prompt.includes) checks wiring, not model compliance.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const TASK = "W1-T20214";
const FILE = "src/lib/review.ts";
const BEFORE = "export const required = true;\n";
const REWRITTEN = "export const required = false;\n";
const DESIGN = "the requested gate change needs operator authorization";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function repair(t: TestContext, obeys: boolean) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  mkdirSync(join(repo.dir, "src", "lib"), { recursive: true });
  const put = (text: string) => writeFileSync(join(repo.dir, FILE), text);
  put(BEFORE);
  writeFileSync(join(repo.dir, ".gitignore"), "state/\n");
  repo.git("add", "--", FILE, ".gitignore");
  repo.git("commit", "-qm", "seed the protected judge");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const prompts: string[] = [];
  const resumes: Array<string | undefined> = [];
  const commits: string[] = [];
  const pushes: string[] = [];
  const review = { headSha: base, reviewerOutcome: "failure", state: "failure" as const,
    summary: "answer the finding", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "answer the finding", proof: "grep: fixture", met: false, reason: "finding", proof_exec: "not_executable" as const }] };
  const host = fixCommandHost();
  const result = await runFixRung({
    taskId: TASK, runId: "protected-gate-briefing", task: { id: TASK, title: "answer the finding", files: [FILE] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async args => {
        prompts.push(args.prompt);
        resumes.push(args.resumeSessionId);
        assert.equal(prompts.length, 1, "the worker receives authority before its first edit");
        const warned = args.prompt.includes(`PROTECTED GATE PATHS: ${FILE}.`);
        const handoff = obeys && warned;
        if (!handoff) put(REWRITTEN);
        return {
          sessionId: "gate-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: `REPORT:\nFIX_OUTCOME: ${handoff ? `NEEDS_DESIGN ${DESIGN}` : "FIXED"}\nCOMMIT_MESSAGE: fix(review): answer the finding`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: mount.model, effort: mount.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      readPrConversation: async () => ({ body: "REPORT", instructions: [] }),
      fetchPrBody: async () => `Remudero-Task: ${TASK}`,
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", reviewerOutcome: "pass" }),
      push: (_cwd, _branch, sha) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => base,
      readHeadShaForProvenance: () => base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: TASK, run_id: "protected-gate-briefing", ts: new Date().toISOString(), ...fields }),
      say: () => {}, account: worker => worker,
      harnessCommitForShellLessWorker: input => {
        commits.push(input.report);
        return host.harnessCommitForShellLessWorker(input);
      },
    },
  }, host);
  return { result, rows, prompts, resumes, commits, pushes };
}

test("W1-T20419 criterion 1: the briefing test is a simulated-worker wiring check, not a model-compliance check (checks wiring, not model compliance)", async t => {
  const run = await repair(t, true);
  assert.equal(run.result.outcome, "needs_design");
  assert.equal(run.result.reason, DESIGN);
  assert.deepEqual(run.commits, [], "an authorization handoff does not attempt an empty commit");
  assert.deepEqual(run.pushes, []);
  assert.deepEqual(run.resumes, ["initial"]);
  assert.match(run.prompts[0]!, /Listing these paths in files: does not grant permission/);
  assert.match(run.prompts[0]!, /FIX_OUTCOME: NEEDS_DESIGN naming the protected path/);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
  assert.ok(run.rows.some(row => row.step === "fix.needs_design" && row.reason === DESIGN));
});

test("W1-T20419 criterion 2: a worker that ignores its briefing is still refused by the harness gate as gate-loosening", async t => {
  const run = await repair(t, false);
  assert.deepEqual(run.pushes, []);
  const refused = run.rows.filter(row => row.step === "fix.commit_refused");
  assert.equal(refused.length, 1, "a worker ignoring its briefing is still refused");
  assert.equal(refused[0]!.reason, "gate-loosening");
  assert.deepEqual(refused[0]!.files, [FILE]);
  assert.equal(refused[0]!.round_id, run.rows.find(row => row.step === "fix.dispatch")!.round_id);
  assert.match(String(refused[0]!.detail), /operator's yes naming the exact path/);
});
