/**
 * W1-T15862 — a review pass never arms or merges a field-trials/ head.
 *
 * OBSERVED 2026-12-02: W1-T15768 let the review lane reach site #302 (field-trials/daily-field-note). Its PASS went
 * through armIfVerdictPermitsAsync, which had no owner-merge-only check: one automerge.armed row (lane review) and
 * GitHub merged_at 17:26:54Z by the fleet, with no owner merge. Only the sweep's own arm effect refused the head.
 *
 * INVARIANT review-pass-never-merges-owner-head: the review verdict arm refuses every owner-merge-only head before
 * its effector runs, and leaves every other head's arm unchanged.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { armIfVerdictPermits, armIfVerdictPermitsAsync, isOwnerMergeOnlyHead } from "#src/lib/arm-auto-merge.js";
import { isOwnerMergeOnlyHead as sweepIsOwnerMergeOnlyHead } from "#src/lib/sweep.js";
import { SITE_IMPORT_BRANCH } from "#src/lib/field-trials-site-import.js";

const PASS = { state: "success", capped: false, planOnly: false } as const;
const ctx = (headRefName: string | undefined, rows: [string, Record<string, unknown>][]) => ({
  prUrl: "https://github.com/craigoley/remudero-site/pull/302", taskId: "PR-302", headSha: "b".repeat(40),
  ledgerPath: join(tmpdir(), "w1-t15862-unused-ledger.ndjson"), headRefName,
  log: (step: string, extra: Record<string, unknown> = {}) => void rows.push([step, extra]), repoMode: "live" as const,
});

test("W1-T15862 criterion 1: a review pass on the field-note import head never reaches the arm", async () => {
  for (const sync of [false, true]) {
    const rows: [string, Record<string, unknown>][] = [];
    const calls: string[] = [];
    const arm = (prUrl: string) => { calls.push(prUrl); return "armed" as const; };
    const outcome = sync ? armIfVerdictPermits(PASS, ctx(SITE_IMPORT_BRANCH, rows), { arm, ledgerLines: () => [] })
      : await armIfVerdictPermitsAsync(PASS, ctx(SITE_IMPORT_BRANCH, rows), { arm, ledgerLines: () => [] });
    assert.equal(outcome, "skipped", `sync=${sync}`);
    assert.deepEqual(calls, [], "the effector never runs: no arm, no direct merge");
    const skipped = rows.find(([step]) => step === "automerge.arm_skipped")?.[1];
    assert.equal(skipped?.outcome, "hold-refused");
    assert.equal(skipped?.head_ref, SITE_IMPORT_BRANCH);
    assert.ok(!rows.some(([step]) => step === "automerge.armed"));
  }
});

test("W1-T15862: every other head's review pass still arms, and the sweep shares the one head test", async () => {
  for (const head of ["run-W1-T1-1", "claude/x", "main-field-trials/x", undefined]) {
    const rows: [string, Record<string, unknown>][] = [];
    const calls: string[] = [];
    const outcome = await armIfVerdictPermitsAsync(PASS, ctx(head, rows), { arm: url => { calls.push(url); return "armed"; }, ledgerLines: () => [] });
    assert.equal(outcome, "armed", `head ${head}`);
    assert.equal(calls.length, 1);
  }
  assert.equal(sweepIsOwnerMergeOnlyHead, isOwnerMergeOnlyHead, "sweep.ts re-exports the same function");
  assert.equal(isOwnerMergeOnlyHead(SITE_IMPORT_BRANCH), true);
});
