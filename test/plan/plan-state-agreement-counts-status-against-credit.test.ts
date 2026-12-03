import assert from "node:assert/strict";
import { test } from "node:test";

import { mergePlanBlobs, type TaskStatus } from "#src/lib/plan.js";
import { planStateAgreement } from "#src/lib/plan-state-agreement.js";

function record(id: string, status: TaskStatus): string {
  return [
    `- id: ${id}`, `  title: test task ${id}`, "  repo: remudero", "  depends_on: []",
    "  type: implement", `  status: ${status}`, "  files: [src/lib/example.ts]", "",
  ].join("\n");
}

function fixturePlan(records: Array<[string, TaskStatus]>) {
  return mergePlanBlobs([{ label: "tasks.yaml", text: records.map(([id, status]) => record(id, status)).join("") }]);
}

test("W1-T13593 criterion 1: credited open statuses count even when their sample is full", () => {
  const records: Array<[string, TaskStatus]> = Array.from({ length: 24 }, (_, i) =>
    [`W1-T${i + 1}`, i % 2 === 0 ? "queued" : "blocked"]);
  const plan = fixturePlan(records);
  const result = planStateAgreement(plan, () => true, () => undefined);
  assert.deepEqual(result.counts, { agree: 0, open_but_credited: 24, closed_but_uncredited: 0, unobservable: 0 });
  assert.deepEqual(result.samples.open_but_credited, records.slice(0, 20).map(([id]) => id));
});

test("W1-T13593 criterion 2: credit misses and unavailable observations occupy separate buckets", () => {
  const plan = fixturePlan([
    ["W1-T1", "merged"], ["W1-T2", "done"], ["W1-T3", "done"], ["W1-T4", "queued"], ["W1-T5", "review"], ["W1-T6", "running"],
  ]);
  const result = planStateAgreement(plan, (task) => ["W1-T3", "W1-T6"].includes(task.id),
    (id) => ["W1-T3", "W1-T4"].includes(id) ? "outage" : undefined);
  assert.deepEqual(result, {
    counts: { agree: 1, open_but_credited: 1, closed_but_uncredited: 2, unobservable: 2 },
    samples: {
      agree: ["W1-T5"], open_but_credited: ["W1-T6"], closed_but_uncredited: ["W1-T1", "W1-T2"],
      unobservable: ["W1-T3", "W1-T4"],
    },
  });
});


