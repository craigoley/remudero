/**
 * W1-T18043 — the sweep narrows the arm's ledger to one PR's reviews, so the own-file hold never saw that its holder
 * had passed, and W1-T17881's go-ahead could not happen. These drive the arm with the sweep's own ledger reads.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { armAutoMergeDetailed, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { OWN_FILES_HOLD_MIN_LAPS } from "#src/lib/own-files-hold.js";
import { armLedgerDepsForPr } from "#src/lib/sweep.js";

type Row = Record<string, unknown>;
const pr = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
const HOLDER = pr(23243);
const READY = pr(23220);
const OLD = "a1".repeat(20);
const HEAD = "b2".repeat(20);
const SHARED = "src/run-task.ts";
const NOW = Date.parse("2026-12-22T23:53:00Z");
const MIN = 60_000;
const iso = (at: number): string => new Date(at).toISOString();
const posted = (prUrl: string, head: string, at: number, state = "success"): Row =>
  ({ step: "review.posted", ts: iso(at), pr_url: prUrl, head_sha: head, state, capped: false, plan_only: false });

/** The holder passed at OLD, main changed the shared file, and its refreshed head has no review yet. */
function ledger(holderState = "success"): Row[] {
  const laps = Array.from({ length: OWN_FILES_HOLD_MIN_LAPS }, (_, i) => {
    const at = NOW - (i + 2) * 120 * MIN;
    return [{ ts: iso(at), step: "automerge.direct_merge_updated", pr_url: pr(21000 + i), prior_head_sha: OLD },
      { ts: iso(at + 60 * MIN), step: "automerge.armed", pr_url: pr(21000 + i) }];
  }).flat().sort((a, b) => a.ts.localeCompare(b.ts));
  return [...laps, posted(HOLDER, OLD, NOW - 45 * MIN, holderState),
    { ts: iso(NOW - 38 * MIN), step: "automerge.direct_merge_updated", pr_url: HOLDER, prior_head_sha: OLD,
      reason: "main_changed_own_files", own_files_cause: "overlap", own_files: [SHARED] },
    posted(READY, HEAD, NOW - 27 * MIN)];
}

function arm(rows: Row[]) {
  const calls: string[] = [];
  const deps: ArmDeps = {
    ...armLedgerDepsForPr(() => rows, READY),
    headSha: () => HEAD, isMerged: () => false, disableAuto: () => {}, say: () => {},
    armAuto: () => { throw new Error("Pull request is in clean status"); },
    mergeDirect: () => { calls.push("merge"); },
    updateBranch: () => { calls.push("refresh"); return { ok: true }; },
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 2, mergeableState: "clean" }),
    readPlanTouch: () => "untouched",
    readOwnFiles: () => ({ prFiles: [SHARED], mainFiles: { files: [], truncated: false } }),
  };
  return { result: armAutoMergeDetailed(READY, "W1-T17901", deps), calls };
}

test("W1-T18043 criterion 1: the sweep's arm lets a ready pull request go ahead of a holder that passed and waits for its re-check", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { result, calls } = arm(ledger());
  assert.equal(result.outcome, "direct-merged");
  assert.deepEqual(calls, ["merge"]);
});

test("W1-T18043 criterion 2: invariant:unpassed-holder-keeps-its-files — a holder whose earlier head failed its review is not passed", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const { result, calls } = arm(ledger("failure"));
  assert.equal(result.directMergePreflight?.ownFilesHeldBy, HOLDER);
  assert.deepEqual(calls, []);
});

test("W1-T18043 criterion 3: invariant:gate-reads-one-pr — the verdict gate still sees no other pull request's review", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const rows = ledger();
  const reads = armLedgerDepsForPr(() => rows, READY);
  assert.deepEqual(reads.ledgerLines().filter((row) => row.step === "review.posted").map((row) => row.pr_url), [READY]);
  assert.equal(reads.holdLedgerLines?.().length, rows.length);
  // With no review of its own, another pull request's pass never arms it.
  const { calls } = arm(rows.filter((row) => row.step !== "review.posted" || row.pr_url !== READY));
  assert.deepEqual(calls, []);
});
