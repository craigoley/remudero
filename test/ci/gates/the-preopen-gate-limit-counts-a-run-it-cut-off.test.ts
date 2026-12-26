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
/** Times are in units of 4 s, so the limits below stay over the 15-minute (225-unit) minimum. */
const UNIT_MS = 4000;
/** 100 passes of 401 to 500 units: P25 425, P75 475, P95 495, so a limit of 545. */
const finished = Array.from({ length: 100 }, (_, i) => at(i, { result: "pass", duration_ms: (401 + i) * UNIT_MS }));
/** `count` runs ended at the limit after `ran`, their finished steps having taken `steps`. */
const cut = (count: number, ran: number, steps: number): Row[] =>
  Array.from({ length: count }, (_, i) => at(200 + i, { result: "unmeasured", duration_ms: ran * UNIT_MS, light_duration_ms: steps * UNIT_MS }));
const limit = (rows: Row[]): number => preopenGateHealth(rows, now).backstopMs / UNIT_MS;

test("W1-T17893 criterion 1: a run cut off while its steps were finishing raises the limit", () => {
  assert.equal(limit(finished), 545, "control: with no cut-off run the limit is the P95 plus the spread, as before");
  // 104 runs: the 26th, 78th and 99th shortest are the P25, P75 and P95.
  assert.equal(limit([...finished, ...cut(4, 545, 540)]), 499 + 478 - 426);
  // 20 cut-off runs: fewer than 95% finished, so the longest time seen stands in.
  assert.equal(limit([...finished, ...cut(20, 545, 540)]), 540 + 490 - 430);
});

test("W1-T17893 criterion 2: a cut-off run counts as at least its finished steps, never as a finished run of that length", () => {
  // Without the 60 cut-off runs the P25, P75 and P95 are 425, 475 and 495 s. Known only to need more than 450 s, they move
  // each point up. As finished runs of 450 s they would pull the P75 and P95 down.
  const half = cut(60, 545, 450);
  assert.equal(limit([...finished, ...half]), 497 + 482 - 440);
  assert.equal(limit([...finished, ...half.map((row) => ({ ...row, result: "pass", duration_ms: row.light_duration_ms }))]), 492 + 460 - 440);
});

test("W1-T17893 criterion 3: a run that finished no step, or that hangs in one, never raises the limit", () => {
  assert.equal(limit([...finished, ...cut(80, 545, 0)]), 545);
  assert.equal(limit([...finished, ...cut(80, 545, NaN)]), 545);
  assert.equal(limit([...finished, ...cut(80, 545, 0).map(({ light_duration_ms: _none, ...row }) => row)]), 545, "no step record");
  // 1 run in 5 hangs after 300 units of steps. The limit is fed its own cut-offs for 2,000 runs and settles.
  const rows: Row[] = [...finished];
  for (let i = 0; i < 2000; i++) {
    const bound = limit(rows.slice(-600));
    rows.push(at(300 + i, i % 5 ? { result: "pass", duration_ms: (401 + (i % 100)) * UNIT_MS } : { result: "unmeasured", duration_ms: bound * UNIT_MS, light_duration_ms: 300 * UNIT_MS }));
    assert.ok(bound <= 900, `run ${i}: a hang raised the limit to ${bound} units`);
  }
});

test("W1-T17893 criterion 4: the limit is learned from what the ledger keeps, and cut-off runs alone teach it nothing", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-w17893-"));
  try {
    const rows = [...finished, ...cut(4, 545, 540)];
    // One run id each, as real gates have: the ledger reader keeps one of two identical rows written in the same millisecond.
    rows.forEach(({ step, ts: _ts, ...row }, i) => appendLedger(join(stateDir, LEDGER_FILENAME), { step: String(step), run_id: `r${i}`, task_id: "T", ...row }));
    assert.equal(preopenGateHealth(readPreopenGateRows(stateDir), Date.now() + 60_000).backstopMs, 551 * UNIT_MS);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
  const alone = preopenGateHealth(cut(20, 1000, 990), now);
  assert.deepEqual([alone.backstopMs, alone.backstopBasis], [900_000, "cold-start"]);
});

test("W1-T18964 criterion 1: runs that failed early teach the limit nothing", () => {
  // OBSERVED 2026-12-23: one failure of 2.3 s set a limit of 2.3 s, and the next 30 runs were cut off at it.
  const failed = at(0, { result: "fail", duration_ms: 2301 });
  assert.deepEqual([preopenGateHealth([failed], now).backstopMs, preopenGateHealth([failed], now).backstopBasis], [900_000, "cold-start"]);
  const failures = Array.from({ length: 300 }, (_, i) => at(300 + i, { result: "fail", duration_ms: 2301 }));
  assert.equal(limit([...finished, ...failures]), limit(finished), "beside passes they change nothing either");
});

test("W1-T18964 criterion 2: the limit is never under 15 minutes, whatever short time was learned or stored", () => {
  assert.equal(preopenGateHealth([at(0, { result: "pass", duration_ms: 4_000 }), at(1, { result: "pass", duration_ms: 5_000 })], now).backstopMs, 900_000);
  const stored = preopenGateHealth([at(0, { result: "unmeasured", duration_ms: 2400, backstop_ms: 2301 })], now);
  assert.deepEqual([stored.backstopMs, stored.backstopBasis], [900_000, "persisted"]);
});
