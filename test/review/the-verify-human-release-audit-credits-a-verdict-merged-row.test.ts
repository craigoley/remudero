import assert from "node:assert/strict";
import { test } from "node:test";
import { auditMachineReleases } from "#src/lib/verify-human-release.js";

// W1-T16790 — the fleet records a merge as step "verdict.merged" (sweep.credit_backfill), never as a
// "verdict" row of verdict merged (2026-12-09..12: verdict rows carried handed_off, failed and no_pr only),
// so the release audit read merged 0 and both failure rates pinned at 1. Rows below are shaped as the live
// ledger writes them: appendLedger's ts/host/actor_pid, approveParkedTask's machine release, sweep's backfill.

type Row = Record<string, unknown>;
const HOST = { host: "ef83c4c0b5a4", actor_pid: 1718187, run_id: "DAEMON-1796853449612" };

const machineRelease = (taskId: string, ts: string): Row => ({
  ts, ...HOST, task_id: taskId, step: "ratify.approved", released: "verify-human",
  released_by: "verify-human-judge", author_class: "machine", judge_reason: "mechanical rename inside one module",
  risk_verdict: "low", risk_confidence: 0.92, risk_reasons: ["no schema change", "tests cover the path"],
  release_pin: "3f9c1e0d7b2a4c58e6f1a9d3b7c5e2f4a8d6c1b3e5f7a9c2d4e6f8a1b3c5d7e9",
});

const verdictMerged = (taskId: string, ts: string, prNumber: number): Row => ({
  ts, ...HOST, task_id: taskId, step: "verdict.merged", verdict: "merged", pr_number: prNumber,
  pr_url: `https://github.com/craigoley/remudero/pull/${prNumber}`, source: "sweep.credit_backfill", actor: "daemon",
});

const verdictRow = (taskId: string, ts: string, verdict: string): Row => ({ ts, ...HOST, task_id: taskId, step: "verdict", verdict });

// Verbatim from the live ledger, 2026-12-09.
const LIVE_ROW: Row = JSON.parse(
  '{"ts":"2026-12-09T22:55:54.287Z","host":"ef83c4c0b5a4","actor_pid":1718187,"run_id":"DAEMON-1796853449612","task_id":"W1-T14833","step":"verdict.merged","verdict":"merged","pr_number":21952,"pr_url":"https://github.com/craigoley/remudero/pull/21952","source":"sweep.credit_backfill","actor":"daemon"}',
);

test("W1-T16790 criterion 1: a verdict.merged row after a machine release counts the released task as merged", () => {
  const rows = [
    // The union arrives newest first, with the sweep's backfill re-crediting a merge more than once.
    LIVE_ROW,
    { ...LIVE_ROW, ts: "2026-12-10T03:12:40.101Z" },
    verdictRow("W1-T14833", "2026-12-09T22:31:02.004Z", "handed_off"),
    machineRelease("W1-T14833", "2026-12-09T21:14:03.512Z"),
    machineRelease("W1-T14900", "2026-12-09T21:14:05.000Z"),
    verdictMerged("W1-T14900", "2026-12-09T21:00:00.000Z", 21940), // before its release: not the release's outcome
  ];
  const { audit, state } = auditMachineReleases(rows);
  assert.equal(audit.releases, 2);
  assert.equal(audit.merged, 1, "at origin/main 2edab73a6 these rows count 0 merged");
  assert.equal(audit.failed, 0);
  assert.equal(audit.pending, 1, "W1-T14900's only merge row predates its release");
  assert.equal(audit.failureRate, 0);
  assert.deepEqual(state.outcomes["W1-T14833"], { ts: "2026-12-10T03:12:40.101Z", cls: "merged" });

  const failedAfter = auditMachineReleases([...rows, verdictRow("W1-T14833", "2026-12-10T05:00:00.000Z", "blocked_ci")]);
  assert.equal(failedAfter.audit.failed, 1, "the newest decisive outcome still wins, one per task");
  assert.equal(failedAfter.audit.merged, 0);
});

test("W1-T16790 criterion 2: a verdict.merged row for an unreleased task is a base merge", () => {
  const rows = [
    verdictMerged("W1-T15001", "2026-12-11T10:00:00.000Z", 22001),
    verdictMerged("W1-T15001", "2026-12-11T14:00:00.000Z", 22001), // the backfill credits again: still one merge
    verdictMerged("W1-T15002", "2026-12-11T11:00:00.000Z", 22002),
    verdictMerged("W1-T15003", "2026-12-11T12:00:00.000Z", 22003),
    verdictRow("W1-T15004", "2026-12-11T13:00:00.000Z", "no_pr"),
    verdictRow("W1-T15002", "2026-12-11T09:00:00.000Z", "handed_off"),
  ];
  const { audit } = auditMachineReleases(rows);
  assert.equal(audit.baseFailureRate, 0.25, "3 base merges and 1 no_pr; at origin/main this read 1");
  assert.equal(audit.releases, 0);
  assert.equal(audit.failureRate, null);
});

test("W1-T16790 criterion 3: verdict rows count as before, and a merge recorded both ways counts once", () => {
  // invariant:verdict-rows-count-as-before — every verdict of a verdict row, released and base, as at origin/main.
  const verdicts = ["merged", "already_satisfied", "blocked_ci", "blocked_review", "no_pr", "blocked_budget",
    "error_max_budget_usd", "blocked_illformed", "handed_off", "failed", "blocked_transient"];
  const base = verdicts.map((v, i) => verdictRow(`B-${i}`, `2026-12-11T0${i % 10}:00:00.000Z`, v));
  const released = verdicts.flatMap((v, i) => [
    machineRelease(`R-${i}`, "2026-12-10T00:00:00.000Z"),
    verdictRow(`R-${i}`, `2026-12-11T0${i % 10}:30:00.000Z`, v),
  ]);
  const before = auditMachineReleases([...base, verdictRow("B-0", "2026-12-11T20:00:00.000Z", "merged"), ...released]).audit;
  assert.deepEqual(
    { merged: before.merged, failed: before.failed, pending: before.pending, failureRate: before.failureRate, baseFailureRate: before.baseFailureRate },
    { merged: 2, failed: 6, pending: 3, failureRate: 0.75, baseFailureRate: 6 / 9 },
  );

  const both = auditMachineReleases([
    machineRelease("W1-T14833", "2026-12-09T21:14:03.512Z"),
    verdictRow("W1-T14833", "2026-12-09T22:55:50.000Z", "merged"),
    LIVE_ROW,
    verdictRow("W1-T15010", "2026-12-11T10:00:00.000Z", "merged"),
    verdictMerged("W1-T15010", "2026-12-11T10:00:04.000Z", 22010),
    verdictRow("W1-T15011", "2026-12-11T11:00:00.000Z", "no_pr"),
  ]).audit;
  assert.equal(both.merged, 1, "a released task merged both ways is one outcome");
  assert.equal(both.baseFailureRate, 0.5, "a base task merged both ways is one base merge beside one no_pr");
});
