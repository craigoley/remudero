// W1-T17030: `rmd review` refreshes a head whose own files main changed BEFORE any reviewer runs on it (W1-T17021).
// That refresh wrote the same `automerge.direct_merge_updated` row as the arm step's refresh after a PASS, so it
// started an own-file hold (W1-T17010): a pull request nobody had passed made a passed one on the same file wait with
// reason own_files_held. The early refresh's row now says so through `before_review`, and the hold reads that field.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import * as arm from "#src/lib/arm-auto-merge.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { measuredRefreshLapsMs, OWN_FILES_HOLD_MIN_LAPS, ownFilesHoldFor } from "#src/lib/own-files-hold.js";
import { ownFilesRefreshCounts } from "#src/lib/plan-pr-merge-safety.js";
import { holdInstance } from "#test/helpers/review-head-hold-fixture.js";

type Row = Record<string, unknown>;

const EARLY = "https://github.com/craigoley/remudero/pull/22801";
const PASSED = "https://github.com/craigoley/remudero/pull/22802";
const EARLY_HEAD = "e1".repeat(20);
const PASSED_HEAD = "a2".repeat(20);
const OWN = "src/lib/own-files-hold.ts";
const EARLY_FILES = [OWN, "test/github/an-early-head.test.ts"];
const PASSED_FILES = [OWN, "test/github/a-passed-head.test.ts"];
const CLEAN = "Pull request is in clean status";
const NOW = Date.parse("2026-12-18T09:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const unexpected = (): never => { throw new Error("no arm or merge is asked of a head before its review"); };

/** `n` settled laps of other PRs, so the hold has a measured expiry: a refresh, then the PR armed an hour later. */
function laps(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => {
    const url = `https://github.com/craigoley/remudero/pull/${21000 + i}`;
    const at = NOW - 3 * 24 * 60 * MIN + i * 120 * MIN;
    return [
      { ts: iso(at), step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "baseline", pr_url: url, prior_head_sha: `l${i}` },
      { ts: iso(at + 60 * MIN), step: "automerge.armed", pr_url: url },
    ];
  }).flat();
}

/** The rows the production early refresh writes for EARLY at `at`, and its ruling, over `ledger`. */
async function refreshEarly(t: TestContext, at: number, ledger: Row[] = []) {
  const { ledgerPath } = holdInstance(t);
  const written: Row[] = [];
  const updates: string[] = [];
  const deps = {
    headSha: async () => EARLY_HEAD, ledgerLines: () => ledger,
    readMergeFacts: async () => ({ mergeable: "MERGEABLE", behindBy: 3 }),
    readOwnFiles: async () => ({ prFiles: EARLY_FILES, mainFiles: { files: [OWN], truncated: false } }),
    readPlanTouch: async () => "untouched", updateBranch: async (url: string) => { updates.push(url); return { ok: true }; },
    armAuto: unexpected, mergeDirect: unexpected, disableAuto: unexpected, say: () => {},
  } as unknown as arm.ArmDeps<true>;
  const ruling = await withLiveWritesAllowed(() => arm.refreshHeadBeforeReview({ prUrl: EARLY, taskId: "PR-22801", headSha: EARLY_HEAD,
    ledgerPath, headRefName: "run-W1-T17030-early", heldBecause: async () => undefined,
    // W1-T17798: only a corrected task record still refreshes a head before its review.
    recordCorrection: async () => ({ state: "due", files: [OWN] }),
    log: (step, extra) => { written.push({ ts: iso(at), step, ...extra }); } }, () => deps));
  return { ruling, written, updates };
}

/** The arm step for a PR whose review PASSED, over `ledger`: GitHub calls it clean, so it merges unless something holds it. */
function armPassed(url: string, head: string, ledger: Row[], prFiles: string[], mainFiles: string[] = []) {
  const calls: string[] = [];
  const deps = {
    headSha: () => head, ledgerLines: () => ledger,
    armAuto: () => { calls.push("armAuto"); throw Object.assign(new Error("boom"), { stderr: CLEAN }); },
    mergeDirect: () => void calls.push("mergeDirect"), disableAuto: () => {}, isMerged: () => false,
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 2, mergeableState: "clean" }),
    updateBranch: () => { calls.push("updateBranch"); return { ok: true }; },
    readPlanTouch: () => "untouched",
    readOwnFiles: () => ({ prFiles, mainFiles: { files: mainFiles, truncated: false } }),
    say: () => {},
  } as unknown as arm.ArmDeps;
  return { result: arm.attemptArm(url, deps, head), calls };
}

const updatedRows = (rows: Row[]): Row[] => rows.filter((row) => row.step === "automerge.direct_merge_updated");

