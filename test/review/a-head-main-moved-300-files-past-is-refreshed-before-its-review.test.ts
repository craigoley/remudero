import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import * as arm from "#src/lib/arm-auto-merge.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { OwnFilesReadings } from "#src/lib/plan-pr-merge-safety.js";
import { HOLD_PR as PR, HOLD_PR_URL as PR_URL, holdInstance } from "#test/helpers/review-head-hold-fixture.js";

type Row = Record<string, unknown>;

const HEAD = "3c".repeat(20);
const OWN = "src/lib/worker-provider.ts";
/** What GitHub's compare shows of a longer list: 300 files, none of them this pull request's own (#23101, 2026-12-21). */
const CUT_SHORT: OwnFilesReadings = { prFiles: [OWN],
  mainFiles: { files: Array.from({ length: 300 }, (_, i) => `docs/page-${i}.md`), truncated: true } };

/** Both askers of the own-files rule over one world: the ask before a review, and the arm step after a PASS. */
function world(t: TestContext, over: { readings?: OwnFilesReadings; behindBy?: number; held?: string } = {}) {
  const { ledgerPath } = holdInstance(t);
  const rows: Row[] = [];
  const updates: string[] = [];
  const unexpected = (): never => { throw new Error("nothing is armed or merged here"); };
  const deps = { headSha: async () => HEAD, ledgerLines: () => rows, readMergeFacts: async () => ({ mergeable: "MERGEABLE", behindBy: over.behindBy ?? 184 }),
    readOwnFiles: async () => over.readings ?? CUT_SHORT, readPlanTouch: async () => "untouched",
    updateBranch: async (url: string) => { updates.push(url); return { ok: true }; },
    armAuto: unexpected, mergeDirect: unexpected, disableAuto: unexpected, say: () => {} } as unknown as arm.ArmDeps<true>;
  const ctx = { prUrl: PR_URL, taskId: `PR-${PR}`, headSha: HEAD, ledgerPath, headRefName: "run-W1-T15493-1797731453531",
    log: (step: string, extra?: Row) => { rows.push({ step, ...extra }); } };
  return { rows, updates,
    beforeReview: () => withLiveWritesAllowed(() => arm.refreshHeadBeforeReview({ ...ctx, heldBecause: async () => over.held }, () => deps)),
    afterPass: () => withLiveWritesAllowed(() => arm.attemptArmAsync(PR_URL, deps, HEAD)) };
}

test("W1-T17748 criterion 1: a head main moved 300 files past is refreshed before its review", async (t) => {
  const w = world(t);
  assert.deepEqual(await w.beforeReview(), { outcome: "refreshed", updated: true, cause: "unread", files: [] });
  assert.deepEqual(w.updates, [PR_URL], "one update");
  const row = w.rows.find((r) => r.step === "automerge.direct_merge_updated");
  assert.equal(row?.before_review, true);
  assert.equal(row.own_files_cause, "unread");
  assert.equal(row.prior_head_sha, HEAD);
});

test("W1-T17748 criterion 2: the ask before a review and the arm after a pass rule that head alike", async (t) => {
  const passed = world(t);
  assert.equal((await passed.afterPass()).outcome, "direct-merge-updated", "the arm would have replaced the reviewed head");
  const asked = world(t);
  assert.equal((await asked.beforeReview()).outcome, "refreshed", "so no reviewer is spent on it");
});

test("W1-T17748 criterion 3: a failed read, a held head and an up-to-date head are reviewed as before", async (t) => {
  const reviewed: Array<[string, Parameters<typeof world>[1]]> = [
    ["main's list failed to read", { readings: { error: "read ECONNRESET" } }],
    ["main's list is missing", { readings: { prFiles: [OWN] } }],
    ["the pull request's own list is cut short", { readings: { mainFiles: { files: [OWN], truncated: false } } }],
    ["another writer holds the head", { held: "a check is red at this head" }],
    ["the refreshed head, level with main", { behindBy: 0 }],
  ];
  for (const [label, over] of reviewed) {
    const w = world(t, over);
    assert.notEqual((await w.beforeReview()).outcome, "refreshed", label);
    assert.deepEqual([w.updates, w.rows], [[], []], `${label}: no update and no row`);
  }
});
