import assert from "node:assert/strict";
import { test } from "node:test";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import { REFUSED_HEAD_KEPT_STEP, refusedBuildToReopen, refusedHeadKeptRow, type RefusedBuildContract } from "#src/lib/refused-build-head.js";

const TASK_ID = "W1-T990072";

test("only corrected proofs reopen a refused build", () => {
  const head = "a".repeat(40);
  const branch = `run-${TASK_ID}-1797888000000`;
  const task = (claim: string, proof: string) => ({ title: "t", acceptance: [{ claim, proof }] });
  const row = (value: Record<string, unknown>): string => JSON.stringify({ task_id: TASK_ID, ...value });
  const kept = JSON.stringify({ step: REFUSED_HEAD_KEPT_STEP, ...refusedHeadKeptRow(TASK_ID, task("c", "p1"), branch, head) });
  const reopen = (rows: string[], now: RefusedBuildContract = task("c", "p2")) => refusedBuildToReopen(rows, TASK_ID, now);
  assert.deepEqual(reopen(["{torn " + JSON.stringify(TASK_ID), kept]), { branch, headSha: head, resumePhase: "preopen" });
  assert.equal(reopen([kept], task("c", "p1")), undefined, "the same proofs would be refused the same way");
  assert.ok(reopen([kept], { title: "t", acceptance: [{ claim: "c", proof: "p1", kind: "guard" }] }), "marking a proof a guard is a correction");
  assert.ok(reopen([kept], { title: "t", acceptance: [{ claim: "c", satisfied_by: "#1" }] }), "crediting an earlier pull request is a correction");
  assert.equal(reopen([kept], task("another claim", "p2")), undefined, "a changed claim needs a new build");
  assert.equal(reopen([kept, row({ step: "pr.opened" })]), undefined);
  assert.equal(reopen([kept, row({ step: "verdict", pr_url: "https://github.com/acme/remudero/pull/1" })]), undefined);
  assert.equal(reopen([kept, row({ step: "implement.checkpoint_dropped", source_branch: branch, head_sha: head })]), undefined);
  assert.ok(reopen([kept, row({ step: "verdict", verdict: "failed" })]), "a later failed run leaves the finished branch usable");
  assert.equal(reopen([kept.replace(branch, "run-W1-T1-1")]), undefined, "a branch of another task is never restored");
  assert.equal(reopen([kept.replaceAll(TASK_ID, "W1-T1")]), undefined);
  assert.equal(refusedBuildToReopen([], TASK_ID, { title: "t" }), undefined);
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(REFUSED_HEAD_KEPT_STEP), "the row outlives a ledger rotation");
});
