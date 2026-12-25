/**
 * W1-T18796: a review stood down because its container has no room under memory.high holds new builds, as every other shortage does.
 * On 2026-12-25 a Wreckterra build started into the room that a pull request, green for an hour and a half, was waiting for: the review
 * width read healthy, because the memory check comes after it.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { DEFAULT_POLL_INTERVAL_MS } from "#src/lib/poll-interval.js";
import type { DaemonCgroupMemoryReading } from "#src/lib/review-capacity.js";
import {
  comparisonReviewHold, recordChildAdmissionReading, recordReviewMemoryHold, resetPrecedenceReadings, REVIEW_MEMORY_HOLD_REASON, reviewPrecedenceHold, yieldingFixClaim,
} from "#src/lib/review-precedence.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { DEFAULT_SWEEP_POLICY, runSweep, withFullSweepRepairAdmission, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const CADENCE = DEFAULT_POLL_INTERVAL_MS;
const NOW = Date.parse("2026-12-25T00:03:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const GREEN = { prNumber: 193, headSha: "head193", checksState: "green" };
const rows = [{ step: "sweep.disposed", pr_number: 193, blocker: "awaiting-review", blocker_since: iso(NOW - 90 * 60_000), head_sha: "head193" }];

/** The head a pass stood down at `atMs`, green for an hour and a half. */
const held = (atMs: number) => ({ prNumber: 193, sinceMs: NOW - 90 * 60_000, atMs });

/** One pass read the queue under a width that nothing holds down. */
function pass(atMs: number, waiting = [GREEN]): void {
  recordChildAdmissionReading(atMs, rows, waiting, [], { reason: "healthy-window" });
}

function fresh(t: TestContext): void {
  resetPrecedenceReadings();
  t.after(resetPrecedenceReadings);
}

/** A real pass with one green pull request, in a daemon with one other worker and a container that holds `workingSetMib` of 3,952. */
async function sweepOnce(t: TestContext, workingSetMib: number, greenForMs = 90 * 60_000): Promise<number[]> {
  const { dir } = ownedFixtureDir(t, "t18796-pass");
  const started: number[] = [];
  const reading: DaemonCgroupMemoryReading = { kind: "bounded", cgroupDir: "/sys/fs/cgroup", highMib: 3_952, currentMib: workingSetMib, workingSetMib };
  const deps: SweepDeps = withFullSweepRepairAdmission({ log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {},
    escalate: () => {}, ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-T18796", now: () => NOW, readActiveWorkerCount: () => 1,
    reviewMemoryHigh: { read: () => reading, estimateMib: () => 1_539, residents: () => [] },
    postReview: (pr) => { started.push(pr.prNumber); } });
  const pr: OpenPrView = { prNumber: 193, prUrl: "https://github.com/acme/fixture/pull/193", taskId: "W1-T193", reviewState: "none",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: iso(NOW - 60_000), headSha: "head193", autoMergeArmed: false,
    isPlanFiling: false, createdAt: iso(NOW - greenForMs) };
  await runSweep([pr], deps, { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 });
  return started;
}

test("W1-T18796 criterion 1: a pass that stands a review down for memory.high holds a new build", async (t) => {
  fresh(t);
  pass(NOW, []);
  assert.equal(reviewPrecedenceHold("dispatch", NOW, CADENCE), undefined, "setup: the queue reading lists no head, because this one has a lane");
  assert.deepEqual(await sweepOnce(t, 3_055), [], "setup: 3,055 + 1,539 is over 3,952");
  const yielded: Record<string, unknown>[] = [];
  for (const surface of ["dispatch", "lane-refill"]) {
    const hold = reviewPrecedenceHold(surface, NOW, CADENCE, (step, extra) => yielded.push({ step, ...extra }));
    assert.equal(hold?.control, "REVIEW", surface);
    assert.match(hold?.detail ?? "", /#193.* and the review of #193 is held by container-memory-high$/);
  }
  assert.deepEqual(yielded.map((row) => [row.step, row.lane, row.hold, row.waiting_heads]), [["sweep.budget_yield", "build", REVIEW_MEMORY_HOLD_REASON, [193]]]);
  assert.match(comparisonReviewHold(195, NOW) ?? "", /^1 green pull request/, "a comparison review waits as well");
  assert.equal(comparisonReviewHold(193, NOW), undefined, "its own comparison does not wait for itself");

  resetPrecedenceReadings();
  assert.deepEqual(await sweepOnce(t, 3_055, 30_000), [], "setup: stood down as well");
  for (const surface of ["dispatch", "lane-refill"]) {
    assert.equal(reviewPrecedenceHold(surface, NOW, CADENCE)?.control, "REVIEW", `${surface}: a review green for 30 seconds holds a build too`);
  }
  assert.match(comparisonReviewHold(195, NOW) ?? "", /^1 green pull request/);
});

test("W1-T18796 criterion 2: the hold ends when a review is let in or no pass asks for one any more", async (t) => {
  fresh(t);
  recordReviewMemoryHold(held(NOW));
  assert.equal(reviewPrecedenceHold("dispatch", NOW, CADENCE)?.control, "REVIEW", "setup: it needs no queue reading");
  assert.equal(reviewPrecedenceHold("dispatch", NOW + 60 * 60_000, CADENCE), undefined, "a hold that no pass renews lapses");
  assert.equal(comparisonReviewHold(195, NOW + 60 * 60_000), undefined);
  assert.deepEqual(await sweepOnce(t, 1_000), [193], "setup: this one fits");
  assert.equal(reviewPrecedenceHold("dispatch", NOW, CADENCE), undefined);
});

test("W1-T18796 criterion 3: invariant:only-new-builds-wait - fix rounds and other work start as before", (t) => {
  fresh(t);
  recordReviewMemoryHold(held(NOW));
  pass(NOW);
  assert.equal(reviewPrecedenceHold("intake", NOW, CADENCE), undefined);
  const claim = yieldingFixClaim("light", () => ({ admitted: true } as const), rows, NOW, undefined, [GREEN]);
  assert.equal(claim({ prNumber: 9 }).admitted, true);
});
