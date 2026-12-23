// A green head took the next free worker only once a pass had written an `awaiting-review` row for it, and a pass writes
// that row when its walk of the pull request ends. OBSERVED 2026-12-21 on the fleet host (host desk, RECON EZ): #23086
// was green at 21:08:59Z, its first such row came at 21:28:57Z, and a fix round started ahead of it at 21:18:53Z.
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_POLL_INTERVAL_MS } from "#src/lib/poll-interval.js";
import { fixChildPrecedenceHold, PRECEDENCE_WIDTH_REASON, recordChildAdmissionReading, waitingGreenHeadsFromLedger } from "#src/lib/review-precedence.js";
import { checksGreenSinceFromRollup, type RollupCheckEntry } from "#src/lib/sweep.js";

const at = (time: string): string => `2026-12-21T${time}.000Z`;
const ms = (time: string): number => Date.parse(at(time));
const REQUIRED = ["ci-gate", "security-merge-policy", "remudero-review"];

const gate = (over: Partial<RollupCheckEntry> = {}): RollupCheckEntry =>
  ({ name: "ci-gate", status: "COMPLETED", conclusion: "SUCCESS", startedAt: at("21:08:32"), completedAt: at("21:08:59"), ...over });
const policy = (over: Partial<RollupCheckEntry> = {}): RollupCheckEntry =>
  ({ context: "security-merge-policy", state: "SUCCESS", startedAt: at("20:37:53"), ...over });

const disposed = (blocker: string, since: string, headSha: string) =>
  ({ step: "sweep.disposed", ts: at("21:13:44"), pr_number: 23086, blocker, blocker_since: at(since), head_sha: headSha });
const view = (headSha: string, checksGreenSince?: string, checksState = "green") =>
  ({ prNumber: 23086, headSha, checksState, ...(checksGreenSince ? { checksGreenSince } : {}) });

test("W1-T17734 criterion 1: a head is green since its last required check passed, and only when every required check passed", () => {
  assert.equal(checksGreenSinceFromRollup([gate(), policy()], REQUIRED), at("21:08:59"));
  assert.equal(checksGreenSinceFromRollup([gate(), policy({ startedAt: at("21:10:00") })], REQUIRED), at("21:10:00"));
  const notGreen: [string, RollupCheckEntry[]][] = [
    ["a missing check", [gate()]],
    ["a pending check", [gate({ status: "IN_PROGRESS", conclusion: "", completedAt: undefined }), policy()]],
    ["a pending status", [gate(), policy({ state: "PENDING" })]],
    ["a failed check", [gate({ conclusion: "FAILURE" }), policy()]],
    ["a re-run in progress", [gate(), policy(), gate({ status: "IN_PROGRESS", conclusion: "", completedAt: undefined, startedAt: at("21:12:00") })]],
    ["a check with no finish time", [gate({ completedAt: undefined }), policy()]],
    ["no checks", []],
  ];
  for (const [label, rollup] of notGreen) assert.equal(checksGreenSinceFromRollup(rollup, REQUIRED), undefined, label);
  assert.equal(checksGreenSinceFromRollup([gate(), policy()], undefined), undefined, "an unread required list proves nothing");
});

test("W1-T17734 criterion 2: a green head waits from its checks' finish until a row names its wait, and a push starts again", () => {
  const stale = [disposed("awaiting-ci", "20:34:54", "33ee9bf")];
  assert.deepEqual(waitingGreenHeadsFromLedger(stale, [view("33ee9bf", at("21:08:59"))]),
    [{ prNumber: 23086, sinceMs: ms("21:08:59") }], "THE CLAIM: the older awaiting-ci row does not hide the wait");
  assert.deepEqual(waitingGreenHeadsFromLedger([], [view("33ee9bf", at("21:08:59"))]), [{ prNumber: 23086, sinceMs: ms("21:08:59") }]);
  const named = [disposed("awaiting-review", "21:09:30", "33ee9bf")];
  assert.deepEqual(waitingGreenHeadsFromLedger(named, [view("33ee9bf", at("21:08:59"))]), [{ prNumber: 23086, sinceMs: ms("21:09:30") }],
    "a recorded wait at this head keeps its own start");
  assert.deepEqual(waitingGreenHeadsFromLedger(named, [view("pushed", at("21:40:00"))]), [{ prNumber: 23086, sinceMs: ms("21:40:00") }],
    "a new head waits from its own checks");
  for (const state of ["pending", "red", "none"]) {
    assert.deepEqual(waitingGreenHeadsFromLedger(named, [view("33ee9bf", at("21:08:59"), state)]), [], state);
  }
  assert.deepEqual(waitingGreenHeadsFromLedger(stale, [view("33ee9bf")]), [], "a head with no readable start is left out");
});

test("W1-T17734 criterion 3: a fix round waits behind a green head that no row names yet", () => {
  const now = ms("21:18:53");
  const lines = [disposed("awaiting-ci", "20:34:54", "33ee9bf")];
  const width = { reason: PRECEDENCE_WIDTH_REASON };
  const hold = (head: ReturnType<typeof view>): string | undefined => {
    recordChildAdmissionReading(now - 60_000, lines, [head], [], width);
    return fixChildPrecedenceHold(23092, now, DEFAULT_POLL_INTERVAL_MS);
  };
  assert.match(hold(view("33ee9bf", at("21:08:59"))) ?? "", /1 green head\(s\) wait for review .*#23086/);
  assert.equal(hold(view("33ee9bf", at("21:18:30"))), undefined, "a head green for less than one cadence holds nothing");
  assert.equal(hold(view("33ee9bf", undefined, "pending")), undefined, "a pending head holds nothing");
});
