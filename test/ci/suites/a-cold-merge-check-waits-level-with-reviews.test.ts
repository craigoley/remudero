/** W1-T18592 — a merge check that needs a test slot stands level with review proofs in the line, by when it came. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { harnessTypecheck } from "#src/lib/merge-probe.js";
import { acquireTestSlot, REVIEW_PROOF_SLOT_LABEL, StaticPlace, testSlotAcquisition, type TestSlotLease, type TestSlotOptions } from "#src/lib/test-slot.js";
import { testSlotQueueDir, type TestSlotTicket } from "#src/lib/test-slot-queue.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SEC = 1_000, MIN = 60 * SEC, MERGE_CHECK = "typecheck:merge-probe", OTHER = "retro-preflight:plan-reading-suites";

function line(t: TestContext): { dir: string; base: TestSlotOptions; pass: (ms: number) => void } {
  const dir = join(ownedFixtureDir(t, "merge-check-slot").dir, "slots");
  mkdirSync(dir);
  let now = Date.now() + 5 * MIN;
  const clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  return { dir, pass: (ms) => { now += ms; }, base: { dir, slots: 1, queue: true, clock, load: () => ({ cores: 8, load1: 0 }), hostname,
    bootId: () => "boot-1", pidNamespace: () => "ns-1", isPidAlive: () => true, log: () => {}, say: () => {} } };
}
const lease = (step: IteratorResult<number, TestSlotLease>): TestSlotLease | undefined => step.done ? step.value : undefined;

/** The labels in the order they get the one slot, when each joined a minute after the one before it. */
function served(t: TestContext, waiters: readonly { label: string; holdsMerge?: true }[]): string[] {
  const l = line(t), holder = acquireTestSlot("holder", { ...l.base, pid: 4_191_100 });
  const waiting = new Map(waiters.map((w, i) => {
    const run = testSlotAcquisition(w.label, { ...l.base, pid: 4_191_101 + i, ...(w.holdsMerge ? { holdsMerge: true } : {}) });
    assert.equal(lease(run.next()), undefined);
    l.pass(MIN);
    return [w.label, run] as const;
  }));
  holder.release();
  const order: string[] = [];
  for (let round = 0; round < 10 && waiting.size > 0; round += 1) {
    l.pass(5 * SEC);
    for (const [label, run] of [...waiting]) {
      const got = lease(run.next());
      if (got === undefined) continue;
      order.push(label);
      got.release();
      waiting.delete(label);
      break;
    }
  }
  return order;
}

test("W1-T18592 criterion 1: a merge check takes the test slot in turn with review proofs, before a review that came later", (t) => {
  assert.deepEqual(served(t, [{ label: REVIEW_PROOF_SLOT_LABEL }, { label: MERGE_CHECK, holdsMerge: true }, { label: OTHER }]),
    [REVIEW_PROOF_SLOT_LABEL, MERGE_CHECK, OTHER]);
  assert.deepEqual(served(t, [{ label: OTHER }, { label: MERGE_CHECK, holdsMerge: true }, { label: REVIEW_PROOF_SLOT_LABEL }]),
    [MERGE_CHECK, REVIEW_PROOF_SLOT_LABEL, OTHER]);
});

test("W1-T18592 criterion 2: only the type check a passed pull request's merge waits for gets that turn", async (t) => {
  const marks: (true | undefined)[] = [];
  for (const place of [new StaticPlace(), undefined]) {
    const { dir, base } = line(t), home = ownedFixtureDir(t, "merge-check-home").dir;
    writeFileSync(join(home, "tsconfig.json"), "{}\n");
    const holder = acquireTestSlot("holder", { ...base, pid: 4_191_100 });
    // No earlier result to start from, so the check is a cold one and needs a slot.
    const run = harnessTypecheck("tsc", home, (_file, _args, options) => spawn(process.execPath, ["-e", ""], options), { tsVersion: "0" }, () => {}, () => 1,
      { ...base, pollMs: 5 }, 1e12, place)(home, join(home, "node_modules"));
    const queue = testSlotQueueDir(dir);
    let ticket: TestSlotTicket | undefined;
    for (let i = 0; i < 200 && ticket === undefined; i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      try {
        const name = readdirSync(queue).find((file) => file.endsWith(".json"));
        if (name !== undefined) ticket = JSON.parse(readFileSync(join(queue, name), "utf8")) as TestSlotTicket;
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ENOENT", "the line is not there yet");
      }
    }
    assert.equal(ticket?.label, MERGE_CHECK);
    marks.push(ticket!.reviewProof);
    holder.release();
    assert.equal((await run).status, 0);
  }
  assert.deepEqual(marks, [true, undefined]);
});

test("W1-T18592 criterion 3: invariant:others-keep-their-order — a type check no merge waits for still yields to reviews", (t) => {
  assert.deepEqual(served(t, [{ label: MERGE_CHECK }, { label: REVIEW_PROOF_SLOT_LABEL }, { label: OTHER }]),
    [REVIEW_PROOF_SLOT_LABEL, MERGE_CHECK, OTHER]);
});
