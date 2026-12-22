import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, inFlightReviewCount, LIGHT_PASS_REFILL_GRACE_MS, runSweepLightPass,
  type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// W1-T17809. Measured on the Azure ledger, 2026-12-21 02:00Z to 12-22 02:20Z: at least one review slot stood free while green
// pull requests waited for about 17% of the day. A pass that found every lane busy was never woken when one freed, and no pass
// refilled a lane until its own fan-out ended. Every stamp below is aged only against the clock the fixture injects.

const NOW = Date.now();
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
async function quiet(): Promise<void> {
  for (let i = 0; i < 60; i++) await settle();
}
/** Outlasts the grace after which a running fan-out's refill is armed. */
const pastGrace = async (): Promise<void> => {
  await new Promise<void>((resolve) => { setTimeout(resolve, LIGHT_PASS_REFILL_GRACE_MS + 200); });
  await quiet();
};
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
function pr(n: number, extra: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-T${n}`,
    headSha: `head-${n}`, reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW - 60_000 * n).toISOString(),
    createdAt: new Date(NOW - 60_000 * (40 - n)).toISOString(),
    ...extra,
  };
}
const lanes = (width: number) => ({ ...DEFAULT_SWEEP_POLICY, reviewLanes: width, reviewLaneMin: 1, reviewLaneMax: width });

function harness(extra: Partial<SweepDeps> = {}) {
  const holds = new Map<number, ReturnType<typeof gate>>();
  let closing = false;
  const hold = (n: number) => {
    if (!holds.has(n)) holds.set(n, gate());
    if (closing) holds.get(n)!.resolve();
    return holds.get(n)!;
  };
  const started: number[] = [];
  const rows: Record<string, unknown>[] = [];
  let active = 0;
  let peak = 0;
  const deps: SweepDeps = {
    ledgerPath: "/unused", runId: "any-slot-test", now: () => NOW,
    readLedger: () => [], appendLine: (_path, row) => { rows.push(row as Record<string, unknown>); },
    readActiveWorkerCount: () => 0,
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async (p) => {
      started.push(p.prNumber);
      peak = Math.max(peak, ++active);
      await hold(p.prNumber).promise;
      active--;
    },
    ...extra,
  };
  const finish = async () => {
    closing = true;
    for (const held of holds.values()) held.resolve();
    await drainInFlightReviews({ boundMs: 1000 });
    await quiet();
  };
  return { deps, hold, started, rows, peak: () => peak, finish };
}

/** One light pass as the daemon runs it: a refill reads the pass's open pull requests again. */
const lightPass = (prs: OpenPrView[], deps: SweepDeps, policy: ReturnType<typeof lanes>) =>
  runSweepLightPass(prs, { readOpenPrsForRefill: async () => prs, ...deps }, policy);

/** A pass whose fan-out does not end until `slow` opens: an approved pull request's arm call is still running. */
function slowFanOut() {
  const slow = gate();
  let armCalls = 0;
  const approved = pr(30, { reviewState: "success", mergeState: "clean", mergeable: true });
  const extra: Partial<SweepDeps> = {
    readLedger: () => [{ step: "review.posted", task_id: approved.taskId, pr_number: approved.prNumber, pr_url: approved.prUrl,
      head_sha: approved.headSha, state: "success", capped: false }],
    arm: async () => { armCalls++; await slow.promise; },
  };
  return { slow, approved, extra, armCalls: () => armCalls };
}

test("W1-T17809 criterion 1: a pass that found every lane busy starts its next review when another pass frees one", async () => {
  const h = harness();
  try {
    await lightPass([pr(1), pr(2)], h.deps, lanes(2));
    await quiet();
    await lightPass([pr(3), pr(4)], h.deps, lanes(2));
    await quiet();
    assert.deepEqual(h.started, [1, 2], "control: the second pass found both lanes busy");
    h.hold(1).resolve();
    await quiet();
    assert.deepEqual(h.started, [1, 2, 3], "one freed lane starts exactly one waiting review, the oldest");
    h.hold(2).resolve();
    await quiet();
    assert.deepEqual(h.started, [1, 2, 3, 4]);
    assert.equal(h.peak(), 2, "the refill never exceeds the review width");
  } finally {
    await h.finish();
  }
  assert.equal(inFlightReviewCount(), 0);
});

test("W1-T17809 criterion 1: a pass whose own review still runs is woken by a lane another pass frees", async () => {
  const h = harness();
  try {
    await lightPass([pr(1)], h.deps, lanes(2));
    await quiet();
    await lightPass([pr(2), pr(3)], h.deps, lanes(2));
    await quiet();
    assert.deepEqual(h.started, [1, 2], "control: the second pass filled the last lane and left one head waiting");
    h.hold(1).resolve();
    await quiet();
    assert.deepEqual(h.started, [1, 2, 3]);
    assert.equal(h.peak(), 2);
  } finally {
    await h.finish();
  }
});

test("W1-T17809 criterion 2: a lane freed while the pass's fan-out still runs is refilled before the fan-out ends", async () => {
  const fan = slowFanOut();
  const h = harness(fan.extra);
  let ended = false;
  const pass = lightPass([pr(1), pr(2), pr(3), fan.approved], h.deps, lanes(2)).then(() => { ended = true; });
  try {
    await quiet();
    assert.deepEqual([fan.armCalls(), ended], [1, false], "control: the fan-out waits on its arm call");
    assert.deepEqual(h.started, [1, 2]);
    h.hold(1).resolve();
    await pastGrace();
    assert.equal(ended, false, "control: the fan-out still runs");
    assert.deepEqual(h.started, [1, 2, 3], "the freed lane stood empty until the fan-out ended");
    assert.equal(h.peak(), 2);
  } finally {
    fan.slow.resolve();
    await pass;
    await h.finish();
  }
});

test("W1-T17809 criterion 2: a refill beside the fan-out leaves a lane for each pick still on its way to its start", async () => {
  const fan = slowFanOut();
  const pick = gate();
  // #2 is picked and its live head read is slow, so it holds no started slot when #1 frees its lane.
  let waiting = false;
  const h = harness({ ...fan.extra, guardEveryHeadAtAct: true, readLiveStateAtAct: async (p) => {
    if (p.prNumber === 2) { waiting = true; await pick.promise; }
    return { ok: true, state: "OPEN", headSha: p.headSha };
  } });
  const pass = lightPass([pr(1), pr(2), pr(3), pr(4), fan.approved], h.deps, lanes(2));
  try {
    await quiet();
    assert.deepEqual([h.started, waiting], [[1], true], "control: the second pick is still on its way");
    h.hold(1).resolve();
    await pastGrace();
    assert.deepEqual(h.started, [1, 3], "the refill took one lane and left the other to the pick on its way");
    pick.resolve();
    await quiet();
    assert.deepEqual(h.started, [1, 3, 2]);
    assert.equal(h.peak(), 2);
  } finally {
    pick.resolve();
    fan.slow.resolve();
    await pass;
    await h.finish();
  }
});

test("W1-T17809 criterion 3: however many passes wait for one head, a freed lane wakes one refill for it", async () => {
  /** Width selections one release costs when `passes` passes wait for #3 and one more waits for #4. */
  const selectionsPerRelease = async (passes: number): Promise<number> => {
    const h = harness();
    let selections = 0;
    h.deps.selectAdaptiveReviewWidth = () => { selections++; return 1; };
    try {
      await lightPass([pr(1)], h.deps, lanes(1));
      await quiet();
      for (let i = 0; i < passes; i++) await lightPass([pr(3)], h.deps, lanes(1));
      await lightPass([pr(4)], h.deps, lanes(1));
      await quiet();
      assert.deepEqual(h.started, [1], "control: every later pass found the lane busy");
      selections = 0;
      h.hold(1).resolve();
      await quiet();
      assert.deepEqual(h.started, [1, 3]);
      const cost = selections;
      h.hold(3).resolve();
      await quiet();
      assert.deepEqual(h.started, [1, 3, 4], "the pass waiting for another head kept its wait");
      assert.equal(h.peak(), 1);
      return cost;
    } finally {
      await h.finish();
    }
  };
  const one = await selectionsPerRelease(1);
  assert.ok(one > 0, "control: a release runs the width selector");
  assert.equal(await selectionsPerRelease(6), one, "the passes that wait for one head each ran a refill");
});

test("W1-T17809 criterion 1: a lane another pass frees before the refill is armed starts the waiting review", async () => {
  for (const [ownPick, width] of [[false, 1], [true, 2]] as const) {
    const fan = slowFanOut();
    const h = harness(fan.extra);
    await lightPass([pr(1)], h.deps, lanes(width));
    await quiet();
    let ended = false;
    const heads = ownPick ? [pr(2), pr(3), fan.approved] : [pr(3), fan.approved];
    const before = ownPick ? [1, 2] : [1];
    const pass = lightPass(heads, h.deps, lanes(width)).then(() => { ended = true; });
    try {
      await quiet();
      assert.deepEqual([h.started, fan.armCalls()], [before, 1], "control: every lane is busy and the fan-out waits on its arm call");
      h.hold(1).resolve();
      await quiet();
      await pastGrace();
      assert.equal(ended, false, "control: the fan-out still runs");
      assert.deepEqual(h.started, [...before, 3], "the lane freed in the first second stood empty");
      assert.equal(h.peak(), width);
    } finally {
      fan.slow.resolve();
      await pass;
      await h.finish();
    }
  }
});

test("W1-T17809 criterion 3: passes whose waiting heads only partly overlap cost one refill for the head they share", async () => {
  /** Queue reads one release costs when each of `passes` passes waits for #3 and for a head no other pass holds. */
  const readsPerRelease = async (passes: number): Promise<number> => {
    const h = harness();
    let reads = 0;
    try {
      await lightPass([pr(1)], h.deps, lanes(1));
      await quiet();
      for (let i = 0; i < passes; i++) {
        const heads = [pr(3), pr(4 + i, { createdAt: new Date(NOW - 60_000 * (20 - i)).toISOString() })];
        await lightPass(heads, { ...h.deps, readOpenPrsForRefill: async () => {
          reads++;
          return heads.filter((head) => !h.started.includes(head.prNumber)); // a reviewed head is waiting no longer
        } }, lanes(1));
      }
      await quiet();
      assert.deepEqual([h.started, reads], [[1], 0], "control: every later pass found the lane busy");
      h.hold(1).resolve();
      await quiet();
      assert.deepEqual(h.started, [1, 3]);
      const cost = reads;
      const order = [3, ...Array.from({ length: passes }, (_, i) => 4 + i)];
      for (const n of order) { h.hold(n).resolve(); await quiet(); }
      assert.deepEqual(h.started, [1, ...order], "each pass kept the wait for its own head, in the review order");
      assert.equal(h.peak(), 1);
      return cost;
    } finally {
      await h.finish();
    }
  };
  assert.equal(await readsPerRelease(1), 1, "control: a release reads the queue");
  assert.equal(await readsPerRelease(6), 1, "every pass that waits for the shared head ran a refill");
});

test("W1-T17809 criterion 1: a refill that finds its heads gone hands the free lane to the next waiting pass", async () => {
  for (const read of [async () => [], async () => { throw new Error("list unread"); }] as const) {
    const h = harness();
    try {
      await lightPass([pr(1)], h.deps, lanes(1));
      await quiet();
      // The pass that waits for the older head reads its list again and finds it closed, or cannot read it.
      await lightPass([pr(3)], { ...h.deps, readOpenPrsForRefill: read }, lanes(1));
      await lightPass([pr(4)], h.deps, lanes(1));
      await quiet();
      h.hold(1).resolve();
      await quiet();
      h.hold(3).resolve();
      await quiet();
      assert.equal(h.started.at(-1), 4, "the lane stood empty after a refill that started nothing");
      assert.equal(h.peak(), 1);
    } finally {
      await h.finish();
    }
  }
});

test("W1-T17809 criterion 4: a drain closes the wait: a lane freed after it starts nothing", async () => {
  const h = harness();
  try {
    await lightPass([pr(1)], h.deps, lanes(1));
    await quiet();
    await lightPass([pr(3)], h.deps, lanes(1));
    await quiet();
    const drained = drainInFlightReviews({ boundMs: 1000 });
    h.hold(1).resolve();
    assert.equal(await drained, 0);
    await quiet();
    assert.deepEqual(h.started, [1]);
  } finally {
    await h.finish();
  }
});

test("W1-T17809: a pass that cannot read its pull requests again does not wait for a lane", async () => {
  const h = harness({ readOpenPrsForRefill: undefined });
  try {
    await lightPass([pr(1)], h.deps, lanes(1));
    await quiet();
    await lightPass([pr(3)], h.deps, lanes(1));
    assert.deepEqual(h.started, [1], "control: the second pass found the lane busy");
    h.hold(1).resolve();
    await quiet();
    assert.deepEqual(h.started, [1], "an old list starts no review");
  } finally {
    await h.finish();
  }
});
