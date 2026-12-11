import assert from "node:assert/strict";
import { test } from "node:test";

import { reviewDispatchModeFor, reviewReuseShortfall, reviewReuseVerdict, type OpenPrView } from "#src/lib/sweep.js";

const READ = {
  reviewedOwnDiffDigest: "own-a", currentOwnDiffDigest: "own-a",
  reviewedMergeBaseSha: "base-1", currentMergeBaseSha: "base-2",
  reviewedHeadSha: "head-1", reviewedContractDigest: "contract-v1:a", currentContractDigest: "contract-v1:a",
};

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: 21984, prUrl: "https://github.com/craigoley/remudero/pull/21984", headSha: "head-2",
    isDependabot: false, autoMergeArmed: false, reviewState: "none", checksState: "pending", reviewOrphanedByPush: true,
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(), ...READ, ...over };
}

test("W1-T16616 criterion 1: an orphaned head that cannot reuse names the unread inputs or the digest that differs", () => {
  assert.deepEqual(reviewReuseShortfall(view({ currentContractDigest: undefined })), { reuse_unread: ["currentContractDigest"] });
  assert.deepEqual(reviewReuseShortfall(view({ currentOwnDiffDigest: undefined, currentMergeBaseSha: undefined })),
    { reuse_unread: ["currentOwnDiffDigest", "currentMergeBaseSha"] });
  assert.deepEqual(reviewReuseShortfall(view({ currentContractDigest: "contract-v1:b" })), { reuse_refused: "contract" });
  assert.deepEqual(reviewReuseShortfall(view({ currentOwnDiffDigest: "own-b" })), { reuse_refused: "own-diff" });
  assert.equal(reviewReuseShortfall(view()), undefined, "a reusable head has no shortfall");
});

test("W1-T16616 criterion 2: invariant:dispatch-unchanged — the reuse decision is as before, and a head no push orphaned names nothing", () => {
  assert.equal(reviewReuseShortfall(view({ reviewOrphanedByPush: false, currentContractDigest: undefined })), undefined);
  assert.equal(reviewReuseShortfall(view({ reviewOrphanedByPush: undefined })), undefined);
  assert.deepEqual(reviewReuseVerdict(view()), { kind: "discriminate-only", judgedHeadSha: "head-1" });
  assert.deepEqual(reviewReuseVerdict(view({ currentContractDigest: undefined })), { kind: "full-review" });
  assert.deepEqual(reviewDispatchModeFor(view(), "post-review"), { kind: "discriminate-only", judgedHeadSha: "head-1" });
  assert.deepEqual(reviewDispatchModeFor(view({ currentMergeBaseSha: undefined }), "post-review"), { kind: "full-review" });
});
