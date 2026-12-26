import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, type OpenPrView } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync, pendingAnswerForPr } from "#src/lib/tick-read-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOTE = "keep the fallback context read-only";
const CONSTRAINT = `Operator marked this run "wrong": ${NOTE}`;
const NO_PLAN: Plan = { tasks: [], byId: new Map() };
const DAY_MS = 86_400_000;

// Keep the original same-day ordering while activity stays recent against the sweep's real clock.
function clockAt(hour: number): string {
  const yesterday = Math.floor(Date.now() / DAY_MS) * DAY_MS - DAY_MS;
  return new Date(yesterday + hour * 3_600_000).toISOString();
}

function verdict(key: string, note = NOTE): Record<string, unknown> {
  return { step: "operator_feedback", task_id: key, verdict: "wrong", note, ts: clockAt(10) };
}

function reviewRed(pendingAnswer: OpenPrView["pendingAnswer"]): OpenPrView {
  return {
    prNumber: 77, prUrl: "https://github.com/o/r/pull/77", headSha: "sha77", headRefName: "hand-fix",
    reviewState: "failure", checksState: "green", priorStrikes: 0, autoMergeArmed: false,
    unmetCriteria: [{ claim: "still unmet", proof: "unit test", met: false, reason: "not done", proof_exec: "executed_fail" }],
    lastActivityAt: clockAt(9), pendingAnswer,
  };
}

/** The pendingAnswer the production view builder derives for one taskless PR (no trailer, no task-bearing branch). */
async function builtPendingAnswer(rows: Record<string, unknown>[]): Promise<OpenPrView["pendingAnswer"]> {
  const dir = makeTempDir("pending-answer-for-pr");
  const ledger = join(dir, "ledger.ndjson");
  try {
    writeFileSync(ledger, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const listed = {
      number: 77, html_url: "https://github.com/o/r/pull/77", state: "open", draft: false, title: "fix: by hand", body: "",
      updated_at: clockAt(0), created_at: clockAt(0),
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function assertUnfiledPendingAnswer(): Promise<void> {
  const answer = pendingAnswerForPr(undefined, 77, [verdict("PR-77")], []);
  assert.equal(answer?.constraint, CONSTRAINT);
  assert.equal(deriveDisposition(reviewRed(undefined), DEFAULT_SWEEP_POLICY).reason.includes("answered"), false);
  const rearmed = deriveDisposition(reviewRed(answer), DEFAULT_SWEEP_POLICY);
  assert.equal(rearmed.disposition, "blocked-fixable");
  assert.match(rearmed.reason, /operator answered the clarification question/);
  assert.equal((await builtPendingAnswer([verdict("PR-77")]))?.constraint, CONSTRAINT, "the view builder reads it too");
  const dispatched = { step: "fix.dispatch", task_id: "PR-77", ts: clockAt(11) };
  assert.equal((await builtPendingAnswer([verdict("PR-77"), dispatched]))?.spent, true, "the PR-<n> fix round spends it");
  assert.equal(pendingAnswerForPr(undefined, 78, [verdict("PR-77")], []), undefined, "another PR's note is not read");
}

test("pendingAnswerForPr reads an unfiled PR's operator verdict recorded under PR-<n>", assertUnfiledPendingAnswer);

test("pendingAnswerForPr keys the run-unfiled sentinel to PR-<n>", () => {
  const rows = [verdict("PR-77"), verdict("unfiled", "another pull request's note")];
  const questions = [
    { task: "unfiled", answer: "another pull request's answer", ts: clockAt(10) },
    { task: "PR-77", answer: "use B", ts: clockAt(10) },
  ];
  assert.equal(pendingAnswerForPr("unfiled", 77, rows, questions)?.constraint, `${CONSTRAINT}\n\nuse B`);
  assert.equal(pendingAnswerForPr("unfiled", 78, rows, questions), undefined, "sentinel-keyed rows steer no PR");
});

test("pendingAnswerForPr reads a tasked PR under its task id unchanged", () => {
  const rows = [verdict("W1-T9001"), verdict("PR-77", "a note under the PR number")];
  const questions = [{ task: "PR-77", answer: "an answer under the PR number", ts: clockAt(10) }];
  assert.deepEqual(pendingAnswerForPr("W1-T9001", 77, rows, questions), { constraint: CONSTRAINT });
});

test("W1-T19051: test/sweep/key-the-tick-read-pending-answer-reader-by-pr-number-for-unfiled-prs.test.ts stays defused across 2027-01-03T00:00:00.000Z", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const crossing = Date.parse("2027-01-03T00:00:00.000Z");
  for (now of [crossing - 1, crossing, crossing + 1, crossing + 365 * DAY_MS]) {
    const age = now - Date.parse(reviewRed(undefined).lastActivityAt);
    assert.ok(age >= 0 && age < 2 * DAY_MS, "activity stays recent as the wall clock advances");
    await assertUnfiledPendingAnswer();
  }
});
