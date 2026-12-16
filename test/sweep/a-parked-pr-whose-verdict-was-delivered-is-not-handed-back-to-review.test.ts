import assert from "node:assert/strict";
import { test } from "node:test";

import type { OpenIssue } from "#src/lib/escalate.js";
import { PARKED_PR_REMEDY_STEP, parkedPrRemedy, type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

// OBSERVED 2026-12-15 on core #22288: a review FAIL with nothing unmet and nothing red was parked; the fix-on-pr remedy
// answered post-review, but the post-review arm dedups a head whose verdict was already delivered (W1-T254). The sweep
// re-decided that no-op 141 times over six hours (acted=false each time) and opened nothing.

const PR = 16958, PR_URL = `https://github.com/o/r/pull/${PR}`, TASK = "W1-T916958";
const HEAD = "c".repeat(40), DIGEST = "v2:" + "d".repeat(64);
const NOW = Date.parse("2026-12-15T12:00:00Z");

function failedPr(): OpenPrView {
  return { prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1`, isPlanFiling: false,
    autoMergeArmed: false, priorStrikes: 0, lastActivityAt: new Date(NOW - 3_600_000).toISOString(), checksState: "green",
    reviewState: "failure", reviewInputDigest: DIGEST, unmetCriteria: [], body: "A decision.\n\nRemudero-Task: " + TASK } as OpenPrView;
}

function fixture(delivered: boolean) {
  const rows: Record<string, unknown>[] = delivered
    ? [{ ts: new Date(NOW - 3_000_000).toISOString(), step: "review.posted", task_id: TASK, pr_url: PR_URL,
      head_sha: HEAD, review_input_digest: DIGEST, state: "failure", reasons: [] }]
    : [];
  const asked: string[] = [];
  const open: OpenIssue[] = [];
  const host: ParkedPrHost = {
    planFilingTarget: { owner: "o", repo: "r", checkoutDir: "/unused" },
    readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }),
    reserveTaskId: () => "W1-T9169581", landTaskFiles: async () => ({ prUrl: "https://github.com/o/r/pull/99" }), closePr: async () => {},
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t16958", runId: "w1-t16958", now: () => NOW, readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); }, arm: () => {}, close: () => {}, dispatchFix: () => {},
    escalate: (pr, reason) => {
      asked.push(reason);
      open.push({ number: asked.length, title: "[BLOCKED] clarification", url: `https://github.com/o/r/issues/${asked.length}`,
        body: `**Task:** ${TASK}\n**Class:** BLOCKED\n${pr.prUrl}\n**Head:** ${pr.headSha}\n**Cause:** review\n` });
    },
    readOpenEscalations: async () => open, parkedPr: host,
  } as SweepDeps;
  return { rows, asked, pass: () => runSweep([failedPr()], deps, DEFAULT_SWEEP_POLICY),
    disposed: () => rows.filter(r => r.step === "sweep.disposed" && r.pr_number === PR),
    remedies: () => rows.filter(r => r.step === PARKED_PR_REMEDY_STEP) };
}

test("W1-T16958 criterion 1: fix-on-pr on a head whose verdict was delivered waits, and an unchanged next pass opens one needs-human issue instead of re-deciding post-review", async () => {
  const facts = { unmetCriteria: [], redChecks: [], isPlanFiling: false, reviewDelivered: true };
  assert.match(parkedPrRemedy(facts).reason, /already delivered, so no review runs again/);

  const f = fixture(true);
  await f.pass();
  const first = f.disposed().at(-1)!;
  assert.equal(first.disposition, "wait", String(first.reason));
  assert.match(String(first.reason), /parked-pr remedy fix-on-pr \(W1-T12709\).*already delivered/);
  assert.equal(f.asked.length, 0, "the first pass takes the remedy and opens nothing");

  await f.pass();
  assert.equal(f.asked.length, 1, "the unchanged next pass leaves no remedy, so one needs-human issue is opened");
  assert.match(String(f.disposed().at(-1)!.reason), /not taken again \(W1-T13361\)/);

  await f.pass();
  assert.equal(f.asked.length, 1, "a third unchanged pass opens no second issue");
  assert.equal(f.disposed().filter(r => r.disposition === "post-review").length, 0, "no pass hands the head back to review");
});

test("W1-T16958 criterion 2: with no delivered verdict for the head, fix-on-pr still hands the pull request to review", async () => {
  const facts = { unmetCriteria: [], redChecks: [], isPlanFiling: false };
  assert.equal(parkedPrRemedy(facts).reason, "nothing is unmet and nothing is red, so the stalled stage or review runs again on the pull request");
  const f = fixture(false);
  await f.pass();
  assert.equal(f.asked.length, 0);
  assert.equal(f.disposed().some(r => r.disposition === "wait" && /already delivered/.test(String(r.reason))), false);
});
