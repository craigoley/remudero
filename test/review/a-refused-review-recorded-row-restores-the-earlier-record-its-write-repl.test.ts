import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writeRecordOnlyReview } from "#src/cli/commands/review.js";
import { readReviewDecisionRecord, REVIEW_RECORDED_STEP, SHADOW_NO_PUBLICATION } from "#src/lib/review-record.js";
import { makeTempDir } from "#src/lib/tmp.js";

const earlier = { owner: "craigoley", repo: "remudero", prNumber: 7, headSha: "a".repeat(40), inputDigest: `v2:${"1".repeat(64)}` };
const replacement = { ...earlier, inputDigest: `v2:${"2".repeat(64)}` };

function fixture(t: TestContext) {
  const dir = makeTempDir("t19530-record");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "decision.json");
  const causes: string[] = [];
  const rows: unknown[] = [];
  const replaced: boolean[] = [];
  const run = (request: typeof earlier, beforeReceipt?: () => void, remove?: (path: string) => void) => writeRecordOnlyReview({
    ...request, hashedHeadSha: request.headSha, path, taskId: "W1-T1",
    prUrl: "https://github.com/craigoley/remudero/pull/7",
    result: {
      state: "success", reviewerOutcome: "success", headSha: request.headSha, criteria: [],
      testTheater: false, summary: "review complete", floorDegraded: false, capped: false, keywordOnly: false,
      planOnly: false, verdictWithheld: SHADOW_NO_PUBLICATION, reviewDecisionDigest: `v2:${"3".repeat(64)}`,
    },
    loadedCodeSha: () => request.headSha,
    freshness: () => ({ status: "fresh", codeSha: request.headSha, originMainSha: request.headSha, advance: "none" }),
    log: (step, fields) => {
      beforeReceipt?.();
      rows.push([step, fields?.written]);
    },
    exit: { as: cause => { causes.push(cause); } },
    remove,
  });
  function refuseReplacement() {
    replaced.push(readReviewDecisionRecord(path, replacement).ok);
    throw new Error("ledger: short write");
  }
  return { path, causes, rows, replaced, run, refuseReplacement };
}

test("W1-T19530 criterion 1: a refused row restores the earlier decision byte for byte and exits 1", async t => {
  const { path, causes, replaced, run, refuseReplacement } = fixture(t);
  assert.equal(await run(earlier), 0);
  writeFileSync(path, readFileSync(path, "utf8") + " \r\n");
  const bytes = readFileSync(path);

  assert.equal(await run(replacement, refuseReplacement), 1);
  assert.deepEqual(replaced, [true], "the replacement reached disk before the receipt");
  assert.deepEqual(causes, ["record-unwritten"]);
  assert.deepEqual(readFileSync(path), bytes);
});

test("W1-T19530 criterion 2: the refused new decision is not readable for its own request", async t => {
  const { path, replaced, run, refuseReplacement } = fixture(t);
  assert.equal(await run(earlier), 0);
  assert.equal(await run(replacement, refuseReplacement), 1);
  assert.deepEqual(replaced, [true]);

  assert.ok(readReviewDecisionRecord(path, earlier).ok);
  const refused = readReviewDecisionRecord(path, replacement);
  assert.match(refused.ok ? "" : refused.reason, /answers another request: its review_input_digest is/);
});

test("W1-T19530 criterion 3: with no earlier decision a refused row leaves no record and exits 1", async t => {
  const { path, causes, replaced, run, refuseReplacement } = fixture(t);
  assert.equal(await run(replacement, refuseReplacement), 1);
  assert.deepEqual(replaced, [true]);
  assert.equal(existsSync(path), false);
  assert.deepEqual(causes, ["record-unwritten"]);
});

test("W1-T19530 criterion 4: an accepted row keeps the new record and the exit code", async t => {
  const { path, causes, rows, run } = fixture(t);
  assert.equal(await run(earlier), 0);
  assert.equal(await run(replacement), 0);
  assert.ok(readReviewDecisionRecord(path, replacement).ok);
  assert.deepEqual(rows, [[REVIEW_RECORDED_STEP, true], [REVIEW_RECORDED_STEP, true]]);
  assert.deepEqual(causes, []);
});

test("a failed restoration reports the lost decision and attempts removal", async t => {
  const { path, causes, run } = fixture(t);
  assert.equal(await run(earlier), 0);
  const stderr = t.mock.method(console, "error", (_message: string) => {});
  const removed: string[] = [];
  assert.equal(await run(replacement, () => {
    rmSync(path);
    mkdirSync(path);
    throw new Error("ledger: short write");
  }, target => {
    removed.push(target);
    rmSync(target, { recursive: true });
  }), 1);
  assert.deepEqual(removed, [path]);
  assert.equal(existsSync(path), false);
  assert.deepEqual(causes, ["record-unwritten"]);
  assert.match(stderr.mock.calls.map(call => call.arguments[0]).join("\n"), /the earlier decision at .* was lost because it could not be restored/);
});

test("an unreadable earlier record stops the replacement and reports the write refusal", async t => {
  const { path, causes, rows, run } = fixture(t);
  mkdirSync(path);
  assert.equal(await run(replacement), 1);
  assert.deepEqual(causes, ["record-unwritten"]);
  assert.deepEqual(rows, [[REVIEW_RECORDED_STEP, false]]);
  assert.ok(statSync(path).isDirectory());
});
