// Runs once per writer: each daemon-loop writer saves the record, and none runs the synchronous landing (W1-T9736).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { stageCoverageImprovementTask } from "#src/lib/coverage-improvement.js";
import { daemonEvidenceCoverageInput } from "#src/lib/evidence-coverage-gardener.js";
import {
  feedbackEntryPath, feedbackEntryRepoPath, readFeedbackEntry, setFeedbackStatusAsync, stageFeedbackCapture, stageFeedbackStatus,
} from "#src/lib/feedback.js";
import { queuedFeedbackLandings, readQueuedFeedbackRecords, type LandFeedbackOpts } from "#src/lib/feedback-landing.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function fixture(t: TestContext) {
  const root = gitRepo({ scope: t, kind: "w9736-checkout" }).dir;
  const stateRoot = ownedFixtureDir(t, "w9736-state").dir;
  const { id } = stageFeedbackCapture(root, undefined, { id: "fb-w9736", raw: "a note", origin: "cli" }).entry;
  return { root, stateRoot, id, bytes: () => readFileSync(feedbackEntryPath(root, id), "utf8") };
}

test("W1-T9736: a staged status write is queued, or stays in the checkout when there is no queue", (t) => {
  const f = fixture(t);
  const before = f.bytes();
  assert.equal(stageFeedbackStatus(f.root, f.id, "rejected", { land: { stateRoot: f.stateRoot } }).status, "rejected");
  assert.equal(readQueuedFeedbackRecords(f.stateRoot).get(feedbackEntryRepoPath(f.id))?.status, "rejected");
  assert.equal(f.bytes(), before, "a queued write leaves the checkout alone");

  stageFeedbackStatus(f.root, f.id, "accepted");
  assert.equal(readFeedbackEntry(f.root, f.id).status, "accepted");
});

test("W1-T9736: an awaited status write lands through the given git, and a failed landing still answers", async (t) => {
  const f = fixture(t);
  const before = f.bytes();
  const calls: string[][] = [];
  const land: LandFeedbackOpts = { git: (args) => { calls.push(args); throw new Error("offline in this fixture"); }, gh: () => "[]" };
  assert.equal((await setFeedbackStatusAsync(f.root, f.id, "rejected", { land })).status, "rejected");
  assert.ok(calls.length > 0, "the landing was tried");
  assert.equal(f.bytes(), before, "a landing never rewrites the tracked entry");

  await setFeedbackStatusAsync(f.root, f.id, "accepted");
  assert.equal(readFeedbackEntry(f.root, f.id).status, "accepted");
});

test("W1-T9736: the daemon's evidence filer queues an update, and names the missing queue when it has none", (t) => {
  const f = fixture(t);
  const update = { id: f.id, action: "update", lane: "fix", field: "cost", raw: "a newer note" } as const;
  const input = { stateDir: f.stateRoot, root: f.root, log: () => {} };
  assert.throws(() => daemonEvidenceCoverageInput(input).file(update), /no landing queue to hold plan\/feedback\/fb-w9736\.yaml/);
  daemonEvidenceCoverageInput({ ...input, landingStateRoot: f.stateRoot }).file(update);
  assert.equal(readQueuedFeedbackRecords(f.stateRoot).get(feedbackEntryRepoPath(f.id))?.raw, "a newer note");
});

test("W1-T9736: the daemon's coverage filing without a queue waits in the checkout for the landing sweep", (t) => {
  const f = fixture(t);
  const lcovText = "SF:src/debt.ts\nBRF:100\nBRH:85\nend_of_record\n";
  const input = { root: f.root, stateDir: f.stateRoot, ledgerPath: join(f.stateRoot, "ledger.ndjson"), runId: "r", lcovText,
    ledgerUnion: () => ({ ok: true, matches: [], filesRead: 1, unread: [] }) as never,
    land: { git: () => { throw new Error("the daemon's filing must not land inline"); } } };
  const filed = stageCoverageImprovementTask(input);
  assert.ok(filed.action === "filed" && existsSync(feedbackEntryPath(f.root, filed.feedbackId)));
  assert.deepEqual(queuedFeedbackLandings(f.stateRoot), []);
});
