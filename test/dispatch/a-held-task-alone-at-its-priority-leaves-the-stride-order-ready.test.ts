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

// `outsidePlanWaitsMs`: starts of tasks outside the plan, which inform only the pooled wait, never a tier's own.
function calibrate(waiting: readonly Task[], holds: OperatorHoldState | undefined, costUsd = 2,
  outsidePlanWaitsMs: readonly number[] = []) {
  const rows: Array<Record<string, unknown>> = [];
  const filed = new Map<string, number>();
  const started = Array.from({ length: 4 }, (_, i) => `W1-T${9000 + i}`);
  for (const id of started) {
    const at = NOW - 30 * HOUR;
    filed.set(id, at - 5 * HOUR);
    rows.push({ step: "run.start", task_id: id, run_id: id, task_class: "src", ts: new Date(at).toISOString() });
    rows.push({ step: "verdict", task_id: id, run_id: id, verdict: "merged", cost_usd: costUsd, ts: new Date(at + HOUR).toISOString() });
  }
  outsidePlanWaitsMs.forEach((wait, i) => {
    const id = `W1-T${9500 + i}`, at = NOW - 30 * HOUR;
    filed.set(id, at - wait);
    rows.push({ step: "run.start", task_id: id, run_id: id, task_class: "src", ts: new Date(at).toISOString() });
  });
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

test("a pooled-only tier between a held task and the nearest measured tier does not supply its unit", () => {
  // P2 holds only a censored wait, so it has no median of its own and takes the pooled wait, which the long starts
  // outside the plan lift far above P1's. The held record at 2.71 ages in P1's unit, the nearest measured tier.
  const between = task("W1-T9250", { priority: 2 });
  const result = calibrate([held, runnable, between], {}, 2, Array.from({ length: 6 }, () => 40 * HOUR));
  assert.equal(result.kind, "ready", `refused: ${result.kind === "refused" ? result.reasons.join(", ") : ""}`);
  const context = result.context;
  assert.equal(context.costOfDelayTierWaits?.find(wait => wait.priority === 2)?.source, "pooled");
  const unit = (id: string) => context.costOfDelayInputsByTaskId?.get(id)?.median_wait_ms;
  assert.equal(unit(runnable.id), 5 * HOUR, "P1 ages in its own measured wait");
  assert.equal(unit(between.id), 40 * HOUR, "P2 ages in the pooled wait");
  assert.equal(unit(held.id), unit(runnable.id), "the held record takes P1's unit, not the pooled-only P2's");
});

test("an unheld unscorable task still refuses the cost-of-delay context", () => {
  // Every merged run cost nothing, so no class has a measured cost: the schedule is still refused, as before. The
  // unheld task is the only open record, so the refusal can name no other.
  const result = calibrate([runnable], {}, 0);
  assert.equal(result.kind, "refused");
  if (result.kind === "refused") assert.deepEqual(result.reasons, [`${runnable.id}:unmeasured-cost`]);
});
