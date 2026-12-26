// The measurement cadence writes some results once per UTC day (routing experiments, model trials, routing policies) and
// runs several times a day. Each of those passes notes here that its day is written, so a later one reads no ledger history.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./fs-race-safe.js";

export const dailyPassPath = (stateDir: string, step: string): string => join(stateDir, `${step}.daily-pass.json`);

/** Whether a finished pass of `step` covered every one of `ids` on `day`. No note, or one that cannot be read, answers
 *  false: the caller then reads the ledger, whose own rows still keep a result from being written twice. */
export function dailyPassCovered(stateDir: string, step: string, day: string, ids: readonly string[]): boolean {
  try {
    const note = JSON.parse(readFileSync(dailyPassPath(stateDir, step), "utf8")) as { day?: unknown; ids?: unknown };
    const covered = note.ids;
    return note.day === day && Array.isArray(covered) && ids.every((id) => covered.includes(id));
  } catch {
    // deliberate: an absent or damaged note means the day is not known to be written.
    return false;
  }
}

/** Called after the pass's last result row, so a pass that stops half way leaves no note. */
export function noteDailyPass(stateDir: string, step: string, day: string, ids: readonly string[]): void {
  writeAtomic(dailyPassPath(stateDir, step), `${JSON.stringify({ day, ids })}\n`);
}
