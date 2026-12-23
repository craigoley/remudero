import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { asyncProofSpawnerWith, judgeReviewAsync, pinnedVitestCli, reviewLanePr } from "#src/lib/review.js";
import { pendingProofRetryCause, reviewWithheldLadder, type OpenPrView } from "#src/lib/sweep.js";
import { acquireTestSlot, REVIEW_PROOF_SLOT_LABEL, TEST_SLOT_WAIT_BOUND_MS, testSlotAcquisition, testSlotAdmissionOrder,
  type TestSlotLease } from "#src/lib/test-slot.js";
import { testSlotQueueDir, testSlotTicketName, type QueuedTicket, type TestSlotTicket } from "#src/lib/test-slot-queue.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SEC = 1_000, MIN = 60 * SEC;
const RETRO = "retro-preflight:plan-reading-suites";

function queued(now: number, label: string, waitedMs: number, extra: Partial<TestSlotTicket> = {}): QueuedTicket {
  const at = new Date(now - waitedMs).toISOString();
  return { name: testSlotTicketName(now - waitedMs, 0, label), ticket: { pid: 1, host: hostname(), label, nonce: label,
    arrivedAt: at, heartbeatAt: at, heartbeatIntervalMs: 5 * SEC, ...extra } };
}
const order = (line: readonly QueuedTicket[], now: number): string[] => testSlotAdmissionOrder(line, now).map(t => t.ticket.label);

function slotDir(t: TestContext): string {
  const dir = join(ownedFixtureDir(t, "reviews-first-slot").dir, "slots");
  mkdirSync(dir);
  return dir;
}

const tickets = (dir: string): TestSlotTicket[] => !existsSync(testSlotQueueDir(dir)) ? [] :
  readdirSync(testSlotQueueDir(dir)).filter(name => name.endsWith(".json"))
    .map(name => JSON.parse(readFileSync(join(testSlotQueueDir(dir), name), "utf8")) as TestSlotTicket);

test("W1-T18020 criterion 1: a review proof that arrives last takes the freed slot before a waiting background check", t => {
  const dir = slotDir(t);
  let now = Date.now() + 5 * MIN;
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const base = { dir, slots: 1, queue: true, clock, load: () => ({ cores: 8, load1: 0 }), hostname, bootId: () => "boot-1",
    pidNamespace: () => "ns-1", isPidAlive: () => true, log: () => {}, say: () => {} };
  const holder = acquireTestSlot("holder", { ...base, pid: 4_191_101 });
  const retro = testSlotAcquisition(RETRO, { ...base, pid: 4_191_102 });
  const review = testSlotAcquisition(REVIEW_PROOF_SLOT_LABEL, { ...base, pid: 4_191_103 });
  const lease = (step: IteratorResult<number, TestSlotLease>): TestSlotLease | undefined => step.done ? step.value : undefined;

  assert.equal(lease(retro.next()), undefined);
  now += 20 * MIN;
  assert.equal(lease(review.next()), undefined);
  assert.deepEqual(tickets(dir).map(ticket => [ticket.label, ticket.reviewProof]).sort(), [[RETRO, undefined], [REVIEW_PROOF_SLOT_LABEL, true]].sort(),
    "only the review's own ticket says it is a review");
  holder.release();
  now += 5 * SEC;
  assert.equal(lease(retro.next()), undefined, "the background check polls first, sees the review, and waits");
  const proof = lease(review.next());
  assert.equal(proof?.outcome, "acquired");
  proof!.release();
  now += 5 * SEC;
  const background = lease(retro.next());
  assert.equal(background?.outcome, "acquired", "the background check is next");
  background!.release();
});

