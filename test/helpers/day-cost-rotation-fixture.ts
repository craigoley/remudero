// W1-T14632: the shared fixture of the day-cost suites. A helper, not a suite: the suite that reads the day's rows
// (test/console-api/board/the-day-cost-reads-every-rotation-of-today.test.ts) imports no run-task, and the governor-gate
// proofs live in test/cost-governor.test.ts, which already reaches it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "#src/lib/config.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

export const NOW_MS = Date.parse("2026-11-24T12:00:00.000Z");
export const today = (hhmm: string): string => `2026-11-24T${hhmm}:00.000Z`;
export const yesterday = (hhmm: string): string => `2026-11-23T${hhmm}:00.000Z`;
export const ndjson = (rows: Array<Record<string, unknown>>): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

export const YESTERDAY_ROTATION = "ledger.2026-11-23T23-59-59-000Z.ndjson.gz";
export const MORNING_ROTATION = "ledger.2026-11-24T03-00-00-000Z.ndjson.gz";
export const DAWN_ROTATION = "ledger.2026-11-24T06-00-00-000Z.ndjson.gz";
/** One exact line in both the 06:00 rotation and the live file: a replay the union counts once. */
export const REPLAYED = { ts: today("05:30"), run_id: "R4", task_id: "W1-T4", step: "fix.done", model: "m", cost_usd: 5 };

export interface DayFixture { root: string; stateDir: string; livePath: string; config: Config }

/** A state dir with a rotation cut yesterday at 23:59:59Z, two cut today (rows at 00:10Z and 05:00Z) and a live file.
 *  Union day cost: R1 40 + R2 30 + R4 5 + R3 20 = 95, with two unpriced produced rows (J1, CAL1). The live file
 *  alone: R4 5 + R3 20 = 25, none unpriced. */
export function dayFixture(opts: { unpriced?: boolean; rotations?: boolean } = {}): DayFixture {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}day-cost-rotations-`));
  const stateDir = join(root, "state");
  const unpriced = opts.unpriced !== false;
  const rotations = opts.rotations === false ? [] : [
    { at: "2026-11-23T23:59:59.000Z", gz: true, rows: [
      { ts: yesterday("20:00"), run_id: "Y1", task_id: "W1-T9", step: "verdict", cost_usd: 1000 },
    ] },
    { at: "2026-11-24T03:00:00.000Z", gz: true, rows: [
      { ts: yesterday("23:59"), run_id: "Y2", task_id: "W1-T8", step: "verdict", cost_usd: 500 },
      { ts: today("00:10"), run_id: "R1", task_id: "W1-T1", step: "run.start" },
      { ts: today("00:10"), run_id: "R1", task_id: "W1-T1", step: "verdict", verdict: "merged", cost_usd: 40 },
      ...(unpriced ? [{ ts: today("00:10"), run_id: "J1", task_id: "J", step: "risk_judge.decision", model: "judge" }] : []),
    ] },
    { at: "2026-11-24T06:00:00.000Z", gz: true, rows: [
      { ts: today("05:00"), run_id: "R2", task_id: "W1-T2", step: "verdict", verdict: "no_pr", cost_usd: 30 },
      // A model named under a step no list declares is produced spend: the reader keeps it whatever its step.
      ...(unpriced ? [{ ts: today("05:00"), run_id: "CAL1", task_id: "CALIBRATION", step: "review.calibration.case", model: "reviewer" }] : []),
      REPLAYED,
    ] },
  ];
  const fixture = writeLedger([
    REPLAYED,
    { ts: today("11:00"), run_id: "R3", task_id: "W1-T3", step: "implement.done", model: "sonnet", total_cost_usd: 20 },
    { ts: today("11:00"), run_id: "R3", task_id: "W1-T3", step: "verdict", verdict: "merged", cost_usd: 20 },
  ], { dir: stateDir, rotations });
  return { root, stateDir, livePath: fixture.path, config: { root } as Config };
}

/** The plain union (every rotation, replay-deduped), the reference the day reader must agree with. */
export function unionRows(stateDir: string): Array<Record<string, unknown>> {
  return readLedgerUnionRecordsSync(stateDir).rows;
}

export const liveRows = (fixture: DayFixture): Array<Record<string, unknown>> => [...readLedgerLines(fixture.livePath)];
export const stepRows = (fixture: DayFixture, step: string): Array<Record<string, unknown>> =>
  liveRows(fixture).filter((row) => row.step === step);
