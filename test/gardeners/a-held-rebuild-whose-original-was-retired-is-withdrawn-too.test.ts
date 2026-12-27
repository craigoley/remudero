import assert from "node:assert/strict";
import { test } from "node:test";

import type { Task } from "#src/lib/plan.js";
import { retirementCandidates, type PlanInventory } from "#src/lib/plan-gardener.js";

const SHA = "0123456789abcdef";
const PR = "https://github.com/acme/remudero/pull/7";

function task(over: Partial<Task> & { id: string }): Task {
  return { title: "work", repo: "remudero", type: "implement", depends_on: [], status: "queued", ...over } as Task;
}

function rebuild(id: string, rationale: string): Task {
  return task({ id, title: "redo the work (held rebuild)", rationale });
}

const rebuildOf = (original: string) => `REBUILD of ${original}, filed by the sweep (W1-T12709) from ${PR} at ${SHA}: it was parked.`;

function inventory(all: Task[]): PlanInventory {
  return { open: all.filter((t) => t.status === "queued" && !t.retirement), all, shards: new Map() };
}

for (const [n, retirement] of [[1, "retired"], [2, "withdrawn"]] as const) {
  test(`W1-T16836 criterion ${n}: a held rebuild whose original was ${retirement} is proposed withdrawn, naming the original`, () => {
    const original = task({ id: "W1-T1", status: "blocked", retirement });
    const actions = retirementCandidates(inventory([original, rebuild("W1-T2", rebuildOf("W1-T1"))]), "/nonexistent");
    assert.equal(actions.length, 1);
    assert.equal(actions[0]!.class, "retire");
    assert.equal(actions[0]!.target, "W1-T2");
    assert.equal(actions[0]!.retirement, "withdrawn");
    assert.match(actions[0]!.reason, /W1-T1/);
    assert.match(actions[0]!.reason, new RegExp(`which is ${retirement}\\b`));
  });
}

test("W1-T16836 criterion 3: a held rebuild whose original is queued or blocked is not retired", () => {
  for (const status of ["queued", "blocked"] as const) {
    const original = task({ id: "W1-T1", status });
    assert.deepEqual(retirementCandidates(inventory([original, rebuild("W1-T2", rebuildOf("W1-T1"))]), "/nonexistent"), [], `an original that is ${status}`);
  }
  assert.deepEqual(retirementCandidates(inventory([rebuild("W1-T2", rebuildOf("W1-T1"))]), "/nonexistent"), [], "an unknown original");
  const closed = task({ id: "W1-T1", status: "blocked", retirement: "closed" });
  assert.deepEqual(retirementCandidates(inventory([closed, rebuild("W1-T2", rebuildOf("W1-T1"))]), "/nonexistent"), [], "a closed original");
});

test("W1-T16836 criterion 4: a held rebuild of a plan filing is not retired by the withdrawn arm", () => {
  const planFiling = rebuild("W1-T4", `REBUILD of the plan filing ${PR}, filed by the sweep (W1-T13047) at ${SHA}: it was parked.`);
  const retired = task({ id: "W1-T1", status: "blocked", retirement: "retired" });
  assert.deepEqual(retirementCandidates(inventory([retired, planFiling]), "/nonexistent"), []);
});
