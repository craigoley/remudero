/**
 * W1-T19707: rows that decide are never dropped to make room, so they can fill the live ledger. The rotation then says so in
 * a row; this rule turns the row a real rotation wrote into an incident, which the SRE lane files.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { evaluateIncidentInvariants, invariantFindingLedgerLine, type IncidentInvariantRow } from "#src/lib/incident-invariants.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const RULE = "ledger-rotation-full";
const full = (rows: IncidentInvariantRow[], now = NOW + 60_000) => evaluateIncidentInvariants(rows, now).filter((finding) => finding.ruleId === RULE);

function rotatedRows(t: TestContext, step: string): IncidentInvariantRow[] {
  const rows = Array.from({ length: 150 }, (_, i) =>
    ({ ts: new Date(NOW - 7_200_000 + i).toISOString(), run_id: `r${i}`, task_id: "T", step, pad: "p".repeat(200) }));
  const { path } = writeLedger(rows, { scope: t });
  assert.equal(rotateLedger(path, { ceilingBytes: 5_000, smoothingWindowMs: 0, now: () => new Date(NOW) }).rotated, true);
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as IncidentInvariantRow);
}

test("a rotation whose protected rows alone pass its limit files an incident that names the largest steps", (t) => {
  const found = full(rotatedRows(t, "fix.done"));
  assert.equal(found.length, 1);
  assert.match(found[0]!.message, /^the live ledger holds \d+ bytes no rotation may drop, over its limit of 5000; largest steps: fix\.done=\d+$/);
  const row = invariantFindingLedgerLine(found[0]!, NOW) as unknown as Record<string, unknown>;
  assert.equal(row.template_id, "invariant.ledger-rotation-full");
  assert.equal(typeof row.fingerprint, "string");
});

test("a rotation that made its room from droppable rows files nothing, and an old report ends within the hour", (t) => {
  assert.deepEqual(full(rotatedRows(t, "inbox.draft_account")), []);
  assert.deepEqual(full(rotatedRows(t, "fix.done"), NOW + 61 * 60_000), []);
});
