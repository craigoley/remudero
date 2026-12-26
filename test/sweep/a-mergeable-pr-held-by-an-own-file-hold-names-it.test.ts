// #23069 (2026-12-21): a green, reviewed hand PR sat 30+ minutes while every sweep row said "review success, required
// checks green — arming auto-merge". Each direct merge was refused as own_files_held: the older open #23053 held
// src/cli/commands/fix.ts. The row an operator reads now names the hold.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as blockers from "#src/lib/pr-blocker.js";
import { readLiveLedgerRows, runSweep, type ArmOutcomeName, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 11, 21, 17, 20);
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const HEAD = "06728cc26aa1b2c3d4e5f60718293a4b5c6d7e8f";
const URL = "https://github.com/craigoley/remudero/pull/23069";
const HOLDER = "https://github.com/craigoley/remudero/pull/23053";

/** The shape of the real 17:03:08Z row: the sweep's arm attempt at this head, refused by the own-file hold. */
function refused(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { ts: ago(10), run_id: "DAEMON-1797870707848", task_id: "W1-T17660", step: "automerge.arm_skipped", lane: "sweep",
    outcome: "direct-merge-preflight-refused", head_sha: HEAD, pr_number: 23069, pr_url: URL, remedy: "retry-later",
    own_files_held_by: HOLDER, own_files_held_files: ["src/cli/commands/fix.ts"], ...over };
}
function pr(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 23069, prUrl: URL, headSha: HEAD, taskId: "W1-T17660",
    checksState: "green", reviewState: "success", autoMergeArmed: false,
    priorStrikes: 0, unmetCriteria: [], lastActivityAt: ago(5), ...over,
  };
}
/** One sweep pass. `during` is what the arm itself writes: the real arm ledgers its attempt (logArmAttribution)
 *  while the pass runs, after the pass took its ledger snapshot. */
async function disposedRow(rows: Record<string, unknown>[], during: Record<string, unknown>[] = [],
  outcome: ArmOutcomeName = "direct-merge-preflight-refused", tailFails = false) {
  // The head's posted success verdict: without one the sweep refuses to arm at all.
  const posted = { ts: ago(20), run_id: "DAEMON-1797870707848", task_id: "W1-T17660", step: "review.posted", pr_url: URL,
    head_sha: HEAD, state: "success", capped: false, plan_only: false };
  const ledger = writeLedger([posted, ...rows]);
  let armed = false;
  const deps: SweepDeps = { ledgerPath: ledger.path, runId: "w1-t17665", now: () => NOW,
    arm: () => { for (const row of during) appendLedger(ledger.path, row as LedgerLine); armed = true; return outcome; },
    close: () => {}, dispatchFix: () => {}, postReview: () => {}, escalate: () => {},
    ...(tailFails ? { readLedger: (path: string) => {
      if (armed) throw new Error("ledger tail unreadable");
      return [...readLiveLedgerRows(path)];
    } } : {}) };
  await runSweep([pr()], deps);
  return readLedgerLines(ledger.path).filter(row => row.step === "sweep.disposed").at(-1);
}
const ARMING = "review success, required checks green — arming auto-merge";

test("W1-T17665 a mergeable PR whose merge an own-file hold refused names the holding PR and files on its sweep row", async () => {
  const row = await disposedRow([refused()]);
  assert.equal(row?.disposition, "mergeable");
  assert.match(String(row?.reason), /merge waits: https:\/\/github\.com\/craigoley\/remudero\/pull\/23053 holds src\/cli\/commands\/fix\.ts/);
  // The pass's FIRST refusal: the arm writes it after the pass read its ledger, and the row still names it.
  const first = await disposedRow([], [refused({ ts: new Date(NOW).toISOString() })]);
  assert.equal(first?.disposition, "mergeable");
  assert.match(String(first?.reason), /merge waits: https:\/\/github\.com\/craigoley\/remudero\/pull\/23053 holds src\/cli\/commands\/fix\.ts/);
  assert.doesNotMatch(String(first?.reason), /arming auto-merge/);
});

test("W1-T17665 a refusal at an older head or for any other reason keeps the mergeable row's reason unchanged", async () => {
  assert.equal(blockers.ownFilesHoldAtHead([refused({ own_files_held_by: undefined })], 23069, HEAD), undefined);
  assert.equal(blockers.ownFilesHoldAtHead([refused({ outcome: "armed", step: "automerge.armed" })], 23069, HEAD), undefined);
  assert.equal(blockers.ownFilesHoldAtHead([refused(), refused({ ts: ago(2), step: "automerge.armed", outcome: "armed" })], 23069, HEAD), undefined,
    "a newer attempt at the head supersedes the refusal");
  const stale = await disposedRow([refused({ head_sha: "0000000000000000000000000000000000000000" })]);
  assert.equal(stale?.reason, ARMING);
  const other = await disposedRow([refused({ own_files_held_by: undefined, own_files_held_files: undefined })]);
  assert.equal(other?.reason, ARMING);
  // The holder settled and this pass merged the PR: the newer attempt it wrote supersedes the older refusal.
  const merged = await disposedRow([refused()],
    [refused({ ts: new Date(NOW).toISOString(), step: "automerge.armed", outcome: "direct-merged",
      own_files_held_by: undefined, own_files_held_files: undefined })], "direct-merged");
  const mergedWithoutHistory = await disposedRow([], [], "direct-merged");
  assert.equal(merged?.reason, mergedWithoutHistory?.reason);
  assert.doesNotMatch(String(merged?.reason), /merge waits/);
  // An unreadable live tail falls back to the pass's own snapshot, the reading origin/main had.
  const unreadable = await disposedRow([refused({ own_files_held_by: undefined, own_files_held_files: undefined })],
    [refused({ ts: new Date(NOW).toISOString() })], "direct-merge-preflight-refused", true);
  assert.equal(unreadable?.reason, ARMING);
});
