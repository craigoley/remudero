import assert from "node:assert/strict";
import { test } from "node:test";

import { ciFailureLedgerEntry, ciFailureSignature, ciFrictionRoundsFromLedger } from "#src/lib/ci-friction-gardener.js";
import { ciFailureRegionReducer, extractCiFailureRegion, fetchCiFailuresAsync } from "#src/lib/tick-read-worker.js";

// 2026-12-21, #23130: ci-shard (7/8) printed every passing result of test/worktree-creation-census.test.ts at
// 23:58:39Z, then nothing until it was cancelled at 00:26:47Z. The fix round recorded no test file for it.

const HUNG = "test/worktree-creation-census.test.ts";
const OTHER = "test/worktree-reap-pid-reuse.test.ts";
const POOL = "11111111-1111-4111-8111-111111111111";
const REST = "22222222-2222-4222-8222-222222222222";
const event = (attemptId: string, phase: string, file?: string) =>
  `RMD-TEST-FILE-DIAGNOSTIC ${JSON.stringify({ diagnosticVersion: 1, attemptId, sequence: 1, phase, elapsedMs: 1, ...(file ? { file } : {}) })}`;
const passing = (count: number) => Array.from({ length: count }, (_, i) => `ok ${i + 1} - a passing case ${i + 1}`);
const CANCELLED = "##[error]The operation was canceled.";
const stamped = (lines: readonly string[]) => lines.map((l) => `2026-12-21T23:58:39.0000000Z ${l}`).join("\n");

/** The observed shard: a pool that passed, then an isolated run whose one file never finished. */
const hungShard = (after = 300) => [
  event(POOL, "selected"),
  event(POOL, "dequeued", "test/pooled.test.ts"),
  event(POOL, "completed", "test/pooled.test.ts"),
  "pure-test-pool: pool run complete — 425/425 file(s) reported, # tests 3077, # fail 0.",
  event(REST, "selected"),
  event(REST, "dequeued", HUNG),
  event(REST, "dequeued", OTHER),
  ...passing(after),
  event(REST, "completed", OTHER),
  CANCELLED,
];

const streamed = (log: string, tailLines: number) => {
  const reducer = ciFailureRegionReducer(tailLines);
  for (const line of log.split("\n")) reducer.push(line);
  return reducer.finish();
};

const bothReaders = (lines: readonly string[], tailLines = 20) =>
  [["whole", extractCiFailureRegion(stamped(lines), tailLines)], ["streamed", streamed(stamped(lines), tailLines)]] as const;

test("W1-T17782 a hung shard is recorded under the test file that never exited", async () => {
  const [failure] = await fetchCiFailuresAsync("o", "r", [
    { name: "ci-shard (7/8)", conclusion: "CANCELLED", detailsUrl: "https://github.com/o/r/actions/runs/1/job/555" },
  ], 60, {
    fetchAnnotations: async () => ["The operation was canceled."],
    fetchJobLog: async () => stamped(hungShard()),
  });
  const entry = ciFailureLedgerEntry(failure!);
  assert.equal(entry.signature, `timed out during ${HUNG}`);

  const [round] = ciFrictionRoundsFromLedger([{
    step: "fix.dispatch", run_id: "run-23130", mode: "ci-log", round: 1, ts: "2026-12-22T00:27:00Z", elapsed_ms: 9 * 60_000,
    head_sha: "a".repeat(40), pr_number: 23130, ci_failures: [entry],
  } as never]);
  assert.match(round?.cause.name ?? "", /^ci-log:ci-shard.*:timed-out-during-test-worktree-creation-census/);
  assert.ok(round?.detail?.includes(HUNG), "the filed evidence names the whole path");
});

test("W1-T17782 the log tail keeps the started line of the file that never finished, in both readers", () => {
  for (const [reader, tail] of bothReaders(hungShard())) {
    assert.ok(tail.includes(event(REST, "dequeued", HUNG)), `${reader}: the line sits 300 lines above the cancel`);
    assert.ok(!tail.includes(event(REST, "dequeued", OTHER)), `${reader}: a finished file's line is not kept`);
  }
  // A tail long enough to hold the line already is left as it is.
  const short = stamped(hungShard(2));
  assert.equal(streamed(short, 60).split(event(REST, "dequeued", HUNG)).length, 2);
});

test("W1-T17782 invariant: a shard cut short with several files running blames none of them", () => {
  const cut = hungShard().filter((l) => l !== event(REST, "completed", OTHER));
  assert.equal(ciFailureSignature(cut.join("\n")), "timed out after a passing summary");
  assert.equal(ciFailureSignature(streamed(stamped(cut), 20)), "timed out after a passing summary");

  // Files start at different times, so the tail can hold the later start and not the earlier one.
  const apart = [...cut.slice(0, 6), ...passing(300), event(REST, "dequeued", OTHER), "ok 301 - x", CANCELLED];
  assert.ok(apart.includes(event(REST, "dequeued", HUNG)), "the earlier file is still running too");
  for (const [reader, tail] of bothReaders(apart)) {
    assert.ok(tail.includes(event(REST, "dequeued", OTHER)), `${reader}: the later start is in the tail`);
    assert.ok(!tail.includes(HUNG), `${reader}: the earlier file is not named`);
    assert.equal(ciFailureSignature(tail), "timed out after a passing summary", reader);
  }
});

test("W1-T17782 invariant: a failing test, a finished shard and an unreadable line keep today's signature", () => {
  assert.equal(ciFailureSignature([...hungShard().slice(0, -1), "not ok 9 - test/real.test.ts", CANCELLED].join("\n")), "test/real.test.ts");
  const finished = [...hungShard().slice(0, -1), event(REST, "completed", HUNG), CANCELLED];
  assert.equal(ciFailureSignature(finished.join("\n")), "timed out after a passing summary");
  // An earlier run's unfinished file is not the newest run's.
  const later = [...hungShard().slice(0, -1), event("33333333-3333-4333-8333-333333333333", "selected"), CANCELLED];
  assert.equal(ciFailureSignature(later.join("\n")), "timed out after a passing summary");
  // A finished file whose start is kept beside an error, and whose finish is not, is still finished.
  const split = [
    ...hungShard().slice(0, 5), event(REST, "dequeued", HUNG), "##[error]a step annotation", ...passing(300),
    event(REST, "completed", HUNG), ...passing(300), CANCELLED,
  ];
  for (const [reader, tail] of bothReaders(split)) {
    assert.ok(tail.includes(event(REST, "dequeued", HUNG)) && !tail.includes(event(REST, "completed", HUNG)), `${reader}: only the start is kept`);
    assert.equal(ciFailureSignature(tail), "timed out after a passing summary", reader);
  }
  const torn = ["RMD-TEST-FILE-DIAGNOSTIC {\"phase\":}", "RMD-TEST-FILE-DIAGNOSTIC {\"phase\":\"dequeued\"}", CANCELLED];
  assert.equal(ciFailureSignature(torn.join("\n")), "timed out with no test result");
});
