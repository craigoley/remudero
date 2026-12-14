/**
 * A full pass never waits for a review it started to finish.
 *
 * THE DEFECT. The daemon's full pass awaited every review it started (the light pass hands its reviews off), so a
 * pass lasted as long as its slowest review: 93 minutes on 2026-12-12 and 75 on 2026-12-13, almost all in `run_sweep`.
 *
 * THE FIX. Given `detachReviewWait`, a full pass waits for each review's disposition row, hands the review off and
 * pulls the next under the same width. The review still runs, still holds its slot and is still drained at exit.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, inFlightReviewCount, reviewAdmissionBound, runSweep,
  withFullSweepRepairAdmission, type OpenPrView, type SweepDeps, type SweepPolicy,
} from "#test/helpers/sweep-test.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const width = (n: number): SweepPolicy => ({ ...DEFAULT_SWEEP_POLICY, reviewLanes: n, reviewLaneMin: n, reviewLaneMax: n });
const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r)); };

function eligiblePr(prNumber: number, createdAt: string): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date(NOW - 60_000).toISOString(), headSha: `head${prNumber}`, autoMergeArmed: false,
    isPlanFiling: false, createdAt,
  };
}

function harness(held: readonly number[]) {
  const started: number[] = [];
  const rows: Record<string, unknown>[] = [];
  const detached: Promise<void>[] = [];
  const gates = new Map(held.map((n) => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return [n, { promise, resolve }] as const;
  }));
  const deps: SweepDeps = {
    log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async (p) => {
      started.push(p.prNumber);
      await gates.get(p.prNumber)?.promise;
    },
    appendLine: (_path, row) => { rows.push(row); },
    ledgerPath: join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}full-handoff-`)), "ledger.ndjson"),
    runId: "SWEEP-FULL-HANDOFF-1",
    now: () => NOW,
    detachReviewWait: (work) => { detached.push(work); },
  };
  const disposed = (n: number) => rows.findLast((r) => r.step === "sweep.disposed" && r.pr_number === n);
  return { deps, started, detached, disposed, release: (n: number) => gates.get(n)?.resolve() };
}

test("a full pass given a hand-off returns while the reviews it started still run", async () => {
  const h = harness([9401, 9402]);
  try {
    await runSweep(
      [eligiblePr(9402, "2026-12-13T10:00:00Z"), eligiblePr(9401, "2026-12-13T09:00:00Z")],
      withFullSweepRepairAdmission(h.deps), width(2),
    );
    assert.deepEqual(h.started, [9401, 9402], "both reviews start, oldest first");
    assert.equal(h.detached.length, 2, "both reviews are handed off");
    assert.equal(h.disposed(9401)?.acted, true, "the row is written before the pass returns");
    assert.equal(h.disposed(9402)?.acted, true);
    assert.equal(inFlightReviewCount(), 2, "the reviews still run after the pass returned");
    assert.deepEqual(reviewAdmissionBound(2), { bound: 0, inFlight: 2 }, "their slots stay held");
  } finally {
    h.release(9401);
    h.release(9402);
    await Promise.all(h.detached);
    await drainInFlightReviews({ boundMs: 1000 });
  }
  await settle();
  assert.deepEqual(reviewAdmissionBound(2), { bound: 2, inFlight: 0 }, "settled reviews return their slots");
});

test("a full pass given a hand-off still waits for a free slot to start its queue, then returns over its last review", async () => {
  const h = harness([9411, 9412]);
  let returned = false;
  const pass = runSweep(
    [eligiblePr(9412, "2026-12-13T10:00:00Z"), eligiblePr(9411, "2026-12-13T09:00:00Z")],
    withFullSweepRepairAdmission(h.deps), width(1),
  ).then(() => { returned = true; });
  try {
    await settle();
    assert.deepEqual(h.started, [9411], "one lane: the oldest review takes it");
    assert.equal(returned, false, "the second review is queued behind a slot, not stood down");
    h.release(9411);
    await pass;
    assert.deepEqual(h.started, [9411, 9412]);
    assert.equal(h.disposed(9412)?.acted, true);
    assert.equal(inFlightReviewCount(), 1, "the pass returned while its last review still runs");
  } finally {
    h.release(9411);
    h.release(9412);
    await pass;
    await Promise.all(h.detached);
    await drainInFlightReviews({ boundMs: 1000 });
  }
});
