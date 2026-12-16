// W1-T17010: #22402's review found the own-file hold reads the live ledger only, and that rotation dropped
// both the hold's refresh row and the settled laps its expiry is measured from: a young hold then read
// laps=0 and lifted before its measured expiry. An open PR's refresh rows now survive rotation
// (W1-T17015), and rotation writes each settled lap whose rows it drops as one lap row.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DECISION_RELEVANT_LEDGER_STEPS, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import {
  droppedSettledLaps, measuredRefreshLapsMs, OWN_FILES_HOLD_MIN_LAPS, OWN_FILES_LAP_STEP, ownFilesHoldFor, settledLapRow,
} from "#src/lib/own-files-hold.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const HOLDER = "https://github.com/craigoley/remudero/pull/22352";
const OTHER = "https://github.com/craigoley/remudero/pull/22361";
const FILES = ["src/run-task.ts"];
const NOW = Date.parse("2026-12-15T22:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const url = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;

function refresh(prUrl: string, at: number, cause: string, prior: string): Row {
  return { ts: iso(at), run_id: "sweep", task_id: "SWEEP", step: "automerge.direct_merge_updated", pr_url: prUrl,
    reason: "main_changed_own_files", own_files_cause: cause, prior_head_sha: prior, remedy: "update-branch",
    ...(cause === "overlap" ? { own_files: FILES } : {}) };
}

/** `n` merged PRs, each refreshed for an own-file overlap, armed `lapMin` minutes later, then merged. */
function mergedLaps(n: number, lapMin: number): Row[] {
  return Array.from({ length: n }, (_, i) => {
    const at = NOW - 2 * 24 * 60 * MIN + i * 30 * MIN;
    const pr = url(21000 + i);
    return [
      refresh(pr, at, "overlap", `p${i}`),
      { ts: iso(at + lapMin * MIN), run_id: "sweep", task_id: "SWEEP", step: "automerge.armed", pr_url: pr },
      { ts: iso(at + (lapMin + 5) * MIN), run_id: "sweep", task_id: "SWEEP", step: "pr.terminal", pr_url: pr, pr_number: 21000 + i, state: "merged" },
    ];
  }).flat();
}

function rotate(rows: Row[], ceilingBytes = 150_000): Row[] {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t17010-rotation-`));
  try {
    const path = join(dir, "ledger.ndjson");
    const noise = Array.from({ length: 400 }, (_, n) => ({ step: "ci.polling", run_id: `noise-${n}`, detail: "x".repeat(120) }));
    writeFileSync(path, [...rows, ...noise].map((r) => JSON.stringify(r)).join("\n") + "\n");
    assert.equal(rotateLedger(path, { ceilingBytes, now: () => new Date(NOW) }).rotated, true, "setup: the file rotated");
    return readLedgerLines(path) as Row[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a live own-file hold survives rotation behind more than the step's newest 200 rows", () => {
  const rows = [
    ...mergedLaps(OWN_FILES_HOLD_MIN_LAPS, 60),
    refresh(HOLDER, NOW - 20 * MIN, "overlap", "b05f809976"),
    ...Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 50 }, (_, i) => refresh(url(30000 + i), NOW - 19 * MIN + i, "baseline", `q${i}`)),
  ];
  assert.equal(ownFilesHoldFor(rows, OTHER, FILES, NOW).heldBy?.prUrl, HOLDER, "setup: held before rotation");
  const kept = rotate(rows);
  assert.equal(ownFilesHoldFor(kept, OTHER, FILES, NOW).heldBy?.prUrl, HOLDER, "still held after rotation");
});

test("the measured lap sample survives rotation once its PRs merge", () => {
  const rows = [...mergedLaps(OWN_FILES_HOLD_MIN_LAPS, 60), refresh(HOLDER, NOW - 20 * MIN, "overlap", "b05f809976")];
  assert.equal(measuredRefreshLapsMs(rows).length, OWN_FILES_HOLD_MIN_LAPS, "setup");
  const kept = rotate(rows, 40_000);
  assert.equal(kept.some((r) => r.step === "automerge.direct_merge_updated" && r.pr_url === url(21000)), false,
    "a merged PR's refresh row leaves the live file");
  assert.deepEqual(measuredRefreshLapsMs(kept), Array(OWN_FILES_HOLD_MIN_LAPS).fill(60 * MIN), "its lap is carried as a lap row");
  const verdict = ownFilesHoldFor(kept, OTHER, FILES, NOW);
  assert.equal(verdict.expiryMs, 60 * MIN);
  assert.equal(verdict.heldBy?.prUrl, HOLDER, "a young hold keeps its measured expiry after rotation");
  // A second rotation neither duplicates nor loses a lap.
  assert.equal(measuredRefreshLapsMs(rotate(kept, 40_000)).length, OWN_FILES_HOLD_MIN_LAPS);
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(OWN_FILES_LAP_STEP));
});

test("a lap only a lap row holds is never written again, so the step's cap ages it out", () => {
  const lap = { pr_url: HOLDER, refreshed_at: iso(NOW - 90 * MIN), lap_ms: 30 * MIN };
  const carried: Array<Record<string, unknown>> = [{ step: OWN_FILES_LAP_STEP, ...settledLapRow(lap) }];
  assert.deepEqual(droppedSettledLaps(carried, []), []);
  assert.equal(carried[0]!.pr_url, undefined, "a lap row is not keyed as PR activity");
  // A malformed lap row is not a lap.
  assert.deepEqual(measuredRefreshLapsMs([{ step: OWN_FILES_LAP_STEP, lap_pr_url: HOLDER, refreshed_at: lap.refreshed_at, lap_ms: -1 }]), []);
});
