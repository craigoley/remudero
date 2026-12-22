import assert from "node:assert/strict";
import { test } from "node:test";
import { decideProgressWatchdog, openPrCountReadingFromRows, PROGRESS_WATCHDOG_READ_STEPS } from "#src/lib/progress-watchdog.js";

const NOW = Date.parse("2026-12-22T18:00:00.000Z");
const row = (step: string, minutesAgo: number, extra: Record<string, unknown> = {}) =>
  ({ ts: new Date(NOW - minutesAgo * 60_000).toISOString(), step, run_id: "D1", ...extra });
function judge(rows: Array<Record<string, unknown>>) {
  const count = openPrCountReadingFromRows(rows);
  return decideProgressWatchdog({ rows, nowMs: NOW, openPrCount: count.count, openPrCountSource: count.source, revivalLog: "" });
}
/** The last pass counted one open PR, which merged before the daemon parked. */
const lastPass = [row("daemon.paths", 101), row("daemon.boot", 100, { actor_pid: 7 }), row("sweep.pass", 60, { enumerated: 1, surface: "full" })];

test("W1-T17910: the host watchdog reads a parked daemon as idle while its supervisor pulses, and no longer", () => {
  assert.equal(judge(lastPass).action, "recycle", "without the park this silence is a stall");
  const parked = judge([...lastPass, row("daemon.idle_starved.enter", 59), row("daemon.idle_starved.pulse", 4, { run_id: "IDLE-1" })]);
  assert.deepEqual([parked.state, parked.action], ["IDLE", "none"]);
  assert.equal(judge([...lastPass, row("daemon.idle_starved.enter", 59), row("daemon.idle_starved.pulse", 20)]).action, "recycle",
    "a supervisor that stopped pulsing is not vouched for");
  const woken = judge([...lastPass, row("daemon.idle_starved.pulse", 14), row("daemon.boot", 1, { run_id: "D2", actor_pid: 8 })]);
  assert.equal(woken.state, "PROGRESSING", "a wake is judged by its own boot");
  for (const step of ["daemon.idle_starved.enter", "daemon.idle_starved.pulse"]) assert.ok(PROGRESS_WATCHDOG_READ_STEPS.includes(step), step);
});
