/**
 * On 2026-12-22 cache/rotation-digests held 7.7 of the 19 GiB of core's state on the Azure host, and the nightly backup
 * copied it. A digest is what one reader kept of one ledger archive: absent, that reader reads the archive again. The
 * archives are in the backup, so the digests need not be.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { ledgerRotationDigests, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { restoreState, snapshotState, STATE_BACKUP_EXCLUDED_RELPATHS } from "#src/lib/ledger.js";

const ARCHIVE = "ledger.2026-12-01T00-00-00-000Z.ndjson.gz";
const DIGESTS = "cache/rotation-digests";

function read(state: string) {
  const digests = ledgerRotationDigests(state, (rows) => rows.filter((row) => row.step === "run.start"), { holder: "probe", reducerVersion: "1" });
  const { rows } = readLedgerUnionRecordsSync(state, { step: "run.start", rotationRecords: digests.rotationRecords });
  return { rows, ...digests.counts() };
}

function fixture(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-digest-snapshot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  fs.mkdirSync(join(state, "cache", "ops-catalog-last-good"), { recursive: true });
  fs.writeFileSync(join(state, ARCHIVE), gzipSync('{"step":"run.start","run_id":"r1"}\n{"step":"other"}\n'));
  fs.writeFileSync(join(state, "ledger.ndjson"), '{"step":"run.start","run_id":"r2"}\n');
  fs.writeFileSync(join(state, "inbox-proposals.json"), '{"proposals":["P45"]}\n');
  fs.writeFileSync(join(state, "cache", "ops-catalog-last-good", "o.json"), "{}\n");
  fs.writeFileSync(join(state, "cache", "rotation-digests-notes.json"), "{}\n");
  return { root, state };
}

test("a state snapshot leaves out the rotation digests and nothing else under cache/", (t) => {
  const { root, state } = fixture(t);
  assert.equal(read(state).parsed, 1);
  assert.equal(read(state).hits, 1, "the digest exists before the snapshot");
  assert.ok(STATE_BACKUP_EXCLUDED_RELPATHS.has(DIGESTS));
  const snapshot = snapshotState(state, join(root, "backups"));
  assert.deepEqual([...snapshot.entries].sort(), ["cache/ops-catalog-last-good/o.json", "cache/rotation-digests-notes.json",
    "inbox-proposals.json", ARCHIVE, "ledger.ndjson"].sort());
  assert.equal(fs.existsSync(join(snapshot.archiveDir, DIGESTS)), false);
  assert.equal(read(state).hits, 1, "the live digest is untouched");
});

test("a state restored without the digests answers the same rows and digests the archive again", (t) => {
  const { root, state } = fixture(t);
  const before = read(state).rows;
  assert.equal(before.length, 2, "one row from the archive and one from the live file");
  const { archiveDir } = snapshotState(state, join(root, "backups"));
  const restored = join(root, "restored");
  restoreState(archiveDir, restored);
  assert.equal(fs.existsSync(join(restored, DIGESTS)), false, "the archive holds no digests");
  const first = read(restored);
  assert.deepEqual(first.rows, before);
  assert.deepEqual([first.hits, first.parsed, first.writeFailed], [0, 1, 0], "the archive is read, and its digest is written");
  assert.equal(read(restored).hits, 1, "the next read uses the rebuilt digest");
});

test("a state snapshot leaves out the rotation slices and their unfinished copies", (t) => {
  // A slice holds what a reader kept of the archives, and a missing one is loaded from them again.
  const { root, state } = fixture(t);
  const slices = join(state, "cache", "rotation-slices");
  fs.mkdirSync(slices, { recursive: true });
  fs.writeFileSync(join(slices, "sweep-stage-stall.json"), "{}\n");
  fs.writeFileSync(join(slices, "sweep-stage-stall.json.6119c20e-16a9-47f3-b834-f98afe23204a.tmp"), "{");
  fs.writeFileSync(join(state, "cache", "rotation-slices-notes.json"), "{}\n");
  const { archiveDir, entries } = snapshotState(state, join(root, "backups"));
  assert.deepEqual(entries.filter((rel) => rel.includes("rotation-slices")), ["cache/rotation-slices-notes.json"]);
  assert.equal(fs.existsSync(join(archiveDir, "cache", "rotation-slices")), false);
  assert.equal(fs.readdirSync(slices).length, 2, "the live slices are untouched");
});
