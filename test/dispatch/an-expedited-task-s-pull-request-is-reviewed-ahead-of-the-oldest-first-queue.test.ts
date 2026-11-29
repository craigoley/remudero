import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { expediteReason } from "#src/lib/drain.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, lightPassEarlyReviewBatch, needsPersonPredicate,
  orderPendingReviewsNeedsPersonLast, runSweep, runSweepLightPass, selectReviewAdmissions,
  withSweepTaskReaders, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

const NOW = Date.parse("2026-11-29T11:00:00Z");

function pr(prNumber: number, minutesAgo: number): OpenPrView {
  const createdAt = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    prNumber, prUrl: `https://github.com/fixture/repo/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headRefName: `run-W1-T${prNumber}-1`, headSha: `head-${prNumber}`, createdAt, lastActivityAt: createdAt,
    reviewState: "none", checksState: "green", mergeState: "clean", changedFiles: ["src/fixture.ts"],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  };
}

const ordinary = pr(151951, 60);
const expedited = pr(151952, 10);
const expediteNext = pr(151953, 9);
const expediteLast = pr(151954, 8);
const isExpedited = (candidate: OpenPrView): boolean => [expedited, expediteNext, expediteLast].includes(candidate);
const numbers = (prs: readonly OpenPrView[]): number[] => prs.map((candidate) => candidate.prNumber);

function planFor(prs: readonly OpenPrView[], expedite: string | undefined, origin?: string) {
  return mergePlanBlobs([{ label: "fixture.yaml", text: JSON.stringify(prs.map((candidate) => ({
    id: candidate.taskId, title: "fixture", repo: "fixture", status: "queued", type: "implement", depends_on: [],
    attempts: 0, files: ["src/fixture.ts"], expedite, origin,
  }))) }]);
}

function catalog(publicPrs: readonly OpenPrView[], opsPrs: readonly OpenPrView[] = []) {
  return taskReaders(planFor(publicPrs, " operator ask "), planFor(opsPrs, "ops ask"));
}

function taskReaders(publicPlan: ReturnType<typeof planFor>, opsPlan: ReturnType<typeof planFor>) {
  const reads = { public: 0, ops: 0 };
  const readers = {
    reloadPlanForFixImpl: () => { reads.public++; return publicPlan; },
    opsCatalogForContract: { repository: "fixture/ops", current: () => {
      reads.ops++;
      return { outcome: "ok" as const, plan: opsPlan };
    } },
  };
  return { reads, run: <T>(start: () => T): T => withSweepTaskReaders(readers, start)() };
}

function fixture(width: number) {
  const rows: Record<string, unknown>[] = [];
  const started: number[] = [];
  const holds = new Map<number, () => void>();
  let finishing = false;
  const release = (candidate: OpenPrView) => {
    const finish = holds.get(candidate.prNumber);
    assert.ok(finish, `review ${candidate.prNumber} started`);
    finish();
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/expedited-review.ndjson", runId: "expedited-review", now: () => NOW,
    readLedger: () => [], appendLine: (_path, row) => { rows.push(row); },
    readActiveWorkerCount: () => 0, selectAdaptiveReviewWidth: () => width,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: async (candidate) => {
      started.push(candidate.prNumber);
      if (!finishing) await new Promise<void>((resolve) => holds.set(candidate.prNumber, resolve));
    },
  };
  const finish = async () => {
    finishing = true;
    for (const resolve of holds.values()) resolve();
    await drainInFlightReviews({ boundMs: 1000 });
  };
  return { deps, rows, started, release, finish };
}

async function eventuallyStarted(started: number[], count: number): Promise<void> {
  for (let turn = 0; turn < 100 && started.length < count; turn++) await setImmediate();
  assert.ok(started.length >= count, `expected ${count} reviews to start, saw ${started.join(", ")}`);
}

function admissions(prs: OpenPrView[], width: number, needsPerson?: (candidate: OpenPrView) => boolean,
  expedite: (candidate: OpenPrView) => boolean = isExpedited): OpenPrView[] {
  return selectReviewAdmissions(prs, DEFAULT_SWEEP_POLICY, NOW, undefined, width, undefined, needsPerson,
    undefined, false, [], expedite).spawning;
}

test("W1-T15195 criterion 1: a width of one admits the expedited task queued fifty minutes later", async () => {
  assert.deepEqual(admissions([ordinary, expedited], 1), [expedited]);
  assert.deepEqual(admissions([ordinary, expedited], 1, undefined, () => false), [ordinary]);

  const live = fixture(1);
  try {
    await catalog([expedited]).run(() => runSweepLightPass([ordinary, expedited], live.deps));
    await eventuallyStarted(live.started, 1);
    assert.deepEqual(live.started, [expedited.prNumber]);
  } finally {
    await live.finish();
  }
});

test("a run-unfiled head keeps its ordinary position even with a catalog task ID", () => {
  const unfiled = { ...expedited, headRefName: "run-unfiled-1" };
  const deps = { ledgerPath: "/unused/expedited-review.ndjson", readLedger: () => [], now: () => NOW };
  assert.deepEqual(lightPassEarlyReviewBatch([ordinary, expedited], [ordinary], deps), [ordinary]);
  catalog([expedited]).run(() => {
    assert.deepEqual(lightPassEarlyReviewBatch([ordinary, unfiled], [ordinary], deps), [ordinary]);
    assert.deepEqual(lightPassEarlyReviewBatch([ordinary, expedited], [ordinary], deps), []);
  });
});

test("W1-T15195 criterion 2: width three leaves an ordinary slot and counts expedited reviews already in flight", async () => {
  const queue = [expediteLast, ordinary, expediteNext, expedited];
  assert.deepEqual(admissions(queue, 3), [expedited, expediteNext, ordinary]);
  assert.deepEqual(admissions([expedited, expediteNext, expediteLast], 3), [expedited, expediteNext]);

  const fresh = fixture(3);
  const newerOrdinary = { ...ordinary, createdAt: new Date(NOW - 60_000).toISOString() };
  try {
    await catalog([expedited, expediteNext], [expediteLast]).run(() =>
      runSweepLightPass([expediteLast, newerOrdinary, expediteNext, expedited], fresh.deps));
    await eventuallyStarted(fresh.started, 3);
    assert.deepEqual([...fresh.started].sort(), numbers([ordinary, expedited, expediteNext]));
  } finally {
    await fresh.finish();
  }

  const live = fixture(3);
  const firstPassTasks = catalog([expedited]);
  const secondPassTasks = catalog([expediteNext], [expediteLast]);
  try {
    await firstPassTasks.run(() => runSweepLightPass([expedited], live.deps));
    await eventuallyStarted(live.started, 1);
    await secondPassTasks.run(() => runSweepLightPass([expediteLast, ordinary, expediteNext], live.deps));
    await eventuallyStarted(live.started, 3);
    assert.deepEqual([...live.started].sort(), numbers([ordinary, expedited, expediteNext]));
    const row = live.rows.find((line) => line.step === "sweep.review_expedited" && line.pr_number === expediteNext.prNumber);
    assert.deepEqual([row?.share, row?.expedited_in_flight], [2, 1]);

    live.release(ordinary);
    for (let turn = 0; turn < 10; turn++) await setImmediate();
    assert.equal(live.started.includes(expediteLast.prNumber), false, "the ordinary release does not free expedited share");
    live.release(expedited);
    await eventuallyStarted(live.started, 4);
    assert.equal(live.started.at(-1), expediteLast.prNumber);
    const refill = live.rows.find((line) => line.step === "sweep.review_expedited" && line.pr_number === expediteLast.prNumber);
    assert.deepEqual([refill?.reason, refill?.share, refill?.expedited_in_flight], ["ops ask", 2, 1]);
  } finally {
    await live.finish();
  }
});

test("W1-T15195 criterion 3: needs-person-still-last even for expedited pull requests", () => {
  const held: OpenPrView = {
    ...expedited, reviewQueueHold: { kind: "changes-requested", headSha: expedited.headSha,
      holds: [{ login: "operator", reviewId: 1, commitId: expedited.headSha, submittedAt: new Date(NOW).toISOString() }] },
  };
  const needsPerson = needsPersonPredicate([]);
  assert.equal(needsPerson(held), true);
  const expedite = (candidate: OpenPrView) => candidate !== ordinary;
  const expected = [expediteNext, ordinary, held];
  assert.deepEqual(admissions([held, ordinary, expediteNext], 4, needsPerson, expedite), expected);
  assert.deepEqual(orderPendingReviewsNeedsPersonLast([held, ordinary, expediteNext].map((pr) => ({ pr })),
    needsPerson, undefined, expedite).map(({ pr }) => pr), expected);
});

test("W1-T15195 criterion 4: passes agree on the first pull request and preserve ordinary order", async () => {
  const lead = pr(151950, 70);
  const pair = [ordinary, expedited];
  for (const [tasks, first, second] of [[[], ordinary, expedited], [[lead, expedited], expedited, ordinary]] as const) {
    const live = fixture(1);
    const taskReaders = catalog(tasks);
    const compareExpedite = (candidate: OpenPrView) => tasks.some((pr) => pr === candidate);
    const delayed = pair.filter((candidate) => candidate !== first);
    try {
      await taskReaders.run(async () => {
        assert.deepEqual(lightPassEarlyReviewBatch(pair, [first], live.deps), [first]);
        assert.deepEqual(lightPassEarlyReviewBatch(pair, delayed, live.deps), []);
        assert.deepEqual(orderPendingReviewsNeedsPersonLast(pair.map((pr) => ({ pr })),
          undefined, undefined, compareExpedite).map(({ pr }) => pr), [first, second]);
        await runSweepLightPass([lead, ...pair], { ...live.deps, readOpenPrsForRefill: async () => pair });
        await eventuallyStarted(live.started, 1);
        assert.deepEqual(live.started, numbers([lead]));
        live.release(lead);
        await eventuallyStarted(live.started, 2);
        live.release(first);
        await eventuallyStarted(live.started, 3);
        assert.deepEqual(live.started, numbers([lead, first, second]));
        assert.deepEqual(live.rows.filter((row) => row.step === "sweep.review_refilled").map((row) => row.pr_number),
          numbers([first, second]));
      });
    } finally {
      await live.finish();
    }

    const full: number[] = [];
    await taskReaders.run(() => runSweep(pair, { ...live.deps, repairAdmissionSurface: "full",
      postReview: (candidate) => { full.push(candidate.prNumber); } }));
    assert.deepEqual(full, numbers([first, second]));
  }
});

test("W1-T15195 criterion 5: a light pass audits each expedited head it admits", async () => {
  const live = fixture(1);
  const tasks = catalog([expedited], [expedited, expediteNext]);
  try {
    await tasks.run(() => runSweepLightPass([ordinary, expediteNext, expedited], live.deps));
    await eventuallyStarted(live.started, 1);
    assert.deepEqual(live.started, [expedited.prNumber]);
    live.release(expedited);
    await eventuallyStarted(live.started, 2);
    assert.deepEqual(live.started, numbers([expedited, expediteNext]));
    live.release(expediteNext);
    await eventuallyStarted(live.started, 3);
    const rows = live.rows.filter((row) => row.step === "sweep.review_expedited");
    assert.deepEqual(rows.map(({ pr_number, task_id, head_sha, reason, share, expedited_in_flight }) =>
      ({ pr_number, task_id, head_sha, reason, share, expedited_in_flight })), [
      { pr_number: expedited.prNumber, task_id: expedited.taskId, head_sha: expedited.headSha,
        reason: "operator ask", share: 1, expedited_in_flight: 0 },
      { pr_number: expediteNext.prNumber, task_id: expediteNext.taskId, head_sha: expediteNext.headSha,
        reason: "ops ask", share: 1, expedited_in_flight: 0 },
    ]);
    assert.deepEqual(tasks.reads, { public: 1, ops: 1 });
  } finally {
    await live.finish();
  }
});

test("daemon-shaped review readers use drain's reason for an operator ruling and ignore blank declarations", async () => {
  const publicPlan = planFor([expedited], " \t ", "operator-ruling#42");
  const opsPlan = planFor([ordinary], " \t ");
  const live = fixture(1);
  try {
    await taskReaders(publicPlan, opsPlan).run(() => runSweepLightPass([ordinary, expedited], live.deps));
    await eventuallyStarted(live.started, 1);
    assert.deepEqual(live.started, [expedited.prNumber]);
    const task = publicPlan.byId.get(expedited.taskId!);
    assert.ok(task);
    const reason = expediteReason(task);
    assert.equal(reason, "operator ruling");
    live.release(expedited);
    await eventuallyStarted(live.started, 2);
    assert.equal(live.started.at(-1), ordinary.prNumber);
    assert.deepEqual(live.rows.filter((row) => row.step === "sweep.review_expedited").map((row) => row.reason), [reason]);
  } finally {
    await live.finish();
  }
});
