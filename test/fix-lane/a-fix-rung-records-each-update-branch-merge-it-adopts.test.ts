import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { Mount } from "#src/lib/mounts.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T16793";
const runId = "fix-16793";
const branch = `run-${taskId}-1`;
const mount: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };

function commit(repo: GitRepo, path: string): string {
  writeFileSync(join(repo.dir, path), `${path}\n`);
  repo.git("add", path);
  repo.git("commit", "-qm", `test: add ${path}`);
  return repo.git("rev-parse", "HEAD");
}

function verdict(state: "success" | "failure", headSha: string): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return {
    state, headSha, reviewerOutcome: "success", summary: state, testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the fix holds", proof: "proof", met: state === "success", reason: "fixture", proof_exec: "not_executable" }],
  };
}

async function drive(t: TestContext, scenario: "adopted" | "declined" | "unread") {
  const origin = gitRepo({ scope: t, kind: "fix-adoption-origin" });
  commit(origin, "base.txt");
  origin.git("checkout", "-qb", branch);
  const ownHead = commit(origin, "fix.txt");
  origin.git("checkout", "-q", "main");
  const worktree = gitRepo({ scope: t, kind: "fix-adoption-worker", cloneFrom: origin.dir });
  worktree.git("checkout", "-q", branch);
  const parent = commit(origin, "main.txt");
  origin.git("checkout", "-q", branch);
  let liveHead: string;
  if (scenario === "adopted") {
    origin.git("merge", "-q", "--no-ff", "-m", "Merge main into the run branch", "main");
    liveHead = origin.git("rev-parse", "HEAD");
  } else {
    liveHead = scenario === "declined" ? commit(origin, "other.txt") : "9".repeat(40);
  }

  const rows: Array<Record<string, unknown>> = [];
  let rounds = 0;
  const result = await runFixRung({
    taskId, runId, task: { id: taskId, title: "fixture" }, branch, worktreePath: worktree.dir,
    prUrl: "https://github.com/craigoley/remudero/pull/7", initialSessionId: "session",
    mount, settingsFile: join(worktree.dir, ".no-settings.json"), config: {} as Config, budgetUsd: 5, strikeCap: 2,
    initialReview: verdict("failure", "0".repeat(40)),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: worktree.dir, reviewerMount: mount },
    deps: {
      fetchPrBody: async () => "REPORT\nFixture",
      spawn: async () => ({
        sessionId: "fixture", provider: "claude", costUsd: 0, numTurns: 0, text: "", blocks: [], stderr: "",
        subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
        model: mount.model, effort: mount.effort,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
      } satisfies WorkerResult),
      waitForCiGreen: async () => "green",
      runReview: async () => verdict(++rounds === 1 ? "failure" : "success", worktree.git("rev-parse", "HEAD")),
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
  return { result, ownHead, liveHead, parent, rows, finalHead: worktree.git("rev-parse", "HEAD") };
}

test("W1-T16793 criterion 1: an adopted update-branch merge writes exactly one receipt with both heads and the main parent", async (t) => {
  const run = await drive(t, "adopted");
  assert.deepEqual(run.rows.filter((row) => row.step === "fix.update_merge_adopted"), [{
    step: "fix.update_merge_adopted", task_id: taskId, pr_number: 7, run_id: runId, site: "rung.strike",
    own_head_sha: run.ownHead, adopted_head_sha: run.liveHead, main_parent_sha: run.parent,
  }]);
});

test("W1-T16793 criterion 2: a declined or unread merge produces no adoption receipt", async (t) => {
  for (const scenario of ["declined", "unread"] as const) {
    const run = await drive(t, scenario);
    assert.equal(run.rows.some((row) => row.step === "fix.update_merge_adopted"), false);
  }
});

test("W1-T16793 criterion 3: adoption still advances the rung and other live heads still stand it down", async (t) => {
  const adopted = await drive(t, "adopted");
  assert.equal(adopted.result.outcome, "fixed");
  assert.equal(adopted.finalHead, adopted.liveHead);
  for (const scenario of ["declined", "unread"] as const) {
    const run = await drive(t, scenario);
    assert.equal(run.result.outcome, "stood_down");
    assert.match(run.result.standDownReason ?? "", /branch moved by a non-rung push/);
    assert.equal(run.finalHead, run.ownHead);
  }
});
