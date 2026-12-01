// W1-T15625. OBSERVED 2026-12-01 on the fleet host (host-cmd-16): the config garden's randomised-evidence read streamed
// 60 days of archived rotations for 339 rows and used 107 CPU-seconds of one pass, the largest read the pass makes. A
// config pass is a fresh child process, so nothing in memory survives to the next one. A rotation is written once, so
// its rows for the read's three steps are digested on disk, and a later pass decompresses only a rotation it has not
// seen.
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  configGardenDigestHolder, configGardenRotationDigests, randomisedRecommendationSource, serveConfigMeasurement, readRandomisedEvidenceRows, RANDOMISED_EVIDENCE_STEPS,
  RANDOMISED_FINDING_STEP,
} from "#src/lib/config-gardener.js";
import { openLedgerUnion, realLedgerFs, type LedgerGrepFsDeps } from "#src/lib/ledger-union.js";
import { mountsPath } from "#src/lib/mounts.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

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

const [RANDOMISED_EXPERIMENT_STEP, RANDOMISED_ESTIMATE_STEP] = RANDOMISED_EVIDENCE_STEPS as [string, string, string];
const now = Date.now();
const iso = (hoursAgo: number) => fixedClock(now - hoursAgo * 3_600_000).iso();
/** One row of each evidence step, beside a row outside them and one older than the 60-day window. */
const rows = (hoursAgo: number, id: string) => [
  { ts: iso(hoursAgo), step: RANDOMISED_EXPERIMENT_STEP, experiment_id: `exp-${id}`, day: iso(hoursAgo).slice(0, 10) },
  { ts: iso(hoursAgo), step: RANDOMISED_ESTIMATE_STEP, cell: `cell-${id}`, day: iso(hoursAgo).slice(0, 10) },
  { ts: iso(hoursAgo), step: RANDOMISED_FINDING_STEP, evidence_step: RANDOMISED_EXPERIMENT_STEP, evidence_id: `exp-${id}`, day: "d", setting: "s" },
  { ts: iso(hoursAgo), step: "worker.activity", detail: "outside the evidence steps" },
];
const sinceTs = () => fixedClock(Date.now() - 60 * 24 * 3_600_000).iso();

/** The read as the source made it before this change: openLedgerUnion over the same steps and window. */
async function streamedRows(dir: string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for await (const row of openLedgerUnion(dir, { step: [...RANDOMISED_EVIDENCE_STEPS], sinceTs: sinceTs() })) out.push(row);
  return out;
}
const digestedRows = (dir: string, fs: LedgerGrepFsDeps) => readRandomisedEvidenceRows(dir, sinceTs(), configGardenRotationDigests(dir, RANDOMISED_EVIDENCE_STEPS, fs));
const byText = (list: Array<Record<string, unknown>>) => list.map((row) => JSON.stringify(row)).sort();

function fixture() {
  return writeLedger(rows(1, "live"), { rotations: [
    { at: iso(24 * 70), gz: true, rows: rows(24 * 70 + 1, "old") },
    { at: iso(30), gz: true, rows: rows(31, "a") },
    { at: iso(20), gz: true, rows: rows(21, "b") },
  ] });
}

test("W1-T15625 criterion 1: a second randomised-evidence read decompresses no archive and returns the streamed read's rows", async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const streamed = await streamedRows(dir);
  assert.ok(streamed.some((row) => row.experiment_id === "exp-a"), "positive control: an archived row is read");
  assert.ok(!streamed.some((row) => row.step === "worker.activity"), "positive control: the step filter holds");
  assert.ok(!streamed.some((row) => row.experiment_id === "exp-old"), "positive control: the 60-day window holds");

  const first = countingFs();
  assert.deepEqual(byText(digestedRows(dir, first.fs)), byText(streamed), "digested rows are the streamed read's rows");
  assert.ok(first.counts.gunzips >= 2, `a first read decompresses each archive in the window (${first.counts.gunzips})`);
  const second = countingFs();
  assert.deepEqual(byText(digestedRows(dir, second.fs)), byText(streamed));
  assert.equal(second.counts.gunzips, 0, "no archive is decompressed again");
  assert.equal(second.counts.archiveReads, 0, "no archive is even read again");

  writeLedger([], { dir, rotations: [{ at: iso(10), gz: true, rows: rows(11, "c") }] });
  const third = countingFs();
  assert.deepEqual(byText(digestedRows(dir, third.fs)), byText(await streamedRows(dir)));
  assert.equal(third.counts.gunzips, 1, "only the new rotation is decompressed");
});

