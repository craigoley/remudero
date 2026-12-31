/** @not-a-rule-suite: drives the fix rung's assertion repair and observes its outcome and ledger. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const TASK = "W1-T20211";
const FILE = "test/held.test.ts";
const HELD = 'assert.equal(count(), 1);';
const BEFORE = `test("held", () => {\n  ${HELD}\n});\n`;
const REWRITTEN = BEFORE.replace("count(), 1", "count(), 2");
const REASON = `fix-round-assertion-drop: the round removes or changes a main-held assertion at ${FILE}: "${HELD}"`;
const DESIGN = "the requested behavior needs a design decision";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

async function repair(t: TestContext, restores: boolean) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch });
  mkdirSync(join(repo.dir, "test"));
  const put = (text: string) => writeFileSync(join(repo.dir, FILE), text);
  put(BEFORE);
  writeFileSync(join(repo.dir, ".gitignore"), "state/\n");
  repo.git("add", "--", FILE, ".gitignore");
  repo.git("commit", "-qm", "seed the held assertion");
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
    taskId: TASK, runId: "assertion-repair", task: { id: TASK, title: "answer the finding", files: [FILE] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async args => {
        prompts.push(args.prompt);
        resumes.push(args.resumeSessionId);
        assert.ok(prompts.length <= 2, "only the original worker and its repair turn may run");
        put(prompts.length === 1 || !restores ? REWRITTEN : BEFORE);
        return {
          sessionId: "assertion-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: `REPORT:\nFIX_OUTCOME: ${prompts.length === 1 ? "FIXED" : `NEEDS_DESIGN ${DESIGN}`}\nCOMMIT_MESSAGE: fix(review): answer the finding`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: mount.model, effort: mount.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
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
      log: (step, fields) => rows.push({ step, task_id: TASK, run_id: "assertion-repair", ts: new Date().toISOString(), ...fields }),
      say: () => {}, account: worker => worker,
      harnessCommitForShellLessWorker: input => {
        commits.push(input.report);
        return host.harnessCommitForShellLessWorker(input);
      },
    },
  }, host);
  return { result, rows, prompts, resumes, commits, pushes };
}

test("W1-T20211: fix.commit_refused no longer recurs", async t => {
  const run = await repair(t, true);
  assert.equal(run.result.outcome, "needs_design");
  assert.equal(run.result.reason, DESIGN);
  assert.deepEqual(run.commits, [], "the repair's design handoff does not attempt an empty commit");
  assert.deepEqual(run.pushes, []);
  assert.deepEqual(run.resumes, ["initial", "assertion-session"]);
  assert.ok(run.prompts[1]!.includes(REASON));
  assert.deepEqual(run.rows.filter(row => row.step === "fix.rename_dodge_turn").map(row => row.outcome), ["cleared"]);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
  assert.ok(run.rows.some(row => row.step === "fix.needs_design" && row.reason === DESIGN));
  assert.ok(run.rows.some(row => row.step === "fix.done" && row.fix_outcome === "NEEDS_DESIGN" && row.cost_usd === 2));
});

test("W1-T20211: the symptom is still recorded when its failure occurs", async t => {
  const run = await repair(t, false);
  assert.deepEqual(run.pushes, []);
  assert.deepEqual(run.commits, []);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.rename_dodge_turn").map(row => row.outcome), ["still_refused"]);
  const refused = run.rows.filter(row => row.step === "fix.commit_refused");
  assert.ok(refused.length > 0, "a design report cannot excuse an assertion rewrite still in the tree");
  for (const row of refused) assert.equal(row.reason, REASON);
});
