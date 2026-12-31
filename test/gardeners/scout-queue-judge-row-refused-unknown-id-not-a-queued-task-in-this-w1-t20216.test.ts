import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildQueueJudgeSources, queueJudgeInventory, type JudgeMove, type QueueJudgeSources } from "#src/lib/queue-judge-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TARGET = "W1-T1";
const DEPENDENT = "W1-T2";
const PR = 42;
const REFUSED = "queue_judge.row_refused";
const shard = (id: string, dependencies: string): string => [
  `- id: ${id}`, `  title: "task ${id}"`, "  repo: remudero", `  depends_on: [${dependencies}]`,
  "  type: implement", "  verify: auto", "  risk: low", "  priority: 2", "  status: queued", "  attempts: 0",
].join("\n");

function fixture(t: TestContext, judgeText: QueueJudgeSources["judgeText"]) {
  const { dir } = ownedFixtureDir(t, "queue-judge-id-boundary");
  const clock = fixedClock(Date.parse("2026-11-15T12:00:00.000Z"));
  const texts = new Map([[TARGET, shard(TARGET, "")], [DEPENDENT, shard(DEPENDENT, TARGET)]]);
  const tasks = [...texts].flatMap(([id, yaml]) => parseTasksFromYaml(yaml, id));
  tasks.find(({ id }) => id === DEPENDENT)!.author_class = "machine";
  const shards = new Map(tasks.map(({ id }) => [id, id]));
  const log: GardenerDeps["log"] = (step, extra) => {
    appendLedger(join(dir, "ledger.ndjson"), { run_id: "GARDEN-queue-judge-test", task_id: "GARDENER", step, ...extra }, { clock });
  };
  log("sweep.disposed", { task_id: TARGET, pr_number: PR, disposition: "blocked" });
  const deps: GardenerDeps = {
    stateDir: dir, repoRoot: dir, clock, log,
    openWorkspace: () => { throw new Error("inventory does not open a workspace"); },
  };
  const sources = buildQueueJudgeSources(deps, {
    plan: () => ({ all: tasks, open: tasks, shards }), readShard: (path) => texts.get(path)!,
    openPrNumbers: () => new Set([PR]), incidents: () => [], history: () => [], filingDates: () => new Map(),
    judgeText, churn: () => 1,
  });
  return {
    run: () => queueJudgeInventory(sources, deps),
    refusals: () => {
      const ledger = readLedgerUnionRecordsSync(dir, { step: [REFUSED], refuseIncomplete: true });
      assert.ok(ledger.ok);
      return ledger.rows.map(({ task_id, reason }) => ({ task_id, reason }));
    },
  };
}

const move: JudgeMove = {
  id: TARGET, priority: 1, reason: "waiting delays the dependent and the blocked PR",
  evidence: ["dependents", "prs"], expected_cost_of_delay: 2,
  expected_outcome: { unblocks_tasks: [DEPENDENT], ends_incidents: [], unsticks_prs: [PR], starts_within: 2 },
};

test("W1-T20216: queue_judge.row_refused no longer recurs", async (t) => {
  const world = fixture(t, async (prompt) => {
    const packs = prompt.split("\n").filter((line) => line.startsWith('{"id":')).map((line) => JSON.parse(line));
    assert.deepEqual(packs.map((pack) => pack.id), [TARGET]);
    const pack = packs[0];
    assert.deepEqual(pack.allowed_outcomes.unblocks_tasks, [DEPENDENT]);
    assert.ok(prompt.includes("A move id must be copied from the top-level id of a JSON object under QUEUED TASKS in this prompt."));
    assert.ok(prompt.includes("IDs mentioned only in facts or allowed_outcomes.unblocks_tasks are evidence, not move targets."));
    assert.ok(prompt.includes('Do not invent IDs or target tasks omitted from this prompt; if none of the listed tasks merits a move, return {"moves":[]}.'));
    return JSON.stringify({ moves: [{ ...move, id: pack.id, evidence: pack.facts.map((fact: { ref: string }) => fact.ref) }] });
  });
  for (let pass = 0; pass < 2; pass++) {
    const inventory = await world.run();
    assert.deepEqual(inventory.moves.map((action) => action.target), [TARGET]);
    assert.deepEqual(inventory.refused, []);
  }
  assert.deepEqual(world.refusals(), []);
});

test("W1-T20216: the symptom is still recorded when its failure occurs", async (t) => {
  const world = fixture(t, async () => JSON.stringify({ moves: [{ ...move, id: DEPENDENT }] }));
  await assert.rejects(world.run, /every proposed row was refused/);
  assert.deepEqual(world.refusals(), [
    { task_id: DEPENDENT, reason: "unknown id: not a queued task in this pass" },
  ]);
});
