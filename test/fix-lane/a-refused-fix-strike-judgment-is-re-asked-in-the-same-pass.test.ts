import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixProgressInput, judgeFixProgress, resolveFixProgress, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";

// W1-T15386 (stuck-PR plan WP7a): over 14 days to 2026-11-30, 186 of the 194 fix-strike "unavailable" judgments
// read "absent or unparseable fix progress verdict; re-ask next pass": the round was handed off to a later pass.

const input = () => buildFixProgressInput({ taskId: "W1-T1", prNumber: 7, headSha: "a".repeat(40), currentRed: ["ci"],
  ledger: [{ ts: "2026-11-30T10:00:00.000Z", step: "fix.dispatch", task_id: "W1-T1", pr_number: 7, round_id: "r1",
    head_sha: "a".repeat(40), ci_failures: ["ci"] }] });
/** A judge that answers each call from `answers` in order and counts its calls. */
function scripted(...answers: (Awaited<ReturnType<FixProgressJudge>> | Error)[]) {
  const calls: (string | undefined)[] = [];
  const judge: FixProgressJudge = async (i) => {
    calls.push(i.reaskReason);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { judge, calls };
}

test("W1-T15386 criterion 1: an unparseable fix-strike answer is asked again in the same call and the second verdict is returned", async () => {
  const { judge, calls } = scripted(undefined, { verdict: "change-approach", approach: "split the helper", reason: "same red twice" });
  const result = await judgeFixProgress(input(), judge, { reaskThenHold: true });
  assert.deepEqual(result, { verdict: "change-approach", approach: "split the helper", reason: "same red twice", reask: 1 });
  assert.equal(calls.length, 2);
  assert.match(calls[1] ?? "", /the previous answer was refused: absent or unparseable/);
});

test("W1-T15386 criterion 2: invariant:a-second-refusal-holds — a second refused answer is unavailable, never continue or rerun-checks", async () => {
  for (const second of [undefined, { verdict: "harness" as const, reason: "passes off-host" }, new Error("boom")]) {
    const { judge, calls } = scripted(undefined, second);
    const result = await judgeFixProgress(input(), judge, { reaskThenHold: true });
    assert.equal(result.verdict, "unavailable");
    assert.equal(result.reask, 1);
    assert.match(result.reason, /^asked twice in this pass: /);
    assert.equal(calls.length, 2, "asked exactly twice");
  }
});

test("W1-T15386 criterion 3: without the option a refused answer is unavailable after one ask, as before", async () => {
  const { judge, calls } = scripted(undefined, { verdict: "continue", reason: "never asked" });
  const result = await judgeFixProgress(input(), judge);
  assert.deepEqual(result, { verdict: "unavailable", reason: "absent or unparseable fix progress verdict; re-ask next pass" });
  assert.equal(calls.length, 1);
});

test("W1-T15386 criterion 4: resolveFixProgress passes reaskThenHold through to the judgment", async () => {
  const { judge, calls } = scripted(undefined, { verdict: "continue", reason: "red shrank" });
  const { decision, receipt } = await resolveFixProgress(input(), [], { judge, reaskThenHold: true });
  assert.deepEqual(decision, { verdict: "continue", reason: "red shrank", reask: 1 });
  assert.equal(receipt.step, "fix.progress_judged");
  assert.equal(calls.length, 2);
});
