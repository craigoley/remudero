// W1-T16477: the light pass and a refill share one head-read gate per state dir and repository, so a
// second `beginSweep` can land while the first sweep's REST read is still in flight. Its counts are kept.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createHeadReadGate,
  recordHeadReadCounts,
  takeHeadReadCounts,
  type GhApiFetcher,
} from "#src/lib/open-prs-rest.js";

const T0 = Date.parse("2026-11-26T12:00:00Z");
const MINUTE = 60_000;
const sha = (n: number) => n.toString(16).padStart(40, "a");
const statusPath = (n: number) => `repos/o/r/commits/${sha(n)}/status`;
const sweepInput = (nowMs: number, ...heads: number[]) => ({ heads: new Set(heads.map(sha)), changed: [], nowMs, recheckMs: 10 * MINUTE });

/** A fetcher whose reads settle only when the test says so, so a sweep can begin while one is in flight. */
function deferredReads() {
  const waiting: Array<() => void> = [];
  const read: GhApiFetcher = (args) => new Promise((resolve) => { waiting.push(() => resolve({ statuses: [], path: args[1] })); });
  return { read, release: () => waiting.splice(0).forEach((settle) => settle()), inFlight: () => waiting.length };
}

test("W1-T16477 criterion 1: a head read in flight keeps its counts when an overlapping sweep begins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t16477-"));
  try {
    const gate = createHeadReadGate();
    const gh = deferredReads();
    const read = gate.wrap(gh.read);

    gate.beginSweep(sweepInput(T0, 1, 2));
    const first = read(["api", statusPath(1)]) as Promise<unknown>;
    assert.equal(gh.inFlight(), 1);

    // The overlapping sweep begins while the first sweep's read has not returned.
    gate.beginSweep(sweepInput(T0 + MINUTE, 1, 2));
    const second = read(["api", statusPath(2)]) as Promise<unknown>;
    gh.release();
    await Promise.all([first, second]);

    // The first sweep records what it made, the second what is left: together every read, none twice.
    recordHeadReadCounts(dir, gate.takeCounts());
    recordHeadReadCounts(dir, gate.takeCounts());
    assert.deepEqual(takeHeadReadCounts(dir), { head_reads_made: 2, head_reads_skipped: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T16477 criterion 2: an unchanged kept head is still skipped after an overlapping sweep begins", async () => {
  const gate = createHeadReadGate();
  const gh = deferredReads();
  const read = gate.wrap(gh.read);

  gate.beginSweep(sweepInput(T0, 1));
  const first = read(["api", statusPath(1)]) as Promise<unknown>;
  gh.release();
  await first;

  gate.beginSweep(sweepInput(T0 + MINUTE, 1));
  const again = await read(["api", statusPath(1)]);
  assert.equal(gh.inFlight(), 0, "the unchanged head is answered from the kept rollup, not re-read");
  assert.deepEqual(again, { statuses: [], path: statusPath(1) });
  assert.deepEqual(gate.takeCounts(), { head_reads_made: 1, head_reads_skipped: 1 });
});

test("W1-T16477 criterion 3: recorded head-read counts are taken once by the next sweep summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t16477-"));
  try {
    const gate = createHeadReadGate();
    gate.beginSweep(sweepInput(T0, 1));
    const answered = gate.wrap(() => ({ statuses: [] }))(["api", statusPath(1)]);
    assert.deepEqual(answered, { statuses: [] });
    gate.beginSweep(sweepInput(T0 + MINUTE, 1));

    const taken = gate.takeCounts();
    assert.deepEqual(taken, { head_reads_made: 1, head_reads_skipped: 0 });
    assert.deepEqual(gate.takeCounts(), { head_reads_made: 0, head_reads_skipped: 0 }, "the gate hands each count over once");

    recordHeadReadCounts(dir, taken);
    assert.deepEqual(takeHeadReadCounts(dir), { head_reads_made: 1, head_reads_skipped: 0 });
    assert.equal(takeHeadReadCounts(dir), undefined, "a taken count is removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T16477: an overtaken sweep's unguarded reason is not lost with its counts", () => {
  const gate = createHeadReadGate();
  gate.beginSweep({ heads: undefined, unguardedReason: "ls-remote failed: x", changed: [], nowMs: T0, recheckMs: MINUTE });
  gate.beginSweep(sweepInput(T0 + 1, 1));
  assert.equal(gate.takeCounts().head_reads_unguarded, "ls-remote failed: x");
  assert.equal(gate.takeCounts().head_reads_unguarded, undefined);
});