test("W1-T18020 criterion 2: work that waited two thirds of the wait bound takes its turn before a newer review proof", () => {
  const now = Date.now(), turn = TEST_SLOT_WAIT_BOUND_MS * 2 / 3;
  const review = (waitedMs: number) => queued(now, REVIEW_PROOF_SLOT_LABEL, waitedMs, { reviewProof: true });
  assert.deepEqual(order([queued(now, RETRO, turn - 1), review(0)], now), [REVIEW_PROOF_SLOT_LABEL, RETRO]);
  assert.deepEqual(order([queued(now, RETRO, turn), review(MIN)], now), [RETRO, REVIEW_PROOF_SLOT_LABEL]);
  // W1-T18487: past the bound its turn has come, also before a review that has waited longer.
  assert.deepEqual(order([queued(now, RETRO, turn), review(turn + MIN)], now), [RETRO, REVIEW_PROOF_SLOT_LABEL]);
  // Its price does not cost it that turn, and cheaper work that has not waited as long still yields to the review.
  assert.deepEqual(order([queued(now, "costly", turn, { costMs: 60 * MIN }), queued(now, "cheap", turn - 5 * MIN, { costMs: 3 * MIN }),
    review(turn - 10 * MIN)], now), ["costly", REVIEW_PROOF_SLOT_LABEL, "cheap"]);
});

test("W1-T18020 invariant: with no review proof waiting the order is the one before", () => {
  const now = Date.now();
  const line = [queued(now, "costly", 40 * MIN, { costMs: 60 * MIN }), queued(now, "cheap", 5 * MIN, { costMs: 3 * MIN }),
    queued(now, "unpriced", 20 * MIN), queued(now, "new", SEC, { costMs: MIN })];
  assert.deepEqual(order(line, now), ["unpriced", "cheap", "costly", "new"], "the long waiter is not moved up either");
});

test("W1-T18020 criterion 3: a review whose proof never got a slot waits again, and such waits never end in a hold", async t => {
  // The review's own spawner, with no time left to wait: it joins no child and gives up at once.
  const dir = slotDir(t);
  for (const [key, value] of Object.entries({ RMD_TEST_SLOT_DIR: dir, RMD_TEST_SLOTS: "1", RMD_TEST_SLOT_PARENT: undefined })) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const holder = acquireTestSlot(RETRO, { dir, slots: 1, log: () => {}, say: () => {} });
  t.after(() => holder.release());
  t.mock.method(process.stderr, "write", () => true);
  const spawn = asyncProofSpawnerWith(async () => { throw new Error("no child may start"); });
  const judge = (load1: number) => reviewLanePr.admitted({}, Date.now() - 60 * MIN, () =>
    judgeReviewAsync([{ claim: "the marker exists", proof: "unit test: the marker exists" }], {
      diff: "", report: "the marker exists", headCheckoutDir: dir, sampleLoad: () => ({ load1 }),
      asyncExecProof: async () => { await spawn(process.execPath, [pinnedVitestCli(dir), "run"], dir, 3 * MIN); return "pass" as const; },
    }));
  const headSha = "a".repeat(40), prUrl = "https://github.com/acme/example/pull/18020", now = Date.now();
  const pr: OpenPrView = { prNumber: 18020, prUrl, taskId: "PR-18020", headSha, checksState: "green", reviewState: "pending", unmetCriteria: [],
    priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now).toISOString(), reviewInputDigest: "d" };
  const posted = async (load1: number, minutesAgo: number) => ({ step: "review.posted", state: "pending", run_id: `r${minutesAgo}`, task_id: "PR-18020",
    pr_url: prUrl, head_sha: headSha, review_input_digest: "d", ts: new Date(now - minutesAgo * MIN).toISOString(), decision_verdict: await judge(load1) });

  const first = await posted(12, 60);
  assert.equal(first.decision_verdict.state, "pending");
  assert.equal(typeof first.decision_verdict.criteria[0]!.slotWaitMs, "number", "the verdict says the proof only waited");
  assert.equal(pendingProofRetryCause(pr, [first], () => ({ load1: 99 }), now), "inconclusive-load", "a busier host does not hold it back");
  // Two waits at two different loads are no evidence that the proof cannot be run.
  const rows = [first, await posted(30, 10)];
  assert.equal(reviewWithheldLadder(pr, rows), undefined);
  assert.equal(pendingProofRetryCause(pr, rows, () => ({}), now), "inconclusive-load", "nor does an unreadable load");
  assert.equal(pendingProofRetryCause(pr, [first, await posted(30, 1)], () => ({ load1: 1 }), now), undefined, "a repeat still backs off first");
});
