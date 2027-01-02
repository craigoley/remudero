import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { defectEventsOf } from "#src/lib/fix-lane-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { fixRungStalledWithoutNewHead } from "#src/lib/sweep.js";
import { commitInsideFixture } from "#test/helpers/fixture-commit.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { workerResult } from "#test/helpers/pr-open-run.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T20791";
const branch = `run-${taskId}-1`;
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const scopeFinding = {
  claim: "the diff stays inside the task's declared files",
  proof: "",
  met: false,
  proof_exec: "not_executable",
  reason: `canonical-task-scope-exceeded: ${taskId} changes paths outside its merge-base scope: "fix.txt".`,
} as const;

async function runRound(t: TestContext, files: string[], otherBlocker = false) {
  const origin = gitRepo({ scope: t });
  origin.git("checkout", "-qb", branch);
  commitInsideFixture(origin.dir, origin.dir, "fix.txt", "test: add the refused file");
  const ownHead = origin.git("rev-parse", "HEAD");
  origin.git("checkout", "-q", "main");
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir });
  checkout.git("checkout", "-q", branch);
  commitInsideFixture(origin.dir, origin.dir, "main.txt", "test: advance main");
  origin.git("checkout", "-q", branch);
  origin.git("merge", "-q", "--no-ff", "-m", "Merge main into the run branch", "main");
  const head = origin.git("rev-parse", "HEAD");

  const now = Date.now();
  const rows: LedgerRecord[] = [];
  const scopeReads: string[] = [];
  let reviews = 0;
  const verdict = (sha: string, criteria: ReviewVerdict["criteria"]): ReviewVerdict & { headSha: string; reviewerOutcome: string } => ({
    state: criteria.length === 0 ? "success" : "failure", summary: "fixture", headSha: sha, reviewerOutcome: "success",
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, criteria,
  });
  const result = await runFixRung({
    taskId, runId: "scope-handoff", task: { id: taskId, title: "fixture" },
    branch, worktreePath: checkout.dir, prUrl: "https://github.com/craigoley/remudero/pull/7",
    initialSessionId: "session", mount, settingsFile: join(checkout.dir, "settings.json"),
    config: {} as Parameters<typeof runFixRung>[0]["config"], budgetUsd: 5, strikeCap: 2,
    initialReview: verdict("0".repeat(40), [scopeFinding]),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: checkout.dir, reviewerMount: mount },
    deps: {
      fetchPrBody: async () => "REPORT\nFixture",
      spawn: async () => workerResult({ provider: "claude", model: mount.model, effort: mount.effort }),
      waitForCiGreen: async () => "green",
      runReview: async () => verdict(checkout.git("rev-parse", "HEAD"), ++reviews === 1 ? [
        scopeFinding,
        ...(otherBlocker ? [{ ...scopeFinding, claim: "the retry is bounded", reason: "no bound found" }] : []),
      ] : []),
      readScopeAtMergeBase: async (sha) => { scopeReads.push(sha); return { outcome: "found", files }; },
      push: () => {},
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readLiveHead: async () => ({ ok: true, headSha: reviews === 0 ? ownHead : head, author: "fixture" }),
      issues: { create: () => assert.fail("the fixture needs no operator issue"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(checkout.dir, ".git", "fixture-ledger.ndjson"),
      log: (step, fields) => rows.push({ ts: new Date(now - 1000).toISOString(), task_id: taskId, pr_number: 7, ...fields, step }),
      say: () => {},
      account: (worker) => worker,
    },
  });
  assert.deepEqual(scopeReads, [head]);
  return { result, head, rows, now, dispatches: rows.filter((row) => row.step === "fix.dispatch") };
}

test("W1-T20791: fix-lane-stood-down-rung-scope-answered-the-merge-of-main-at-sha-answered-the-review-s-on clears without a person", async (t) => {
  const { result, head, rows, now, dispatches } = await runRound(t, ["fix.txt"]);
  const receipt = rows.find((row) => row.step === "fix.stood_down" && row.site === "rung.scope_answered");
  assert.ok(receipt);
  assert.equal(receipt.head_sha, head);
  assert.deepEqual(defectEventsOf([receipt], now), []);
  assert.equal(fixRungStalledWithoutNewHead(rows, taskId), false);
  assert.equal(receipt.outcome, "handed_off");
  assert.equal(receipt.owner, "sweep");
  assert.equal(receipt.sha, head);
  assert.equal(dispatches.length, 1);
  assert.equal(result.review.state, "failure", "the adopted head still needs ordinary review");
});

test("W1-T20791: fix-lane-stood-down-rung-scope-answered-the-merge-of-main-at-sha-answered-the-review-s-on leaves other blockers held", async (t) => {
  const { rows, dispatches } = await runRound(t, ["fix.txt"], true);
  assert.equal(rows.find((row) => row.step === "fix.scope_finding_rechecked")?.answered, true);
  assert.equal(rows.some((row) => row.site === "rung.scope_answered"), false);
  assert.deepEqual(dispatches.map((row) => row.unmet_count), [1, 1], "the remaining finding still needs a repair");
});

test("W1-T20791: fix-lane-stood-down-rung-scope-answered-the-merge-of-main-at-sha-answered-the-review-s-on still refuses while its cause is real", async (t) => {
  const { rows, dispatches } = await runRound(t, ["other.txt"]);
  assert.equal(rows.find((row) => row.step === "fix.scope_finding_rechecked")?.answered, false);
  assert.equal(rows.some((row) => row.site === "rung.scope_answered"), false);
  assert.deepEqual(dispatches.map((row) => row.unmet_count), [1, 1], "the scope refusal still needs a repair");
});
