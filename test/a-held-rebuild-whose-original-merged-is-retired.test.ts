import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Task } from "#src/lib/plan.js";
import { applyPlanActions, retirementCandidates, type PlanInventory } from "#src/lib/plan-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SHA = "0123456789abcdef";
const PR = "https://github.com/acme/remudero/pull/7";

function task(over: Partial<Task> & { id: string }): Task {
  return { title: "work", repo: "remudero", type: "implement", depends_on: [], status: "queued", ...over } as Task;
}

function rebuild(id: string, rationale: string): Task {
  return task({ id, title: "redo the work (held rebuild)", rationale });
}

const rebuildOf = (original: string) => `REBUILD of ${original}, filed by the sweep (W1-T12709) from ${PR} at ${SHA}: it was parked.`;

function inventory(all: Task[], ops?: Task[]): PlanInventory {
  const everything = [...all, ...(ops ?? [])];
  return {
    open: everything.filter((t) => t.status === "queued" && !t.retirement),
    all: everything,
    shards: new Map(),
    ...(ops ? { ops: { pin: "pin", tasks: ops, shards: new Map(), sources: new Map() } } : {}),
  };
}

test("W1-T16657 criterion 1: a held rebuild whose original merged is proposed withdrawn, naming the original", () => {
  const held = rebuild("W1-T2", rebuildOf("W1-T1"));
  for (const [where, inv] of [
    ["the public catalog", inventory([task({ id: "W1-T1", status: "merged" }), held])],
    ["the ops catalog", inventory([held], [task({ id: "W1-T1", status: "merged" })])],
  ] as const) {
    const actions = retirementCandidates(inv, "/nonexistent");
    assert.equal(actions.length, 1, where);
    assert.equal(actions[0]!.class, "retire", where);
    assert.equal(actions[0]!.target, "W1-T2", where);
    assert.equal(actions[0]!.retirement, "withdrawn", where);
    assert.match(actions[0]!.reason, /W1-T1/, where);
    assert.equal(actions[0]!.landingCommit, undefined, where);
  }
});

test("W1-T16657 criterion 2: only a moot rebuild retires", () => {
  const followUp = task({
    id: "W1-T3", title: "the rest (held follow-up)", depends_on: ["W1-T1"],
    rationale: `FOLLOW-UP of W1-T1, filed by the sweep (W1-T12709) from ${PR} at ${SHA}: it was split.`,
  });
  const planFiling = rebuild("W1-T4", `REBUILD of the plan filing ${PR}, filed by the sweep (W1-T13047) at ${SHA}: it was parked.`);
  const merged = task({ id: "W1-T1", status: "merged" });
  assert.deepEqual(retirementCandidates(inventory([merged, followUp, planFiling]), "/nonexistent"), [], "a follow-up or a plan filing is not retired");
  for (const status of ["queued", "blocked"] as const) {
    const original = task({ id: "W1-T1", status });
    assert.deepEqual(retirementCandidates(inventory([original, rebuild("W1-T2", rebuildOf("W1-T1"))]), "/nonexistent"), [], `an original that is ${status}`);
  }
  const retired = task({ id: "W1-T1", status: "blocked", retirement: "retired" });
  assert.deepEqual(retirementCandidates(inventory([retired, rebuild("W1-T2", rebuildOf("W1-T1"))]), "/nonexistent"), [], "a retired original");
  assert.deepEqual(retirementCandidates(inventory([rebuild("W1-T2", rebuildOf("W1-T1"))]), "/nonexistent"), [], "an unknown original");
});

test("W1-T16657 criterion 3: applying the action writes the record blocked and withdrawn, without its needs_input", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}held-rebuild-`));
  try {
    const rel = "plan/tasks.d/W1-T2-redo.yaml";
    mkdirSync(join(dir, "plan/tasks.d"), { recursive: true });
    writeFileSync(join(dir, rel), [
      "- id: W1-T2",
      "  title: redo the work (held rebuild)",
      "  status: queued",
      `  rationale: ${JSON.stringify(rebuildOf("W1-T1"))}`,
      "  needs_input:",
      "    question: should this be rebuilt?",
      "    options:",
      "      - rebuild",
      "      - drop",
      "  depends_on: []",
      "",
    ].join("\n"));
    const inv = inventory([task({ id: "W1-T1", status: "merged" }), rebuild("W1-T2", rebuildOf("W1-T1"))]);
    const changed = applyPlanActions(dir, new Map([["W1-T2", rel]]), retirementCandidates(inv, dir));
    assert.deepEqual(changed, [rel]);
    const text = readFileSync(join(dir, rel), "utf8");
    assert.match(text, /^ {2}status: blocked$/m);
    assert.match(text, /^ {2}retirement: withdrawn$/m);
    assert.doesNotMatch(text, /needs_input/);
    assert.doesNotMatch(text, /should this be rebuilt/);
    assert.match(text, /^ {2}depends_on: \[\]$/m, "the field after the block survives");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