test("W1-T17030 criterion 1: a passed PR on a file an unreviewed PR's early refresh touched merges as if that refresh had not happened", async (t) => {
  const early = await refreshEarly(t, NOW - 20 * MIN);
  assert.equal(early.ruling.outcome, "refreshed");
  assert.deepEqual(early.updates, [EARLY], "positive control: the early refresh really updated the branch");
  assert.equal(updatedRows(early.written).length, 1, "and wrote its refresh row");
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const ledger = [...laps(OWN_FILES_HOLD_MIN_LAPS), ...early.written];

  assert.equal(ownFilesHoldFor(ledger, PASSED, PASSED_FILES, NOW).heldBy, undefined, "the early refresh holds nothing");
  const passed = armPassed(PASSED, PASSED_HEAD, ledger, PASSED_FILES);
  assert.notEqual(passed.result.directMergePreflight?.reason, "own_files_held", JSON.stringify(passed.result));
  assert.ok(passed.calls.includes("mergeDirect"), `the passed PR merges: ${JSON.stringify(passed.result)}`);
  const without = armPassed(PASSED, PASSED_HEAD, laps(OWN_FILES_HOLD_MIN_LAPS), PASSED_FILES);
  assert.deepEqual(passed, without, "exactly as with no early refresh in the ledger");
});

test("W1-T17030 criterion 2: the early refresh row says it was made before a review by its own field, and the hold reads that field", async (t) => {
  const early = await refreshEarly(t, NOW - 20 * MIN);
  const [row] = updatedRows(early.written);
  assert.equal(row?.before_review, true, `the early refresh's row carries before_review: ${JSON.stringify(row)}`);
  assert.deepEqual(row?.own_files, EARLY_FILES, "it still names the files a hold would read");
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const base = laps(OWN_FILES_HOLD_MIN_LAPS);
  // The field alone decides: the same row without it holds, and any prose the early refresh writes changes nothing.
  const { before_review: _field, ...unmarked } = row!;
  assert.equal(ownFilesHoldFor([...base, unmarked], PASSED, PASSED_FILES, NOW).heldBy?.prUrl, EARLY, "unmarked, the same row holds");
  const prose = early.written.find((r) => typeof r.decision_reason === "string")?.decision_reason;
  assert.match(String(prose), /no review ran/, "positive control: the early refresh's prose exists");
  assert.equal(ownFilesHoldFor([...base, { ...unmarked, decision_reason: prose, remedy_error: prose }], PASSED, PASSED_FILES, NOW).heldBy?.prUrl,
    EARLY, "prose saying no review ran starts a hold all the same");
  assert.equal(ownFilesHoldFor([...base, { ...row!, reason: "main_changed_own_files" }], PASSED, PASSED_FILES, NOW).heldBy, undefined);

  // The arm step's own refresh after a PASS, through the production attribution, carries no such field.
  t.mock.timers.reset();
  const after = armPassed(EARLY, EARLY_HEAD, [], EARLY_FILES, [OWN]);
  assert.equal(after.result.outcome, "direct-merge-updated");
  const logged: Row[] = [];
  arm.logArmAttribution((step, extra) => { logged.push({ step, ...extra }); }, after.result.outcome, EARLY, "PR-22801", "review", {},
    undefined, after.result.directMergePreflight);
  const [armRow] = updatedRows(logged);
  assert.equal(armRow?.own_files_cause, "overlap");
  assert.equal("before_review" in armRow!, false, `the arm step's refresh row has no before_review: ${JSON.stringify(armRow)}`);
});

test("W1-T17030 criterion 3: a refresh after a PASS holds as before, and an early one still counts toward the bound, the once-per-head check and the lap sample", async (t) => {
  // A refresh after a PASS (the arm step's own row) holds its files exactly as before.
  const afterPass = armPassed(EARLY, EARLY_HEAD, [], EARLY_FILES, [OWN]);
  const logged: Row[] = [];
  arm.logArmAttribution((step, extra) => { logged.push({ ts: iso(NOW - 30 * MIN), step, ...extra }); }, afterPass.result.outcome, EARLY,
    "PR-22801", "review", {}, undefined, afterPass.result.directMergePreflight);
  const early = await refreshEarly(t, NOW - 20 * MIN);
  const earlyRows = early.written;
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const base = laps(OWN_FILES_HOLD_MIN_LAPS);
  const held = armPassed(PASSED, PASSED_HEAD, [...base, ...logged], PASSED_FILES);
  assert.equal(held.result.directMergePreflight?.reason, "own_files_held");
  assert.equal(held.result.directMergePreflight?.ownFilesHeldBy, EARLY);
  assert.deepEqual(held.result.directMergePreflight?.ownFilesHeldFiles, [OWN]);
  // A newer early refresh of the PR that held replaces that hold: its PASS is void, so it then holds nothing.
  assert.equal(ownFilesHoldFor([...base, ...logged, ...earlyRows], PASSED, PASSED_FILES, NOW).heldBy, undefined);

  // The per-PR refresh bound counts the early refresh.
  assert.equal(ownFilesRefreshCounts(earlyRows).get(EARLY), 1);
  // The lap sample: the early refresh settles into a measured lap once its head is armed.
  const settle = { ts: iso(NOW - 5 * MIN), step: "automerge.armed", pr_url: EARLY };
  assert.deepEqual(measuredRefreshLapsMs([...earlyRows, settle]), [15 * MIN]);
  // The once-per-head check: the same head is never updated again, and the ruling still reads "refreshed".
  t.mock.timers.reset();
  const again = await refreshEarly(t, NOW - 10 * MIN, earlyRows);
  assert.deepEqual(again.updates, [], "the head already refreshed is not updated again");
  assert.equal(again.ruling.outcome, "refreshed");
  assert.equal(again.ruling.outcome === "refreshed" && again.ruling.updated, false);
  assert.deepEqual(updatedRows(again.written), []);
});
