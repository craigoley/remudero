/**
 * W1-T9908 — a pass working from an older open-PR view admitted a review of a pull request the ledger already recorded
 * merged, and the review lane then skipped it. On 2026-10-16 this happened 9 times for 6 pull requests in one boot.
 *
 * Every stamp below is compared only with the clock each pass is given, never the wall clock.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { PR_TERMINAL_STEP } from "#src/lib/ledger-carry.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { DEFAULT_SWEEP_POLICY, REVIEW_RERUN_CONTRADICTION_STEP, runSweep, type OpenPrView } from "#src/lib/sweep.js";

const PR_URL = "https://github.com/acme/scratch/pull/12375";
const MERGED_AT = "2026-10-16T17:18:26.000Z";
const NOW = Date.parse("2026-10-16T17:28:43.000Z");

/** A green pull request with no review yet, as a pass's older open-PR view still lists it. */
const GREEN: OpenPrView = {
  prNumber: 12375, prUrl: PR_URL, taskId: "W1-T100", headSha: "a".repeat(40), headRefName: "run-W1-T100-1792170000000",
  reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  lastActivityAt: "2026-10-16T17:10:00.000Z", createdAt: "2026-10-16T17:00:00.000Z",
};

/** The merged row that arming writes (`logArmAttribution`, W1-T9802), with the changes a case needs. */
const terminalRow = (over: Record<string, unknown> = {}) => ({ run_id: "arm", task_id: "SWEEP", step: PR_TERMINAL_STEP,
  ts: MERGED_AT, pr_url: PR_URL, pr_number: 12375, state: "merged", merged_at: MERGED_AT, source: "automerge.direct_merge", ...over });

/** Run one real pass over {@link GREEN} on a ledger holding `rows`, and return what it did. */
async function pass(t: TestContext, rows: ReadonlyArray<ReturnType<typeof terminalRow>>) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t9908-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  for (const row of rows) appendLedger(ledgerPath, row);
  let reviews = 0;
  await runSweep([GREEN], {
    ledgerPath, runId: "sweep-t9908", now: () => NOW,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: () => { reviews++; },
  }, DEFAULT_SWEEP_POLICY);
  const written = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step);
  return { reviews, admitted: written("sweep.review_admitted").length, disposed: written("sweep.disposed"), written };
}

test("W1-T9908: a PR the ledger records merged is not admitted to review", async (t) => {
  const merged = await pass(t, [terminalRow()]);
  assert.deepEqual([merged.admitted, merged.reviews], [0, 0], "no admission row and no review");
  assert.equal(merged.disposed.length, 1);
  const [row] = merged.disposed;
  assert.deepEqual([row?.disposition, row?.acted, row?.deduped], ["post-review", false, true]);
  assert.equal(row?.stand_down_reason,
    `PR #12375 is recorded merged (pr.terminal at ${MERGED_AT}) — no review is admitted for a merged PR`);
  assert.match(String(row?.reason), /NO REVIEW STARTED this pass: the ledger records this pull request merged$/);
  assert.deepEqual(merged.written(REVIEW_RERUN_CONTRADICTION_STEP).map((r) => r.dedup_cause), ["merged"]);

  const next = await pass(t, []);
  assert.deepEqual([next.admitted, next.reviews], [1, 1], "the refusal released the review's in-process claim");
});

test("W1-T9908: a closed unmerged terminal row does not block review admission", async (t) => {
  const closed = await pass(t, [terminalRow({ state: "closed", merged_at: undefined, source: "sweep.pr_terminal" })]);
  assert.deepEqual([closed.admitted, closed.reviews], [1, 1], "a closed pull request can reopen");
});

test("W1-T9908: a PR with no terminal row is admitted as before", async (t) => {
  const plain = await pass(t, []);
  assert.deepEqual([plain.admitted, plain.reviews], [1, 1]);
});

test("W1-T9908: a merge of another repository's PR with the same number does not block review admission", async (t) => {
  const other = await pass(t, [terminalRow({ pr_url: "https://github.com/acme/other/pull/12375" }), terminalRow({ pr_url: undefined })]);
  assert.deepEqual([other.admitted, other.reviews], [1, 1], "a number names a pull request only with its repository");
});
