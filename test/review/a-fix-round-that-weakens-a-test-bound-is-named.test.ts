// W1-T14672: a fix round that lowers a test's own bound or raises its timeout is named in review, so a passing
// build cannot hide a lowered bar. Wreckterra #28 took 0.9 to 0.7 and 120 s to 360 s and review passed 5/5.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import {
  WEAKENING_COMPARE_RE, WEAKENING_MATCHER_RE, WEAKENING_WAIT_ARG_RE, WEAKENING_WAIT_RE, WEAKENING_REASON_RE,
  failSummary, judgeReview, weakenedTestBoundFindings, weakenedTestBoundsInDiff,
} from "#src/lib/review.js";

const CRITERIA: AcceptanceCriterion[] = [{
  claim: "a REVIEW worker posts remudero-review to the PR head commit",
  proof: "gh api .../statuses/<sha> shows context=remudero-review with a state on a real PR",
}];
const REPORT = `
REPORT
- Posted the remudero-review status to the head commit:
  gh api repos/o/r/statuses/abc123 -f context=remudero-review -f state=success
PR_URL: https://github.com/o/r/pull/7
`.trim();

/** A one-hunk diff of `test/score.test.ts`: `before` lines become `after` lines, three context lines either side. */
function diffOf(before: string[], after: string[], file = "test/score.test.ts"): string {
  const ctx = ["import { test } from \"node:test\";", "", "test(\"scores\", () => {"];
  const tail = ["});", ""];
  const oldCount = ctx.length + before.length + tail.length;
  const newCount = ctx.length + after.length + tail.length;
  return [
    `diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -10,${oldCount} +10,${newCount} @@`,
    ...ctx.map((l) => ` ${l}`), ...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`), ...tail.map((l) => ` ${l}`),
  ].join("\n");
}

const LOWERED = diffOf(["  expect(score).toBeGreaterThan(0.9);"], ["  expect(score).toBeGreaterThan(0.7);"]);

test("W1-T14672: a lowered assertion bound fails review with both values", () => {
  const found = weakenedTestBoundsInDiff(LOWERED);
  assert.deepEqual(found, [{
    file: "test/score.test.ts", line: 13, kind: "assertion", matcher: "toBeGreaterThan", oldValue: 0.9, newValue: 0.7,
  }]);
  const v = judgeReview(CRITERIA, { diff: LOWERED, report: REPORT });
  assert.equal(v.state, "failure");
  assert.equal(v.floorState, "failure");
  assert.match(v.summary, /weakened-test-bound score\.test\.ts:13 toBeGreaterThan 0\.9->0\.7/);
  assert.deepEqual(v.weakenedTestBounds, found);
  const clean = judgeReview(CRITERIA, { diff: diffOf(["  expect(score).toBeGreaterThan(0.7);"], ["  expect(score).toBeGreaterThan(0.9);"]), report: REPORT });
  assert.equal(clean.state, "success", clean.summary);
});

test("W1-T14672: a raised test timeout is named in review", () => {
  const diff = diffOf(
    ["  assert.ok(elapsed < 5_000);", "}, 120_000);"],
    ["  assert.ok(elapsed < 5_000);", "}, 360 * 1000);"],
  );
  const found = weakenedTestBoundsInDiff(diff);
  assert.deepEqual(found.map((b) => [b.kind, b.matcher, b.line, b.oldValue, b.newValue]), [["timeout", "timeout", 14, 120000, 360000]]);
  const v = judgeReview(CRITERIA, { diff, report: REPORT });
  assert.equal(v.state, "failure");
  assert.match(v.summary, /weakened-test-bound score\.test\.ts:14 timeout 120000->360000/);
  const option = weakenedTestBoundsInDiff(diffOf(["  await run({ timeout: 30000 });"], ["  await run({ timeout: 60000 });"]));
  assert.equal(option.length, 1);
  assert.equal(weakenedTestBoundsInDiff(diffOf(["  await run({ timeout: 60000 });"], ["  await run({ timeout: 30000 });"])).length, 0);
});

test("W1-T14672: a weakened bound with a measured reason passes", () => {
  const reason = "the old 0.9 bound was wrong: 20 runs on the runner measured a p95 of 0.78";
  const body = `${REPORT}\nWeakened-Test-Bound: test/score.test.ts:13 — ${reason}\n`;
  const v = judgeReview(CRITERIA, { diff: LOWERED, report: body });
  assert.equal(v.state, "success", v.summary);
  assert.equal(v.weakenedTestBounds?.length, 1);
  assert.equal(v.weakenedTestBounds?.[0]?.reason, reason, "the quoted reason is recorded");
  assert.equal(v.weakenedTestBounds?.[0]?.oldValue, 0.9);
  // A non-measurement does not clear it, and a reason for another line does not either.
  for (const unmeasured of ["Weakened-Test-Bound: test/score.test.ts:13 — CI is slow", `Weakened-Test-Bound: test/score.test.ts:99 — ${reason}`]) {
    const refused = judgeReview(CRITERIA, { diff: LOWERED, report: `${REPORT}\n${unmeasured}\n` });
    assert.equal(refused.state, "failure");
    assert.equal(refused.weakenedTestBounds?.[0]?.reason, undefined);
  }
});

test("W1-T14672: new tests, tightened bounds and non-test files are never named", () => {
  const added = ["diff --git a/test/new.test.ts b/test/new.test.ts", "--- /dev/null", "+++ b/test/new.test.ts", "@@ -0,0 +1,2 @@",
    "+  expect(score).toBeGreaterThan(0.1);", "+}, 999999);"].join("\n");
  assert.deepEqual(weakenedTestBoundsInDiff(added), []);
  assert.deepEqual(weakenedTestBoundsInDiff(diffOf(["  expect(n).toBeLessThan(10);"], ["  expect(n).toBeLessThan(5);"])), []);
  assert.deepEqual(weakenedTestBoundsInDiff(diffOf(["  const n = 1 > 0.9;"], ["  const n = 1 > 0.7;"], "src/lib/score.ts")), []);
  assert.deepEqual(weakenedTestBoundsInDiff(diffOf(["  expect(n).toBeLessThan(5);"], ["  expect(n).toBeLessThan(50);"], "test/fixtures/x.test.ts")), []);
  assert.equal(weakenedTestBoundFindings(added, REPORT).length, 0);
});

test("W1-T14672: node assert comparisons and upper-bound matchers are read in the weaker direction", () => {
  const found = weakenedTestBoundsInDiff(diffOf(
    ["  assert.ok(ratio >= 0.9, \"ratio\");", "  expect(ms).toBeLessThanOrEqual(100);", "  assert.ok(f => f > 3);"],
    ["  assert.ok(ratio >= 0.5, \"ratio\");", "  expect(ms).toBeLessThanOrEqual(400);", "  assert.ok(f => f > 3);"],
  ));
  assert.deepEqual(found.map((b) => [b.matcher, b.oldValue, b.newValue]), [[">=", 0.9, 0.5], ["toBeLessThanOrEqual", 100, 400]]);
});

test("W1-T14672: failSummary names the first bound and counts the rest inside the status budget", () => {
  const b = { file: "test/a/very/long/path/score.test.ts", line: 7, kind: "assertion" as const, matcher: "toBeGreaterThan", oldValue: 0.9, newValue: 0.7 };
  const one = failSummary([], false, false, false, 0, [], undefined, [], [], [], [], [b]);
  assert.match(one, /weakened-test-bound score\.test\.ts:7 toBeGreaterThan 0\.9->0\.7 — body needs a measured reason/);
  const many = failSummary([], false, false, false, 0, [], undefined, [], [], [], [], [{ ...b, file: `${"d/".repeat(40)}x`.concat(".test.ts") }, b]);
  assert.match(many, /\(\+1 more\)/);
  assert.ok(many.length <= 140, many);
});

test("W1-T14672: each bound pattern accepts its own shape and refuses a near miss", () => {
  assert.equal(WEAKENING_MATCHER_RE.test("expect(x).toBeLessThan(0.5)"), true);
  assert.equal(WEAKENING_MATCHER_RE.test("expect(x).toBeLessThan(limit)"), false);
  assert.equal(WEAKENING_COMPARE_RE.test("assert.ok(x >= 0.9)"), true);
  assert.equal(WEAKENING_COMPARE_RE.test("assert.ok(fn => 3)"), false);
  assert.equal(WEAKENING_WAIT_RE.test("run({ timeout: 120_000 })"), true);
  assert.equal(WEAKENING_WAIT_RE.test("setTimeout(fn, 500)"), false);
  assert.equal(WEAKENING_WAIT_ARG_RE.test("}, 120000);"), true);
  assert.equal(WEAKENING_WAIT_ARG_RE.test("}, retries);"), false);
  assert.equal(WEAKENING_REASON_RE.test("Weakened-Test-Bound: a.test.ts:3 — p95 was 0.78 over 20 runs"), true);
  assert.equal(WEAKENING_REASON_RE.test("The bound was weakened"), false);
});
