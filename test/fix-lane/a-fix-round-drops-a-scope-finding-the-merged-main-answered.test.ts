/**
 * W1-T18018: a review reads an ops task's files: at the pull request's merge base. A fix round that took in a merge of main
 * kept the finding read at the old merge base and spent a worker on a file scope the newer record already allowed.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sweepFixRungDeps } from "#src/cli/commands/sweep.js";
import type { Config } from "#src/lib/config.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { Mount } from "#src/lib/mounts.js";
import type { OpsMergeBaseScope } from "#src/cli/commands/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T18018";
const runId = "fix-18018";
const branch = `run-${taskId}-1`;
const mount: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };

function commit(repo: GitRepo, path: string): string {
  writeFileSync(join(repo.dir, path), `${path}\n`);
  repo.git("add", path);
  repo.git("commit", "-qm", `test: add ${path}`);
  return repo.git("rev-parse", "HEAD");
}

const SCOPE = "the diff stays inside the task's declared files";
const scopeFinding = `canonical-task-scope-exceeded: ${taskId} changes paths outside its merge-base scope: "fix.txt". ` +
  "Merge a separate scope amendment before changing those paths.";

function verdict(headSha: string, unmet: ReadonlyArray<[claim: string, reason: string]>): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return {
    state: unmet.length === 0 ? "success" : "failure", headSha, reviewerOutcome: "success", summary: "fixture", testTheater: false,
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the fix holds", proof: "proof", met: true, reason: "fixture", proof_exec: "not_executable" },
      ...unmet.map(([claim, reason]) => ({ claim, proof: "", met: false, reason, proof_exec: "not_executable" as const }))],
  };
}

/** One round fails its review, then a merge of main lands on the branch before the next strike. */
async function drive(t: TestContext, unmet: ReadonlyArray<[string, string]>, scope: OpsMergeBaseScope | undefined) {
  const origin = gitRepo({ scope: t, kind: "fix-scope-origin" });
  commit(origin, "base.txt");
  origin.git("checkout", "-qb", branch);
  const ownHead = commit(origin, "fix.txt");
  origin.git("checkout", "-q", "main");
  const worktree = gitRepo({ scope: t, kind: "fix-scope-worker", cloneFrom: origin.dir });
  worktree.git("checkout", "-q", branch);
  commit(origin, "main.txt");
  origin.git("checkout", "-q", branch);
  origin.git("merge", "-q", "--no-ff", "-m", "Merge main into the run branch", "main");
  const liveHead = origin.git("rev-parse", "HEAD");

  const asked: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  let rounds = 0;
  let workers = 0;
  const result = await runFixRung({
    taskId, runId, task: { id: taskId, title: "fixture" }, branch, worktreePath: worktree.dir,
    prUrl: "https://github.com/craigoley/remudero/pull/7", initialSessionId: "session",
    mount, settingsFile: join(worktree.dir, ".no-settings.json"), config: {} as Config, budgetUsd: 5, strikeCap: 2,
    initialReview: verdict("0".repeat(40), unmet),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: worktree.dir, reviewerMount: mount },
    deps: {
      fetchPrBody: async () => "REPORT\nFixture",
      spawn: async () => (workers++, {
        sessionId: "fixture", provider: "claude", costUsd: 0, numTurns: 0, text: "", blocks: [], stderr: "",
        subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
        model: mount.model, effort: mount.effort,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
      } satisfies WorkerResult),
      waitForCiGreen: async () => "green",
      runReview: async () => verdict(worktree.git("rev-parse", "HEAD"), ++rounds === 1 ? unmet : []),
      ...(scope === undefined ? {} : { readScopeAtMergeBase: async (headSha: string) => { asked.push(headSha); return scope; } }),
      push: () => {},
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readLiveHead: async () => ({ ok: true, headSha: rounds === 0 ? ownHead : liveHead, author: "fixture" }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/8", listOpen: () => [], comment: () => {} },
      ledgerPath: join(worktree.dir, ".git", "fixture-ledger.ndjson"),
      log: (step, fields) => rows.push({ step, ...fields }),
      say: () => {},
      account: (worker) => worker,
    },
  });
  return { result, liveHead, rows, asked, workers, stood: rows.filter((row) => row.site === "rung.scope_answered") };
}

const allowed: OpsMergeBaseScope = { outcome: "found", files: ["fix.txt", "src/other.ts"] };

test("W1-T18018 criterion 1: a merge of main whose record names the refused file ends the round before another worker starts", async (t) => {
  const run = await drive(t, [[SCOPE, scopeFinding]], allowed);
  assert.deepEqual(run.asked, [run.liveHead], "the scope is read once, at the merged head");
  assert.equal(run.result.outcome, "stood_down");
  assert.match(run.result.standDownReason ?? "", /answered the review's only finding, the file scope/);
  assert.equal(run.workers, 1, "only the worker that ran before the merge");
  assert.equal(run.rows.some((row) => row.step === "fix.scope_finding_rechecked" && row.answered === true && row.head_sha === run.liveHead), true);
});

test("W1-T18018 criterion 2: another unmet finding still gets its worker, without the answered scope finding", async (t) => {
  const run = await drive(t, [[SCOPE, scopeFinding], ["the retry is bounded", "no bound found"]], allowed);
  assert.equal(run.stood.length, 0);
  assert.equal(run.workers, 2);
  assert.equal(run.result.outcome, "fixed");
  assert.equal(run.rows.filter((row) => row.step === "fix.dispatch").at(-1)?.unmet_count, 1);
});

test("W1-T18018 criterion 3: invariant:unanswered-scope-still-fixed — a scope that is still short, absent or unreadable keeps the finding and its worker", async (t) => {
  const scopes: OpsMergeBaseScope[] = [{ outcome: "found", files: ["src/other.ts"] }, { outcome: "found", files: undefined }, { outcome: "absent" }, { outcome: "unreadable" }];
  for (const scope of scopes) {
    const run = await drive(t, [[SCOPE, scopeFinding]], scope);
    assert.equal(run.stood.length, 0, JSON.stringify(scope));
    assert.equal(run.workers, 2, JSON.stringify(scope));
    assert.equal(run.rows.some((row) => row.step === "fix.scope_finding_rechecked" && row.answered === false), true);
  }
  const unnamed = await drive(t, [[SCOPE, "canonical-task-scope-exceeded: the paths were not listed"]], allowed);
  assert.equal(unnamed.workers, 2, "a finding that quotes no path is never answered");
});

test("W1-T18018 criterion 4: a review without a scope finding asks for no scope", async (t) => {
  const run = await drive(t, [["the retry is bounded", "no bound found"]], allowed);
  assert.deepEqual(run.asked, []);
  assert.equal(run.workers, 2);
});

test("W1-T18018 criterion 5: the sweep's fix round is handed the reviewer's own scope read, which answers unreadable without a plan destination", async (t) => {
  const repo = gitRepo({ scope: t, kind: "fix-scope-wiring" });
  commit(repo, "base.txt");
  const head = repo.git("rev-parse", "HEAD");
  const deps = sweepFixRungDeps({}, { taskId, worktreePath: repo.dir, config: { root: repo.dir } }) as { readScopeAtMergeBase?: (sha: string) => Promise<OpsMergeBaseScope> };
  assert.deepEqual(await deps.readScopeAtMergeBase!(head), { outcome: "unreadable" });
  assert.equal("readScopeAtMergeBase" in sweepFixRungDeps({}), false, "a caller that names no round asks nothing");
});
