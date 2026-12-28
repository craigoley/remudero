import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildQueueJudgeSources, queueJudgeInventory, type JudgeMove } from "#src/lib/queue-judge-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19554: queue_judge.row_refused no longer recurs", async (t) => {
  const { dir } = ownedFixtureDir(t, "w1-t19554-valid-after-refused");
  const clock = fixedClock(Date.parse("2026-12-28T00:00:00.000Z"));
  const text = [
    "- id: W1-T1", "  title: queue judge refusal fixture", "  repo: remudero",
    "  depends_on: []", "  type: implement", "  verify: auto", "  risk: low",
    "  priority: 2", "  status: queued", "  attempts: 1",
  ].join("\n");
  const tasks = parseTasksFromYaml(text, "W1-T1");
  const rows: Array<{ step: string; [key: string]: unknown }> = [];
  const deps: GardenerDeps = {
    stateDir: dir, repoRoot: dir, clock,
    log: (step, extra) => { rows.push({ step, ...extra }); },
    openWorkspace: () => { throw new Error("inventory does not open a workspace"); },
  };
  const sources = buildQueueJudgeSources(deps, {
    plan: () => ({ all: tasks, open: tasks, shards: new Map([["W1-T1", "W1-T1"]]) }),
    readShard: () => text, ledger: () => [], openPrNumbers: () => new Set(), incidents: () => [],
    history: () => [], filingDates: () => new Map(), churn: () => 1, credited: () => 0,
    judgeText: async (prompt) => {
      const pack = JSON.parse(prompt.split("\n").find((line) => line.startsWith('{"id":"W1-T1"'))!);
      const move: JudgeMove = {
        id: pack.id, priority: 1, reason: "another attempt is waiting",
        evidence: pack.facts.map((fact: { ref: string }) => fact.ref), expected_cost_of_delay: 2,
        expected_outcome: { ...pack.allowed_outcomes, starts_within: 2 },
      };
      assert.ok(move.evidence.length > 0);
      return JSON.stringify({ moves: [{ ...move, evidence: ["nonexistent-ref"] }, move, move] });
    },
  });

  const inventory = await queueJudgeInventory(sources, deps);
  assert.deepEqual(inventory.moves.map(({ target, to }) => ({ target, to })), [{ target: "W1-T1", to: 1 }]);
  assert.deepEqual(rows.filter((row) => row.step === "queue_judge.row_refused").map((row) => row.reason), [
    "cites evidence missing from the pack: nonexistent-ref", "proposed twice",
  ]);
  assert.equal(rows.some((row) => row.step === "queue_judge.unavailable"), false);
});

test("W1-T19554: the symptom is still recorded when its failure occurs", async (t) => {
  const { dir } = ownedFixtureDir(t, "w1-t19554-row-refused");
  const clock = fixedClock(Date.parse("2026-12-28T00:00:00.000Z"));
  const text = [
    "- id: W1-T1", "  title: queue judge refusal fixture", "  repo: remudero",
    "  depends_on: []", "  type: implement", "  verify: auto", "  risk: low",
    "  priority: 2", "  status: queued", "  attempts: 0",
  ].join("\n");
  const tasks = parseTasksFromYaml(text, "W1-T1");
  const deps: GardenerDeps = {
    stateDir: dir, repoRoot: dir, clock,
    log: (step, extra) => {
      appendLedger(join(dir, "ledger.ndjson"), {
        run_id: "GARDEN-queue-judge-test", task_id: "GARDENER", step, ...extra,
      }, { clock });
    },
    openWorkspace: () => { throw new Error("inventory does not open a workspace"); },
  };
  const sources = buildQueueJudgeSources(deps, {
    plan: () => ({ all: tasks, open: tasks, shards: new Map([["W1-T1", "W1-T1"]]) }),
    readShard: () => text, openPrNumbers: () => new Set(), incidents: () => [],
    history: () => [], filingDates: () => new Map(), churn: () => 1,
    judgeText: async () => JSON.stringify({ moves: [
      { id: "W1-T1", priority: "1" },
      {
        id: "W1-T1", priority: 1, reason: "waiting delays this task",
        evidence: ["nonexistent-ref"], expected_cost_of_delay: 2,
        expected_outcome: { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [], starts_within: 2 },
      },
    ] }),
  });

  await assert.rejects(() => queueJudgeInventory(sources, deps), /every proposed row was refused/);
  const ledger = readLedgerUnionRecordsSync(dir, {
    step: ["queue_judge.row_refused", "queue_judge.unavailable"], refuseIncomplete: true,
  });
  assert.ok(ledger.ok);
  assert.deepEqual(ledger.rows.filter((row) => row.step === "queue_judge.row_refused")
    .map(({ task_id, reason }) => ({ task_id, reason })), [
    { task_id: "W1-T1", reason: "malformed row 0: priority" },
    { task_id: "W1-T1", reason: "cites evidence missing from the pack: nonexistent-ref" },
  ]);
  assert.equal(ledger.rows.at(-1)?.step, "queue_judge.unavailable");
});
