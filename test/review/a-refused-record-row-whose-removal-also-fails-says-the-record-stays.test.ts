import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writeRecordOnlyReview } from "#src/cli/commands/review.js";
import { REVIEW_RECORDED_STEP, SHADOW_NO_PUBLICATION } from "#src/lib/review-record.js";
import { makeTempDir } from "#src/lib/tmp.js";

const removalReason = "EACCES: permission denied, unlink";
const refuseRemoval = () => { throw Object.assign(new Error(removalReason), { code: "EACCES" }); };

function fixture(t: TestContext) {
  const dir = makeTempDir("t19532-record");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "decision.json");
  const headSha = "a".repeat(40);
  const causes: string[] = [];
  const stderr = t.mock.method(console, "error", (_message: string) => {});
  const run = (remove?: (path: string) => void) => writeRecordOnlyReview({
    path, owner: "craigoley", repo: "remudero", prNumber: 7, taskId: "W1-T1",
    prUrl: "https://github.com/craigoley/remudero/pull/7",
    hashedHeadSha: headSha, inputDigest: `v2:${"1".repeat(64)}`,
    result: {
      state: "success", reviewerOutcome: "success", headSha, criteria: [],
      testTheater: false, summary: "review complete", floorDegraded: false, capped: false, keywordOnly: false,
      planOnly: false, verdictWithheld: SHADOW_NO_PUBLICATION, reviewDecisionDigest: `v2:${"2".repeat(64)}`,
    },
    loadedCodeSha: () => headSha,
    freshness: () => ({ status: "fresh", codeSha: headSha, originMainSha: headSha, advance: "none" }),
    log: (step, fields) => {
      assert.equal(step, REVIEW_RECORDED_STEP);
      assert.equal(fields?.written, true);
      assert.ok(existsSync(path));
      throw new Error("ledger: short write");
    },
    exit: { as: cause => { causes.push(cause); } },
    remove,
  });
  const messages = () => stderr.mock.calls.map(call => call.arguments[0]);
  return { path, causes, run, messages };
}

test("W1-T19532 criterion 1: a refused row whose removal fails says the record stays on disk, not that it was removed", async t => {
  const { path, run, messages } = fixture(t);
  await run(refuseRemoval);
  assert.deepEqual(messages(), [
    `rmd review: the record's review.recorded row was refused (ledger: short write) for ${path}; ` +
    `the record at ${path} is still on disk: it could not be removed (${removalReason})`,
  ]);
});

test("W1-T19532 criterion 2: a refused row whose removal succeeds still says the record was removed", async t => {
  const { path, run, messages } = fixture(t);
  await run();
  assert.equal(existsSync(path), false);
  assert.deepEqual(messages(), [
    `rmd review: the record's review.recorded row was refused (ledger: short write) for ${path}; the record at ${path} was removed`,
  ]);
});

test("W1-T19532 criterion 3: a refused row whose removal also fails still exits 1 without throwing", async t => {
  const { path, causes, run } = fixture(t);
  assert.equal(await run(refuseRemoval), 1);
  assert.deepEqual(causes, ["record-unwritten"]);
  assert.equal(existsSync(path), true);
});
