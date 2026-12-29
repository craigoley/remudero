/**
 * W1-T19778: on 2026-12-28 repairs and safety rulings stood still for hours behind a light pass that never settled, and no
 * rule saw it, because reviews and merges went on. Core now writes a row when it goes on without such work
 * (a-walk-left-behind-changes-nothing-when-it-wakes and a-light-pass-that-hangs-gives-its-slot-back); this rule turns either
 * row into an incident, which the SRE lane files.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  evaluateIncidentInvariants, invariantFindingLedgerLine, LIGHT_PASS_LEFT_WORK_RULE_ID, type IncidentInvariantRow,
} from "#src/lib/incident-invariants.js";

const NOW = Date.parse("2026-12-28T22:10:00.000Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const WALK = { ts: at(5), step: "sweep.light_pass.walk_left_behind", run_id: "r1", pr_number: 25197, head_sha: "h", limit_ms: 1_200_000,
  waited_ms: 1_200_004, waiting_on: "github_read", still_acting: false } as IncidentInvariantRow;
const PASS = { ts: at(1), step: "daemon.light_pass_left_behind", run_id: "r2", launcher: "ticker:dispatch", age_ms: 2_460_000,
  unsettled: [{ pr_number: 25197, step: "walk" }, { pr_number: 25199, step: "walk" }], limit_ms: 2_400_000 } as IncidentInvariantRow;
const found = (rows: IncidentInvariantRow[]) => evaluateIncidentInvariants(rows, NOW).filter((finding) => finding.ruleId === LIGHT_PASS_LEFT_WORK_RULE_ID);

test("W1-T19778: a light pass that went on without a walk files an incident that names the pull request and what it waited on", () => {
  const [finding, ...more] = found([WALK]);
  assert.deepEqual(more, []);
  assert.equal(finding?.message, "core went on without 1 piece(s) of light pass work that never settled; last: waited 20 min on #25197 at github_read");
  assert.equal((invariantFindingLedgerLine(finding!, NOW) as unknown as Record<string, unknown>).template_id, "invariant.light-pass-left-work");
});

test("W1-T19778: a whole pass left behind names each pull request it still waited on, and one that named none names its row", () => {
  assert.equal(found([WALK, PASS])[0]?.message,
    "core went on without 2 piece(s) of light pass work that never settled; last: waited 41 min on #25197 at walk, #25199 at walk");
  assert.match(found([{ ...PASS, unsettled: [] } as IncidentInvariantRow])[0]?.message ?? "", /waited 41 min on daemon\.light_pass_left_behind$/);
});

test("W1-T19778: a day whose passes all settled files nothing", () => {
  assert.deepEqual(found([{ ts: at(1), step: "sweep.summary", run_id: "r3", elapsed_ms: 383_226 } as IncidentInvariantRow]), []);
});
