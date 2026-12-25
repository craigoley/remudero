import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, type OpenPrView } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync, pendingAnswerForPr } from "#src/lib/tick-read-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOTE = "keep the fallback context read-only";
const CONSTRAINT = `Operator marked this run "wrong": ${NOTE}`;
const NO_PLAN: Plan = { tasks: [], byId: new Map() };

function verdict(key: string, note = NOTE): Record<string, unknown> {
  return { step: "operator_feedback", task_id: key, verdict: "wrong", note, ts: "2026-12-20T10:00:00Z" };
}

function reviewRed(pendingAnswer: OpenPrView["pendingAnswer"]): OpenPrView {
  return {
    prNumber: 77, prUrl: "https://github.com/o/r/pull/77", headSha: "sha77", headRefName: "hand-fix",
    reviewState: "failure", checksState: "green", priorStrikes: 0, autoMergeArmed: false,
    unmetCriteria: [{ claim: "still unmet", proof: "unit test", met: false, reason: "not done", proof_exec: "executed_fail" }],
    lastActivityAt: "2026-12-20T09:00:00Z", pendingAnswer,
  };
}

/** The pendingAnswer the production view builder derives for one taskless PR (no trailer, no task-bearing branch). */
async function builtPendingAnswer(rows: Record<string, unknown>[]): Promise<OpenPrView["pendingAnswer"]> {
  const ledger = join(makeTempDir("pending-answer-for-pr"), "ledger.ndjson");
  writeFileSync(ledger, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const listed = {
    number: 77, html_url: "https://github.com/o/r/pull/77", state: "open", draft: false, title: "fix: by hand", body: "",
    updated_at: "2026-12-20T00:00:00Z", created_at: "2026-12-20T00:00:00Z",
    head: { ref: "hand-fix", sha: "sha77", repo: { full_name: "o/r" } },
  };
  const views = await buildOpenPrViewsAsync("o", "r", ledger, {
    requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [], readMainPlan: () => NO_PLAN,
    fetchCiFailureEvidence: () => [],
    fetchAsync: async (args) => {
      const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
      if (path.includes("/pulls?")) return path.includes("state=open") ? [listed] : [];
      if (path.includes("/issues?")) return [];
      if (path.includes("/check-runs")) return { check_runs: [] };
      if (path.endsWith("/status")) return { statuses: [] };
      if (path.includes("/files")) return [{ filename: "src/a.ts" }];
      return /\/pulls\/77$/.test(path) ? { ...listed, mergeable_state: "clean" } : {};
    },
  });
  assert.equal(views.length, 1, "positive control: the PR was built");
  assert.equal(views[0]!.taskId, undefined, "positive control: the PR resolves no task id");
  return views[0]!.pendingAnswer;
}

test("pendingAnswerForPr reads an unfiled PR's operator verdict recorded under PR-<n>", async () => {
  const answer = pendingAnswerForPr(undefined, 77, [verdict("PR-77")], []);
  assert.equal(answer?.constraint, CONSTRAINT);
  assert.equal(deriveDisposition(reviewRed(undefined), DEFAULT_SWEEP_POLICY).reason.includes("answered"), false);
  const rearmed = deriveDisposition(reviewRed(answer), DEFAULT_SWEEP_POLICY);
  assert.equal(rearmed.disposition, "blocked-fixable");
  assert.match(rearmed.reason, /operator answered the clarification question/);
  assert.equal((await builtPendingAnswer([verdict("PR-77")]))?.constraint, CONSTRAINT, "the view builder reads it too");
  const dispatched = { step: "fix.dispatch", task_id: "PR-77", ts: "2026-12-20T11:00:00Z" };
  assert.equal((await builtPendingAnswer([verdict("PR-77"), dispatched]))?.spent, true, "the PR-<n> fix round spends it");
  assert.equal(pendingAnswerForPr(undefined, 78, [verdict("PR-77")], []), undefined, "another PR's note is not read");
});

test("pendingAnswerForPr keys the run-unfiled sentinel to PR-<n>", () => {
  const rows = [verdict("PR-77"), verdict("unfiled", "another pull request's note")];
  const questions = [
    { task: "unfiled", answer: "another pull request's answer", ts: "2026-12-20T10:00:00Z" },
    { task: "PR-77", answer: "use B", ts: "2026-12-20T10:00:00Z" },
  ];
  assert.equal(pendingAnswerForPr("unfiled", 77, rows, questions)?.constraint, `${CONSTRAINT}\n\nuse B`);
  assert.equal(pendingAnswerForPr("unfiled", 78, rows, questions), undefined, "sentinel-keyed rows steer no PR");
});

test("pendingAnswerForPr reads a tasked PR under its task id unchanged", () => {
  const rows = [verdict("W1-T9001"), verdict("PR-77", "a note under the PR number")];
  const questions = [{ task: "PR-77", answer: "an answer under the PR number", ts: "2026-12-20T10:00:00Z" }];
  assert.deepEqual(pendingAnswerForPr("W1-T9001", 77, rows, questions), { constraint: CONSTRAINT });
});
