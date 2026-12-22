/**
 * W1-T17848 — A PULL REQUEST THAT ALREADY PASSED ITS REVIEW IS RE-CHECKED BEFORE ANY FIRST REVIEW STARTS.
 *
 * OBSERVED 2026-12-22: #23162 passed review at 05:32Z and the merge step brought it up to date with main. Its CI was green
 * again at 05:55Z, and it needed only its proofs re-run. At 06:07Z it was still not admitted, because #23150, a new review, had
 * been admitted ahead of it. No core pull request merged for over an hour while five had passed.
 */
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { mergePlanBlobs } from "#src/lib/plan.js";
import {
  drainInFlightReviews, lightPassEarlyReviewBatch, runSweep, runSweepLightPass, withSweepTaskReaders, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-22T06:07:00Z");

function pr(prNumber: number, minutesAgo: number, over: Partial<OpenPrView> = {}): OpenPrView {
  const createdAt = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    prNumber, prUrl: `https://github.com/fixture/repo/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headRefName: `run-W1-T${prNumber}-1`, headSha: `head-${prNumber}`, createdAt, lastActivityAt: createdAt,
    reviewState: "none", checksState: "green", mergeState: "clean", changedFiles: ["src/fixture.ts"],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, priorReviewAttemptsForInput: 0, ...over,
  };
}

type Row = Record<string, unknown>;
const JUDGED_HEAD = "judged-head";
/** A verdict stands at an earlier head; since then only main was merged in. */
const judged: Partial<OpenPrView> = {
  reviewOrphanedByPush: true, reviewedHeadSha: JUDGED_HEAD,
  reviewedOwnDiffDigest: "own", currentOwnDiffDigest: "own", reviewedContractDigest: "contract", currentContractDigest: "contract",
  reviewedMergeBaseSha: "old-main", currentMergeBaseSha: "new-main",
};
const verdict = (prNumber: number, state: string, over: Row = {}): Row => ({ ts: "2026-12-22T05:32:20.000Z", step: "review.posted", state,
  task_id: `W1-T${prNumber}`, pr_url: `https://github.com/fixture/repo/pull/${prNumber}`, head_sha: JUDGED_HEAD, ...over });
const passed = pr(23162, 5, judged);
const PASS = [verdict(passed.prNumber, "success")];
const older = pr(23150, 300);
const expedited = pr(23133, 400);

function withExpedited<T>(start: () => T): T {
  const plan = mergePlanBlobs([{ label: "fixture.yaml", text: JSON.stringify([{
    id: expedited.taskId, title: "fixture", repo: "fixture", status: "queued", type: "implement", depends_on: [],
    attempts: 0, files: ["src/fixture.ts"], expedite: "operator ask",
  }]) }]);
  return withSweepTaskReaders({
    reloadPlanForFixImpl: () => plan,
    opsCatalogForContract: { repository: "fixture/ops", current: () => ({ outcome: "ok" as const, plan }) },
  }, start)();
}

/** A pass at a review width of `width`, whose reviews each run until `finish`; `one` ends only the first. */
function start(prs: OpenPrView[], pass: "light" | "full", ledger: Row[], width = 1, over: Partial<SweepDeps> = {}) {
  const started: number[] = [];
  const holds: Array<() => void> = [];
  let finishing = false;
  const deps: SweepDeps = {
    ledgerPath: "/unused/carried-pass.ndjson", runId: "carried-pass", now: () => NOW, readLedger: () => ledger, appendLine: () => {},
    readActiveWorkerCount: () => 0, selectAdaptiveReviewWidth: () => width,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: async (candidate) => {
      started.push(candidate.prNumber);
      if (!finishing) await new Promise<void>((resolve) => holds.push(resolve));
    },
    ...over,
  };
  const running = withExpedited(() => pass === "light" ? runSweepLightPass(prs, deps)
    : runSweep(prs, { ...deps, repairAdmissionSurface: "full" }));
  return {
    started,
    one: () => holds[0]!(),
    until: async (count: number) => { for (let turn = 0; turn < 200 && started.length < count; turn++) await setImmediate(); },
    finish: async () => {
      finishing = true;
      for (const done of holds) done();
      await running;
      await drainInFlightReviews({ boundMs: 1000 });
    },
  };
}

/** The first pull request a pass starts a review for. */
async function firstReviewed(prs: OpenPrView[], pass: "light" | "full", ledger: Row[]): Promise<number | undefined> {
  const run = start(prs, pass, ledger);
  await run.until(1);
  const first = run.started[0];
  await run.finish();
  return first;
}
const PASSES = ["light", "full"] as const;

test("W1-T17848 criterion 1: a head whose pass carries over is admitted before an older head that needs a full review", async () => {
  for (const pass of PASSES) {
    assert.equal(await firstReviewed([older, expedited, passed], pass, PASS), passed.prNumber, `${pass} pass: THE CLAIM, an expedited full review included`);
    assert.equal(await firstReviewed([older, expedited, passed], pass, []), expedited.prNumber, `${pass} pass, control: with no recorded pass the order is today's`);
  }
  // The batch the daemon hands over before its refresh step ranks on the same order: the older, delayed head no longer outranks it.
  const read = { ledgerPath: "/unused/carried-pass.ndjson", now: () => NOW };
  const early = (ledger: Row[]) => lightPassEarlyReviewBatch([older, passed], [passed], { ...read, readLedger: () => ledger }).map((head) => head.prNumber);
  assert.deepEqual(early(PASS), [passed.prNumber], "THE CLAIM: the early batch starts the passed head");
  assert.deepEqual(early([]), [], "control: an unjudged head waits behind the older one");
});

test("W1-T17848 criterion 2: a freed review slot goes to a head whose pass carries over before a full review", async () => {
  // Two passes carry over, so one is still waiting when the first one's slot is freed.
  const second = pr(23164, 4, judged);
  const run = start([older, expedited, second, passed], "light", [...PASS, verdict(second.prNumber, "success")]);
  try {
    await run.until(1);
    assert.deepEqual(run.started, [passed.prNumber], "among themselves the longest wait goes first");
    run.one();
    await run.until(2);
    assert.deepEqual(run.started, [passed.prNumber, second.prNumber], "THE CLAIM: the freed slot goes to the other passed head");
  } finally {
    await run.finish();
  }
});

test("W1-T17848: when several passes wait for one lane, the pass holding the carried pass gets it", async () => {
  for (const [ledger, first, why] of [[PASS, passed, "THE CLAIM"], [[], older, "control: with no recorded pass the order is today's"]] as const) {
    const wait = (prs: OpenPrView[]) => start(prs, "light", [...ledger], 1, { readOpenPrsForRefill: async () => prs });
    const busy = start([pr(23140, 500)], "light", [...ledger]);
    await busy.until(1);
    // The older head's pass waits last, so a tie between passes would hand the lane to it.
    const runs = [wait([passed]), wait([older])];
    try {
      for (let turn = 0; turn < 200; turn++) await setImmediate();
      const started = () => runs.flatMap((run) => run.started);
      assert.deepEqual(started(), [], "control: the only lane is taken");
      busy.one();
      for (let turn = 0; turn < 200 && started().length === 0; turn++) await setImmediate();
      assert.deepEqual(started(), [first.prNumber], why);
    } finally {
      for (const run of [...runs, busy]) await run.finish();
    }
  }
});

test("W1-T17848 criterion 3: invariant:first-reviews-keep-their-order — heads that need a full review keep their order among themselves, expedited ones included", async () => {
  const younger = pr(23170, 200);
  for (const pass of PASSES) {
    assert.equal(await firstReviewed([younger, older, expedited], pass, PASS), expedited.prNumber, `${pass} pass: the expedited head first`);
    assert.equal(await firstReviewed([younger, older], pass, PASS), older.prNumber, `${pass} pass: then the longest wait`);

    // At a width of two the expedite share is one review. The re-check of an expedited head leaves it to the full reviews.
    const carried = pr(23170, 5, { ...judged, taskId: expedited.taskId });
    const fresh = pr(expedited.prNumber, 10);
    const ordinary = pr(23150, 60);
    const run = start([ordinary, fresh, carried], pass, [verdict(carried.prNumber, "success", { task_id: carried.taskId })], 2);
    try {
      await run.until(2);
      assert.deepEqual(run.started, [carried.prNumber, fresh.prNumber], `${pass} pass: the expedited full review keeps its place`);
      // The slot the ordinary review would take next is freed by the re-check, while the expedited full review still runs.
      run.one();
      await run.until(3);
      assert.deepEqual(run.started, [carried.prNumber, fresh.prNumber, ordinary.prNumber], `${pass} pass: then the ordinary one`);
    } finally {
      await run.finish();
    }
  }
});

test("W1-T17848: a head whose kept verdict is a failure, no longer holds, or was already re-checked at this input waits its turn", async () => {
  const cases: Array<[string, Partial<OpenPrView>, Row[]]> = [
    ["the kept verdict is a failure", {}, [...PASS, verdict(passed.prNumber, "failure")]],
    ["the pass was another pull request's", {}, [verdict(23999, "success")]],
    ["the pass was at another head", {}, [verdict(passed.prNumber, "success", { head_sha: "older-head" })]],
    ["a judgment already completed at this exact input", { priorReviewAttemptsForInput: 1 }, PASS],
    ["its own diff changed", { currentOwnDiffDigest: "new work" }, PASS],
    ["its contract changed", { currentContractDigest: "amended" }, PASS],
  ];
  for (const [why, over, ledger] of cases) {
    const head = pr(23162, 5, { ...judged, ...over });
    for (const pass of PASSES) assert.equal(await firstReviewed([head, older], pass, ledger), older.prNumber, `${pass} pass: ${why}`);
  }
});
