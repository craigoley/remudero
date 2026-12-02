// W1-T15508. OBSERVED 2026-12-01 on the fleet host: one `garden run config` child used 365 CPU-seconds in a 604 s sample
// while the host ran 10.26 cores of demand on 8 cores. A config pass is a fresh child process, and its 60-day
// ledger read gunzipped and parsed every archived rotation again. A rotation is written once, so its rows for the
// read's steps are digested on disk, and a later pass decompresses only a rotation it has not seen.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import {
  CONFIG_GARDEN_LEDGER_STEPS, CONFIG_GARDEN_READ_STEPS, configGardenDigestHolder, configGardenRotationDigests,
  readConfigGardenLedgerRows,
} from "#src/lib/config-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import { readLedgerUnionRecordsSync, realLedgerFs, type LedgerGrepFsDeps } from "#src/lib/ledger-union.js";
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
const rows = (hoursAgo: number, run: string) => [
  { ts: iso(hoursAgo), step: "run.start", run_id: run, task_id: "W1-T1", type: "implement", risk: "low", task_class: "src" },
  { ts: iso(hoursAgo), step: "worker.activity", run_id: run, detail: "outside the priced steps" },
  { ts: iso(hoursAgo), step: "verdict", run_id: run, task_id: "W1-T1", verdict: "merged", cost_usd: 1.5 },
];

test("W1-T15508 criterion 1: a second config garden read decompresses no archive and returns the undigested read's rows", (t) => {
  const fixture = writeLedger(rows(1, "live"), {
    rotations: [
      { at: iso(30), gz: true, rows: rows(31, "a") },
      { at: iso(20), gz: true, rows: rows(21, "b") },
    ],
  });
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
  // The reference: the same read with no digests, every archive parsed in full as before.
  const undigested = readConfigGardenLedgerRows(fixture.dir, readLedgerUnionRecordsSync, CONFIG_GARDEN_LEDGER_STEPS, null);
  assert.ok(undigested.some((row) => row.run_id === "a" && row.step === "verdict"), "positive control: an archived row is read");
  assert.ok(!undigested.some((row) => row.step === "worker.activity"), "positive control: the step filter holds");

  const first = countingFs();
  const firstRows = readConfigGardenLedgerRows(fixture.dir, readLedgerUnionRecordsSync, CONFIG_GARDEN_LEDGER_STEPS,
    configGardenRotationDigests(fixture.dir, CONFIG_GARDEN_LEDGER_STEPS, first.fs));
  assert.equal(first.counts.gunzips, 2, "a first read decompresses each archive");
  assert.deepEqual(firstRows, undigested, "digested rows are the full read's rows");

  // A fresh process: new hooks, nothing in memory, only the digests on disk.
  const second = countingFs();
  const secondRows = readConfigGardenLedgerRows(fixture.dir, readLedgerUnionRecordsSync, CONFIG_GARDEN_LEDGER_STEPS,
    configGardenRotationDigests(fixture.dir, CONFIG_GARDEN_LEDGER_STEPS, second.fs));
  assert.equal(second.counts.gunzips, 0, "no archive is decompressed again");
  assert.equal(second.counts.archiveReads, 0, "no archive is even read again");
  assert.deepEqual(secondRows, undigested);

  // A new rotation is the only one decompressed.
  writeLedger([], { dir: fixture.dir, rotations: [{ at: iso(10), gz: true, rows: rows(11, "c") }] });
  const third = countingFs();
  const thirdRows = readConfigGardenLedgerRows(fixture.dir, readLedgerUnionRecordsSync, CONFIG_GARDEN_LEDGER_STEPS,
    configGardenRotationDigests(fixture.dir, CONFIG_GARDEN_LEDGER_STEPS, third.fs));
  assert.equal(third.counts.gunzips, 1, "only the new rotation is decompressed");
  assert.deepEqual(thirdRows, readConfigGardenLedgerRows(fixture.dir, readLedgerUnionRecordsSync, CONFIG_GARDEN_LEDGER_STEPS, null));
});

test("W1-T15508 criterion 2: the config garden's two step sets keep separate digest stores, and the default read uses one", (t) => {
  assert.notEqual(configGardenDigestHolder(CONFIG_GARDEN_LEDGER_STEPS), configGardenDigestHolder(CONFIG_GARDEN_READ_STEPS));
  assert.equal(configGardenDigestHolder([...CONFIG_GARDEN_LEDGER_STEPS].reverse()), configGardenDigestHolder(CONFIG_GARDEN_LEDGER_STEPS),
    "the holder names the step set, not its order");
  const fixture = writeLedger([], { rotations: [{ at: iso(5), gz: true, rows: rows(6, "d") }] });
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
  readConfigGardenLedgerRows(fixture.dir); // the production default
  const second = countingFs();
  readConfigGardenLedgerRows(fixture.dir, readLedgerUnionRecordsSync, CONFIG_GARDEN_LEDGER_STEPS,
    configGardenRotationDigests(fixture.dir, CONFIG_GARDEN_LEDGER_STEPS, second.fs));
  assert.equal(second.counts.gunzips, 0, "the default read wrote the digest the next pass reads");
});
