import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDispatchBreakerCache, evaluateDispatchBreakerDetailed } from "#src/lib/status.js";

const TASK = "W1-T1";
const at = (minute: number): string => new Date(Date.UTC(2026, 11, 28, 20, minute)).toISOString();
/** One run that a worker finished with no pull request, so the breaker counts it. */
const run = (n: number, minute = n * 2): object[] => [
  { ts: at(minute), step: "run.start", task_id: TASK, run_id: `${TASK}-${n}` },
  { ts: at(minute + 1), step: "verdict", task_id: TASK, run_id: `${TASK}-${n}`, verdict: "no_pr" },
];
const other = { ts: at(59), step: "run.start", task_id: "W1-T2", run_id: "W1-T2-1" };

/** Evaluates one process's breaker over a live ledger file that each step replaces, as a rotation does. */
function withBreaker(body: (observe: (rows: object[] | "gone") => ReturnType<typeof evaluateDispatchBreakerDetailed>) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "rmd-breaker-rotated-run-"));
  const path = join(dir, "ledger.ndjson");
  const cache = createDispatchBreakerCache();
  try {
    body((rows) => {
      if (rows === "gone") unlinkSync(path);
      else writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
      return evaluateDispatchBreakerDetailed(path, TASK, cache, { maxDispatches: 3 });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a task whose one counted run is rotated out can still be dispatched", () => withBreaker((observe) => {
  assert.deepEqual([observe([...run(1), other])].map((d) => [d.state, d.freshCount]), [["clear", 1]]);
  for (const _tick of [1, 2]) {
    const after = observe([other]);
    assert.equal(after.state, "clear", "one run of three is no reason to refuse the task");
    assert.equal(after.freshCount, 1, "the rotated run still counts");
  }
}));

test("runs that rotation removed still count toward the bound", () => withBreaker((observe) => {
  observe([...run(1), ...run(2), other]);
  assert.equal(observe([...run(2), other]).state, "clear");
  const third = observe([other, ...run(3, 100)]);
  assert.deepEqual([third.state, third.freshCount], ["tripped", 3], "two rotated runs and a new one reach the bound");
  assert.equal(observe([other]).state, "indeterminate", "a task at its bound stays held when its rows leave");
}));

test("a rotated run that turns out to be a host fault stops counting", () => withBreaker((observe) => {
  const working = { ts: at(3), step: "implement.start", task_id: TASK, run_id: `${TASK}-1` };
  assert.equal(observe([run(1)[0]!, working, ...run(2), other]).freshCount, 2, "a run at work counts");
  const fault = { ts: at(70), step: "verdict", task_id: TASK, run_id: `${TASK}-1`, verdict: "no_pr", reason: "restart_checkpoint_failed" };
  const after = observe([...run(2), other, fault]);
  assert.deepEqual([after.state, after.freshCount], ["clear", 1]);
}));

test("a release forgets the runs before it", () => withBreaker((observe) => {
  observe([...run(1), ...run(2), other]);
  const released = { ts: at(80), step: "dispatch.breaker_released", task_id: TASK, run_id: "op-1" };
  assert.equal(observe([other, released]).freshCount, 0);
  assert.equal(observe([other, released, ...run(3, 90)]).freshCount, 1);
}));

test("a ledger that is gone still holds a task that has run", () => withBreaker((observe) => {
  observe([...run(1), other]);
  assert.equal(observe("gone").state, "indeterminate", "no ledger is no proof that the row was rotated");
}));
