import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import timers, { setImmediate as turn } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  asyncProofSpawnerWith, judgeReviewAsync, pinnedVitestCli,
  registerReviewerCheckout, reviewLanePr, type ReviewVerdict,
} from "#src/lib/review.js";
import { createDetachedWorkHost, type DetachedWorkSpec } from "#src/lib/run-child.js";
import {
  DEFAULT_SWEEP_POLICY, installDetachedWorkHost, runSweepLightPass, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { acquireTestSlot, acquireTestSlotAsync, TEST_SLOT_WAIT_BOUND_MS } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildSweepEffects, reviewCommand, runDetachedWork, spawnRmdReviewForFreshTree } from "#test/helpers/run-task-test.js";

const PROOF_TIMEOUT_MS = 180_000;
const HANDED = "RMD_REVIEW_ADMITTED_AT_MS";

const proofRows = (ledger: string): Array<Record<string, unknown>> =>
  readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(row => row.step === "review.proof_execution");

/** Proof rows are written only for a checkout the reviewer cut, so the fixture dir is registered as one. */
const judgeOneProof = (dir: string, ledger: string, execute: () => Promise<"pass">): Promise<ReviewVerdict> => {
  registerReviewerCheckout(dir);
  return judgeReviewAsync([{ claim: "the marker exists", proof: "unit test: the marker exists" }], {
    diff: "", report: "the marker exists", headCheckoutDir: dir, proofLedgerPath: ledger,
    sampleLoad: () => ({ load1: 3 }), asyncExecProof: execute,
  });
};

