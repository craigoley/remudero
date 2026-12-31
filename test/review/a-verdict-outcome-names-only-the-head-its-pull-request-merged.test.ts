import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { mineVerdictRows, recordedVerdictOutcomes, verdictOutcomeRows } from "#src/lib/verdict-calibration.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const TASK = "W1-T20351";
const OLDER = "a".repeat(40);
const NEWER = "b".repeat(40);
const AFTER_MERGE = "c".repeat(40);
const MERGE = "d".repeat(40);
const MERGED_AT = "2026-11-01T12:00:00Z";
const NOW = new Date("2026-12-01T00:00:00Z");

function reviewAndArm(head: string, armedTs: string, prUrl?: string) {
  return [
    { step: "review.posted", task_id: TASK, head_sha: head, pr_url: prUrl, state: "success" },
    { step: "automerge.armed", task_id: TASK, head_sha: head, ts: armedTs },
  ];
}

function mined(t: TestContext, lines: ReturnType<typeof reviewAndArm>) {
  const { dir } = writeLedger([], { scope: t, rotations: [{ at: MERGED_AT, rows: lines }] });
  const { ledger, rows } = mineVerdictRows(dir);
  assert.ok(ledger.ok);
  return rows;
}

function squash(suffix: string, sha = MERGE, ts = MERGED_AT) {
  return `\x02${sha}\x00${ts}\x00feat: ship the change${suffix}\x00Remudero-Task: ${TASK}\x01\nsrc/change.ts\n`;
}

const MERGED_PR = "https://github.com/craigoley/remudero/pull/25840";
const CLOSED_PR = "https://github.com/craigoley/remudero/pull/25839";
const NUMBERED_MERGE = squash(" (#25840)");

test("a verdict on a closed pull request takes no outcome from its merged sibling", (t) => {
  const rows = mined(t, [
    ...reviewAndArm(OLDER, "2026-11-01T11:55:00Z", MERGED_PR),
    ...reviewAndArm(NEWER, "2026-11-01T11:59:00Z", CLOSED_PR),
  ]);
  const outcomes = verdictOutcomeRows(rows, NUMBERED_MERGE, { now: NOW, recorded: new Set() });
  assert.deepEqual(outcomes.map((row) => [row.head_sha, row.merge_sha]), [[OLDER, MERGE]]);
});

test("only the newest armed head of a merged pull request gets the outcome", (t) => {
  const rows = mined(t, [
    ...reviewAndArm(NEWER, "2026-11-01T11:59:00Z", MERGED_PR),
    ...reviewAndArm(OLDER, "2026-11-01T11:55:00Z", MERGED_PR),
    ...reviewAndArm(AFTER_MERGE, "2026-11-01T12:01:00Z", MERGED_PR),
  ]);
  const outcomes = verdictOutcomeRows(rows, NUMBERED_MERGE, { now: NOW, recorded: new Set() });
  assert.deepEqual(outcomes.map((row) => [row.head_sha, row.outcome]), [[NEWER, "clean"]]);

  const recorded = recordedVerdictOutcomes(outcomes.map((row) => JSON.stringify(row)));
  assert.deepEqual(verdictOutcomeRows(rows, NUMBERED_MERGE, { now: NOW, recorded }), []);

  const earlierMerge = squash(" (#25838)", "e".repeat(40), "2026-11-01T11:59:05Z");
  assert.deepEqual(verdictOutcomeRows(rows, NUMBERED_MERGE + earlierMerge, { now: NOW, recorded: new Set() }), outcomes);
});

test("a verdict without a readable pull request number is still matched by its task", (t) => {
  const rows = mined(t, [
    ...reviewAndArm(OLDER, "2026-11-01T11:55:00Z"),
    ...reviewAndArm(NEWER, "2026-11-01T11:59:00Z", "unreadable"),
    ...reviewAndArm(AFTER_MERGE, "2026-11-01T11:58:00Z", MERGED_PR),
  ]);
  const opts = { now: NOW, recorded: new Set<string>() };
  const numbered = verdictOutcomeRows(rows, NUMBERED_MERGE, opts);
  assert.deepEqual(numbered.map((row) => [row.head_sha, row.merge_sha]), [
    [OLDER, MERGE], [NEWER, MERGE], [AFTER_MERGE, MERGE],
  ]);

  const unnumbered = verdictOutcomeRows(rows, squash(""), opts);
  assert.deepEqual(unnumbered, numbered);
  assert.deepEqual(rows.map((row) => row.prNumber), [undefined, undefined, 25840]);
});
