import assert from "node:assert/strict";
import { test } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD } from "#src/lib/deploy-judge.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { daemonFreshnessFromService, type AdvanceCommit } from "#src/lib/self-sync.js";

const MINUTE = 60_000;
const START = Date.parse("2026-10-07T00:00:00Z");
const codeChange = (sha: string): AdvanceCommit => ({ sha, files: ["src/lib/daemon.ts"] });
const initialChanges = Array.from({ length: DEPLOY_RESTART_SCORE_THRESHOLD.value }, (_, index) => codeChange(`code-${index}`));
const initialHead = initialChanges.at(-1)!.sha;
const planAdvance = { sha: "plan-1", files: ["plan/policy.yaml"] };
const secondPlanAdvance = { sha: "plan-2", files: ["plan/policy.yaml"] };

type Advance = { minute: number; sha: string; changes?: AdvanceCommit[] };

async function runFreshness(advances: Advance[], dirtyUntil = 0) {
  const plan = loadPlanFromYaml("- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n", "freshness fixture");
  const timeline = [{ minute: 0, sha: initialHead, changes: initialChanges }, ...advances];
  let minute = 0;
  const rows: Array<{ minute: number; extra: Record<string, unknown> }> = [];
  const summary = await runDaemon(plan, {
    refreshMerged: () => () => true,
    runOne: async (taskId) => ({ taskId, runId: "unused", merged: true, costUsd: 0, verdict: "merged" }),
    now: () => new Date(START + minute * MINUTE),
    sleep: async () => { assert.ok(++minute <= 25, "freshness fixture reached its time limit"); },
    sweep: async () => ({}),
    checkFreshness: () => {
      const { sha, changes } = timeline.findLast((advance) => advance.minute <= minute)!;
      return daemonFreshnessFromService({
        status: "assessed",
        dirty: minute < dirtyUntil,
        behind: { oldSha: "boot", newSha: sha, changedPaths: ["src/lib/daemon.ts"], changes },
      });
    },
    readLedgerLines: () => [],
    log: (step, extra = {}) => {
      if (step === "daemon.freshness_coalesced") rows.push({ minute, extra });
    },
  }, { freshnessMinLifetimeMs: 0, sweepWallClockBoundMs: 24 * 60 * MINUTE });
  assert.equal(summary.stopReason, "stale");
  return rows;
}

test("W1-T10059: a plan-only advance inside the quiet window does not move its end", async () => {
  for (const dirtyUntil of [0, 9]) {
    const rows = await runFreshness([
      { minute: 8, sha: planAdvance.sha, changes: [...initialChanges, planAdvance] },
      { minute: 9, sha: secondPlanAdvance.sha, changes: [...initialChanges, planAdvance, secondPlanAdvance] },
    ], dirtyUntil);
    const release = rows.at(-1)!;
    assert.equal(release.minute, 10);
    assert.equal(release.extra.reason, "window_quiet");
    assert.equal(release.extra.window_ends_at_ms, START + 10 * MINUTE);
    assert.equal(release.extra.new_sha, secondPlanAdvance.sha);
    assert.equal(release.extra.advances_coalesced, 1);
    assert.equal(release.extra.immaterial_advances, 2);
  }
});

test("W1-T10059: a new head with only previously seen commits does not re-arm the quiet window", async () => {
  const rows = await runFreshness([
    { minute: 4, sha: planAdvance.sha, changes: [...initialChanges, planAdvance] },
    { minute: 8, sha: "same-range-new-head", changes: [...initialChanges, planAdvance] },
  ]);
  const release = rows.at(-1)!;
  assert.equal(release.minute, 10);
  assert.equal(release.extra.reason, "window_quiet");
  assert.equal(release.extra.window_ends_at_ms, START + 10 * MINUTE);
  assert.equal(release.extra.advances_coalesced, 1);
  assert.equal(release.extra.immaterial_advances, 2);
});

test("W1-T10059: a material advance inside the quiet window still re-arms it", async () => {
  const material = codeChange("material");
  const rows = await runFreshness([
    { minute: 4, sha: planAdvance.sha, changes: [...initialChanges, planAdvance] },
    { minute: 8, sha: material.sha, changes: [...initialChanges, planAdvance, material] },
  ]);
  assert.equal(rows.find((row) => row.minute === 4)?.extra.immaterial_advances, 1);
  const release = rows.at(-1)!;
  assert.equal(release.minute, 18);
  assert.equal(release.extra.reason, "window_quiet");
  assert.equal(release.extra.window_ends_at_ms, START + 18 * MINUTE);
  assert.equal(release.extra.advances_coalesced, 2);
  assert.equal(release.extra.immaterial_advances, 0);
});

test("W1-T10059: an unreadable advance re-arms the window", async () => {
  const rows = await runFreshness([
    { minute: 4, sha: planAdvance.sha, changes: [...initialChanges, planAdvance] },
    { minute: 8, sha: "unreadable" },
  ]);
  const release = rows.at(-1)!;
  assert.equal(release.minute, 8);
  assert.equal(release.extra.reason, "unreadable_advance");
  assert.equal(release.extra.window_ends_at_ms, START + 18 * MINUTE);
  assert.equal(release.extra.advances_coalesced, 2);
  assert.equal(release.extra.immaterial_advances, 0);
});
