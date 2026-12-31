/**
 * W1-T17992 — a rotation that measures no append rate keeps the last one, so it sheds no decision row.
 *
 * The effective ceiling is the carried core plus an hour of appends (W1-T4393). A rotation less than a minute after
 * the newest archive landed takes no sample, and a compaction lands archives too. The missing sample used to read as a
 * rate of zero: the ceiling fell back to the fixed one, and the convergence shed (W1-T244) cut a core three times that
 * size down to it, oldest rows first, whatever they decide.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { LEDGER_ROTATION_BACKSTOP_MULTIPLIER, ledgerCarriedPrefixPath, rotateLedger } from "#src/lib/ledger.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const T0 = Date.parse("2026-12-20T10:00:00.000Z");
const CEILING = 4_000;
const BACKSTOP = CEILING * LEDGER_ROTATION_BACKSTOP_MULTIPLIER;
const MINUTE = 60_000;

const rows = (step: string, tag: string, atMs: number, count: number, pad: number): string[] =>
  Array.from({ length: count }, (_, i) =>
    JSON.stringify({ ts: new Date(atMs + i).toISOString(), run_id: `${tag}-${i}`, task_id: `${tag}-${i}`, step, pad: "x".repeat(pad) }));
const append = (path: string, lines: string[]): void => writeFileSync(path, lines.join("\n") + "\n", { flag: "a" });
const live = (path: string): string[] => readFileSync(path, "utf8").split("\n").filter(Boolean);
const shed = (path: string): boolean => live(path).some((line) => line.includes('"ledger.rotation_shed"'));
const sidecar = (path: string): { bytes: number; rateBytesPerHour: number; effectiveCeilingBytes: number } =>
  JSON.parse(readFileSync(ledgerCarriedPrefixPath(path), "utf8")) as never;

/** Sets every archive's landing time to `ageMs` ago, the clock a rotation samples its rate on. */
function landedAgo(dir: string, ageMs: number): void {
  const at = new Date(Date.now() - ageMs);
  const names = readdirSync(dir).filter((name) => /^ledger\..+\.ndjson(\.gz)?$/.test(name));
  assert.ok(names.length > 0, "a prior rotation left an archive");
  for (const name of names) utimesSync(join(dir, name), at, at);
}

const rotate = (path: string, atMs: number): void =>
  assert.equal(rotateLedger(path, { ceilingBytes: CEILING, smoothingWindowMs: 0, now: () => new Date(atMs) }).rotated, true);

/** A live file whose carried decision rows are twice the fixed ceiling, under a ceiling raised by a measured rate. */
function withRaisedCeiling(run: (path: string, dir: string, decisions: string[]) => void): void {
  const { path, dir } = writeLedger();
  try {
    append(path, rows("cli.invoked", "first", T0, 40, 80));
    rotate(path, T0 + MINUTE);
    landedAgo(dir, 30 * MINUTE);
    const decisions = rows("verify_human.judged", "decision", T0 + 2 * MINUTE, 40, 90);
    append(path, [...decisions, ...rows("cli.invoked", "noise", T0 + 3 * MINUTE, 30, 80)]);
    rotate(path, T0 + 4 * MINUTE);
    assert.ok(sidecar(path).bytes > 1.8 * CEILING, "the carried core is about twice the fixed ceiling");
    assert.ok(sidecar(path).effectiveCeilingBytes > sidecar(path).bytes, "a measured rate raised the ceiling above it");
    append(path, rows("cli.invoked", "later", T0 + 5 * MINUTE, 60, 160));
    run(path, dir, decisions);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T17992 criterion 1: a rotation seconds after an archive landed sheds no decision row and keeps the measured rate", () => {
  withRaisedCeiling((path, dir, decisions) => {
    const before = sidecar(path);
    landedAgo(dir, 10_000);
    rotate(path, T0 + 6 * MINUTE);
    const after = live(path);
    assert.deepEqual(decisions.filter((row) => !after.includes(row)), [], "every decision row is still in the live file");
    assert.equal(shed(path), false, "nothing was shed");
    assert.equal(sidecar(path).rateBytesPerHour, before.rateBytesPerHour, "the last measured rate stands");
    assert.ok(readFileSync(path).length < BACKSTOP, "the file is under the backstop, so rotation still converges");
  });
});

test("W1-T17992 criterion 2: a live file whose carried part no longer matches its record sheds no decision row either", () => {
  withRaisedCeiling((path, dir, decisions) => {
    const record = JSON.parse(readFileSync(ledgerCarriedPrefixPath(path), "utf8")) as Record<string, unknown>;
    writeFileSync(ledgerCarriedPrefixPath(path), JSON.stringify({ ...record, sha256: "0".repeat(64) }));
    landedAgo(dir, 30 * MINUTE);
    rotate(path, T0 + 6 * MINUTE);
    const after = live(path);
    assert.deepEqual(decisions.filter((row) => !after.includes(row)), []);
    assert.equal(shed(path), false);
  });
});

test("W1-T17992 criterion 3: a core past the backstop is still shed, and with no rate ever measured the fixed ceiling holds", () => {
  withRaisedCeiling((path, dir) => {
    append(path, rows("inbox.draft_account", "flood", T0 + 5 * MINUTE, 60, 400));
    landedAgo(dir, 10_000);
    rotate(path, T0 + 6 * MINUTE);
    assert.equal(shed(path), true, "a core over the backstop is shed");
    assert.ok(readFileSync(path).length < BACKSTOP);
  });
  const { path, dir } = writeLedger();
  try {
    append(path, rows("inbox.draft_account", "account", T0, 60, 90));
    rotate(path, T0 + MINUTE);
    assert.equal(shed(path), true);
    assert.ok(readFileSync(path).length < CEILING, "a first rotation has no rate to keep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
