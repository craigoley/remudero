import assert from "node:assert/strict";
import { test } from "node:test";

import { renderFixPrompt, type FixEvidence } from "#src/lib/prompt-render.js";
import { branch, passingTitle, runRound, sibling, source, taskId, typedTest } from "#test/helpers/fix-preflight-round.js";

test("W1-T16035 criterion 1: a worker commit with a test-file type error is refused before the push", async t => {
  const run = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")]);
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.match(String(refusal.detail), /test\/fix-lane\/fix-types\.test\.ts.*TS2322/);
  assert.equal(refusal.candidate_head_sha, run.repo.git("rev-parse", "HEAD"));
  assert.equal(run.result.strikes, 1);
  assert.ok(run.rows.findIndex(row => row.step === "fix.census_check") < run.rows.indexOf(refusal));
});

test("W1-T16035 criterion 2: a green sibling test regresses and the next strike sees the refusal", async t => {
  // W1-T19175: each red commit now gets one repair turn in its own session; here that turn commits nothing.
  const unrepaired = () => {};
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), unrepaired, fx => fx.writeSource("lost", 2), unrepaired], { redAtStart: true });
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  assert.equal(run.result.strikes, 2);
  const refusals = run.rows.filter(row => row.step === "fix.commit_refused");
  assert.deepEqual(refusals.map(row => [row.reason, row.detail]), Array.from({ length: 2 }, () =>
    ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`]));
  assert.equal(run.prompts.length, 4);
  assert.ok(run.prompts[1]?.includes(`${sibling} :: adoption scan > ${passingTitle}`));
  assert.ok(run.prompts[2]?.includes(`${sibling} :: adoption scan > ${passingTitle}`));
});

test("W1-T16035 criterion 2: green sibling tests cancelled by a throwing hook are a regression, not an unmeasured suite", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { hookFailsAfterStart: true });
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "affected-suite-red", JSON.stringify(run.preflightRows));
  assert.match(String(refusal.detail), new RegExp(`^${sibling.replace(/[.]/g, "[.]")} :: adoption scan`));
});

test("W1-T16035 criterion 2: a source change that stops a green sibling suite loading is a whole-file regression", async t => {
  const run = await runRound(t, [fx => fx.write(source,
    `export const stamp: string = "stored";\nexport const revision = 1;\nif (revision > 0) throw new Error("the scan module no longer loads");\n`)]);
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: (whole file)`], JSON.stringify(run.preflightRows));
});

test("W1-T16035 criterion 3: a green round pushes with both green and already-red sibling suites", async t => {
  for (const redAtStart of [false, true]) {
    const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { redAtStart });
    assert.deepEqual(run.pushes, [run.remoteHead()]);
    assert.notEqual(run.remoteHead(), run.start);
    assert.equal(run.repo.git("rev-parse", `${run.remoteHead()}^`), run.start);
    assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
    const [preflight] = run.preflightRows;
    assert.deepEqual([preflight?.outcome, preflight?.suites], ["passed", 1], JSON.stringify(preflight));
  }
});

test("an exhausted affected-suite budget is logged before the original push proceeds", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { budgetMs: 0 });
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.reason], ["skipped", "affected-suite budget exhausted (0ms)"]);
});

test("W1-T16035 criterion 4: a worker-owned round is told not to push and only the gated harness push publishes", async t => {
  const red = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")], { workerOwned: true });
  assert.equal(red.prompts.length, 1);
  assert.doesNotMatch(red.prompts[0]!, /git push origin HEAD/);
  assert.match(red.prompts[0]!, new RegExp(`COMMIT your edits on ${branch} and do NOT push`));
  // Review c4: the same footer serves the pre-PR census rung, whose push runs the pre-push hook, not this lane's gates.
  assert.match(red.prompts[0]!, /The harness\s+pushes your commit after its own pre-push checks\./);
  assert.doesNotMatch(red.prompts[0]!, /runs the suites that import/);
  const workerCommit = red.repo.git("rev-parse", "HEAD");
  assert.equal(red.repo.git("rev-parse", `${workerCommit}^`), red.start);
  assert.deepEqual(red.pushes, []);
  assert.equal(red.remoteHead(), red.start);
  const refusal = red.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.equal(refusal.candidate_head_sha, workerCommit);
  const green = await runRound(t, [fx => fx.writeSource("stored", 1)], { workerOwned: true });
  assert.doesNotMatch(green.prompts[0]!, /git push origin HEAD/);
  assert.deepEqual(green.pushes, [green.repo.git("rev-parse", "HEAD")]);
  assert.equal(green.remoteHead(), green.pushes[0]);
  assert.equal(green.repo.git("rev-parse", `${green.remoteHead()}^`), green.start);
  assert.deepEqual(green.rows.filter(row => row.step === "fix.commit_refused"), []);
  const conflict = renderFixPrompt({ task: { id: taskId, title: "repair the original check", files: [source] }, round: 1, branch,
    evidence: { mergeConflict: { files: [{ path: source, oursDeleted: 1, theirsDeleted: 1 }], oursLog: "o", theirsLog: "t" } } as FixEvidence });
  assert.match(conflict, /MODE: merge-conflict/);
  assert.doesNotMatch(conflict, /git push origin HEAD|then push\b/);
  assert.match(conflict, /resolve the conflicting file\(s\) below, then commit the\s+merge WITHOUT pushing/);
});

