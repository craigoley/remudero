/**
 * W1-T15527 — an implement build runs the posted review's own check on its local change before the PR opens, and
 * hands the criteria it did not clear back to the builder while the uncleared count keeps falling.
 *
 * Criteria 1 and 2 drive runImplementSelfCheck with fake checks and continuations; criterion 3 drives the gating
 * helper. The end-to-end criterion 3 tests drive the REAL runTask and live in
 * test/github/a-build-hands-its-self-check-and-papercuts-on-before-its-pr-opens.test.ts,
 * which already reaches it, so this file adds no importer of src/run-task.ts. No reviewer, model or network is reached.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { maybeRunImplementSelfCheck } from "#src/cli/commands/run-task-verb.js";
import type { Clock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import {
  buildImplementSelfCheckPrompt, implementSelfCheckUnclearedLines, runImplementSelfCheck,
  type FixSelfCheckRunArgs, type FixSelfCheckRunResult,
} from "#src/lib/fix-self-check.js";
import type { Mount } from "#src/lib/mounts.js";
import type { AcceptanceCriterion } from "#src/lib/plan.js";

const ACCEPTANCE: AcceptanceCriterion[] = [
  { claim: "the parser accepts a quoted field", proof: "unit test: test/parser.test.ts" },
  { claim: "the parser rejects a torn row", proof: "unit test: test/parser.test.ts" },
  { claim: "the writer names its version", proof: "grep: VERSION in src/writer.ts" },
];
const verdicts = (...lines: string[]) => lines.join("\n");
const ALL_PASS = verdicts("REVIEW_VERDICT 1: PASS", "REVIEW_VERDICT 2: PASS", "REVIEW_VERDICT 3: PASS");
const TWO_FAIL = verdicts("REVIEW_VERDICT 1: FAIL (a) quotes break", "REVIEW_VERDICT 2: FAIL (b) the torn row parses",
  "REVIEW_VERDICT 3: PASS");
const ONE_FAIL = verdicts("REVIEW_VERDICT 1: PASS", "REVIEW_VERDICT 2: FAIL (b) the torn row still parses", "REVIEW_VERDICT 3: PASS");

type Row = { step: string; row: Record<string, unknown> };
function recorder() {
  const rows: Row[] = [];
  return { rows, log: (step: string, row: Record<string, unknown>) => rows.push({ step, row }) };
}
/** A fake check that returns each transcript in turn (an Error entry throws). */
function checks(...transcripts: Array<string | Error>) {
  const attempts: number[] = [];
  return {
    attempts,
    check: async (attempt: number) => {
      attempts.push(attempt);
      const next = transcripts[attempt - 1];
      if (next === undefined) throw new Error(`fixture ran out of checks at attempt ${attempt}`);
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const ticking = (): Clock => { let t = 0; const now = () => (t += 1000); return { now, date: () => new Date(now()), iso: () => new Date(now()).toISOString() }; };

test("W1-T15527 criterion 1: the self-check asks the posted review's prompt over every criterion and returns at the first clear check", async () => {
  const prompt = buildImplementSelfCheckPrompt({ task: { id: "W1-T9", acceptance: ACCEPTANCE }, owner: "acme", repo: "r", headSha: "abc123head" });
  assert.equal(prompt.match(/^\s+\d+\. CLAIM: /gm)?.length, 3, "one CLAIM line per criterion");
  for (const c of ACCEPTANCE) assert.ok(prompt.includes(`CLAIM: ${c.claim}`), c.claim);
  assert.match(prompt, /for n = 1\.\.3\./, "the verdict contract asks for all three");
  assert.match(prompt, /\(not opened yet\)/, "no PR exists yet");
  assert.match(prompt, /SELF-CHECK BEFORE THE PULL REQUEST OPENS/);
  assert.match(prompt, /HEAD abc123head plus any uncommitted edits/, "the change is the local head plus uncommitted edits");
  assert.match(prompt, /git diff \$\(git merge-base origin\/main HEAD\) /, "it reads committed and uncommitted changes");
  assert.match(prompt, /git status --porcelain/, "it sees new untracked files");
  assert.match(prompt, /never edit, stage, commit, reset or check out/);

  const { rows, log } = recorder();
  const fake = checks(ALL_PASS);
  let continued = 0;
  const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "abc123head", check: fake.check,
    continueWorker: async () => { continued++; return true; }, log, clock: ticking() });
  assert.deepEqual(outcome, { state: "clear", checks: 1, continuations: 0 });
  assert.equal(continued, 0, "a clear check hands nothing back");
  assert.deepEqual(rows, [{ step: "implement.self_check", row: { attempt: 1, head_sha: "abc123head", criteria_total: 3,
    state: "clear", cleared_count: 3, uncleared_count: 0, uncleared_indices: [], duration_ms: 1000 } }]);
});

test("W1-T15527 criterion 2: uncleared criteria go back to the builder while the uncleared count falls, and no turn count ends it", async () => {
  // Falls 2 -> 1 -> 0: two continuations, then clear. Only the uncleared criteria, with the reviewer's clause, go back.
  {
    const { rows, log } = recorder();
    const handed: string[][] = [];
    let head = 0;
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => `head${head}`,
      check: checks(TWO_FAIL, ONE_FAIL, ALL_PASS).check,
      continueWorker: async (lines) => { handed.push([...lines]); head++; return true; }, log, clock: ticking() });
    assert.deepEqual(outcome, { state: "clear", checks: 3, continuations: 2 });
    assert.deepEqual(rows.map((r) => [r.row.attempt, r.row.state, r.row.uncleared_count, r.row.head_sha]),
      [[1, "uncleared", 2, "head0"], [2, "uncleared", 1, "head1"], [3, "clear", 0, "head2"]]);
    const first = handed[0]!.join("\n");
    assert.match(first, /criterion 1: the parser accepts a quoted field\n {2}reviewer: \(a\) quotes break/);
    assert.match(first, /criterion 2: the parser rejects a torn row\n {2}reviewer: \(b\) the torn row parses/);
    assert.doesNotMatch(first, /criterion 3/, "a cleared criterion is not handed back");
    assert.match(first, /change at head0/);
    assert.deepEqual(handed[1], implementSelfCheckUnclearedLines("head1",
      [{ criterionIndex: 2, claim: "the parser rejects a torn row", clause: "(b) the torn row still parses" }]));
  }
  // No progress: the count stays at 1, so it stops after one continuation and marks the row.
  {
    const { rows, log } = recorder();
    let continued = 0;
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h",
      check: checks(ONE_FAIL, ONE_FAIL).check, continueWorker: async () => { continued++; return true; }, log });
    assert.deepEqual(outcome, { state: "uncleared", checks: 2, continuations: 1 });
    assert.equal(continued, 1);
    assert.equal(rows[1]?.row.stopped, "no-progress");
    assert.equal(rows[0]?.row.stopped, undefined, "the first uncleared check has nothing to compare with");
  }
  // A thrown check is unavailable and carries its reason.
  {
    const { rows, log } = recorder();
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h",
      check: checks(TWO_FAIL, new Error("the self-check passed its 900000 ms bound")).check, continueWorker: async () => true, log, clock: ticking() });
    assert.deepEqual(outcome, { state: "unavailable", checks: 2, continuations: 1 });
    assert.deepEqual(rows[1], { step: "implement.self_check", row: { attempt: 2, head_sha: "h", criteria_total: 3,
      state: "unavailable", reason: "the self-check passed its 900000 ms bound", duration_ms: 1000 } });
  }
  // A thrown non-Error check still records a reason.
  {
    const { rows, log } = recorder();
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h",
      check: async () => { throw "spawn refused"; }, continueWorker: async () => true, log });
    assert.equal(outcome.state, "unavailable");
    assert.equal(rows[0]?.row.reason, "spawn refused");
  }
  // A thrown continuation is unavailable in the continuation phase.
  {
    const { rows, log } = recorder();
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h", check: checks(TWO_FAIL).check,
      continueWorker: async () => { throw new Error("resume refused"); }, log });
    assert.deepEqual(outcome, { state: "unavailable", checks: 1, continuations: 0 });
    assert.deepEqual(rows[1]?.row, { attempt: 1, head_sha: "h", criteria_total: 3, state: "unavailable", phase: "continuation", reason: "resume refused" });
  }
  // A continuation that could not be spawned ends uncleared.
  {
    const { log } = recorder();
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h", check: checks(TWO_FAIL).check,
      continueWorker: async () => false, log });
    assert.deepEqual(outcome, { state: "uncleared", checks: 1, continuations: 0 });
  }
  // Only a holdout uncleared: nothing visible to hand back, so it ends uncleared without a continuation.
  {
    const { log } = recorder();
    const withHoldout = [...ACCEPTANCE.slice(0, 2), { claim: "hidden", proof: "grep: X in x", holdout: true }];
    let continued = 0;
    const outcome = await runImplementSelfCheck({ criteria: withHoldout, headSha: () => "h",
      check: checks(verdicts("REVIEW_VERDICT 1: PASS", "REVIEW_VERDICT 2: PASS", "REVIEW_VERDICT 3: FAIL hidden")).check,
      continueWorker: async () => { continued++; return true; }, log });
    assert.deepEqual(outcome, { state: "uncleared", checks: 1, continuations: 0 });
    assert.equal(continued, 0);
  }
  // Five falling checks: more turns than any fixed count the fix lane uses, and still it runs to clear.
  {
    const { log } = recorder();
    const many: AcceptanceCriterion[] = Array.from({ length: 5 }, (_, i) => ({ claim: `claim ${i + 1}`, proof: "grep: X in x" }));
    const failing = (n: number) => verdicts(...many.map((_, i) => `REVIEW_VERDICT ${i + 1}: ${i < n ? "FAIL (x) not yet" : "PASS"}`));
    const outcome = await runImplementSelfCheck({ criteria: many, headSha: () => "h",
      check: checks(failing(5), failing(4), failing(3), failing(2), failing(1), failing(0)).check, continueWorker: async () => true, log });
    assert.deepEqual(outcome, { state: "clear", checks: 6, continuations: 5 });
  }
});

