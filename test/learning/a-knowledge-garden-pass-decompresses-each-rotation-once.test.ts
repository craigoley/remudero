// W1-T15509. OBSERVED 2026-12-01 on the fleet host: one `garden run knowledge` child used 200 CPU-seconds in a 604 s
// sample while the host ran 10.26 cores of demand on 8 cores. A knowledge pass is a fresh child process, and its
// measured-outcomes read gunzipped and parsed every archived rotation to keep one step's rows. A rotation is written
// once, so its rows for the read's steps are digested on disk, and a later pass decompresses only a rotation it has
// not seen.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  KNOWLEDGE_MEASURED_DIGEST_HOLDER, knowledgeGardenRotationDigests, readMeasuredLearningOutcomes,
} from "#src/lib/knowledge-gardener.js";
import { KNOWLEDGE_MEASURED_STEP } from "#src/lib/knowledge-gaps.js";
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
const rows = (hoursAgo: number, id: string) => [
  { ts: iso(hoursAgo), step: KNOWLEDGE_MEASURED_STEP, id, outcome: "helps", content_revision: `rev-${id}` },
  { ts: iso(hoursAgo), step: "worker.activity", detail: "outside the measured step" },
];
const digests = (dir: string, fs?: LedgerGrepFsDeps) => knowledgeGardenRotationDigests(dir, KNOWLEDGE_MEASURED_DIGEST_HOLDER, [KNOWLEDGE_MEASURED_STEP], fs);
const measuredRows = (dir: string, fs?: LedgerGrepFsDeps) => readLedgerUnionRecordsSync(dir, { step: KNOWLEDGE_MEASURED_STEP, refuseIncomplete: true,
  ...(fs === undefined ? {} : { rotationRecords: digests(dir, fs) }) }).rows;

test("W1-T15509 criterion 1: a second knowledge garden read decompresses no archive and returns the undigested read's rows", (t) => {
  const fixture = writeLedger(rows(1, "live"), { rotations: [
    { at: iso(30), gz: true, rows: rows(31, "a") },
    { at: iso(20), gz: true, rows: rows(21, "b") },
  ] });
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
  const undigested = measuredRows(fixture.dir);
  assert.ok(undigested.some((row) => row.id === "a"), "positive control: an archived row is read");
  assert.ok(!undigested.some((row) => row.step === "worker.activity"), "positive control: the step filter holds");

  const first = countingFs();
  assert.deepEqual(measuredRows(fixture.dir, first.fs), undigested, "digested rows are the full read's rows");
  assert.equal(first.counts.gunzips, 2, "a first read decompresses each archive");
  const second = countingFs();
  assert.deepEqual(measuredRows(fixture.dir, second.fs), undigested);
  assert.equal(second.counts.gunzips, 0, "no archive is decompressed again");
  assert.equal(second.counts.archiveReads, 0, "no archive is even read again");

  writeLedger([], { dir: fixture.dir, rotations: [{ at: iso(10), gz: true, rows: rows(11, "c") }] });
  const third = countingFs();
  assert.deepEqual(measuredRows(fixture.dir, third.fs), measuredRows(fixture.dir));
  assert.equal(third.counts.gunzips, 1, "only the new rotation is decompressed");
});

// A measured row as the knowledge garden writes it: the newest by `ts` is the one whose learnings act.
const measured = (hoursAgo: number, verdict: string) => ({ ts: iso(hoursAgo), step: KNOWLEDGE_MEASURED_STEP, status: "measured",
  outcomes: { learnings: [{ id: "L-1", contentId: "lc1:0000000000000001", injected: 4, dropped: 4, verdict }] } });

test("W1-T15509 criterion 2: readMeasuredLearningOutcomes' default read writes the digest the next pass reads, with the same outcomes", (t) => {
  // The newest measurement is in the ARCHIVE, so the answer depends on how the archive is read.
  const fixture = writeLedger([measured(9, "no-detectable-effect")], { rotations: [{ at: iso(5), gz: true, rows: [measured(6, "hurts"), ...rows(7, "d")] }] });
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
  const undigested = readMeasuredLearningOutcomes(fixture.dir, readLedgerUnionRecordsSync, null);
  assert.ok("outcomes" in undigested, JSON.stringify(undigested));
  assert.deepEqual(undigested.outcomes.map((o) => o.verdict), ["hurts"], "positive control: the archived newest measurement is the answer");
  assert.deepEqual(readMeasuredLearningOutcomes(fixture.dir), undigested, "the production default returns the same outcomes");
  const next = countingFs();
  assert.deepEqual(readMeasuredLearningOutcomes(fixture.dir, readLedgerUnionRecordsSync, digests(fixture.dir, next.fs)), undigested);
  assert.equal(next.counts.gunzips, 0, "the default read wrote the digest the next pass reads");

  // The default READS the digest too: a digest whose rows name another verdict changes the default's answer.
  const holderDir = join(fixture.dir, "cache", "rotation-digests", encodeURIComponent(KNOWLEDGE_MEASURED_DIGEST_HOLDER).replaceAll(".", "%2E"));
  const [digestFile] = readdirSync(holderDir).filter((name) => name.endsWith(".json"));
  assert.ok(digestFile, "the default read left a digest");
  const digest = JSON.parse(readFileSync(join(holderDir, digestFile), "utf8"));
  digest.read.rows = [measured(6, "helps")];
  writeFileSync(join(holderDir, digestFile), JSON.stringify(digest));
  const fromDigest = readMeasuredLearningOutcomes(fixture.dir);
  assert.ok("outcomes" in fromDigest, JSON.stringify(fromDigest));
  assert.deepEqual(fromDigest.outcomes.map((o) => o.verdict), ["helps"], "the default answered from the digest, not the archive");
});
