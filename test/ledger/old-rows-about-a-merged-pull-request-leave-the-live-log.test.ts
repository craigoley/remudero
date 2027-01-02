/**
 * W1-T20691 — SLOW FIX AND REVIEW ROWS LEAVE THE LIVE LOG THREE DAYS AFTER THEY WERE WRITTEN, ONCE THEIR PULL REQUEST HAS MERGED.
 *
 * OBSERVED 2027-01-01 on core: 1.5 MB of the rows a rotation carried were over three days old and about merged pull requests. The
 * steps below are written 2 to 15 times a day and only the newest-200 cap ended them, so they were still filling up. Their
 * readers ask about an open pull request or one head; a refusal amendment asks for a task's last three days.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import * as carry from "#src/lib/ledger-carry.js";
import * as ledger from "#src/lib/ledger.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2027-01-01T12:00:00.000Z"), REPO = "o/r";
const ts = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const row = (step: string, number: number, hoursAgo: number, extra: Row = {}): Row =>
  ({ step, ts: ts(hoursAgo), pr_url: `https://github.com/${REPO}/pull/${number}`, ...extra });
const merged: Row = { step: "sweep.merged_prs", ts: ts(0), repo: REPO, merged: [1] };
const kept = (rows: Row[]): Row[] => carry.pruneCarriedRows(rows.map((json) => ({ step: json.step as string, json })), NOW).map(({ json }) => json!);

test("W1-T20691: three days after they were written, the listed rows of a merged pull request leave", () => {
  assert.ok(carry.AGED_AFTER_MERGE_STEPS.size > 0, "control: the list names steps");
  for (const step of carry.AGED_AFTER_MERGE_STEPS) {
    const fresh = row(step, 1, 71);
    assert.deepEqual(kept([merged, row(step, 1, 73), { step, ts: ts(73), pr_number: 1 }, fresh]), [merged, fresh], step);
    assert.equal(ledger.retainedStepEnd(step), "merge", step);
    assert.ok(carry.stepEndsAtMerge(step), `${step}: the sweep's list names the merged pull requests these rows are about`);
  }
});

test("W1-T20691: invariant: old rows of a pull request that has not merged stay, and so do the rows a repair's end is read from", () => {
  const steps = ["fix.needs_design", "fix.exhausted", "fix.base_refreshed", "review.post_refused", "review.semantic_incomplete"];
  const open = steps.map((step) => row(step, 2, 300));
  const closed = [...steps.map((step) => row(step, 3, 300)), { step: "pr.terminal", ts: ts(200), pr_url: `https://github.com/${REPO}/pull/3`, state: "closed" }];
  const end = ["fix.review", "fix.ci_not_green", "fix.resolved", "fix.commit_refused", "fix.stood_down", "risk_judge.escalated", "verdict"]
    .map((step) => row(step, 1, 300, { task_id: "W1-T1" }));
  const rows = [merged, ...open, ...closed, ...end];
  assert.deepEqual(kept(rows), rows);
});
