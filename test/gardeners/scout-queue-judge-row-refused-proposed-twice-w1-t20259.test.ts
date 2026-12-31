import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildQueueJudgeSources, queueJudgeInventory, type JudgeMove } from "#src/lib/queue-judge-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function fixture(t: TestContext, reply: "correct" | "duplicate" | "invalid") {
  const { dir } = ownedFixtureDir(t, "w1-t20259");
  const clock = fixedClock(Date.parse("2026-12-31T00:00:00Z"));
  const texts = new Map(["W1-T1", "W1-T2"].map((id) => [id, [
    `- id: ${id}`, "  title: queue judge retry", "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: auto", "  risk: low", "  priority: 2", "  status: queued", "  attempts: 1",
  ].join("\n")]));
  const tasks = [...texts].flatMap(([id, text]) => parseTasksFromYaml(text, id));
  let calls = 0;
  const deps: GardenerDeps = {
    stateDir: dir, repoRoot: dir, clock,
    log: (step, extra) => appendLedger(join(dir, "ledger.ndjson"), { run_id: "GARDEN-queue-judge-test", task_id: "GARDENER", step, ...extra }, { clock }),
    openWorkspace: () => { throw new Error("inventory does not open a workspace"); },
  };
  const sources = buildQueueJudgeSources(deps, {
    plan: () => ({ all: tasks, open: tasks, shards: new Map([...texts.keys()].map((id) => [id, id])) }),
    readShard: (path) => texts.get(path)!, openPrNumbers: () => new Set(), incidents: () => [],
    history: () => [], filingDates: () => new Map(), churn: () => 1, credited: () => 0,
    judgeText: async (prompt) => {
      calls++;
      clock.iso = () => new Date(clock.now() + calls).toISOString();
      const packs = prompt.split("\n").filter((line) => line.startsWith('{"id":')).map((line) => JSON.parse(line));
      if (calls === 2) {
        assert.match(prompt, /Retry: proposed twice; one move\/task/);
        assert.deepEqual(packs.map((pack) => pack.id), ["W1-T1"]);
      }
      const moves: JudgeMove[] = packs.map((pack) => ({
        id: pack.id, priority: calls === 1 ? 1 : 0.5, reason: "another attempt is waiting",
        evidence: pack.facts.map((fact: { ref: string }) => fact.ref), expected_cost_of_delay: 2,
        expected_outcome: { ...pack.allowed_outcomes, starts_within: 2 },
      }));
      if (calls === 2 && reply === "invalid") moves[0]!.evidence = ["missing-ref"];
      return JSON.stringify({ moves: calls === 1 || reply === "duplicate" ? [...moves, moves[0]] : moves });
    },
  });
  return {
    run: () => queueJudgeInventory(sources, deps), calls: () => calls,
    refusals: () => {
      const ledger = readLedgerUnionRecordsSync(dir, { step: ["queue_judge.row_refused"], refuseIncomplete: true });
      assert.ok(ledger.ok);
      return ledger.rows.map(({ task_id, reason }) => ({ task_id, reason }));
    },
  };
}

test("W1-T20259: queue_judge.row_refused no longer recurs", async (t) => {
  const world = fixture(t, "correct");
  const inventory = await world.run();
  assert.equal(world.calls(), 2);
  assert.deepEqual(inventory.moves.map((a) => [a.target, a.to]).sort(), [["W1-T1", 0.5], ["W1-T2", 1]]);
  assert.deepEqual(world.refusals(), [{ task_id: "W1-T1", reason: "proposed twice" }]);
});

test("W1-T20259: the symptom is still recorded when its failure occurs", async (t) => {
  const world = fixture(t, "duplicate");
  await world.run();
  assert.equal(world.calls(), 2, "a persistent duplicate cannot cause an unbounded retry");
  assert.deepEqual(world.refusals(), [
    { task_id: "W1-T1", reason: "proposed twice" },
    { task_id: "W1-T1", reason: "proposed twice" },
  ]);
});

test("W1-T20259: a correction must still cite the supplied evidence", async (t) => {
  const world = fixture(t, "invalid");
  await assert.rejects(world.run, /every duplicate correction was refused/);
  assert.equal(world.calls(), 2);
  assert.deepEqual(world.refusals(), [
    { task_id: "W1-T1", reason: "proposed twice" },
    { task_id: "W1-T1", reason: "cites evidence missing from the pack: missing-ref" },
  ]);
});
