import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import {
  asyncProofSpawnerWith, judgeReviewAsync, pinnedVitestCli, proofExecutionOutcome,
  registerReviewerCheckout, reviewLanePr,
} from "#src/lib/review.js";
import { acquireTestSlot, TEST_SLOT_WAIT_BOUND_MS } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("an errored review proof row says why", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-proof-error");
  registerReviewerCheckout(dir);
  const ledger = join(dir, "ledger.ndjson");
  const missing = join(dir, "missing-proof-runner");
  const spawn = asyncProofSpawnerWith(async () => ({ release() {} }));
  await judgeReviewAsync([{ claim: "the marker exists", proof: "grep: marker in src/x.ts" }], {
    diff: "", report: "the marker exists", headCheckoutDir: dir, proofLedgerPath: ledger,
    sampleLoad: () => ({}),
    asyncExecProof: async () => { await spawn(missing, [], dir, 1_000); return "pass"; },
  });
  const rows = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const executions = rows.filter(row => row.step === "review.proof_execution");
  assert.equal(executions.length, 1);
  assert.equal(executions[0].outcome, "error");
  assert.equal(executions[0].error, `spawn ${missing} ENOENT`.slice(0, 200));
  for (const [error, expected] of [
    [new Error("first line\nsecond line"), "first line"],
    [new Error("first line\r\nsecond line"), "first line"],
    [new Error("first line\rsecond line"), "first line"],
    [new Error("x".repeat(250)), "x".repeat(200)],
    ["a thrown string\nsecond line", "a thrown string"],
  ] as const) {
    assert.deepEqual(proofExecutionOutcome({ error }), { outcome: "error", error: expected });
  }
  assert.deepEqual(proofExecutionOutcome({ outcome: "pass" }), { outcome: "pass" });
});

test("W1-T16175 criterion 3: other slot waiters and reviews without admission keep the default wait", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-proof-default-wait");
  const slots = join(dir, "slots");
  for (const [key, value] of Object.entries({
    RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOTS: "1", RMD_TEST_SLOT_PARENT: undefined,
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const holder = acquireTestSlot("only slot");
  t.after(() => holder.release());
  assert.equal(holder.outcome, "acquired");
  assert.equal(TEST_SLOT_WAIT_BOUND_MS, 45 * 60_000);
  let elapsed = 0;
  const started = Date.now();
  const ordinary = acquireTestSlot("ordinary waiter", {
    dir: slots, slots: 1, log() {},
    clock: { now: () => started + elapsed, date: () => new Date(started + elapsed),
      iso: () => new Date(started + elapsed).toISOString() },
    sleep: ms => { elapsed += ms; },
  });
  assert.equal(ordinary.outcome, "wait_bound_exceeded");
  assert.equal(ordinary.waitedMs, TEST_SLOT_WAIT_BOUND_MS);
  ordinary.release();

  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  t.mock.method(process.stderr, "write", () => true);
  let admissions = 0;
  const stopped = new Error("stop before the proof child");
  const spawn = asyncProofSpawnerWith(async () => { admissions++; throw stopped; });
  const finished = assert.rejects(reviewLanePr.run({ prUrl: "https://github.com/o/r/pull/1" },
    () => spawn(process.execPath, [pinnedVitestCli(dir), "run"], dir, 1_000)), stopped);
  await nextTurn();
  t.mock.timers.tick(TEST_SLOT_WAIT_BOUND_MS - 1);
  await nextTurn();
  assert.equal(admissions, 0);
  t.mock.timers.tick(1);
  await finished;
  assert.equal(admissions, 1);
});
