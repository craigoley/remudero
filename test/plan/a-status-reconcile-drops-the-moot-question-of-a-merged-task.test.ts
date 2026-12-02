import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPlanReconcileCadenceInput, planReconcileCadence, planReconcileLintHold } from "#src/lib/measurement-cadence.js";
import type { PlanReconcileCadenceInputOptions } from "#src/lib/measurement-cadence.js";
import { readPlanShards, reconcileRecordStatus, reconcileShardStatus } from "#src/lib/plan-reconcile.js";
import type { ReconcileSkip } from "#src/lib/plan-reconcile.js";

const taskId = "W1-T1";
const needsInput = `  needs_input:
    question: Can we land the held rebuild?
    source_pr: https://github.com/o/r/pull/1
    asked_at: 2026-12-02T00:00:00Z
`;
const record = (status = "queued", question = needsInput) => `- id: ${taskId}
  title: Rebuild the held change
  repo: remudero
  type: implement
  verify: auto
  files: [src/lib/plan-reconcile.ts]
  status: ${status}
  attempts: 1
${question}
  # Keep this comment with the acceptance criteria.
  acceptance:
    - claim: The edit applies to the current shard
      proof: "grep: reconcileShardStatus in src/lib/plan-reconcile.ts"
  rationale: |
    Keep the example of a nested field:
      needs_input:
        question: This is prose.
`;

test("W1-T14622 criterion 1: a credited flip removes the question block and preserves the surrounding bytes", () => {
  assert.deepEqual(reconcileShardStatus(record(), taskId, () => true), { text: record("merged", "") });

  const multiline = needsInput.replace("Can we land the held rebuild?", "|-\n      Can we land?\n\n      Check the remaining gate.");
  const crlf = (text: string) => text.replaceAll("\n", "\r\n");
  assert.equal(reconcileShardStatus(crlf(record("queued", multiline)), taskId, () => true).text, crlf(record("merged", "")));

  const neighbor = record().replace("- id: W1-T1", "- id: W1-T2");
  const finalBlock = needsInput.trimEnd();
  assert.equal(reconcileRecordStatus(record("queued", "") + finalBlock + "\n" + neighbor, taskId, () => true).text,
    record("merged", "") + neighbor);
  assert.equal(reconcileShardStatus(record("queued", "") + finalBlock, taskId, () => true).text, record("merged", ""));
});

test("W1-T14622 criterion 2: the real lint hold lets the flip reach landing and its edit uses current bytes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-t14622-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "plan", "tasks.d");
  const relPath = join("plan", "tasks.d", `${taskId}.yaml`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, relPath), record());

  const shards = readPlanShards(dir);
  const text = reconcileShardStatus(shards[0].text, taskId, () => true).text;
  assert.ok(text);
  const writes = [{ taskId, text }];
  assert.deepEqual(planReconcileLintHold()(root, shards, writes), { landable: writes, held: [] });

  const landed: Parameters<PlanReconcileCadenceInputOptions["land"]>[0][number][] = [];
  const cadence = buildPlanReconcileCadenceInput({
    checkoutRoot: root,
    readShards: () => readPlanShards(dir),
    creditedMergedIds: () => new Set([taskId]),
    land: (inputs) => landed.push(...inputs),
  });
  assert.deepEqual(planReconcileCadence(cadence), { drift: 1, taskIds: [taskId], status: "landed", threshold: 1 });
  assert.equal(landed.length, 1);
  assert.equal(landed[0].relPath, relPath);
  assert.equal(landed[0].content, record("merged", ""));
  const updatedNote = "  note: Added to main after the cadence read\n";
  assert.equal(landed[0].edit?.(record() + updatedNote), record("merged", "") + updatedNote);
});

test("W1-T14622 criterion 3: skipped records keep the question and a question-free flip keeps its original bytes", () => {
  const skipped: Array<[string, (id: string) => boolean | undefined, ReconcileSkip]> = [
    [record(), () => false, "not-credited-merged"],
    [record("merged"), () => true, "status-not-queued"],
    [record() + "  retirement: retained\n", () => true, "retired"],
    [record(), () => undefined, "credit-unreadable"],
    [record(), () => { throw new Error("credit read failed"); }, "credit-unreadable"],
  ];
  for (const [text, credited, reason] of skipped) {
    assert.deepEqual(reconcileShardStatus(text, taskId, credited), { skipped: reason });
  }
  const note = '  note: "A Unicode separator\u2028  needs_input: is still prose."\n';
  assert.deepEqual(reconcileShardStatus(record("queued", "") + note, taskId, () => true), {
    text: record("merged", "") + note,
  });
});
