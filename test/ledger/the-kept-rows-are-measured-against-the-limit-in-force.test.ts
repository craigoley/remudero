import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import * as ledger from "#src/lib/ledger.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const NOW = new Date("2026-12-31T19:40:00.000Z");
/** Core's own limit is 16.8 MB, four times this; the share is what counts, so the file is a hundredth of its size. */
const CEILING = Math.ceil(ledger.LEDGER_ROTATION_CEILING_BYTES / 100);
const LIMIT = CEILING * ledger.LEDGER_ROTATION_BACKSTOP_MULTIPLIER;

/** One rotation of a busy ledger whose rows that no rotation may drop fill `share` of its limit. */
function rotate(t: TestContext, share: number): { kept: number; row: (step: string) => Row | undefined } {
  const rows = Array.from({ length: 150 }, (_, i) => ({ ts: NOW.toISOString(), run_id: `r${i}`, task_id: `W1-T${i}`, step: "run.start", pad: "" }));
  const bytes = (): number => Buffer.byteLength(rows.map(row => JSON.stringify(row) + "\n").join(""));
  const pad = Math.floor((LIMIT * share - bytes()) / rows.length);
  for (const row of rows) row.pad = "p".repeat(pad);
  const fx = writeLedger(rows, { scope: t });
  writeFileSync(ledger.ledgerCarriedPrefixPath(fx.path), JSON.stringify({ rateBytesPerHour: LIMIT * 2 }));
  fx.append([{ ts: NOW.toISOString(), run_id: "n", task_id: "_cli", step: "cli.invoked", args: "x".repeat(LIMIT) }]);
  assert.equal(ledger.rotateLedger(fx.path, { ceilingBytes: CEILING, smoothingWindowMs: 0, now: () => NOW }).rotated, true);
  const live = readFileSync(fx.path, "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  const kept = JSON.parse(readFileSync(ledger.ledgerCarriedPrefixPath(fx.path), "utf8")) as { bytes: number };
  return { kept: kept.bytes / LIMIT, row: step => live.find(row => row.step === step) };
}

test("W1-T20447: the note comes at 14.7 of 16.8 MB, before the alarm, and names the limit it measured against", (t) => {
  const { kept, row } = rotate(t, 14.7 / 16.8);
  assert.ok(kept > 0.87 && kept < 0.88, String(kept));
  const note = row("ledger.rotation_core_over_target");
  assert.ok(note, "the kept rows are over 80% of the limit");
  assert.equal(note.ceiling_bytes, LIMIT, "the limit follows from the two constants that set it");
  assert.equal(note.target_share, 0.8);
  assert.equal(note.core_share, Number(kept.toFixed(4)));
  assert.equal(row("ledger.rotation_over_limit"), undefined, "the alarm's own row comes later");
});

test("W1-T20447: the note is gone below 80% of the limit", (t) => {
  assert.equal(rotate(t, 0.78).row("ledger.rotation_core_over_target"), undefined);
});

test("W1-T20447: the alarm's row still comes at 90% of the limit, with the note beside it", (t) => {
  const { row } = rotate(t, 0.92);
  assert.equal(row("ledger.rotation_over_limit")?.limit_bytes, LIMIT);
  assert.ok(row("ledger.rotation_core_over_target"));
});
