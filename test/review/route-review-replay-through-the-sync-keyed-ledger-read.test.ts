import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { ledgerKeyManifestDirectory } from "#src/lib/ledger-key-manifest.js";
import { classifyReviewOutcome, reviewReplayLedgerFields, type ReviewReplayInput } from "#src/lib/review-outcome-class.js";
import { refreshReviewReplaySample, REVIEW_REPLAY_SAMPLE_PATH, reviewReplayGardenSpec } from "#src/lib/review-replay-sample.js";
import { emptyReviewerHealthState, reviewerHealthStatePath, saveReviewerHealthState } from "#src/lib/reviewer-health.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PREFIX = /^review replay refuses an incomplete ledger union/;
const TORN = '{"unrelated" "torn"}\n';
const replayAt = "2026-10-17T00:00:00.000Z";
const otherAt = "2026-10-18T00:00:00.000Z";

const input: ReviewReplayInput = { stage: "semantic", plan_only: false, required_semantic: true, criteria_count: 1,
  risk_present: true, budget_present: true, untasked: false, head_task_resolved: true, own_task_record_missing: false,
  reviewer_outcome: "success", verdict_lines: ["REVIEW_VERDICT 1: PASS"] };
const replayRow = { ts: replayAt, step: "review.replay_input", ...reviewReplayLedgerFields(input, classifyReviewOutcome(input),
  { pr_url: "https://github.com/acme/remudero/pull/1", head_sha: "e".repeat(40), reviewer_code_sha: "f".repeat(40) }) };
const unrequested = { ts: otherAt, step: "worker.attempt" };

/** One rotation holding a replayed step and one holding none, so a step-keyed read has an archive to leave shut. */
function corpus(t: TestContext) {
  const root = ownedFixtureDir(t, "review-replay-keyed").dir;
  const stateDir = join(root, "state");
  const { path } = writeLedger([unrequested], { dir: stateDir, rotations: [
    { at: replayAt, gz: true, rows: [replayRow] },
    { at: otherAt, gz: true, rows: [unrequested] },
  ] });
  saveReviewerHealthState(reviewerHealthStatePath(stateDir), {
    ...emptyReviewerHealthState(), cursor: { liveOffset: 0 }, seededAt: replayAt,
  });
  const [replayArchive, otherArchive] = readdirSync(stateDir).filter(name => name.endsWith(".ndjson.gz")).sort()
    .map(name => join(stateDir, name)) as [string, string];
  const sample = join(root, REVIEW_REPLAY_SAMPLE_PATH);
  const refresh = () => refreshReviewReplaySample({ stateDir, root, generatorRevision: "rev-a" });
  const inventory = () => reviewReplayGardenSpec({ stateDir, repoRoot: root, log: () => {},
    openWorkspace: () => { throw new Error("an inventory opens no workspace"); } }, () => "rev-a").inventory();
  const manifest = (archive: string) => join(ledgerKeyManifestDirectory(stateDir), `${basename(archive)}.json`);
  const digest = (archive: string) => join(stateDir, "cache", "rotation-digests", "review-replay", `${basename(archive)}.json`);
  return { stateDir, live: path, replayArchive, otherArchive, sample, refresh, inventory, manifest, digest };
}

test("review replay refuses an archive-less corpus with no sample rows", (t) => {
  const f = corpus(t);
  assert.equal(f.refresh().rows.length, 1);
  assert.ok(existsSync(f.manifest(f.replayArchive)), "the keyed read indexed the rotation it was about to open");
  rmSync(f.sample);
  writeFileSync(f.live, JSON.stringify(replayRow) + "\n");
  rmSync(f.replayArchive);
  rmSync(f.otherArchive);

  assert.throws(f.refresh, { message: PREFIX });
  assert.throws(f.inventory, { message: PREFIX });
  assert.equal(existsSync(f.sample), false, "a refused replay writes no sample");
  assert.equal(existsSync(f.manifest(f.replayArchive)), false, "the refusing keyed read dropped the gone rotation's index");
});

test("review replay refuses a torn row outside its requested steps", (t) => {
  const f = corpus(t);
  writeFileSync(f.otherArchive, gzipSync(JSON.stringify(unrequested) + "\n" + TORN));

  assert.throws(f.refresh, { message: PREFIX });
  assert.equal(existsSync(f.sample), false);
  assert.ok(existsSync(f.digest(f.replayArchive)), "the rotation holding a replayed step was opened");
  assert.equal(existsSync(f.digest(f.otherArchive)), false, "the torn rotation holds no replayed step and stayed shut");
  assert.equal((JSON.parse(readFileSync(f.manifest(f.otherArchive), "utf8")) as { manifest: { torn: number } }).manifest.torn, 1);
});

test("every review replay refusal keeps the prefix review replay refuses an incomplete ledger union", async (t) => {
  type Corpus = ReturnType<typeof corpus>;
  const damage: Record<string, (f: Corpus) => void> = {
    "torn live row": f => appendFileSync(f.live, TORN),
    "torn row in an opened rotation": f => writeFileSync(f.replayArchive, gzipSync(JSON.stringify(replayRow) + "\n" + TORN)),
    "torn row in a skipped rotation": f => writeFileSync(f.otherArchive, gzipSync(TORN)),
    "corrupt rotation": f => writeFileSync(f.otherArchive, "truncated gzip archive"),
    "unreadable rotation": f => { rmSync(f.otherArchive); symlinkSync(join(f.stateDir, "gone"), f.otherArchive); },
    "unreadable live file": f => { rmSync(f.live); mkdirSync(f.live); },
  };
  for (const [name, harm] of Object.entries(damage)) {
    await t.test(name, sub => {
      const f = corpus(sub);
      harm(f);
      assert.throws(f.refresh, { message: PREFIX });
      assert.throws(f.inventory, { message: PREFIX });
      assert.equal(existsSync(f.sample), false);
      assert.ok(existsSync(f.manifest(f.replayArchive)), "the refusal came from the keyed read");
    });
  }
});
