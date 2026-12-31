import assert from "node:assert/strict";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { ledgerRowsForSync, realLedgerFs, type LedgerRotationHook } from "#src/lib/ledger-union.js";
import { refreshReviewReplaySample, REVIEW_REPLAY_SAMPLE_PATH } from "#src/lib/review-replay-sample.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const archived = { ts: "2026-10-17T00:00:00.000Z", step: "review.replay_input" };
const live = { ts: "2026-10-18T00:00:00.000Z", step: archived.step };
const gzipRotation = { at: archived.ts, gz: true, rows: [archived] };
const query = { steps: [archived.step] };
const fragment = '{"step":';

test("W1-T19694 criterion 1: with a rotation-records hook the keyed read returns the hook's rows and gunzips the hook-served rotation zero times", (t) => {
  const { dir } = writeLedger([], { scope: t, rotations: [gzipRotation] });
  assert.equal(ledgerRowsForSync(dir, query).manifestsBuilt, 1);
  const row = { ...archived, servedByHook: true };
  const gunzipSync = t.mock.fn(realLedgerFs.gunzipSync);
  const result = ledgerRowsForSync(dir, query, {
    rotationRecords: () => ({ rows: [row], torn: 0, tornLines: [] }),
  }, { ...realLedgerFs, gunzipSync });

  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [row]);
  assert.equal(gunzipSync.mock.callCount(), 0);
});

test("W1-T19694 criterion 2: the hook's torn count is added to torn and its rows merge with the live rows in order", (t) => {
  const { dir, path } = writeLedger([live], { scope: t, rotations: [gzipRotation] });
  appendFileSync(path, fragment);
  const result = ledgerRowsForSync(dir, query, {
    rotationRecords: () => ({ rows: [archived], torn: 1, tornLines: [fragment] }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.torn, 2);
  assert.deepEqual(result.rows, [archived, live]);
});

test("W1-T19694 criterion 3: without a hook a gzip rotation's rows and torn count are read as before", (t) => {
  const { dir } = writeLedger([live], { scope: t, rotations: [gzipRotation] });
  const [archive] = readdirSync(dir).filter(name => name.endsWith(".ndjson.gz"));
  assert.ok(archive);
  appendFileSync(join(dir, archive), gzipSync(fragment));
  const gunzipSync = t.mock.fn(realLedgerFs.gunzipSync);
  const result = ledgerRowsForSync(dir, query, {}, { ...realLedgerFs, gunzipSync });

  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [archived, live]);
  assert.equal(result.torn, 1);
  assert.equal(gunzipSync.mock.callCount(), 1);
});

test("W1-T19694 criterion 4: a rotation the key manifest rules out is never handed to the hook", (t) => {
  const { dir } = writeLedger([live], { scope: t, rotations: [
    gzipRotation,
    { at: live.ts, gz: true, rows: [{ ...live, step: "worker.attempt" }] },
  ] });
  const rotationRecords = t.mock.fn<LedgerRotationHook>((_entry, parse) => parse());
  const result = ledgerRowsForSync(dir, query, { rotationRecords });

  assert.equal(result.ok, true);
  assert.deepEqual(result.rows, [archived, live]);
  assert.equal(result.archivesSkipped, 1);
  assert.equal(result.archivesOpened.length, 1);
  assert.deepEqual(rotationRecords.mock.calls.map(call => call.arguments[0].path), result.archivesOpened);
});

test("W1-T19694 criterion 5: an incomplete union still refuses the review replay and writes no sample", (t) => {
  const root = ownedFixtureDir(t, "review-replay-rotation-hook").dir;
  const stateDir = join(root, "state");
  const { path } = writeLedger([live], { dir: stateDir, rotations: [gzipRotation] });
  appendFileSync(path, fragment);

  assert.throws(() => refreshReviewReplaySample({ stateDir, root, generatorRevision: "test" }),
    { message: /^review replay refuses an incomplete ledger union/ });
  assert.equal(existsSync(join(root, REVIEW_REPLAY_SAMPLE_PATH)), false);
});
