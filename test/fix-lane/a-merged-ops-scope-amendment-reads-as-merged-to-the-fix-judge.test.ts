import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixProgressInput } from "#src/lib/fix-progress-judge.js";

// Shaped on PR #24342 (W1-T19108), 2026-12-26: ops amendment #8068 merged, core recorded amendment_merged and never a
// pr.terminal row, and four later rulings still counted it as pending.
const TASK = "W1-T19108";
const PR = 24342;
const AMENDMENT = 8068;
const HEAD = "4acb52f";
const URL = `https://github.com/o/r/pull/${PR}`;
type Row = Record<string, unknown>;

const round = (id: string, during: Row[] = []): Row[] => [
  { task_id: TASK, step: "fix.dispatch", round_id: id, repair_pr_url: URL, head_sha: HEAD, mode: "ci-log",
    ci_failures: [{ check: "coverage-shard (14/24)" }], diff_stat: [] },
  ...during,
  { task_id: TASK, step: "fix.done", round_id: id, repair_pr_url: URL, head_sha: HEAD, worker_exit: "exit",
    worker_exit_code: 0, fix_outcome: "NEEDS_SCOPE", subtype: "scope_amendment_pending" },
];
const opened: Row = { task_id: TASK, step: "fix.scope_amendment", outcome: "created", kind: "created", amendmentNumber: AMENDMENT,
  amendment_url: `https://github.com/o/ops/pull/${AMENDMENT}`, paths: ["src/cli/commands/daemon.ts"], head_sha: HEAD, pr_number: PR };
const merged = (number = AMENDMENT): Row => ({ task_id: TASK, step: "fix.scope_amendment", outcome: "amendment_merged", merged_locally: false,
  catalog: "ops", amendment_number: number, paths: ["src/cli/commands/daemon.ts"], head_sha: HEAD, pr_number: PR });
const terminal = (state: string): Row => ({ task_id: "SWEEP", step: "pr.terminal", pr_number: AMENDMENT, state });
const read = (ledger: Row[]) => {
  const { rounds, signals } = buildFixProgressInput({ taskId: TASK, prNumber: PR, headSha: HEAD, currentRed: ["remudero-review"], ledger });
  return { states: rounds.map((r) => r.scopeAmendment?.state), merged: signals.scopeAmendmentsMerged, pending: signals.scopeAmendmentsPending };
};

test("W1-T19218 criterion 1: a recorded merge of an ops amendment reaches the judge as merged without a pr.terminal row", () => {
  assert.deepEqual(read([...round("r1", [opened]), merged()]), { states: ["merged"], merged: 1, pending: undefined });
});

test("W1-T19218 criterion 2: the merge row is read for the round that opened that amendment", () => {
  assert.deepEqual(read([...round("r1", [opened]), ...round("r2", [merged()])]), { states: ["merged", undefined], merged: 1, pending: undefined },
    "the next round takes the amendment, so its merge row comes after that round's dispatch");
  assert.deepEqual(read([...round("r1", [opened]), merged(AMENDMENT + 1)]), { states: ["pending"], merged: undefined, pending: 1 });
});

test("W1-T19218 criterion 3: an amendment with no merge row stays pending and a pr.terminal row keeps its meaning", () => {
  assert.deepEqual(read(round("r1", [opened])), { states: ["pending"], merged: undefined, pending: 1 });
  assert.deepEqual(read([...round("r1", [opened]), terminal("merged")]), { states: ["merged"], merged: 1, pending: undefined });
  assert.deepEqual(read([...round("r1", [opened]), terminal("closed")]), { states: ["closed"], merged: undefined, pending: undefined });
});
