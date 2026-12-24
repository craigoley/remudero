/**
 * W1-T18395 — the rows of a review proof's waits name the review and say how long the wait for a test slot lasted.
 *
 * OBSERVED 2026-12-23: every wait row carried the shared run id `review-proof-cpu`, a review in a process of its own wrote
 * them with no pull request, and no row was written when a wait for the slot ended. The hours reviews wait for the one
 * slot could not be counted, and a reader that followed a review by its run id saw a silent gap of up to an hour.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { asyncProofSpawnerWith, judgeReviewAsync, pinnedVitestCli, recordProofCpuWait, registerReviewerCheckout, reviewLanePr } from "#src/lib/review.js";
import { acquireTestSlot, PROOF_CPU_ADMISSION_WAIT_STEP } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const prUrl = (pr: number) => `https://github.com/acme/app/pull/${pr}`;

/** A private pool of one slot and an instance with a ledger of its own. */
function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "proof-wait-names-review");
  const slots = join(dir, "slots"), state = join(dir, "instance", "state"), ledger = join(state, "ledger.ndjson"), cli = pinnedVitestCli(dir);
  for (const path of [slots, state, join(dir, ".config", "remudero"), dirname(cli)]) mkdirSync(path, { recursive: true });
  writeFileSync(join(dir, ".config", "remudero", "config.json"), JSON.stringify({ root: join(dir, "instance") }));
  writeFileSync(cli, 'console.log("proof finished");\n');
  writeFileSync(join(dir, "proof.txt"), "first\n");
  registerReviewerCheckout(dir);
  for (const [key, value] of Object.entries({ HOME: dir, RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOTS: "1", RMD_TEST_SLOT_PARENT: undefined })) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  t.mock.method(process.stderr, "write", () => true);
  const rows = (step: string): Row[] => existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as Row).filter(row => row.step === step) : [];
  /** One review's proof phase: a proof that needs the slot, and a CPU admission that says it waited. */
  const review = (pr: number) => judgeReviewAsync([{ claim: "first proof", proof: "grep: first in proof.txt" }], {
    diff: "", report: "fixture", headCheckoutDir: dir, proofLedgerPath: ledger,
    proofReview: { runId: `review-PR${pr}-1`, prUrl: prUrl(pr) },
    asyncExecProof: async () => {
      await asyncProofSpawnerWith(async () => {
        recordProofCpuWait(PROOF_CPU_ADMISSION_WAIT_STEP, { wait_ms: pr });
        return { release() {} };
      })(process.execPath, [cli, "run"], dir, 5_000);
      return "pass";
    },
  });
  return { rows, review };
}

const until = async (ready: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 500 && !ready(); turn++) await new Promise(resolve => setTimeout(resolve, 10));
};

test("W1-T18395 criterion 1: the waits of two reviews at once each carry their own review's run id and pull request", async t => {
  const { rows, review } = fixture(t);
  const blocker = acquireTestSlot("project-preflight");
  assert.equal(blocker.outcome, "acquired", blocker.note);
  const reviews = [review(181), review(182)];
  try {
    await until(() => rows("test_slot.waiting").length === 2);
  } finally {
    blocker.release();
    await Promise.allSettled(reviews); // A failed assertion must not leave a proof waiting on a removed directory.
  }
  await Promise.all(reviews);
  const named = (step: string) => rows(step).map(row => [row.run_id, row.pr_url]).sort();
  const both = [["review-PR181-1", prUrl(181)], ["review-PR182-1", prUrl(182)]];
  assert.deepEqual(named("test_slot.waiting"), both);
  assert.deepEqual(named("test_slot.acquired"), both);
  assert.deepEqual(rows(PROOF_CPU_ADMISSION_WAIT_STEP).map(row => [row.run_id, row.wait_ms]).sort(),
    [["review-PR181-1", 181], ["review-PR182-1", 182]]);
});

test("W1-T18395 criterion 2: a wait for a test slot ends with one row that says how long it lasted, also when the review gives up", async t => {
  const { rows, review } = fixture(t);
  await review(183);
  assert.deepEqual([...rows("test_slot.waiting"), ...rows("test_slot.acquired")], [], "a proof that takes a free slot at once writes no wait");

  const blocker = acquireTestSlot("project-preflight");
  assert.equal(blocker.outcome, "acquired", blocker.note);
  const waiting = review(184);
  try {
    await until(() => rows("test_slot.waiting").length === 1);
    assert.deepEqual(rows("test_slot.acquired"), [], "no end while the wait lasts");
    // Admitted two hours ago: this review has no time left for a slot, so its wait ends at once without one.
    await reviewLanePr.admitted({}, Date.now() - 2 * 3_600_000, () => review(185));
  } finally {
    blocker.release();
    await Promise.allSettled([waiting]);
  }
  await waiting;
  const [got] = rows("test_slot.acquired"), [gaveUp] = rows("test_slot.wait_bound_exceeded");
  assert.deepEqual([got?.run_id, gaveUp?.run_id], ["review-PR184-1", "review-PR185-1"]);
  assert.ok(Number(got!.waitedMs) >= Date.parse(String(got!.ts)) - Date.parse(String(rows("test_slot.waiting")[0]!.ts)) - 50,
    `the end row's time ${String(got!.waitedMs)} covers the wait`);
  assert.equal(typeof gaveUp!.waitedMs, "number");
});