/** Sets env keys for one test and puts back what was there. */
function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(values)) {
    const before = process.env[key];
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** A private slot pool whose only slot is held, under a fake clock. */
function heldPool(t: TestContext): string {
  const { dir } = ownedFixtureDir(t, "review-proof-wait");
  const slots = join(dir, "slots");
  mkdirSync(slots);
  setEnv(t, { RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOTS: "1", RMD_TEST_SLOT_PARENT: undefined, [HANDED]: undefined });
  const holder = acquireTestSlot("fixture holder", { dir: slots, slots: 1, log: () => {}, say: () => {} });
  assert.equal(holder.outcome, "acquired");
  t.after(() => holder.release());
  t.mock.method(process.stderr, "write", () => true);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const sleep = t.mock.method(timers, "setTimeout", (ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
  syncBuiltinESMExports();
  t.after(() => { sleep.mock.restore(); t.mock.timers.reset(); syncBuiltinESMExports(); });
  return dir;
}

const prView = (prNumber: number): OpenPrView => ({
  prNumber, prUrl: `https://github.com/acme/example/pull/${prNumber}`, createdAt: "2026-12-01T05:00:00Z",
  taskId: `PR-${prNumber}`, reviewState: "none", checksState: "green", unmetCriteria: [], body: "",
  priorStrikes: 0, lastActivityAt: new Date().toISOString(), headSha: "a".repeat(40), autoMergeArmed: false,
});

/** Runs `review` as the production sweep's own review lane runs it: the admission never comes from this test. */
async function admitted(dir: string, pr: OpenPrView, review: NonNullable<SweepDeps["postReview"]>): Promise<void> {
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let failure: { error: unknown } | undefined;
  await runSweepLightPass([pr], {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    ledgerPath: join(dir, "sweep.ndjson"), runId: "SWEEP-T16175", now: () => Date.now(),
    postReview: async (...args) => {
      try {
        await review(...args);
      } catch (error) {
        failure = { error }; // the sweep contains a thrown review, so it is rethrown below
        throw error;
      } finally { finish(); }
    },
  }, DEFAULT_SWEEP_POLICY);
  await finished;
  if (failure) throw failure.error;
}

/** The production postReview effect, with the review itself and every outward read replaced. */
const laneEffects = (dir: string, pairAfterLiveReviewImpl?: () => void) => buildSweepEffects({
  owner: "acme", repo: "example", localRepoName: "not-example", config: { root: dir } as never,
  ledgerPath: join(dir, "ledger-lane.ndjson"), runId: "T16175-lane", plan: { tasks: [], byId: new Map() } as never,
  log: () => {}, reviewRunner: async () => 0, pairAfterLiveReviewImpl,
  reviewerCodeFreshnessImpl: () => ({ status: "fresh", codeSha: "c".repeat(40), originMainSha: "c".repeat(40), advance: "none" }),
});

/** The spec the production host writes for the review the sweep admits. The child launch itself is not started. */
async function admittedChildSpec(t: TestContext, dir: string, prNumber: number): Promise<DetachedWorkSpec> {
  let work: DetachedWorkSpec | undefined;
  installDetachedWorkHost(createDetachedWorkHost({
    stateRoot: dir, repoDir: dir, root: dir, repo: "example", log: () => {}, readMode: () => "on",
    readLedger: () => [{ step: "daemon.freshness_drain.completed", detached_work_placement: { review: "child" } }],
    spawn: async input => { work = input.work; return { started: false } as never; },
  }));
  t.after(() => installDetachedWorkHost(undefined));
  const effects = laneEffects(dir);
  await admitted(dir, prView(prNumber), (...args) => withLiveWritesAllowed(() => effects.postReview!(...args)));
  assert.ok(work, "the production host wrote a review child spec");
  return JSON.parse(JSON.stringify(work)) as DetachedWorkSpec;
}

/** What the production fresh-tree spawn puts in its `rmd review` child's environment. */
async function handedToFreshTree(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const tree = join(dir, "tree");
  mkdirSync(join(tree, "bin"), { recursive: true });
  writeFileSync(join(tree, "bin", "rmd"), `#!/usr/bin/env bash\nprintf %s "\${${HANDED}-unset}" > "$(dirname "$0")/handed"\n`);
  chmodSync(join(tree, "bin", "rmd"), 0o755);
  const code = await spawnRmdReviewForFreshTree(tree, ["1"], undefined, env, undefined, { storeRoot: join(dir, "store") });
  assert.equal(code, 0);
  return readFileSync(join(tree, "bin", "handed"), "utf8");
}

/** Runs `inside` where `rmd review` makes its first PR read, then ends that review. */
async function inRmdReview(inside: () => Promise<void>): Promise<void> {
  const end = new Error("the fixture review ends at its first read");
  await assert.rejects(reviewCommand("1", ["--repo", "acme/example"], {
    resolveOwnerRepo: () => ({ owner: "acme", repo: "example" }),
    fetchView: async () => { await inside(); throw end; },
  }), end);
}

const waitLeftMs = (elapsedMinutes: number): number =>
  Math.max(0, (DEFAULT_SWEEP_POLICY.pendingCeilingMinutes - elapsedMinutes) * 60_000 - PROOF_TIMEOUT_MS);

/** Runs one vitest proof in the caller's context and watches it either side of `waitMs`. */
async function watchProofWait(t: TestContext, dir: string, waitMs: number) {
  let cpuAdmissions = 0, settled = false, settledEarly = false;
  const spawn = asyncProofSpawnerWith(async () => { cpuAdmissions++; throw new Error("unexpected CPU admission"); });
  const review = judgeOneProof(dir, join(dir, "ledger.ndjson"), async () => {
    await spawn(process.execPath, [pinnedVitestCli(dir), "run"], dir, PROOF_TIMEOUT_MS);
    return "pass";
  }).then(result => { settled = true; return result; });
  await turn();
  if (waitMs > 0) {
    t.mock.timers.tick(waitMs - 1);
    await turn();
    settledEarly = settled;
    t.mock.timers.tick(1);
  }
  await turn();
  const settledAtBound = settled;
  // Drain a 45-minute wait too, so a failing run leaves no pending work.
  t.mock.timers.tick(TEST_SLOT_WAIT_BOUND_MS);
  const verdict = await review;
  return { settledEarly, settledAtBound, cpuAdmissions, verdict };
}

function assertStoppedAt(dir: string, seen: Awaited<ReturnType<typeof watchProofWait>> | undefined, waitMs: number): void {
  assert.ok(seen, "the proof ran");
  assert.equal(seen.settledEarly, false, "still waiting just before the review's bound");
  assert.equal(seen.settledAtBound, true, "stopped waiting at the review's bound");
  assert.equal(seen.cpuAdmissions, 0, "no CPU admission and so no child");
  const rows = proofRows(join(dir, "ledger.ndjson"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.outcome, "slot_wait_exceeded");
  assert.equal(rows[0]!.wait_ms, waitMs);
  assert.equal(seen.verdict.criteria[0]?.proof_exec, "inconclusive_load", "an unrun proof is no verdict");
  assert.equal(seen.verdict.state, "pending");
  assert.equal(seen.verdict.criteria[0]?.load?.start.load1, undefined, "it records no start load");
}

test("a review proof stops waiting for a test slot before its review's ceiling", async (t) => {
  for (const elapsedMinutes of [20, 50, 59]) {
    await t.test(`in the sweep's process, ${elapsedMinutes}m after the review was admitted`, async (t) => {
      const dir = heldPool(t), waitMs = waitLeftMs(elapsedMinutes);
      let seen: Awaited<ReturnType<typeof watchProofWait>> | undefined;
      await admitted(dir, prView(16175 + elapsedMinutes), async () => {
        t.mock.timers.tick(elapsedMinutes * 60_000);
        seen = await watchProofWait(t, dir, waitMs);
      });
      assertStoppedAt(dir, seen, waitMs);
    });
  }

  await t.test("in a run child, from the spec the sweep's host wrote", async (t) => {
    const dir = heldPool(t), waitMs = waitLeftMs(20);
    const work = await admittedChildSpec(t, dir, 16301);
    t.mock.timers.tick(20 * 60_000);
    let seen: Awaited<ReturnType<typeof watchProofWait>> | undefined;
    await runDetachedWork(work, { runId: "RUN-T16175", taskId: "PR-16301" }, {
      log: () => {}, reviewCommand: async () => { seen = await watchProofWait(t, dir, waitMs); return 0; },
    });
    assertStoppedAt(dir, seen, waitMs);
  });

  await t.test("in a fresh-tree rmd review, from what its parent handed it", async (t) => {
    const dir = heldPool(t), waitMs = waitLeftMs(20);
    let handed = "";
    await admitted(dir, prView(16302), async () => { handed = await handedToFreshTree(dir); });
    t.mock.timers.tick(20 * 60_000);
    process.env[HANDED] = handed;
    let seen: Awaited<ReturnType<typeof watchProofWait>> | undefined;
    await inRmdReview(async () => {
      assert.equal(process.env[HANDED], undefined, "no grandchild inherits it");
      seen = await watchProofWait(t, dir, waitMs);
    });
    assertStoppedAt(dir, seen, waitMs);
  });

  await t.test("a run child hands its admission on to a fresh tree", async (t) => {
    const dir = heldPool(t);
    const startedAtMs = Date.now();
    const work = await admittedChildSpec(t, dir, 16303);
    t.mock.timers.tick(20 * 60_000);
    let handed = "";
    await runDetachedWork(work, { runId: "RUN-T16175", taskId: "PR-16303" }, {
      log: () => {}, reviewCommand: async () => { handed = await handedToFreshTree(dir); return 0; },
    });
    assert.equal(handed, String(startedAtMs));
  });
});

test("a shadow of an admitted review is handed no admission", async (t) => {
  const dir = heldPool(t), pr = prView(16304);
  let shadow: Promise<string> | undefined;
  let lane: unknown;
  const effects = laneEffects(dir, () => { lane = reviewLanePr.getStore(); shadow = handedToFreshTree(dir); });
  await admitted(dir, pr, (...args) => withLiveWritesAllowed(() => effects.postReview!(...args)));
  assert.ok(shadow, "the full review's settle started its shadow");
  assert.equal(await shadow, "unset");
  assert.deepEqual(lane, { prUrl: pr.prUrl, createdAt: pr.createdAt }, "it keeps the PR view that bounds its lookups");
});

test("an errored review proof row says why", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-proof-error");
  const cases: Array<[unknown, string]> = [
    [new Error(`${"x".repeat(250)}\nsecond line`), "x".repeat(200)],
    ...["\n", "\r\n", "\r", " ", " "].map(
      (separator): [unknown, string] => [new Error(`first line${separator}second line`), "first line"]),
    ["a thrown string\nrest", "a thrown string"],
  ];
  for (const [index, [thrown, reason]] of cases.entries()) {
    const ledger = join(dir, `ledger-${index}.ndjson`);
    await judgeOneProof(dir, ledger, async () => { throw thrown; });
    const rows = proofRows(ledger);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.outcome, "error");
    assert.equal(rows[0]!.error, reason);
  }
});

test("W1-T16175 criterion 3: other slot waiters and a review proof with no admission keep the default bound", async (t) => {
  const dir = heldPool(t);
  const cpuReached = new Error("CPU admission reached");
  let cpuAdmissions = 0, otherSettled = false, proofsSettled = 0;
  const spawn = asyncProofSpawnerWith(async () => { cpuAdmissions++; throw cpuReached; });
  const proofs: Array<Promise<void>> = [];
  const proof = async (): Promise<void> => {
    const waiting = assert.rejects(spawn(process.execPath, [pinnedVitestCli(dir), "run"], dir, PROOF_TIMEOUT_MS), cpuReached)
      .then(() => { proofsSettled++; });
    proofs.push(waiting);
    await waiting;
  };
  // No review lane at all: a hand `rmd review`.
  const reviews: Array<Promise<unknown>> = [proof()];
  // A run child whose spec carries no admission, or one that is not an epoch millisecond.
  for (const admittedAtMs of [undefined, null, "", "soon", "-5", "1.5", -1, 1.5, true]) {
    reviews.push(runDetachedWork({ kind: "review", prNumber: 1, inputs: { admittedAtMs } },
      { runId: "RUN-T16175", taskId: "PR-1" }, { log: () => {}, reviewCommand: async () => { await proof(); return 0; } }));
  }
  // A fresh-tree child handed a value that is not one.
  for (const handed of ["", "soon", "-5", "1.5", "Infinity"]) {
    process.env[HANDED] = handed;
    reviews.push(inRmdReview(proof));
  }
  // A waiter that is not a review proof, even inside an admitted review's lane.
  let other!: ReturnType<typeof acquireTestSlotAsync>;
  await admitted(dir, prView(16305), () => {
    other = acquireTestSlotAsync("ordinary waiter", { log: () => {}, say: () => {} })
      .then(lease => { otherSettled = true; return lease; });
  });
  await turn();
  const waiters = reviews.length;
  t.mock.timers.tick(TEST_SLOT_WAIT_BOUND_MS - 1);
  await turn();
  assert.equal(proofs.length, waiters, "every proof is waiting for the slot");
  assert.equal(otherSettled, false);
  assert.equal(proofsSettled, 0);
  assert.equal(cpuAdmissions, 0);
  t.mock.timers.tick(1);
  const lease = await other;
  await Promise.all(reviews);
  assert.equal(lease.outcome, "wait_bound_exceeded");
  assert.equal(lease.waitedMs, TEST_SLOT_WAIT_BOUND_MS);
  assert.equal(cpuAdmissions, waiters, "each unslotted proof still starts, as before");
  lease.release();
  // Outside any admitted review, an inherited value is never passed on.
  assert.equal(await handedToFreshTree(dir, { ...process.env, [HANDED]: "1" }), "unset");
});
