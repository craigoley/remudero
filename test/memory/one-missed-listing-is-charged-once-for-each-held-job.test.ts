import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluateShadowMemory, type HostMemoryBudgetPolicy, type ShadowEntryInput, type ShadowInputs } from "#src/lib/host-memory-shadow.js";

const POLICY: HostMemoryBudgetPolicy = {
  mode: "shadow",
  hostReserveMib: 2048,
  containerReserveMib: 1024,
  swapInPagesPerSecMax: 256,
  psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2,
  serveColdStartReserveMib: 7680,
  uncertaintyMarginMib: 256,
  daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6,
  staleReadingMs: 600_000,
};

function entry(over: Partial<ShadowEntryInput> = {}): ShadowEntryInput {
  return {
    id: "r1",
    owner: "remudero@c1",
    workerClass: "implement",
    estimateMib: 2048,
    estimateSource: { kind: "measured", samples: 12 },
    status: "owned",
    walkComplete: true,
    resident: { mib: 0, complete: true },
    ...over,
  };
}

/** A fully measured, calm snapshot whose only claim is the start's own measured, already-recorded reservation. */
function inputs(over: Partial<ShadowInputs> = {}): ShadowInputs {
  const entries = over.entries ?? [entry({ id: "start" })];
  return {
    memAvailable: { mib: 8192 },
    swapIn: { pagesPerSec: 0 },
    psi: { someAvg10: 0, someAvg60: 0, fullAvg10: 0, fullAvg60: 0 },
    container: { currentMib: 3000, maxMib: 12_000 },
    ledger: { state: "present", counts: { live: entries.length,
      uncertain: entries.filter(e => e.status === "uncertain").length,
      incompleteWalk: entries.filter(e => e.walkComplete === false).length, localScope: 0, unreadable: 0 } },
    entries,
    start: { reservationId: "start", workerClass: "implement", estimateMib: 2048 },
    daemonGrowth: [{ instance: "remudero", samples: 30, growthMib: 200 }],
    serve: { scenario: "serve-steady", basis: "serve.memory 60s ago" },
    ...over,
  };
}

const MARGIN = POLICY.uncertaintyMarginMib;
const held = (id: string, over: Partial<ShadowEntryInput> = {}) =>
  entry({ id, status: "uncertain", walkComplete: false, holdReason: "incomplete-process-walk", ...over });
const verdict = (entries: ShadowEntryInput[]) => evaluateShadowMemory(inputs({ entries: [entry({ id: "start" }), ...entries] }), POLICY);
const charged = (entries: ShadowEntryInput[], kind: string) => verdict(entries).uncertainty.find((u) => u.kind === kind);

test("W1-T20450 criterion 1: a job held for one missed listing is charged one margin, not two", () => {
  // Core, 2026-12-31 17:18Z: 18 held jobs after one missed listing set 9,216 MiB aside, 512 for each.
  const jobs = Array.from({ length: 18 }, (_, i) => held(`job-${i}`));
  assert.equal(verdict(jobs).numbers.marginMib, 18 * MARGIN);
  assert.equal(verdict([held("a", { orphanResident: { mib: 1, complete: true } })]).numbers.marginMib, MARGIN,
    "a measured stray does not stand in for a missed listing");
});

test("W1-T20450 criterion 2: the row still names and counts both reasons", () => {
  const jobs = [held("a"), held("b")];
  assert.deepEqual(charged(jobs, "uncertain-entry"), { kind: "uncertain-entry", count: 2, marginMib: 2 * MARGIN,
    detail: ["a incomplete-process-walk", "b incomplete-process-walk"] });
  assert.deepEqual(charged(jobs, "incomplete-walk"), { kind: "incomplete-walk", count: 2, marginMib: 0, detail: ["a", "b"] });
});

test("W1-T20450 criterion 3: invariant:unknown-stays-charged — each unknown still costs one full margin", () => {
  assert.equal(verdict([]).numbers.marginMib, 0, "the positive control: nothing unknown, nothing charged");
  assert.equal(verdict([entry({ id: "running", walkComplete: false })]).numbers.marginMib, MARGIN, "a job that is not held pays for its missed listing");
  assert.equal(verdict([held("a", { walkComplete: true })]).numbers.marginMib, MARGIN, "a held job with unmeasured strays pays");
  assert.equal(verdict([held("a", { walkComplete: true, estimateSource: { kind: "default-unmeasured" } })]).numbers.marginMib, 2 * MARGIN,
    "an estimate without a measurement is a second unknown");
});
