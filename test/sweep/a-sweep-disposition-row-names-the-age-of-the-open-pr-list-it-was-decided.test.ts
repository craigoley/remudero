import assert from "node:assert/strict";
import { test } from "node:test";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 9, 10, 15, 0);
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const HEAD = "2b739554aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function pr(): OpenPrView {
  return {
    prNumber: 10001, prUrl: "https://github.com/o/r/pull/10001", taskId: "W1-T10001",
    reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: minutesAgo(5), createdAt: minutesAgo(30), headSha: HEAD, autoMergeArmed: false,
  };
}

async function disposedRow(over: Partial<SweepDeps>): Promise<Record<string, unknown>> {
  const p = pr();
  const { path } = writeLedger([{ ts: minutesAgo(10), run_id: "REVIEW-10001", task_id: p.taskId, step: "review.posted",
    pr_url: p.prUrl, head_sha: HEAD, capped: false, plan_only: false }]);
  const deps: SweepDeps = {
    arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {}, postReview: () => {},
    readLiveStateAtAct: () => ({ ok: true, state: "OPEN", headSha: HEAD }),
    readLedgerUnion: () => ({ complete: false, lines: [] }),
    ledgerPath: path, runId: "DAEMON-T15341", now: () => NOW, ...over,
  };
  await runSweep([p], deps, DEFAULT_SWEEP_POLICY);
  const row = readLedgerLines(path).find((r) => r.step === "sweep.disposed");
  assert.ok(row, "a disposed row was written");
  return row;
}

test("W1-T15341 criterion 1: a disposition row names the age of the list it was decided from", async () => {
  const row = await disposedRow({ listReadStartedAtMs: NOW - 120_000, snapshotPublishedAtMs: NOW - 90_000 });
  assert.equal(row.list_age_ms, 120_000);
  assert.equal(row.snapshot_age_ms, 90_000);
  assert.notEqual(row.list_age_ms, row.snapshot_age_ms);
});

test("W1-T15341 criterion 2: a disposition row with no list read start writes a null list_age_ms", async () => {
  const row = await disposedRow({ snapshotPublishedAtMs: NOW - 90_000 });
  assert.equal(row.list_age_ms, null);
  assert.equal(row.snapshot_age_ms, 90_000);
});

test("W1-T15341 criterion 3: list_age_ms exceeds snapshot_age_ms by the list-read-to-publish gap", async () => {
  const listStart = NOW - 150_000;
  const published = NOW - 100_000;
  const row = await disposedRow({ listReadStartedAtMs: listStart, snapshotPublishedAtMs: published });
  assert.equal(Number(row.list_age_ms) - Number(row.snapshot_age_ms), published - listStart);
});
