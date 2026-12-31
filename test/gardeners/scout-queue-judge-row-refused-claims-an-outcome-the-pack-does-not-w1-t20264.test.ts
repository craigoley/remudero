import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildQueueJudgeSources, queueJudgeInventory, type ExpectedOutcome, type QueueJudgeSources } from "#src/lib/queue-judge-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const id = "W1-T1";
const title = "Follow up on PR #24934 and task W1-T11545";
const shard = [
  `- id: ${id}`, `  title: "${title}"`, "  repo: remudero", "  depends_on: []",
  "  type: implement", "  verify: auto", "  risk: low", "  priority: 2", "  status: queued", "  attempts: 1",
].join("\n");

function fixture(t: TestContext, judgeText: QueueJudgeSources["judgeText"]) {
  const { dir } = ownedFixtureDir(t, "queue-judge-outcome-boundary");
  const clock = fixedClock(Date.parse("2026-12-31T00:00:00Z"));
  const tasks = parseTasksFromYaml(shard, id);
  const deps: GardenerDeps = {
    stateDir: dir, repoRoot: dir, clock,
    log: (step, extra) => {
      appendLedger(join(dir, "ledger.ndjson"), { run_id: "GARDEN-queue-judge-test", task_id: "GARDENER", step, ...extra }, { clock });
    },
    openWorkspace: () => { throw new Error("inventory does not open a workspace"); },
  };
  const sources = buildQueueJudgeSources(deps, {
    plan: () => ({ all: tasks, open: tasks, shards: new Map([[id, id]]) }),
    readShard: () => shard, ledger: () => [], openPrNumbers: () => new Set(),
    incidents: () => [], history: () => [], filingDates: () => new Map(), judgeText, churn: () => 1,
  });
  return {
    run: () => queueJudgeInventory(sources, deps),
    refusals: () => {
      const ledger = readLedgerUnionRecordsSync(dir, { step: ["queue_judge.row_refused"], refuseIncomplete: true });
      assert.ok(ledger.ok);
      return ledger.rows.map(({ task_id, reason }) => ({ task_id, reason }));
    },
  };
}

const noClaims = { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [], starts_within: 2 };
const unsupportedClaims = { ...noClaims, unblocks_tasks: ["W1-T11545"], unsticks_prs: [24934] };

function answer(expected_outcome: ExpectedOutcome): string {
  return JSON.stringify({ moves: [{
    id, priority: 1, reason: "the previous attempt is relevant to this ranking",
    evidence: ["attempts"], expected_cost_of_delay: 2, expected_outcome,
  }] });
}

function readOutcomeInstructions(prompt: string): void {
  const line = prompt.split("\n").find((row) => row.startsWith(`{"id":"${id}"`));
  assert.ok(line);
  const pack = JSON.parse(line);
  assert.equal(pack.title, title);
  assert.deepEqual(pack.allowed_outcomes, { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [] });
  assert.match(prompt, /If an allowed_outcomes array is empty, the matching expected_outcome array must be empty/);
  assert.match(prompt, /Do not copy task IDs, incident fingerprints, or PR numbers from titles, facts, or other task packs into expected_outcome/);
}

test("W1-T20264: queue_judge.row_refused no longer recurs", async (t) => {
  const world = fixture(t, async (prompt) => {
    readOutcomeInstructions(prompt);
    return answer(noClaims);
  });
  const inventory = await world.run();
  assert.deepEqual(inventory.moves.map((move) => [move.target, move.expectedOutcome]), [[id, noClaims]]);
  assert.deepEqual(world.refusals(), []);
});

test("W1-T20264: the symptom is still recorded when its failure occurs", async (t) => {
  const world = fixture(t, async (prompt) => {
    readOutcomeInstructions(prompt);
    return answer(unsupportedClaims);
  });
  await assert.rejects(world.run, /every proposed row was refused/);
  assert.deepEqual(world.refusals(), [
    { task_id: id, reason: "claims an outcome the pack does not support: W1-T11545, 24934" },
  ]);
});
