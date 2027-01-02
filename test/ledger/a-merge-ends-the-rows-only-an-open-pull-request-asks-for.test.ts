/**
 * W1-T20685 — A MERGE ENDS THE ROWS THAT ONLY AN OPEN PULL REQUEST ASKS FOR.
 *
 * On 2027-01-01 core's live log carried 0.9 MB of rows of 15 more steps about pull requests that had ended. Each live reader of
 * these steps looks its rows up by an open pull request, its head or its url. Nothing but the newest-200 count ended them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { retainedStepEnd } from "#src/lib/ledger.js";
import * as carry from "#src/lib/ledger-carry.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const url = (number: number) => `https://github.com/o/r/pull/${number}`;
const about = (number: number, step: string, hours = 1, extra: Row = {}): Row =>
  ({ step, ts: new Date(NOW - hours * 3_600_000).toISOString(), pr_url: url(number), pr_number: number, ...extra });
const merged: Row = { step: "sweep.merged_prs", repo: "o/r", merged: [1] };
const kept = (rows: Row[]) => carry.pruneCarriedRows(rows.map((json) => ({ step: json.step as string, json })), NOW)
  .filter(({ step }) => step !== merged.step).map(({ json }) => `${String(json!.step)}#${String(json!.pr_number)}`);

const STEPS = ["sweep.fix.claim_yielded", "automerge.direct_merge_updated", "sweep.update_branch.updated", "sweep.update_branch.attempted",
  "sweep.update_branch.pending_guard", "sweep.update_head_confirmed", "fix.live_round_resumed", "sweep.task_hold_comment",
  "sweep.contract_amended.refresh", "sweep.head_contract_refresh.attempted", "sweep.repeat_review_held", "sweep.repeat_review_hold_ended",
  "sweep.ci_gate_reaggregated", "sweep.base_red.stood_down"];

test("W1-T20685: these rows leave with the merge, and each step says so", () => {
  const rows = STEPS.flatMap((step) => [about(1, step), about(1, step, 1, { pr_url: undefined }), about(2, step)]);
  assert.deepEqual(kept([...rows, merged]), STEPS.map((step) => `${step}#2`));
  assert.deepEqual(STEPS.filter((step) => retainedStepEnd(step) !== "merge"), []);
});

test("W1-T20685: a checked stop leaves two days after its check, once its pull request has merged", () => {
  const check = (number: number, hours: number, decided_by: string) => about(number, "risk_judge.stop_checked", hours, { decided_by,
    ...(decided_by === "main_check" ? { pr_url: undefined, pull_request: `o/r#${number}` } : {}) });
  const rows = [check(1, 49, "second_opinion"), check(1, 47, "second_opinion"), check(2, 49, "second_opinion"), check(3, 49, "main_check"), check(3, 47, "main_check")];
  assert.deepEqual(kept([...rows, merged]), ["risk_judge.stop_checked#1", "risk_judge.stop_checked#2", "risk_judge.stop_checked#3"]);
});

test("W1-T20685: invariant: a closed pull request keeps these rows, and a round's own history outlives its merge", () => {
  const rows = [...STEPS.map((step) => about(4, step)), about(1, "fix.dispatch"), about(1, "fix.review"), about(1, "fix.stood_down"),
    about(1, "fix.scope_amendment"), about(1, "review.plan_only_reviewed")];
  const names = rows.map((row) => `${String(row.step)}#${String(row.pr_number)}`);
  assert.deepEqual(kept([...rows, about(1, "verdict.merged", 0)]).filter((name) => !name.startsWith("verdict")), names);
});
