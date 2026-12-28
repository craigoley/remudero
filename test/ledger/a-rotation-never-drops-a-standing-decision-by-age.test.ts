/**
 * W1-T19707 — a rotation drops only listed rows by age, so a full live file never loses a standing decision.
 *
 * OBSERVED on the fleet host 2026-12-27T12:07Z: the carried rows filled the rotation's limit and it dropped the 3,080
 * oldest, whatever they decide. A merge hold is read from the live file alone, so one set before then would have ended
 * without a word and its pull request could have merged. Every retained step is protected unless AGE_SHED_LEDGER_STEPS
 * names it with a reason; the first test asks every retained step, so a step that joins later is asked too.
 */
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { test, type TestContext } from "node:test";

import * as ledger from "#src/lib/ledger.js";
import { automergeHoldFromLedger } from "#src/lib/review.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const HOUR = 3_600_000;
const OVER_LIMIT = "ledger.rotation_over_limit";
const DROPPABLE = "inbox.draft_account";

const row = (step: string, msAgo: number, extra: Row = {}): Row =>
  ({ ts: new Date(NOW - msAgo).toISOString(), run_id: `${step}-${msAgo}`, task_id: `T-${step}`, step, ...extra });
const many = (step: string, count: number, msAgo: number, extra: Row = {}): Row[] =>
  Array.from({ length: count }, (_, i) => row(step, msAgo - i, extra));

function rotated(t: TestContext, rows: Row[], ceilingBytes: number): { path: string; live: Row[] } {
  const { path } = writeLedger(rows, { scope: t });
  assert.equal(ledger.rotateLedger(path, { ceilingBytes, smoothingWindowMs: 0, now: () => new Date(NOW) }).rotated, true);
  return { path, live: read(path) };
}
const read = (path: string): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
const carriedOf = (rows: Row[], live: Row[]): string[] => {
  const kept = new Set(live.map((r) => JSON.stringify(r)));
  return rows.map((r) => JSON.stringify(r)).filter((r) => kept.has(r));
};
/** Rows no retention set keeps, so a file under a wide limit still has something to rotate away. */
const noise = many("cli.invoked", 2_000, HOUR, { pad: "n".repeat(300) });

test("a full live file keeps the rows of every step that is not listed as droppable", (t) => {
  const steps = [...ledger.DECISION_RELEVANT_LEDGER_STEPS];
  // One old row of every retained step, then newer rows a rotation may drop, far past the small limit.
  const rows = [...steps.map((step, i) => row(step, 30 * HOUR - i, { pr_number: 7_000 + i, head_sha: `h${i}`, record_only: true })),
    ...many(DROPPABLE, 150, 2 * HOUR, { pad: "p".repeat(400) }), ...noise];
  const wide = carriedOf(rows, rotated(t, rows, 600_000).live);
  const full = rotated(t, rows, 20_000).live;
  const listed = (line: string): boolean => ledger.AGE_SHED_LEDGER_STEPS.has(String((JSON.parse(line) as Row).step));
  assert.ok(wide.filter((line) => !listed(line)).length > 200, "control: the wide limit carries the old decision rows");
  assert.deepEqual(wide.filter((line) => !listed(line) && !carriedOf(rows, full).includes(line)), [], "none of them left the full file");
  assert.ok(wide.filter(listed).length > carriedOf(rows, full).filter(listed).length, "control: the full file did drop rows");
});

test("a merge hold older than every other row still holds its pull request after a full rotation", (t) => {
  const hold = row("automerge.hold_engaged", 90 * HOUR, { pr_number: 24001, reason: "wait for the operator", by: "operator", authority: "interactive-cli" });
  const rows = [hold, ...many("fix.done", 190, 40 * HOUR, { pad: "d".repeat(500) }), ...noise];
  assert.ok(automergeHoldFromLedger(rows, 24001), "control: the hold stands before the rotation");
  const { live } = rotated(t, rows, 5_000);
  assert.equal(automergeHoldFromLedger(live, 24001)?.reason, "wait for the operator");
});

