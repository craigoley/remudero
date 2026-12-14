// W1-T16896 — OBSERVED 2026-12-14 on the core daemon: three fresh PASSes (#22226, #22207, #22229) were updated from main by
// the direct-merge preflight within 1-2 min, and each new head (own diff unchanged, so the reuse rule kept the verdict and
// asked only for discrimination) queued as brand-new work behind every waiting full review. Eleven such heads sat
// unadmitted while new full reviews started. A head with no new work since its verdict keeps its judged head's place.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SWEEP_POLICY, lightPassReviewQueuedAt, selectReviewAdmissions, type OpenPrView } from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-14T17:45:00Z");

function pr(prNumber: number, extra: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headSha: `head-${prNumber}`, headRefName: `run-W1-T${prNumber}-1`, lastActivityAt: new Date(NOW).toISOString(),
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    mergeState: "clean", changedFiles: ["src/subject.ts"], ...extra };
}

function eligibleAt(prNumber: number, headSha: string, ts: string): Record<string, unknown> {
  return { ts, step: "sweep.review_eligible", pr_number: prNumber, head_sha: headSha,
    review_key: `key-${prNumber}-${headSha}`, surface: "full" };
}

/** #22226's shape: PASSed at `passed-1`, then a branch update merged main into it as `refreshed-1`. */
const PASSED = 1689601;
const WAITING = 1689602;
const reuseInputs = (own: string, base: string): Partial<OpenPrView> => ({
  reviewedHeadSha: "passed-1", reviewedOwnDiffDigest: "own-a", currentOwnDiffDigest: own,
  reviewedMergeBaseSha: "base-1", currentMergeBaseSha: base,
  reviewedContractDigest: "contract-a", currentContractDigest: "contract-a",
});
const rows = [
  eligibleAt(PASSED, "first-1", "2026-12-14T14:00:00Z"),
  eligibleAt(PASSED, "passed-1", "2026-12-14T15:00:00Z"),
  { ts: "2026-12-14T17:31:43Z", step: "review.posted", state: "success", pr_number: PASSED, head_sha: "passed-1" },
  { ts: "2026-12-14T17:33:06Z", step: "automerge.direct_merge_updated", pr_number: PASSED, prior_head_sha: "passed-1",
    reason: "main_changed_own_files" },
  eligibleAt(WAITING, `head-${WAITING}`, "2026-12-14T16:00:00Z"),
  eligibleAt(PASSED, "refreshed-1", "2026-12-14T17:40:00Z"),
];
const deps = { ledgerPath: "ledger.ndjson", now: () => NOW, readLedger: () => rows };
const waiting = pr(WAITING, { createdAt: "2026-12-14T16:00:00Z", headSha: `head-${WAITING}` });
const order = (prs: readonly OpenPrView[]): number[] =>
  selectReviewAdmissions(prs, DEFAULT_SWEEP_POLICY, NOW, undefined, prs.length, undefined, undefined,
    lightPassReviewQueuedAt(deps)).spawning.map((p) => p.prNumber);

test("W1-T16896 criterion 1: a passed head refreshed from main queues where its judged head queued, ahead of later work", () => {
  const refreshed = pr(PASSED, { createdAt: "2026-12-14T12:00:00Z", headSha: "refreshed-1", ...reuseInputs("own-a", "base-2") });
  assert.equal(lightPassReviewQueuedAt(deps)(refreshed), "2026-12-14T15:00:00Z");
  assert.deepEqual(order([waiting, refreshed]), [PASSED, WAITING]);
});

test("W1-T16896 criterion 2: a head whose verdict is reused outright keeps the same place", () => {
  const reused = pr(PASSED, { createdAt: "2026-12-14T12:00:00Z", headSha: "refreshed-1", ...reuseInputs("own-a", "base-1") });
  assert.equal(lightPassReviewQueuedAt(deps)(reused), "2026-12-14T15:00:00Z");
});

test("W1-T16896 criterion 3: a head whose own diff changed is new work and queues as a new input", () => {
  const changed = pr(PASSED, { createdAt: "2026-12-14T12:00:00Z", headSha: "refreshed-1", ...reuseInputs("own-b", "base-2") });
  assert.equal(lightPassReviewQueuedAt(deps)(changed), new Date(NOW).toISOString());
  assert.deepEqual(order([waiting, changed]), [WAITING, PASSED]);
});
