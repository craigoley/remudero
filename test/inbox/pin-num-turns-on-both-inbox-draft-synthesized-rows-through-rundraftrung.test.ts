import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxDraftExampleFragmentYaml, runDraftRung, type Proposal } from "#src/lib/inbox.js";
import type { WorkerResult } from "#src/lib/worker.js";

const proposal: Proposal = { id: "P9", summary: "draft turn counts", evidenceAnchors: [] };
const clean = `=== FRAGMENT START ===\n${inboxDraftExampleFragmentYaml()}\n=== FRAGMENT END ===\nSTAMP: draft turn counts`;

function worker(provider: "cash" | "claude", numTurns: number, text: string): WorkerResult {
  const model = provider === "cash" ? "gpt-6-luna" : "sonnet";
  return {
    sessionId: `turn-count-${provider}`, costUsd: 0, numTurns, text, blocks: [], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
    provider, model, routedModel: model, effort: "medium",
    selectionAssignmentId: provider === "cash"
      ? "a4b260ad-174b-4ef8-afb7-5fcb3d1de761" : "7ec95e89-66e5-4bc3-a6bc-cf35f38478cd",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
    compactionEvents: [], qualitySuspect: false,
  };
}

async function replay(escalate: boolean) {
  const cash = worker("cash", 3, escalate ? "cash draft without fragment markers" : clean);
  const subscription = worker("claude", 7, clean);
  const produced: WorkerResult[] = [];
  const rows: Record<string, unknown>[] = [];
  let escalationCalls = 0;
  const outcomes = await runDraftRung([proposal], "- id: W1-T1\n", {
    spawn: async () => { produced.push(cash); return cash; },
    escalate: async (_proposal, _prompt, reason) => {
      escalationCalls++;
      assert.equal(reason, "fragment-contract");
      produced.push(subscription);
      return subscription;
    },
    log: (step, extra) => { if (step === "inbox.draft_synthesized") rows.push({ ...extra }); },
  }, "fixture-turn-counts");
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].ok, true);
  assert.equal(escalationCalls, escalate ? 1 : 0);
  assert.equal(produced.filter(result => result.provider === "cash").length, 1);
  return { rows, produced };
}

test("runDraftRung stamps num_turns on the cash draft row and on the subscription escalation row", async () => {
  const { rows, produced } = await replay(true);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.session_id), produced.map(result => result.sessionId));
  assert.equal(rows[0].num_turns, 3);
  assert.equal(rows[1].num_turns, 7);
});

test("a clean cash draft stamps num_turns on its single draft row", async () => {
  const { rows, produced } = await replay(false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_id, produced[0].sessionId);
  assert.equal(rows[0].num_turns, produced[0].numTurns);
});

test("every inbox.draft_synthesized row from runDraftRung carries a numeric num_turns equal to its producing worker", async () => {
  for (const escalate of [true, false]) {
    const { rows, produced } = await replay(escalate);
    assert.equal(rows.length, escalate ? 2 : 1);
    assert.equal(rows.length, produced.length);
    for (const row of rows) {
      const producer = produced.find(result => result.sessionId === row.session_id);
      assert.ok(producer, `unknown producing worker: ${row.session_id}`);
      assert.equal(typeof row.num_turns, "number");
      assert.ok(Number.isFinite(row.num_turns));
      assert.equal(row.num_turns, producer.numTurns);
    }
  }
});
