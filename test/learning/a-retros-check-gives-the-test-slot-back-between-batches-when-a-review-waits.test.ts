import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS, runRetroPrepublishPreflight, type RetroPrepublishRunner } from "#src/lib/retro-preflight.js";
import { acquireTestSlot, enqueueTestSlot, REVIEW_PROOF_SLOT_LABEL, testSlotAcquisition, type TestSlotLease,
  type TestSlotOptions } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MINUTE = 60_000;
/** 60 suites of 30 s each: half an hour of work, ten batches or more. */
const SUITES = Array.from({ length: 60 }, (_, i) => `test/s${String(i).padStart(2, "0")}.test.ts`);

interface Run { suites: string[]; limitMs: number; startedAt: number; endedAt: number }

/** One check on a private one-slot line. `during(batch)` acts for the review side while that batch runs. */
async function check(t: TestContext, during: (batch: number, slot: Partial<TestSlotOptions>, clock: { advance(ms: number): void }) => void) {
  const { dir: root } = ownedFixtureDir(t, "retro-yield");
  const runs: Run[] = [], rows: Array<Record<string, unknown>> = [];
  let elapsed = 0;
  let heartbeats = 0;
  const epoch = Date.now();
  const clock = { now: () => epoch + elapsed, date: () => new Date(epoch + elapsed), iso: () => new Date(epoch + elapsed).toISOString() };
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "slots"));
  writeFileSync(join(root, "scripts", "test-tier-manifest.json"), JSON.stringify({ files: Object.fromEntries(SUITES.map(s => [s, 30_000])) }));
  const testSlot: Partial<TestSlotOptions> = { dir: join(root, "slots"), slots: 1, queue: true, clock, pollMs: 1, load: () => ({ cores: 3, load1: 0 }),
    memoryHeadroom: () => undefined, binaryExists: () => false, log: () => {}, say: () => {} };
  const run: RetroPrepublishRunner = (_command, args, options) => {
    const done = (stdout: string) => ({ status: 0, signal: null, stdout, stderr: "" });
    if (args.some(arg => arg.startsWith("--list-"))) return done(SUITES.join("\n"));
    if (args.includes("scripts/diff-class.mjs")) return done("PLAN_ONLY\n");
    const suites = args.filter(arg => SUITES.includes(arg)), startedAt = elapsed;
    elapsed += suites.length * 30_000;
    runs.push({ suites, limitMs: options.totalBackstopMs!, startedAt, endedAt: elapsed });
    during(runs.length, testSlot, { advance: ms => { elapsed += ms; } });
    return done("# tests 1\n# pass 1\n");
  };
  const result = await runRetroPrepublishPreflight({
    worktreePath: root, provenance: { provider: "claude", model: "architect", servedModel: null, effort: "high", sessionId: "retro-18021" },
    remotePrExisted: false, repair: async () => {}, regenerateHarnessArtifacts: () => {}, log: (step, extra) => rows.push({ step, ...extra }),
    deps: { run, now: () => elapsed, changedFiles: async () => ({ files: ["MASTER-PLAN.md"] }), testSlot,
      startHeartbeat: () => { heartbeats += 1; return { stop: () => { heartbeats -= 1; } }; } },
  });
  assert.equal(heartbeats, 0, "every slot's heartbeat was stopped");
  assert.deepEqual(runs.flatMap(r => r.suites).sort(), SUITES, "every suite ran once, yields or not");
  // The slot is free again when the check ends.
  const after = acquireTestSlot("after", { ...testSlot, waitBoundMs: 0 });
  assert.equal(after.outcome, "acquired");
  after.release();
  return { result, runs, passed: rows.find(row => row.step === "retro.preflight_passed")! };
}

/** A review proof that joins the line now and, polled beside the check, holds the slot for `holdMs` once it gets it. */
function reviewProof(t: TestContext, slot: Partial<TestSlotOptions>, clock: { advance(ms: number): void }, holdMs: number): { got: () => boolean } {
  const line = testSlotAcquisition(REVIEW_PROOF_SLOT_LABEL, slot as TestSlotOptions);
  let lease: TestSlotLease | undefined, over = false;
  t.after(() => { over = true; line.return(undefined as never); });
  const poll = (): void => {
    if (over) return;
    const step = line.next();
    if (!step.done) { setTimeout(poll, 0); return; }
    lease = step.value;
    setTimeout(() => { clock.advance(holdMs); lease!.release(); }, 5);
  };
  poll();
  return { got: () => lease?.outcome === "acquired" };
}

test("W1-T18021 criterion 1: a waiting review proof gets the slot after the running batch", async t => {
  let review: ReturnType<typeof reviewProof> | undefined;
  let gotBeforeBatchThree: boolean | undefined;
  const { result, runs, passed } = await check(t, (batch, slot, clock) => {
    if (batch === 2) review = reviewProof(t, slot, clock, 20_000);
    if (batch === 3) gotBeforeBatchThree = review!.got();
  });
  assert.equal(result.ok, true);
  assert.equal(gotBeforeBatchThree, true, "the review held the slot between the second batch and the third");
  assert.equal(passed.test_slot_yields, 1);
  assert.ok(runs.every(r => r.endedAt - r.startedAt <= 3 * MINUTE), "no batch keeps the slot longer than a review proof may itself run");
});

test("W1-T18021 criterion 2: with no review waiting the check keeps the slot", async t => {
  let other: ReturnType<typeof enqueueTestSlot> | undefined;
  const { result, runs, passed } = await check(t, (batch, slot) => {
    // Other work in the line is no reason to give the slot back.
    if (batch === 1) other = enqueueTestSlot("test:npm", slot as TestSlotOptions);
    if (batch === 5) other!.cancel("the fixture is done with it");
  });
  assert.equal(result.ok, true);
  assert.equal(other!.ticketed, true);
  assert.ok(runs.length > 5);
  assert.equal(passed.test_slot_yields, 0);
});

test("W1-T18021 criterion 3: waiting for the slot again does not use up the total limit", async t => {
  const { result, runs } = await check(t, (batch, slot, clock) => { if (batch === 2) reviewProof(t, slot, clock, 40 * MINUTE); });
  assert.equal(result.ok, true);
  assert.ok(runs[2]!.startedAt - runs[1]!.endedAt >= 40 * MINUTE, "the review kept the slot for most of the hour");
  let spent = 0;
  for (const run of runs) {
    assert.equal(run.limitMs, RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS - spent, "only the suites' own time counts");
    spent += run.endedAt - run.startedAt;
  }
});
