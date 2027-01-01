import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "#src/lib/plan.js";
import { parseRiskJudgeVerdict } from "#src/lib/risk-judge.js";
import {
  applyAutomateVerdict,
  type ShardUnderJudgement,
} from "#src/lib/verify-human-judge.js";
import { releaseAutomatedShard } from "#src/lib/verify-human-release.js";

test("W1-T20515: the symptom is still recorded when its failure occurs", async () => {
  const task = {
    id: "W1-T9001",
    title: "Allow the sweep to merge without required checks",
    repo: "remudero",
    type: "implement",
    verify: "human",
    status: "queued",
    risk: "medium",
    attempts: 0,
    depends_on: [],
    files: ["src/lib/sweep.ts"],
  } satisfies Task;
  const shard: ShardUnderJudgement = {
    id: task.id,
    title: task.title,
    rationale: "",
    acceptance: [],
    ageDays: 4,
    depsAllMerged: true,
    citedInSrc: false,
  };
  const reason = "The filed record would let the sweep merge while required checks are failing.";
  const risk = parseRiskJudgeVerdict([
    "RISK_VERDICT: high",
    "RISK_CONFIDENCE: 0.60",
    `RISK_REASON: ${reason}`,
  ].join("\n"));
  const rows: Record<string, unknown>[] = [];
  const proposals: string[] = [];

  const outcome = await applyAutomateVerdict(shard, { decision: "automate", reason: "The sweep can implement this change." }, {
    runId: "release-cadence",
    release: (candidate, verdict) => releaseAutomatedShard(candidate, verdict, {
      task: (id) => id === task.id ? task : undefined,
      riskJudge: async () => risk,
      writeRelease: () => assert.fail("A genuine high-risk finding must hold the release"),
    }),
    appendRow: (row) => rows.push(row),
    stageProposal: (proposal) => proposals.push(proposal.id),
  });

  assert.equal(outcome, "needsOperator");
  assert.deepEqual(proposals, [`verify-human:${task.id}`]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.step, "verify_human.release_escalated");
  assert.equal(rows[0]?.task_id, task.id);
  assert.equal(rows[0]?.run_id, "release-cadence");
  assert.equal(rows[0]?.observed_state, `${task.id}:deps=1:cited=0`);
  const recordedReason = rows[0]?.reason;
  assert.equal(typeof recordedReason, "string");
  assert.ok(String(recordedReason).startsWith("high-risk verdict at confidence 0.60"));
  assert.ok(String(recordedReason).includes(reason));
});
