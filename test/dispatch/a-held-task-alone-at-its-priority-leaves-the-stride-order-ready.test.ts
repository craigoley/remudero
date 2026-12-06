import assert from "node:assert/strict";
import test from "node:test";
import { buildDispatchValueContext } from "#src/lib/dispatch-value.js";
import type { OperatorHoldState } from "#src/lib/dispatch-value.js";
import type { Task } from "#src/lib/plan.js";

// W1-T16221. A record held on operator input (an unreleased verify: human, an unanswered needs_input) is left out of
// the tier wait units. Alone at its priority, its tier had no unit, its wait read NaN, and the whole cost-of-delay
// schedule was refused on it ("<id>:unmeasured-score"), so dispatch fell back to priority-first for every task.
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-06T14:00:00Z");
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, title: id, repo: "remudero", depends_on: [], files: ["src/a.ts"],
  type: "implement", verify: "auto", risk: "high", status: "queued", attempts: 0, ...over,
});

function calibrate(waiting: readonly Task[], holds: OperatorHoldState | undefined, costUsd = 2) {
  const rows: Array<Record<string, unknown>> = [];
  const filed = new Map<string, number>();
  const started = Array.from({ length: 4 }, (_, i) => `W1-T${9000 + i}`);
  for (const id of started) {
    const at = NOW - 30 * HOUR;
    filed.set(id, at - 5 * HOUR);
    rows.push({ step: "run.start", task_id: id, run_id: id, task_class: "src", ts: new Date(at).toISOString() });
    rows.push({ step: "verdict", task_id: id, run_id: id, verdict: "merged", cost_usd: costUsd, ts: new Date(at + HOUR).toISOString() });
  }
  for (const t of waiting) filed.set(t.id, NOW - 20 * HOUR);
  const tasks = [...started.map(id => task(id, { priority: 1 })), ...waiting];
  return buildDispatchValueContext(tasks, rows, new Set(waiting.map(t => t.id)), NOW, true, "seed",
    { planTreeSha: "tree-sha", filedAtByTaskId: filed }, holds);
}

const held = task("W1-T9100", { priority: 2.71, verify: "human", status: "blocked" });
const runnable = task("W1-T9200", { priority: 1 });
const unprioritized = task("W1-T9300");

test("a held task alone at its priority leaves the stride order ready", () => {
  const result = calibrate([held, runnable, unprioritized], {});
  assert.equal(result.kind, "ready", `refused: ${result.kind === "refused" ? result.reasons.join(", ") : ""}`);
  const context = result.context;
  assert.ok(Number.isFinite(context.stridePassByTaskId?.get(runnable.id)), "a runnable task keeps its stride pass");
  assert.ok(Number.isFinite(context.stridePassByTaskId?.get(unprioritized.id)), "an unprioritized task joins the stride order");
  // The held record ages in the unit of the nearest measured tier above it, P1's, rather than reading NaN.
  const unit = (id: string) => context.costOfDelayInputsByTaskId?.get(id)?.median_wait_ms;
  assert.equal(unit(held.id), unit(runnable.id));
  assert.ok(Number.isFinite(context.stridePassByTaskId?.get(held.id)));
});

test("an unheld unscorable task still refuses the cost-of-delay context", () => {
  // Every merged run cost nothing, so no class has a measured cost: the schedule is still refused, as before.
  const result = calibrate([held, runnable], {}, 0);
  assert.equal(result.kind, "refused");
  if (result.kind === "refused") assert.match(result.reasons.join(","), /:unmeasured-cost$/);
});
