// W1-T15630. OBSERVED 2026-12-01 on the fleet host (garden-cpu sampler): one flow-remedy pass used 283.7 CPU-seconds.
// Its ladder reads have no time window, so every pass gunzipped and parsed every archived rotation once per ladder. A
// rotation is written once, so its rows for a ladder's steps are digested on disk, and a later pass decompresses only
// a rotation it has not seen.
import assert from "node:assert/strict";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ADMISSION_FLOW_STEP } from "#src/lib/flow-gardener.js";
import {
  ADMISSION_FLOW_LADDER, FLOW_LADDER, ladderDigestHolder, ladderRotationDigests, readLadderRecords,
} from "#src/lib/flow-remedy-gardener.js";
import { realLedgerFs, type LedgerGrepFsDeps } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

function countingFs() {
  const counts = { gunzips: 0, archiveReads: 0 };
  const fs: LedgerGrepFsDeps = {
    ...realLedgerFs,
    readFileSync: (path) => {
      if (/ledger\.[^/]*\.ndjson(\.gz)?$/.test(path) && !path.includes("rotation-digests")) counts.archiveReads += 1;
      return realLedgerFs.readFileSync(path);
    },
    gunzipSync: (buf) => (counts.gunzips += 1, realLedgerFs.gunzipSync(buf)),
  };
  return { counts, fs };
}

const now = Date.now();
const iso = (hoursAgo: number) => fixedClock(now - hoursAgo * 3_600_000).iso();
const STEPS = ["sweep.disposed"];
/** The ladder's own rows, an admission-flow row, and a row no ladder reads. */
const rows = (hoursAgo: number, id: string) => [
  { step: "sweep.disposed", ts: iso(hoursAgo), pr_number: id, reason: `blocked ${id}` },
  { step: FLOW_LADDER.receiptStep, ts: iso(hoursAgo), pr_url: null, next: { origin: `flow-blocker:${id}`, rung: 1 } },
  { step: ADMISSION_FLOW_STEP, ts: iso(hoursAgo), id },
  { ts: iso(hoursAgo), step: "worker.activity", detail: "outside every ladder" },
];
// No time window: a year-old archive is still part of the ladder's history.
const fixture = () => writeLedger(rows(1, "live"), { rotations: [
  { at: iso(24 * 365), gz: true, rows: rows(24 * 365 + 1, "old") },
  { at: iso(30), gz: true, rows: rows(31, "a") },
  { at: iso(20), gz: false, rows: rows(21, "b") },
] });
const stepsOf = (kind: typeof FLOW_LADDER, steps: string[]) => [...new Set([...steps, kind.receiptStep, kind.escalatedStep, "pr.terminal"])];
const byText = (list: readonly unknown[]) => list.map((row) => JSON.stringify(row)).sort();

test("W1-T15630 criterion 1: a second ladder read decompresses no archive and returns the full read's rows", (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const full = readLadderRecords(dir, FLOW_LADDER, STEPS, null);
  assert.ok(full.some((row) => (row as { pr_number?: unknown }).pr_number === "old"), "positive control: the oldest archive is read");
  assert.ok(!full.some((row) => row.step === "worker.activity"), "positive control: the step filter holds");

  const hook = (fs: LedgerGrepFsDeps) => ladderRotationDigests(dir, stepsOf(FLOW_LADDER, STEPS), fs, FLOW_LADDER.rowFields);
  const first = countingFs();
  assert.deepEqual(byText(readLadderRecords(dir, FLOW_LADDER, STEPS, hook(first.fs))), byText(full), "digested rows are the full read's rows");
  assert.equal(first.counts.gunzips, 2, "a first read decompresses each gzip archive");
  const second = countingFs();
  assert.deepEqual(byText(readLadderRecords(dir, FLOW_LADDER, STEPS, hook(second.fs))), byText(full));
  assert.equal(second.counts.gunzips, 0, "no archive is decompressed again");
  assert.equal(second.counts.archiveReads, 0, "no archive is even read again");

  writeLedger([], { dir, rotations: [{ at: iso(10), gz: true, rows: rows(11, "c") }] });
  const third = countingFs();
  assert.deepEqual(byText(readLadderRecords(dir, FLOW_LADDER, STEPS, hook(third.fs))), byText(readLadderRecords(dir, FLOW_LADDER, STEPS, null)));
  assert.equal(third.counts.gunzips, 1, "only the new rotation is decompressed");
});

test("W1-T15630 criterion 2: readLadderRecords' default read writes one digest store per ladder step set, and the next pass reads it", (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = (steps: string[]) => join(dir, "cache", "rotation-digests", encodeURIComponent(ladderDigestHolder(steps)).replaceAll(".", "%2E"));
  const flowSteps = stepsOf(FLOW_LADDER, STEPS);
  const admissionSteps = stepsOf(ADMISSION_FLOW_LADDER, [ADMISSION_FLOW_STEP]);
  assert.notEqual(ladderDigestHolder(flowSteps), ladderDigestHolder(admissionSteps), "two ladders keep separate stores");
  assert.equal(ladderDigestHolder(flowSteps), ladderDigestHolder([...flowSteps].reverse()), "a store is named by its step set, not its order");

  const flow = readLadderRecords(dir, FLOW_LADDER, STEPS);
  const admission = readLadderRecords(dir, ADMISSION_FLOW_LADDER, [ADMISSION_FLOW_STEP]);
  assert.deepEqual(byText(flow), byText(readLadderRecords(dir, FLOW_LADDER, STEPS, null)), "the production default answers as the full read does");
  assert.deepEqual(byText(admission), byText(readLadderRecords(dir, ADMISSION_FLOW_LADDER, [ADMISSION_FLOW_STEP], null)));
  assert.ok(admission.some((row) => row.step === ADMISSION_FLOW_STEP), "positive control: the admission ladder reads its own step");
  assert.equal(readdirSync(store(flowSteps)).length, 3, "one digest per archive for the flow ladder");
  assert.equal(readdirSync(store(admissionSteps)).length, 3, "and one per archive for the admission ladder");

  const next = countingFs();
  assert.deepEqual(byText(readLadderRecords(dir, FLOW_LADDER, STEPS, ladderRotationDigests(dir, flowSteps, next.fs, FLOW_LADDER.rowFields))), byText(flow));
  assert.equal(next.counts.gunzips, 0, "the default read wrote the digests the next pass reads");
});

test("W1-T15630 criterion 3: an unreadable archive still fails the ladder read, digested or not", (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, `ledger.${iso(4).replace(/[:.]/g, "-")}.ndjson.gz`), "not a gzip archive");
  for (const hook of [undefined, null] as const) {
    assert.throws(() => readLadderRecords(dir, FLOW_LADDER, STEPS, hook), /flow ledger union unreadable: .*\.ndjson\.gz/);
  }
});
