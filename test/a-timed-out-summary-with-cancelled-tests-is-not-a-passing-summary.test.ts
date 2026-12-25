import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error — plain .mjs, no declaration file.
import { describeJudgedRun, judgeRun } from "#scripts/pure-test-pool.mjs";
import { ciFailureSignature, poolOrTimeoutSignature } from "#src/lib/ci-friction-gardener.js";

// node:test counts a timed-out test under `# cancelled`, not `# fail`, so a shard whose only failures were
// timeouts prints `# fail 0`.

const PASSING = "timed out after a passing summary";
const NO_RESULT = "timed out with no test result";
const LAST_STARTED = "  Last started unfinished test: test/b.test.ts > slow case (ci-shard (7/8)).";
const KILLED = [
  "##[error]The job running on runner GitHub Actions 12 has exceeded the maximum execution time of 35 minutes.",
  "##[error]The operation was canceled.",
];
const summary = (pass: number, cancelled: number, mark = "#") =>
  [`${mark} tests ${pass + cancelled}`, `${mark} pass ${pass}`, `${mark} fail 0`, `${mark} cancelled ${cancelled}`];

/** The signature of a killed shard that printed `lines`, checked to be the same from both entry points. */
const signatureOf = (...lines: readonly string[]) => {
  const log = [...lines, ...KILLED].map((l, i) => `2026-10-11T12:${40 + i}:01.0000000Z ${l}`);
  const signature = ciFailureSignature(log.join("\n"));
  assert.equal(poolOrTimeoutSignature(log), signature);
  return signature;
};

/** The line the pool runner itself prints for a run of one file with these counts. */
const poolLine = (role: string, cancelled: number) => {
  const tally = { summary: { tests: 90, failed: 0, cancelled }, testFiles: ["/r/test/a.test.ts"] };
  const verdict = judgeRun(["test/a.test.ts"], { status: 0, pool: true, root: "/r", tallyText: JSON.stringify(tally) });
  return describeJudgedRun(role, verdict, { pool: true });
};

test("W1-T10056: a timed-out summary reading fail 0 with cancelled 2 is not a passing summary", () => {
  assert.equal(signatureOf(...summary(88, 2)), NO_RESULT);
  assert.equal(signatureOf(...summary(88, 12, "ℹ")), NO_RESULT, "the spec reporter's mark reads the same");
});

test("W1-T10056: a cancelled summary naming its last unfinished test reads as timed out during it", () => {
  assert.equal(signatureOf(...summary(88, 2), LAST_STARTED), "timed out during test/b.test.ts > slow case");
});

test("W1-T10056: a cancelled 0 summary still reads as timed out after a passing summary", () => {
  assert.equal(signatureOf(...summary(90, 0)), PASSING);
  assert.equal(signatureOf(...summary(90, 0), ...summary(12, 0)), PASSING, "several clean summaries are still clean");
});

test("W1-T10056: one cancelled summary among clean ones is not a passing shard, in either order", () => {
  assert.equal(signatureOf(...summary(90, 0), ...summary(3, 1)), NO_RESULT);
  assert.equal(signatureOf(...summary(3, 1), ...summary(90, 0)), NO_RESULT, "a later clean file does not finish an earlier one");
});

test("W1-T10056: the pool runner's own line counts its cancelled tests too", () => {
  const complete = poolLine("pool", 0);
  assert.match(complete, /pool run complete .*# fail 0\.$/);
  assert.equal(signatureOf(complete), PASSING);

  // A shortened log keeps the pool's lines and the last `# fail`, but not `# cancelled`.
  const cancelled = poolLine("pool", 2);
  assert.match(cancelled, /POOL RUN INCOMPLETE .*# cancelled 2: .*# fail 0\./);
  assert.equal(signatureOf(cancelled, "# tests 90", "# pass 88", "# fail 0"), NO_RESULT);
  assert.equal(signatureOf(complete, cancelled), NO_RESULT);
});
