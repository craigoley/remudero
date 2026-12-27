/**
 * lib/serve-cpu-level.ts — W1-T19215: SERVE'S OWN CPU LEVEL, the one thing that core's daily CPU loop (cpu-waste.ts) tells serve's
 * supervisor. The loop writes it once a day into the folder of the ledger. The supervisor copies it into its hourly row, where
 * the serve-cpu-budget rule (incident-invariants.ts) compares serve with it instead of with a fixed number.
 *
 * FALSIFIER: test/serve-holds-a-cpu-budget.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SERVE_CPU_LEVEL_FILE = "serve-cpu-level.json";
/** A level this old no longer says what serve costs these days: the loop is off, or serve wrote no quiet hour. */
const SERVE_CPU_LEVEL_KEPT_MS = 4 * 24 * 60 * 60_000;
export interface ServeCpuLevel {
  /** The last UTC day it measured. */
  day: string;
  /** Serve's middle cost over its last week of hours without a start. */
  cores: number;
  /** How serve got dearer on that day and the day before, when it did. */
  grew?: string;
}

/** Undefined when no level is known. The alarm then keeps to the fixed budget, so an unread level never quiets it. */
export function readServeCpuLevel(stateDir: string, now: number): ServeCpuLevel | undefined {
  try {
    const level = JSON.parse(readFileSync(join(stateDir, SERVE_CPU_LEVEL_FILE), "utf8")) as ServeCpuLevel;
    const age = now - Date.parse(`${level.day}T00:00:00.000Z`);
    return level.cores > 0 && age >= 0 && age < SERVE_CPU_LEVEL_KEPT_MS ? level : undefined;
  } catch (_err) {
    return undefined; // No file yet, or a torn one: no level is known, as said above.
  }
}
