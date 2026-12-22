import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { PREOPEN_GATE_STEP } from "#src/lib/preopen-gate.js";
import { preopenGateHealth, readPreopenGateRows } from "#src/lib/preopen-gate-health.js";

const now = Date.UTC(2026, 11, 22);
type Row = Record<string, unknown>;
const at = (i: number, row: Row): Row => ({ step: PREOPEN_GATE_STEP, ts: new Date(now - 60_000_000 + i * 1000).toISOString(), ...row });
/** 100 finished runs of 401 to 500 s: P25 425 s, P75 475 s, P95 495 s, so a limit of 545 s. */
const finished = Array.from({ length: 100 }, (_, i) => at(i, { result: i % 4 ? "pass" : "fail", duration_ms: (401 + i) * 1000 }));
/** `count` runs ended at the limit after `ranS`, their finished steps having taken `stepsS`. */
const cut = (count: number, ranS: number, stepsS: number): Row[] =>
  Array.from({ length: count }, (_, i) => at(200 + i, { result: "unmeasured", duration_ms: ranS * 1000, light_duration_ms: stepsS * 1000 }));
const limitS = (rows: Row[]): number => preopenGateHealth(rows, now).backstopMs / 1000;

test("W1-T17893 criterion 1: a run cut off while its steps were finishing raises the limit", () => {
  assert.equal(limitS(finished), 545, "control: with no cut-off run the limit is the P95 plus the spread, as before");
  // 104 runs: the 26th, 78th and 99th shortest are the P25, P75 and P95.
  assert.equal(limitS([...finished, ...cut(4, 545, 540)]), 499 + 478 - 426);
  // 20 cut-off runs: fewer than 95% finished, so the longest time seen stands in, never under the cold-start limit.
  assert.equal(limitS([...finished, ...cut(20, 545, 540)]), 900);
  const long = finished.map((row) => ({ ...row, duration_ms: Number(row.duration_ms) * 2 }));
  assert.equal(limitS([...long, ...cut(20, 1090, 1080)]), 1080 + 2 * (490 - 430));
});

test("W1-T17893 criterion 2: a cut-off run counts as at least its finished steps, never as a finished run of that length", () => {
  // Without the 60 cut-off runs the P25, P75 and P95 are 425, 475 and 495 s. Known only to need more than 450 s, they move
  // each point up. As finished runs of 450 s they would pull the P75 and P95 down.
  const half = cut(60, 545, 450);
  assert.equal(limitS([...finished, ...half]), 497 + 482 - 440);
  assert.equal(limitS([...finished, ...half.map((row) => ({ ...row, result: "fail", duration_ms: row.light_duration_ms }))]), 492 + 460 - 440);
});

test("W1-T17893 criterion 3: a run that finished no step, or that hangs in one, never raises the limit", () => {
  assert.equal(limitS([...finished, ...cut(80, 545, 0)]), 545);
  assert.equal(limitS([...finished, ...cut(80, 545, NaN)]), 545);
  assert.equal(limitS([...finished, ...cut(80, 545, 0).map(({ light_duration_ms: _none, ...row }) => row)]), 545, "no step record");
  // 1 run in 5 hangs after 300 s of steps. The limit is fed its own cut-offs for 2,000 runs and settles.
  const rows: Row[] = [...finished];
  for (let i = 0; i < 2000; i++) {
    const limit = limitS(rows.slice(-600));
    rows.push(at(300 + i, i % 5 ? { result: "pass", duration_ms: (401 + (i % 100)) * 1000 } : { result: "unmeasured", duration_ms: limit * 1000, light_duration_ms: 300_000 }));
    assert.ok(limit <= 900, `run ${i}: a hang raised the limit to ${limit} s`);
  }
});

test("W1-T17893 criterion 4: the limit is learned from what the ledger keeps, and cut-off runs alone teach it nothing", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-w17893-"));
  try {
    const rows = [...finished, ...cut(4, 545, 540)];
    // One run id each, as real gates have: the ledger reader keeps one of two identical rows written in the same millisecond.
    rows.forEach(({ step, ts: _ts, ...row }, i) => appendLedger(join(stateDir, LEDGER_FILENAME), { step: String(step), run_id: `r${i}`, task_id: "T", ...row }));
    assert.equal(preopenGateHealth(readPreopenGateRows(stateDir), Date.now() + 60_000).backstopMs, 551_000);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
  const alone = preopenGateHealth(cut(20, 1000, 990), now);
  assert.deepEqual([alone.backstopMs, alone.backstopBasis], [900_000, "cold-start"]);
});
