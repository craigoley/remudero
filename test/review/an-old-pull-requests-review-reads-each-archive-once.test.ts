/**
 * A review of an old pull request reads each log archive once for its three looks at earlier reviews.
 *
 * Measured 2026-12-31: a known-answer review of a pull request opened on November 11 spent 40 minutes before its proof
 * and more than two hours after it without starting its model. Both times it was unpacking every archive cut since then.
 */
import assert from "node:assert/strict";
import { readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { REVIEW_RECORDED_STEP } from "#src/lib/review-record.js";
import { priorHeadReviewRows, priorPostedReviewRow } from "#src/lib/review.js";
import { reviewerTailHistory, reviewerTailHistorySteps } from "#src/lib/reviewer-duration-tail.js";
import { reviewerShadowStep } from "#src/lib/reviewer-health.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SHADOW = reviewerShadowStep("review.semantic_incomplete", true);
const url = (n: number) => `https://github.com/acme/remudero/pull/${n}`;
const CREATED = { prCreatedAt: "2026-11-11T00:00:00.000Z" };
const STAMP = new Date(Date.parse("2026-11-12T00:00:00.000Z"));
const row = (step: string, head_sha: string, ts: string, pr = 1, extra: Record<string, unknown> = {}) =>
  ({ step, head_sha, ts, run_id: "r", task_id: `PR-${pr}`, pr_url: url(pr), ...extra });
const failed = { state: "failure", decision_verdict: { state: "failure", criteria: [] } };
const passed = { state: "success", decision_verdict: { state: "success", criteria: [] } };

const archives = (dir: string) => readdirSync(dir).filter((name) => /^ledger\..+\.ndjson\.gz$/.test(name)).sort().map((name) => join(dir, name));
/** Same size, same time, unreadable bytes: an archive that is opened now gives no rows. */
function scramble(dir: string): void {
  for (const path of archives(dir)) {
    writeFileSync(path, Buffer.alloc(statSync(path).size, 0x2a));
    utimesSync(path, STAMP, STAMP);
  }
}

const FIRST = "2026-11-11T01:00:00.000Z";
function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "review-old-pr-archives");
  writeLedger([], { dir, rotations: [
    { at: FIRST, gz: true, rows: [row("review.posted", "head-a", "2026-11-11T00:30:00.000Z", 1, failed),
      row("ci.polling", "noise", "2026-11-11T00:32:00.000Z"), row("review.posted", "other", "2026-11-11T00:33:00.000Z", 2, failed)] },
    { at: "2026-11-11T02:00:00.000Z", gz: true, rows: [row(SHADOW, "head-b", "2026-11-11T01:20:00.000Z"),
      row("review.posted", "head-b", "2026-11-11T01:40:00.000Z", 1, passed)] },
  ] });
  for (const path of archives(dir)) utimesSync(path, STAMP, STAMP);
  const ledger = join(dir, "ledger.ndjson");
  const heads = (rows: ReadonlyArray<Record<string, unknown>>) => rows.map((r) => r.head_sha);
  return { dir,
    priorVerdict: async (pr: number) => (await priorPostedReviewRow(ledger, `PR-${pr}`, url(pr), CREATED))?.head_sha,
    earlierHeads: async (pr: number) => heads(await priorHeadReviewRows(ledger, [], `PR-${pr}`, url(pr), CREATED)),
    tail: async (pr: number) => heads(await reviewerTailHistory(ledger, [], url(pr), reviewerTailHistorySteps(SHADOW, REVIEW_RECORDED_STEP), CREATED)) };
}

test("one look at the archives answers a review's other two looks, and the review of another pull request", async (t) => {
  const f = fixture(t);
  assert.equal(await f.priorVerdict(1), "head-b");
  scramble(f.dir);
  assert.equal(await f.priorVerdict(1), "head-b");
  assert.deepEqual(await f.earlierHeads(1), ["head-a"]);
  assert.deepEqual(await f.tail(1), ["head-a", "head-b", "head-b"]);
  assert.equal(await f.priorVerdict(2), "other");
  assert.deepEqual(await f.earlierHeads(2), ["other"]);
});

test("the look at earlier heads keeps the rows it read for the next review", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.earlierHeads(1), ["head-a"]);
  scramble(f.dir);
  assert.deepEqual(await f.earlierHeads(1), ["head-a"]);
});

test("an archive that changed is read again by both looks", async (t) => {
  const f = fixture(t);
  await f.priorVerdict(1);
  const [first] = archives(f.dir);
  writeLedger([], { dir: f.dir, rotations: [{ at: FIRST, gz: true, rows: [row("review.posted", "rewritten", "2026-11-11T00:30:00.000Z", 1, failed)] }] });
  assert.equal(archives(f.dir)[0], first, "fixture: the same archive, rewritten");
  assert.deepEqual(await f.earlierHeads(1), ["rewritten"]);
});
