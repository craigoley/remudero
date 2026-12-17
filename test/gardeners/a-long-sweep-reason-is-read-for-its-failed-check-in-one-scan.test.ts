import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

import { ciFrictionRoundsFromLedger } from "#src/lib/ci-friction-gardener.js";

// W1-T17224: OBSERVED 2026-12-17 on the fleet host's ledger: pricing ci-friction's rounds took 220 CPU-seconds a pass, 218 of
// them in the pattern that reads a failed check's name out of a sweep's reason. The longest reason held 160,722 characters.

const HEAD = "a".repeat(40);

/** The causes a ci-log round is priced on when the sweep named its red check only in `reason`. */
function causesFor(reason: string): string[] {
  return ciFrictionRoundsFromLedger([
    { ts: "2026-12-17T01:00:00.000Z", step: "sweep.disposed", run_id: "DAEMON-1", head_sha: HEAD, pr_number: 7, reason },
    { ts: "2026-12-17T01:10:00.000Z", step: "fix.dispatch", run_id: "DAEMON-1", head_sha: HEAD, mode: "ci-log", round: 1, elapsed_ms: 60_000 },
  ]).map((round) => round.cause.name);
}

/** Runs `body` and stops it if it has not returned in a minute. One scan of these reasons takes milliseconds. A rescan from each
 *  character took 30 s at a million characters, and its cost grows with the square, so at eight million it takes half an hour. */
function withinAMinute<T>(body: () => T): T {
  return runInContext("body()", createContext({ body }), { timeout: 60_000 }) as T;
}

test("a sweep reason of eight million characters that names no failed check is priced in one scan", () => {
  assert.deepEqual(withinAMinute(() => causesFor("scripts/affected-reach-baseline.json:287, ".repeat(200_000))), ["ci-log"]);
});

test("a check named after eight million characters of another clause is still the check the round is priced on", () => {
  const reason = `${"src/lib/sweep.ts:14902, ".repeat(340_000)}— lane-gate failed on ${HEAD} — ci-log fix, strike 1/2`;
  assert.deepEqual(withinAMinute(() => causesFor(reason)), ["ci-log:lane-gate"]);
});

test("each shape of sweep reason names the same failed check as before", () => {
  const shapes: Array<[string, string]> = [
    [`coverage-ratchet failed on ${HEAD} — ci-log fix, strike 1/2`, "ci-log:coverage-ratchet"],
    [`held — proof-discrimination failed on ${HEAD}`, "ci-log:proof-discrimination"],
    [`first-gate failed on ${HEAD} — second-gate failed on ${HEAD}`, "ci-log:first-gate"],
    [`first-gate failed on ${HEAD}, second-gate failed on ${HEAD}`, "ci-log:first-gate"],
    [`a note\nover two lines — lane-gate failed on ${HEAD}`, "ci-log:lane-gate"],
    // A clause that opens with the words names nothing, so the next clause answers.
    [`held — failed on ${HEAD} — lane-gate failed on ${HEAD}`, "ci-log:lane-gate"],
    [`lane-gate failed on main — no commit is named`, "ci-log"],
    [`lane-gate — failed on ${HEAD}`, "ci-log"],
  ];
  for (const [reason, name] of shapes) assert.deepEqual(causesFor(reason), [name], reason);
});
