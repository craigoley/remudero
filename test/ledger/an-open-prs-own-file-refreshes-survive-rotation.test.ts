// W1-T17015: #22340 took a 4th own-file refresh past OWN_FILES_REFRESH_BOUND (3) on 2026-12-15. The arm
// preflight counts refreshes from the live ledger, and rotation kept no automerge.direct_merge_updated row
// (not a decision-relevant step), so only the sweep's 20:25Z refresh row was left to count. An open PR's
// own-file refresh rows now survive every rotation, however many newer rows the step has, and are dropped
// only once the PR is merged or closed.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isOpenPrReceiptRow, isOwnFileRefreshRow, OPEN_PR_RECEIPT_STEPS } from "#src/lib/ledger-carry.js";
import { DECISION_RELEVANT_LEDGER_STEPS, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { ownFilesRefreshCounts } from "#src/lib/plan-pr-merge-safety.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const OPEN = "https://github.com/craigoley/remudero/pull/22340";
const MERGED = "https://github.com/craigoley/remudero/pull/22341";
const url = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;

function refresh(prUrl: string, head: string, ts: string, cause = "overlap"): Record<string, unknown> {
  return { ts, run_id: "sweep", task_id: "SWEEP", step: "automerge.direct_merge_updated", pr_url: prUrl,
    reason: "main_changed_own_files", own_files_cause: cause, prior_head_sha: head, remedy: "update-branch" };
}

function rotate(rows: Array<Record<string, unknown>>, ceilingBytes = 90_000): Array<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t17018-rotation-`));
  try {
    const path = join(dir, "ledger.ndjson");
    const noise = Array.from({ length: 400 }, (_, n) => ({ step: "ci.polling", run_id: `noise-${n}`, detail: "x".repeat(120) }));
    writeFileSync(path, [...rows, ...noise].map((r) => JSON.stringify(r)).join("\n") + "\n");
    assert.equal(rotateLedger(path, { ceilingBytes }).rotated, true, "setup: the file crossed the ceiling and rotated");
    return readLedgerLines(path) as Array<Record<string, unknown>>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an open PR's own-file refreshes survive rotation behind more than the step's newest 200 rows", () => {
  const rows: Array<Record<string, unknown>> = [
    refresh(OPEN, "98677feb92", "2026-12-15T16:15:35.000Z"),
    refresh(OPEN, "18d1e41fbf", "2026-12-15T19:25:51.000Z"),
    { ts: "2026-12-15T20:25:11.000Z", step: "sweep.update_branch.updated", pr_url: OPEN, pr_number: 22340, head_sha: "2f911a92d5",
      update_reason: "ready-overlap", own_files_overlap: true },
    // Newer refreshes of other open PRs, more than the step's per-step cap.
    ...Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 50 }, (_, i) =>
      refresh(url(30000 + i), `b${i}`, `2026-12-15T21:${String(i % 60).padStart(2, "0")}:00.000Z`, "baseline")),
  ];
  const kept = rotate(rows);
  assert.equal(ownFilesRefreshCounts(kept).get(OPEN), 3, "all three own-file refreshes are still counted after rotation");
  const baseline = kept.filter((r) => r.step === "automerge.direct_merge_updated" && r.own_files_cause === "baseline");
  assert.ok(baseline.length > 0 && baseline.length <= MAX_RETAINED_LINES_PER_STEP,
    `a refresh that is not an own-file one keeps the step's cap (kept ${baseline.length})`);
});

test("an open PR's own-file refreshes survive the shed that brings an over-ceiling core under it", () => {
  const rows: Array<Record<string, unknown>> = [
    refresh(OPEN, "98677feb92", "2026-12-15T16:15:35.000Z"),
    refresh(OPEN, "18d1e41fbf", "2026-12-15T19:25:51.000Z"),
    // Newer rows a rotation may drop by age: the carried core alone is over the ceiling, so the oldest of them are shed.
    ...Array.from({ length: 150 }, (_, i) =>
      ({ ts: `2026-12-15T21:${String(i % 60).padStart(2, "0")}:00.000Z`, run_id: `b${i}`, step: "inbox.draft_account", detail: "y".repeat(400) })),
  ];
  const kept = rotate(rows, 30_000);
  assert.ok(kept.some((r) => r.step === "ledger.rotation_shed"), "setup: the rotation shed rows to converge");
  assert.equal(ownFilesRefreshCounts(kept).get(OPEN), 2, "the oldest rows, an open PR's refreshes, are not shed");
});

test("a merged or closed PR's own-file refreshes leave the live file at rotation", () => {
  const rows: Array<Record<string, unknown>> = [
    refresh(MERGED, "aaa", "2026-12-15T15:00:00.000Z"),
    refresh(MERGED, "bbb", "2026-12-15T16:00:00.000Z"),
    { ts: "2026-12-15T17:00:00.000Z", step: "pr.terminal", task_id: "SWEEP", pr_url: MERGED, pr_number: 22341, state: "merged" },
    refresh(OPEN, "ccc", "2026-12-15T18:00:00.000Z"),
  ];
  const kept = rotate(rows, 30_000);
  assert.equal(ownFilesRefreshCounts(kept).get(MERGED), undefined);
  assert.equal(ownFilesRefreshCounts(kept).get(OPEN), 1);
});

test("the direct-merge refresh and clean-status merge steps are decision-relevant", () => {
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has("automerge.direct_merge_updated"));
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has("automerge.clean_status_direct_merge"));
  assert.equal(isOwnFileRefreshRow({ step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "baseline" }), false);
  assert.equal(isOwnFileRefreshRow({ step: "sweep.update_branch.updated", update_reason: "distance-overlap" }), true);
  // Every open-PR receipt step is decision-relevant, and a receipt row needs the pr_url its prune keys on.
  for (const step of OPEN_PR_RECEIPT_STEPS.keys()) assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step), step);
  const row = { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "overlap" };
  assert.equal(isOpenPrReceiptRow({ ...row, pr_url: OPEN }), true);
  assert.equal(isOpenPrReceiptRow(row), false);
});