test("protected rows that alone fill the file are kept and reported with room left for new rows", (t) => {
  const kept = many("fix.done", 190, 40 * HOUR, { pad: "d".repeat(500) });
  const ceiling = 5_000;
  const { path, live } = rotated(t, [...kept, ...noise], ceiling);
  assert.equal(carriedOf(kept, live).length, kept.length, "no protected row is dropped");
  assert.equal(live.some((r) => r.step === "ledger.rotation_shed"), false);
  const said = live.filter((r) => r.step === OVER_LIMIT);
  assert.equal(said.length, 1);
  assert.equal(said[0]!.limit_bytes, ceiling);
  assert.ok((said[0]!.protected_bytes as number) > ceiling);
  assert.deepEqual((said[0]!.heaviest_steps as Array<[string, number]>)[0]![0], "fix.done");

  // A tenth of the file is free: the next append does not rotate again, one past the raised limit does.
  const raised = said[0]!.raised_limit_bytes as number;
  assert.ok(raised > (said[0]!.protected_bytes as number) && raised < (said[0]!.protected_bytes as number) * 1.2, "the limit follows the kept rows");
  assert.equal(ledger.ledgerExceedsRotationCeiling(path, ceiling), false);
  appendFileSync(path, "x".repeat(raised - statSync(path).size));
  assert.equal(ledger.ledgerExceedsRotationCeiling(path, ceiling), false);
  appendFileSync(path, "x\n");
  assert.equal(ledger.ledgerExceedsRotationCeiling(path, ceiling), true);
});

test("a full rotation drops comparison shadow rows by age but not the rows of a judge that only records", (t) => {
  const step = "shadow.review.reviewer";
  const shadows = many(step, 120, 9 * HOUR, { routed_model: "m-1", pad: "s".repeat(400) });
  const marked = many(step, 5, 20 * HOUR, { routed_model: "m-1", record_only: true });
  const byReceipt = many(step, 5, 21 * HOUR, { routed_model: "m-1" }).map((r) => ({ ...r, run_id: "judge-run" }));
  const receipt = row("review.recorded", 21 * HOUR, { run_id: "judge-run" });
  const { live } = rotated(t, [...byReceipt, receipt, ...marked, ...shadows, ...noise], 20_000);
  assert.equal(carriedOf([...byReceipt, ...marked], live).length, 10);
  const left = carriedOf(shadows, live);
  assert.ok(left.length > 0 && left.length < shadows.length, "the shadows made the room");
  assert.deepEqual(left, shadows.slice(-left.length).map((r) => JSON.stringify(r)), "the oldest went first");
});

test("the list of droppable steps holds only retained steps, each with its reason", () => {
  // A step joins this list only with the reader checked: losing its rows may not loosen a decision.
  assert.deepEqual([...ledger.AGE_SHED_LEDGER_STEPS.keys()].sort(), [
    "daemon.boot_phases", "daemon.freshness_decision", "implement.preopen_gate", "inbox.draft_account",
    "inbox.draft_shortlist_recall", "review.unwired_advisory", "selector-shadow.observation",
  ]);
  for (const [step, reason] of ledger.AGE_SHED_LEDGER_STEPS) {
    assert.ok(ledger.DECISION_RELEVANT_LEDGER_STEPS.has(step), step);
    assert.ok(reason.length > 20, step);
  }
});

test("a rotation under its limit drops no carried row by age", (t) => {
  const rows = [row("automerge.hold_engaged", 90 * HOUR, { pr_number: 1 }), ...many("fix.done", 50, 40 * HOUR), ...many(DROPPABLE, 50, 39 * HOUR), ...noise];
  const { live } = rotated(t, rows, 200_000);
  assert.equal(carriedOf(rows, live).length, 101);
  assert.equal(live.some((r) => r.step === "ledger.rotation_shed" || r.step === OVER_LIMIT), false);
});
