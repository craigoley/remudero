// W1-T16035 criterion 4: in the default worker-owned git mode the fix prompt says commit and do NOT push, so the harness
// push after the typecheck and affected-suite gates is the only push.
import assert from "node:assert/strict";
import { test } from "node:test";

import { renderFixPrompt, type FixEvidence } from "#src/lib/prompt-render.js";
import { branch, runRound, source, taskId, typedTest } from "#test/helpers/fix-preflight-round.js";

test("criterion 4: the worker-owned footer says commit and do NOT push, with no push line", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { workerOwned: true });
  assert.equal(run.prompts.length, 1);
  assert.doesNotMatch(run.prompts[0]!, /git push origin HEAD/);
  assert.match(run.prompts[0]!, new RegExp(`COMMIT your edits on ${branch} and do NOT push`));
  assert.match(run.prompts[0]!, /The harness\s+pushes your commit after its own pre-push checks\./);
});

test("criterion 4: a red worker commit is never on the remote, so no refusal is recorded for a pushed head", async t => {
  const run = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")], { workerOwned: true });
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.equal(refusal.candidate_head_sha, run.repo.git("rev-parse", "HEAD"));
});

test("criterion 4: a green worker commit reaches the remote only through the harness push", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { workerOwned: true });
  assert.deepEqual(run.pushes, [run.repo.git("rev-parse", "HEAD")]);
  assert.equal(run.remoteHead(), run.pushes[0]);
  assert.equal(run.repo.git("rev-parse", `${run.remoteHead()}^`), run.start);
});

test("criterion 4: the merge-conflict line says commit the merge WITHOUT pushing", () => {
  const conflict = renderFixPrompt({ task: { id: taskId, title: "repair the original check", files: [source] }, round: 1, branch,
    evidence: { mergeConflict: { files: [{ path: source, oursDeleted: 1, theirsDeleted: 1 }], oursLog: "o", theirsLog: "t" } } as FixEvidence });
  assert.match(conflict, /MODE: merge-conflict/);
  assert.doesNotMatch(conflict, /git push origin HEAD|then push\b/);
  assert.match(conflict, /resolve the conflicting file\(s\) below, then commit the\s+merge WITHOUT pushing/);
});