test("W1-T15625 criterion 2: the source's default read, on the measurement worker, writes its own digest store and answers as the full read does", { timeout: 60_000 }, async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const source = (readRows?: (stateDir: string, since: string) => Promise<Array<Record<string, unknown>>>) => randomisedRecommendationSource({
    stateDir: dir, mountsFile: mountsPath(REPO_ROOT), codexModel: undefined, log: (step, extra) => void logged.push({ step, extra }),
    ...(readRows === undefined ? {} : { readRows }) })();
  let fullReads = 0;
  const undigested = await source(async (stateDir, since) => (fullReads += 1, readRandomisedEvidenceRows(stateDir, since, null)));
  assert.equal(fullReads, 1, "an injected read replaces the default");
  const holderDir = join(dir, "cache", "rotation-digests", encodeURIComponent(configGardenDigestHolder(RANDOMISED_EVIDENCE_STEPS)).replaceAll(".", "%2E"));
  assert.equal(existsSync(holderDir), false, "a null hook parses every archive and writes no digest");

  assert.deepEqual(await source(), undigested, "the production default answers as the full read does");
  assert.equal(logged.filter((row) => row.step.endsWith("_unread")).length, 0, JSON.stringify(logged));
  assert.ok(readdirSync(holderDir).length >= 2, "the default read wrote one digest per archive in the window");
  const next = countingFs();
  assert.deepEqual(byText(digestedRows(dir, next.fs)), byText(await streamedRows(dir)));
  assert.equal(next.counts.gunzips, 0, "the next pass decompresses nothing");
  assert.notEqual(configGardenDigestHolder(RANDOMISED_EVIDENCE_STEPS), configGardenDigestHolder(["verdict"]), "its store is its own");
  // The worker body itself, in this thread: the "randomised" measurement replies with the digested rows.
  const replies: unknown[] = [];
  await serveConfigMeasurement({ kind: "randomised", stateDir: dir, sinceTs: sinceTs() }, { postMessage: (reply) => void replies.push(reply) });
  assert.deepEqual(replies.map((reply) => (reply as { ok: boolean }).ok), [true]);
  assert.deepEqual(byText((replies[0] as { value: Array<Record<string, unknown>> }).value), byText(await streamedRows(dir)));
});

test("W1-T15625 criterion 3: an unreadable archive still refuses the read, digested or not", { timeout: 60_000 }, async (t) => {
  const { dir } = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeLedger([], { dir, rotations: [{ at: iso(5), gz: false, rows: [] }] });
  const broken = join(dir, `ledger.${iso(4).replace(/[:.]/g, "-")}.ndjson.gz`);
  (await import("node:fs")).writeFileSync(broken, "not a gzip archive");
  const undigested = async (stateDir: string, since: string) => readRandomisedEvidenceRows(stateDir, since, null);
  for (const readRows of [undefined, undigested]) {
    const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
    const out = await randomisedRecommendationSource({ stateDir: dir, mountsFile: mountsPath(REPO_ROOT), codexModel: undefined,
      log: (step, extra) => void logged.push({ step, extra }), ...(readRows === undefined ? {} : { readRows }) })();
    assert.deepEqual(out, []);
    assert.equal(logged[0]?.step, "config.randomised_recommendations_unread");
    assert.match(String(logged[0]?.extra?.error), /incomplete ledger union: .*\.ndjson\.gz/);
  }
});
