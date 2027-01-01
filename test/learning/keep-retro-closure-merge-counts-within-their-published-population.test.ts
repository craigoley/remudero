import assert from "node:assert/strict";
import { test } from "node:test";
import { renderClosureByClass } from "#src/lib/retro-closure.js";
import { buildGather, type LedgerRecord } from "#src/lib/retro.js";

// P73 falsifier: keep-retro-closure-merge-counts-within-their-published-population.
test("W1-T20011 criterion 1: in-window gate-side merges are included in a compatible closure population", () => {
  const before = "2026-10-01T00:00:00.000Z";
  const marker = "2026-10-01T02:00:00.000Z";
  const after = "2026-10-01T03:00:00.000Z";
  const rows: LedgerRecord[] = [];
  for (let i = 0; i < 7; i += 1) {
    const runId = `attempt-${i}`;
    const taskId = `W1-T${i}`;
    const prUrl = `https://github.com/o/r/pull/${i + 1}`;
    const start = i < 2 ? before : after;
    rows.push({ ts: start, run_id: runId, task_id: taskId, step: "run.start", type: "implement", task_class: "docs" });
    if (i < 2) {
      rows.push({ ts: before, run_id: runId, step: "verdict", verdict: "blocked_review", pr_url: prUrl });
      rows.push({ ts: after, run_id: "sweep", task_id: taskId, step: "verdict.merged", pr_url: prUrl });
    } else if (i < 6) {
      rows.push({ ts: after, run_id: runId, step: "verdict", verdict: "merged", cost_usd: i + 1, pr_url: prUrl });
    }
  }
  const gather = buildGather({ ledgerNdjson: rows.map((row) => JSON.stringify(row)).join("\n"), learningsMd: "", sinceTs: marker });
  assert.deepEqual(gather.shipped.map((credit) => credit.runId), Array.from({ length: 6 }, (_, i) => `attempt-${i}`));
  const [row] = gather.closureByClass;
  assert.equal(row.taskClass, "docs");
  assert.equal(row.merged, 6);
  assert.equal(row.costInputRuns, 4);
  assert.equal(row.matchedMerges, 4);
  assert.equal(row.costPerMerge, 4.5);
  assert.deepEqual(row.mergeRate, { kind: "rate", value: 0.857, merged: 6, denominator: 7 });
  assert.match(renderClosureByClass(gather.closureByClass), /\| docs \| not supplied \| 6 \| 0 \| 0\.857 \(6 of 7 attempts\)/);
  assert.match(renderClosureByClass(gather.closureByClass), /\$4\.500 \(unpriced: 1\) \(input runs: 4; matched merges: 4 of 6\)/);
});
