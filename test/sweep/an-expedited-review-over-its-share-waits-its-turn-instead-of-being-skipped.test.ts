// While one expedited review ran, every other expedited pull request was left out of the queue at a review width of one.
// OBSERVED 2026-12-21 20:41-21:28Z on the fleet host (host desk, RECON EZ): #23090 was in review, #23086 had waited 111
// minutes and was expedited, and #23096 (11 minutes) and #23094 (24 minutes), both ordinary, were picked past it.
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { mergePlanBlobs } from "#src/lib/plan.js";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, runSweep, runSweepLightPass, selectReviewAdmissions, withSweepTaskReaders,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-21T21:03:20Z");

function pr(prNumber: number, minutesAgo: number): OpenPrView {
  const createdAt = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    prNumber, prUrl: `https://github.com/fixture/repo/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headRefName: `run-W1-T${prNumber}-1`, headSha: `head-${prNumber}`, createdAt, lastActivityAt: createdAt,
    reviewState: "none", checksState: "green", mergeState: "clean", changedFiles: ["src/fixture.ts"],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  };
}

const running = pr(23090, 120);
const waiting = pr(23086, 111);
const ordinary = pr(23096, 11);
const fresh = pr(23089, 2);
const expeditedPrs = [running, waiting, fresh];
const isExpedited = (candidate: OpenPrView): boolean => expeditedPrs.includes(candidate);
const numbers = (prs: readonly OpenPrView[]): number[] => prs.map((candidate) => candidate.prNumber);

/** The light pass's selection at a width of one, with `slots` of the expedited share still free. */
const admitted = (prs: OpenPrView[], slots: number): number[] => numbers(selectReviewAdmissions(
  prs, DEFAULT_SWEEP_POLICY, NOW, undefined, 1, undefined, undefined, undefined, false, [], isExpedited, slots).spawning);

function withExpedites<T>(start: () => T): T {
  const plan = mergePlanBlobs([{ label: "fixture.yaml", text: JSON.stringify(expeditedPrs.map((candidate) => ({
    id: candidate.taskId, title: "fixture", repo: "fixture", status: "queued", type: "implement", depends_on: [],
    attempts: 0, files: ["src/fixture.ts"], expedite: "operator ask",
  }))) }]);
  return withSweepTaskReaders({
    reloadPlanForFixImpl: () => plan,
    opsCatalogForContract: { repository: "fixture/ops", current: () => ({ outcome: "ok" as const, plan }) },
  }, start)();
}

function fixture(width: () => number) {
  const started: number[] = [];
  const holds = new Map<number, () => void>();
  let finishing = false;
  const deps: SweepDeps = {
    ledgerPath: "/unused/expedite-share.ndjson", runId: "expedite-share", now: () => NOW,
    readLedger: () => [], appendLine: () => {},
    readActiveWorkerCount: () => 0, selectAdaptiveReviewWidth: () => width(),
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: async (candidate) => {
      started.push(candidate.prNumber);
      if (!finishing) await new Promise<void>((resolve) => holds.set(candidate.prNumber, resolve));
    },
  };
  const release = (candidate: OpenPrView): void => {
    const done = holds.get(candidate.prNumber);
    assert.ok(done, `review ${candidate.prNumber} started`);
    done();
  };
  const finish = async (): Promise<void> => {
    finishing = true;
    for (const done of holds.values()) done();
    await drainInFlightReviews({ boundMs: 1000 });
  };
  const until = async (count: number): Promise<void> => {
    for (let turn = 0; turn < 200 && started.length < count; turn++) await setImmediate();
    assert.ok(started.length >= count, `expected ${count} reviews to start, saw ${started.join(", ")}`);
  };
  return { deps, started, release, finish, until };
}

test("W1-T17727 criterion 1: with the share spent, the expedited head that has waited longest is still picked first", () => {
  assert.deepEqual(admitted([ordinary, waiting], 0), [waiting.prNumber]);
  assert.deepEqual(admitted([waiting], 0), [waiting.prNumber], "no ordinary head waits, so the slot is not left empty");
});

test("W1-T17727 criterion 2: with the share spent, an expedited head has no weight over an ordinary one that waited longer", () => {
  assert.deepEqual(admitted([fresh, ordinary], 0), [ordinary.prNumber]);
  const nearly = pr(23088, 10);
  expeditedPrs.push(nearly);
  try {
    assert.deepEqual(admitted([nearly, ordinary], 1), [nearly.prNumber], "inside the share the weight still counts");
    assert.deepEqual(admitted([nearly, ordinary], 0), [ordinary.prNumber], "over the share only the wait counts");
  } finally {
    expeditedPrs.pop();
  }
});

test("W1-T17727 criterion 3: a refill starts the longest-waiting expedited head while another expedited review runs", async () => {
  // Width two holds one expedited slot, which `running` keeps for the whole test.
  const live = fixture(() => 2);
  const older = pr(23080, 200);
  try {
    await withExpedites(() => runSweepLightPass([running, older, ordinary, waiting], live.deps));
    await live.until(2);
    assert.deepEqual([...live.started].sort(), numbers([older, running]));
    live.release(older);
    await live.until(3);
    assert.equal(live.started[2], waiting.prNumber, "THE CLAIM: the freed lane goes to the 111-minute head, not the 11-minute one");
  } finally {
    await live.finish();
  }
});

test("W1-T17727 criterion 4: a full pass picks by wait once the expedited share is spent", async () => {
  const live = fixture(() => 2);
  try {
    const pass = withExpedites(() => runSweep([running, ordinary, waiting], { ...live.deps, repairAdmissionSurface: "full" }));
    await live.until(2);
    assert.deepEqual(live.started, numbers([running, waiting]));
    await live.finish();
    await pass;
  } finally {
    await live.finish();
  }
});