// Review c3: the worker-owned footer forbids the worker's push, so an exit that publishes only saved edits would strand
// the commit the worker made. On origin/main the worker pushed that commit itself, before any harness gate.
const needsDesign = "NEEDS_DESIGN the reviewer asks for a decision only the operator can make";
const workflow = ".github/workflows/ci.yml";

test("W1-T16035 criterion 4: a worker-owned NEEDS_DESIGN commit is published only through the gated harness push", async t => {
  const green = await runRound(t, [fx => fx.writeSource("stored", 1)], { workerOwned: true, outcome: needsDesign });
  assert.equal(green.result.outcome, "needs_design");
  assert.deepEqual(green.pushes, [green.repo.git("rev-parse", "HEAD")], JSON.stringify(green.preflightRows));
  assert.equal(green.remoteHead(), green.pushes[0]);
  assert.equal(green.repo.git("rev-parse", `${green.remoteHead()}^`), green.start);
  assert.deepEqual([green.preflightRows.at(-1)?.outcome, green.preflightRows.at(-1)?.suites], ["passed", 1]);
  assert.equal(green.rows.find(row => row.step === "fix.needs_design")?.kept_head_sha, green.pushes[0]);
  const red = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")], { workerOwned: true, outcome: needsDesign });
  assert.deepEqual(red.pushes, []);
  assert.equal(red.remoteHead(), red.start);
  const refusal = red.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.equal(refusal.candidate_head_sha, red.repo.git("rev-parse", "HEAD"));
  const held = await runRound(t, [fx => {
    fx.writeSource("stored", 1);
    fx.write(workflow, "name: ci\n");
  }], { workerOwned: true, outcome: needsDesign, staged: ["src", ".github"] });
  assert.deepEqual(held.pushes, []);
  const kept = held.rows.find(row => row.step === "fix.needs_design");
  assert.deepEqual([kept?.kept_diff_outcome, kept?.kept_diff_reason], ["refused", `protected paths cannot be kept: ${workflow}`]);
});

test("W1-T16035 criterion 4: a worker-owned NEEDS_SCOPE commit is published only through the gated harness push", async t => {
  const green = await runRound(t, [fx => fx.writeSource("stored", 1)], { workerOwned: true, outcome: `NEEDS_SCOPE ${workflow}` });
  assert.equal(green.result.outcome, "stood_down");
  assert.deepEqual(green.pushes, [green.repo.git("rev-parse", "HEAD")], JSON.stringify(green.preflightRows));
  assert.equal(green.remoteHead(), green.pushes[0]);
  assert.equal(green.repo.git("rev-parse", `${green.remoteHead()}^`), green.start);
  assert.deepEqual([green.preflightRows.at(-1)?.outcome, green.preflightRows.at(-1)?.suites], ["passed", 1]);
  assert.equal(green.rows.find(row => row.step === "fix.scope_amendment")?.head_sha, green.pushes[0]);
  const red = await runRound(t, [fx => fx.writeSource("lost", 1)], { workerOwned: true, outcome: `NEEDS_SCOPE ${workflow}` });
  assert.deepEqual(red.pushes, []);
  assert.equal(red.remoteHead(), red.start);
  assert.deepEqual([red.rows.find(row => row.step === "fix.commit_refused")?.reason], ["affected-suite-red"]);
  // The scope route never publishes the paths it is asking scope for, whoever committed them.
  const held = await runRound(t, [fx => {
    fx.writeSource("stored", 1);
    fx.write(workflow, "name: ci\n");
  }], { workerOwned: true, outcome: `NEEDS_SCOPE ${workflow}`, staged: ["src", ".github"] });
  assert.deepEqual(held.pushes, []);
  assert.equal(held.remoteHead(), held.start);
  assert.equal(held.rows.find(row => row.step === "fix.scope_amendment")?.head_sha, held.start);
});