const MOUNT: Pick<Mount, "model" | "provider" | "effort" | "maxTurns"> = { model: "opus", effort: "high", maxTurns: 40, provider: "claude" };
function gated(over: Partial<Parameters<typeof maybeRunImplementSelfCheck>[0]>) {
  return maybeRunImplementSelfCheck({ runner: undefined, gateRan: true, workerOpenedPr: false,
    task: { id: "W1-T9", acceptance: ACCEPTANCE }, owner: "acme", repo: "r", worktreePath: "/wt", reviewerMount: MOUNT,
    settingsFile: "/s.json", config: { root: "/r" } as Config, budgetUsd: 3, runId: "R", taskId: "W1-T9",
    headSha: () => "abc123head", continueWorker: async () => true, log: () => {}, ...over });
}

test("W1-T15527 criterion 3: the self-check runs only after the gate, before the open, with a runner and criteria", async () => {
  const calls: FixSelfCheckRunArgs[] = [];
  const runner = async (args: FixSelfCheckRunArgs): Promise<FixSelfCheckRunResult> => { calls.push(args); return { transcript: ALL_PASS }; };
  assert.equal(await gated({ runner: undefined }), undefined, "no runner: as on origin/main");
  assert.equal(await gated({ runner, gateRan: false }), undefined, "no gate ran");
  assert.equal(await gated({ runner, workerOpenedPr: true }), undefined, "the worker opened its own PR");
  assert.equal(await gated({ runner, task: { id: "W1-T9", acceptance: [] } }), undefined, "no criteria");
  assert.equal(await gated({ runner, task: { id: "W1-T9" } }), undefined, "no acceptance at all");
  assert.equal(calls.length, 0);

  const { rows, log } = recorder();
  assert.deepEqual(await gated({ runner, log }), { state: "clear", checks: 1, continuations: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.worktreePath, "/wt");
  assert.equal(calls[0]?.commitSha, "abc123head");
  assert.equal(calls[0]?.timeoutMs, 900000, "the fix lane's bound by default");
  assert.equal(calls[0]?.mount, MOUNT);
  assert.equal(calls[0]?.prompt, buildImplementSelfCheckPrompt({ task: { id: "W1-T9", acceptance: ACCEPTANCE }, owner: "acme", repo: "r", headSha: "abc123head" }));
  assert.equal(rows[0]?.row.state, "clear");

  // The bound is real: a runner that never settles ends unavailable at the bound and its signal aborts.
  const slow: FixSelfCheckRunArgs[] = [];
  const hung = (args: FixSelfCheckRunArgs) => { slow.push(args); return new Promise<FixSelfCheckRunResult>(() => {}); };
  const timed = recorder();
  assert.deepEqual(await gated({ runner: hung, timeoutMs: 20, log: timed.log }), { state: "unavailable", checks: 1, continuations: 0 });
  assert.match(String(timed.rows[0]?.row.reason), /passed its 20 ms bound/);
  assert.equal(slow[0]?.signal.aborted, true);
});
