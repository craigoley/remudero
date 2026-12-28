import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync, pendingAnswerForPr } from "#src/lib/tick-read-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const HOUR = 3_600_000;
const START = Date.now() - 24 * HOUR;
const at = (hour: number): string => new Date(START + hour * HOUR).toISOString();
const LANE_HEAD = "run-PLAN-clarify-1790985475867";
const LANE_ID = "PLAN-clarify";

const verdict = (key: string, hour = 10): Row => ({ step: "operator_feedback", task_id: key, verdict: "wrong", note: "keep it read-only", ts: at(hour) });
/** A fix round's row as the rung writes it: its PR is named by `repair_pr_url`. */
const fixRound = (taskId: string, prNumber: number | undefined, hour = 11): Row => ({ step: "fix.dispatch", task_id: taskId, ts: at(hour),
  ...(prNumber === undefined ? {} : { repair_pr_url: `https://github.com/o/r/pull/${prNumber}` }) });

/** The answer the production view builder derives for one plan-only filing on a plan-lane branch. */
async function builtAnswer(t: TestContext, rows: Row[]): Promise<OpenPrView["pendingAnswer"]> {
  const dir = makeTempDir("lane-round-answer");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "ledger.ndjson");
  writeFileSync(ledger, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const listed = { number: 77, html_url: "https://github.com/o/r/pull/77", state: "open", draft: false, title: "chore(plan): file a task", body: "",
    updated_at: at(0), created_at: at(0), head: { ref: LANE_HEAD, sha: "sha77", repo: { full_name: "o/r" } } };
  const noPlan: Plan = { tasks: [], byId: new Map() };
  const views = await buildOpenPrViewsAsync("o", "r", ledger, {
    requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [], readMainPlan: () => noPlan, fetchCiFailureEvidence: () => [],
    fetchAsync: async (args) => {
      const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
      if (path.includes("/pulls?")) return path.includes("state=open") ? [listed] : [];
      if (path.includes("/issues?")) return [];
      if (path.includes("/check-runs")) return { check_runs: [] };
      if (path.endsWith("/status")) return { statuses: [] };
      if (path.includes("/files")) return [{ filename: "plan/tasks.d/W1-T1-a-new-task.yaml" }];
      return /\/pulls\/77$/.test(path) ? { ...listed, mergeable_state: "clean" } : {};
    },
  });
  assert.equal(views.length, 1, "positive control: the PR was built");
  assert.equal(views[0]!.taskId, undefined, "positive control: a plan-only filing resolves no task id");
  return views[0]!.pendingAnswer;
}

test("W1-T19497 criterion 1: a lane-keyed fix round naming a taskless plan-lane PR spends its answer", () => {
  const rows = [verdict("PR-77"), fixRound(LANE_ID, 77)];
  assert.equal(pendingAnswerForPr(undefined, 77, rows, [], LANE_HEAD)?.spent, true);
  assert.equal(pendingAnswerForPr("unfiled", 77, rows, [], LANE_HEAD)?.spent, true, "the shared sentinel reads the same PR key");
});

test("W1-T19497 criterion 2: the view builder marks a plan-lane PR's answer spent after its lane fix round", async (t) => {
  const live = await builtAnswer(t, [verdict("PR-77")]);
  assert.match(live?.constraint ?? "", /keep it read-only/);
  assert.equal(live?.spent, undefined, "positive control: the answer is live before the round");
  assert.equal((await builtAnswer(t, [verdict("PR-77"), fixRound(LANE_ID, 77)]))?.spent, true);
});

test("W1-T19497 criterion 3: a lane round naming another PR leaves this PR's answer live", () => {
  for (const other of [78, undefined]) {
    const answer = pendingAnswerForPr(undefined, 77, [verdict("PR-77"), fixRound(LANE_ID, other)], [], LANE_HEAD);
    assert.ok(answer, String(other));
    assert.equal(answer.spent, undefined, String(other));
  }
  // The newest lane round names another PR; this PR's own earlier round still spent its answer.
  const mixed = [verdict("PR-77"), fixRound(LANE_ID, 77, 11), fixRound(LANE_ID, 78, 12)];
  assert.equal(pendingAnswerForPr(undefined, 77, mixed, [], LANE_HEAD)?.spent, true);
});

test("W1-T19497 criterion 4: a PR-<n> fix dispatch still spends the taskless answer", () => {
  const rows = [verdict("PR-77"), fixRound("PR-77", undefined)];
  assert.equal(pendingAnswerForPr(undefined, 77, rows, [], LANE_HEAD)?.spent, true);
  assert.equal(pendingAnswerForPr(undefined, 77, rows, [])?.spent, true);
});

test("W1-T19497 criterion 5: a tasked PR's answer still reads under its task id", () => {
  const rows = [verdict("W1-T9001"), verdict("PR-77", 9), fixRound(LANE_ID, 77)];
  const answer = pendingAnswerForPr("W1-T9001", 77, rows, [], LANE_HEAD);
  assert.match(answer?.constraint ?? "", /keep it read-only/);
  assert.equal(answer?.spent, undefined, "a lane round is not the task's round");
  assert.equal(pendingAnswerForPr("W1-T9001", 77, [...rows, fixRound("W1-T9001", 77)], [], LANE_HEAD)?.spent, true);
});

test("W1-T19497 criterion 6: an answer newer than a lane-keyed round stays live", () => {
  const rows = [fixRound(LANE_ID, 77, 8), verdict("PR-77", 10)];
  assert.equal(pendingAnswerForPr(undefined, 77, rows, [], LANE_HEAD)?.spent, undefined);
  assert.equal(pendingAnswerForPr(undefined, 77, [...rows, fixRound(LANE_ID, 77, 11)], [], LANE_HEAD)?.spent, true, "the round it re-arms spends it");
});

test("W1-T19497 criterion 7: a taskless non-lane branch still spends under PR-<n> alone", () => {
  for (const head of ["hand-fix", "run-unfiled-1790985475867", undefined]) {
    assert.equal(pendingAnswerForPr(undefined, 77, [verdict("PR-77"), fixRound(LANE_ID, 77)], [], head)?.spent, undefined, String(head));
    assert.equal(pendingAnswerForPr(undefined, 77, [verdict("PR-77"), fixRound("PR-77", 77)], [], head)?.spent, true, String(head));
  }
});
