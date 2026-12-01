// W1-T15515. OBSERVED 2026-12-01 on the fleet host: 24 test garden passes (124 wall-minutes) in 24 h while the host ran
// 10.26 cores of demand on 8 cores. A test garden pass is a fresh child process, and its flake read gunzipped and
// parsed every archived rotation to keep two steps' rows. A rotation is written once, so its rows for those steps are
// digested on disk, and a later pass decompresses only a rotation it has not seen.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { realLedgerFs, type LedgerGrepFsDeps } from "#src/lib/ledger-union.js";
import { readTestGardenFlakeRows, testGardenRotationDigests } from "#src/lib/test-gardener.js";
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
const rows = (hoursAgo: number, id: string) => [
  { ts: iso(hoursAgo), step: "test.flake_retry", file: `test/${id}.test.ts`, retry_outcome: "recovered", ci_run_id: hoursAgo },
  { ts: iso(hoursAgo), step: "flake_incident.filed", file: `test/${id}.test.ts`, task_id: `W1-T${hoursAgo}` },
  { ts: iso(hoursAgo), step: "worker.activity", detail: "outside the flake steps" },
];

test("W1-T15515 criterion 1: a second test garden flake read decompresses no archive and returns the undigested read's rows", (t) => {
  const fixture = writeLedger(rows(1, "live"), { rotations: [
    { at: iso(30), gz: true, rows: rows(31, "a") },
    { at: iso(20), gz: true, rows: rows(21, "b") },
  ] });
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
  const undigested = readTestGardenFlakeRows(fixture.dir, null).rows;
  assert.ok(undigested.some((row) => row.file === "test/a.test.ts"), "positive control: an archived row is read");
  assert.ok(!undigested.some((row) => row.step === "worker.activity"), "positive control: the step filter holds");

  const first = countingFs();
  assert.deepEqual(readTestGardenFlakeRows(fixture.dir, testGardenRotationDigests(fixture.dir, first.fs)).rows, undigested,
    "digested rows are the full read's rows");
  assert.equal(first.counts.gunzips, 2, "a first read decompresses each archive");
  const second = countingFs();
  assert.deepEqual(readTestGardenFlakeRows(fixture.dir, testGardenRotationDigests(fixture.dir, second.fs)).rows, undigested);
  assert.equal(second.counts.gunzips, 0, "no archive is decompressed again");
  assert.equal(second.counts.archiveReads, 0, "no archive is even read again");

  writeLedger([], { dir: fixture.dir, rotations: [{ at: iso(10), gz: true, rows: rows(11, "c") }] });
  const third = countingFs();
  assert.deepEqual(readTestGardenFlakeRows(fixture.dir, testGardenRotationDigests(fixture.dir, third.fs)).rows,
    readTestGardenFlakeRows(fixture.dir, null).rows);
  assert.equal(third.counts.gunzips, 1, "only the new rotation is decompressed");
});

test("W1-T15515 criterion 2: readTestGardenFlakeRows' default read writes the digest the next pass reads, with the same rows", (t) => {
  const fixture = writeLedger(rows(1, "live"), { rotations: [{ at: iso(5), gz: true, rows: rows(6, "d") }] });
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
  const undigested = readTestGardenFlakeRows(fixture.dir, null);
  assert.ok(undigested.ok, JSON.stringify(undigested.unread));
  assert.deepEqual(readTestGardenFlakeRows(fixture.dir).rows, undigested.rows, "the production default returns the same rows");
  const next = countingFs();
  assert.deepEqual(readTestGardenFlakeRows(fixture.dir, testGardenRotationDigests(fixture.dir, next.fs)).rows, undigested.rows);
  assert.equal(next.counts.gunzips, 0, "the default read wrote the digest the next pass reads");
});
