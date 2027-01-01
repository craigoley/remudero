import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, deriveDisposition, renderClarificationQuestion, runSweep,
  type BuildSweepEffectsDeps, type ClarificationQuestion, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { removeGithubReadGap } from "#test/helpers/no-github-read-gap.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HEAD = "a".repeat(40);
const NOW = Date.parse("2026-12-23T12:00:00Z");
const URL = "https://github.com/acme/product/pull/42";
const LIST = `api repos/acme/product/actions/runs?head_sha=${HEAD}&status=action_required&per_page=1`;
const REASON = "stale-pending — checks pending 66m (>= 60m ceiling) — escalating";
const PR: OpenPrView = {
  prNumber: 42, prUrl: URL, taskId: "W1-T18238", headSha: HEAD, headRefName: "run-W1-T18238-1",
  reviewState: "success", checksState: "pending", checksPendingSince: "2026-12-23T10:54:00Z",
  // expiring-fixture: exempt -- every pass runs with the injected clock NOW; the suite passes with the real clock 40 days ahead
  lastActivityAt: "2026-12-23T10:50:00Z", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
};

function fixture(t: TestContext, readJsonImpl?: BuildSweepEffectsDeps["readJsonImpl"]) {
  const { dir } = ownedFixtureDir(t, "w1-t18238");
  const ledger: Record<string, unknown>[] = [];
  const questions: Array<{ reason: string; question: ClarificationQuestion }> = [];
  const effects = buildSweepEffects({ owner: "acme", repo: "product", config: { root: dir } as Config,
    ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-18238", plan: { tasks: [], byId: new Map() },
    log: () => {}, readJsonImpl } as BuildSweepEffectsDeps);
  const unexpected = () => assert.fail("a pending-check question must not mutate the pull request");
  const deps: SweepDeps = {
    arm: unexpected, close: unexpected, dispatchFix: unexpected, postReview: unexpected,
    updateBranch: unexpected, repushAbsent: unexpected, requeueCheck: unexpected,
    escalate: (_pr, reason, question) => { questions.push({ reason, question }); },
    readApprovalHeldWorkflowCount: effects.readApprovalHeldWorkflowCount,
    ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-18238", now: () => NOW,
    readLedger: () => [...ledger], appendLine: (_path, row) => { ledger.push(row); }, log: () => {},
  };
  return { deps, questions, ledger, pass: (pr = PR) => runSweep([pr], deps, DEFAULT_SWEEP_POLICY) };
}

test("W1-T18238 criterion 1: a question about checks pending past the ceiling names how many workflows GitHub holds for approval and links the page that approves them", async (t) => {
  t.after(removeGithubReadGap());
  for (const count of [1, 9, 101]) {
    const f = fixture(t);
    await withGhShim([{ when: LIST, stdout: JSON.stringify({ total_count: count, workflow_runs: [
      { id: 123, head_sha: HEAD, status: "completed", conclusion: "action_required" },
    ] }) }], async (shim) => {
      const result = await f.pass();
      assert.deepEqual(shim.calls().map(call => call.replace(/ -i$/, "")), [LIST], "the production reader lists this exact head once");
      assert.equal(f.questions.length, 1);
      assert.ok(f.questions[0]!.question.question.includes(`GitHub is holding ${count} workflow${count === 1 ? "" : "s"} for approval.`));
      assert.ok(f.questions[0]!.question.question.includes(`${URL}/checks`));
      assert.equal(f.questions[0]!.reason, REASON);
      assert.deepEqual(result.actions.map(({ disposition, acted }) => [disposition, acted]), [["blocked-ambiguous", true]]);
      await f.pass();
      assert.equal(f.questions.length, 1, "the next pass keeps the existing question deduplication");
      assert.deepEqual(shim.calls().map(call => call.replace(/ -i$/, "")), [LIST], "a deduped pass does not read held workflows again");
    });
  }
});

test("W1-T18238 criterion 2: a list of held workflows that cannot be read is said in the question, and the question is still asked once", async (t) => {
  t.after(removeGithubReadGap());
  const f = fixture(t);
  await withGhShim([{ when: LIST, stderr: "HTTP 403: workflow runs unavailable", exit: 1 }], async (shim) => {
    await f.pass();
    assert.equal(f.questions.length, 1);
    assert.match(f.questions[0]!.question.question, /workflows GitHub holds for approval could not be read/);
    assert.match(f.questions[0]!.question.question, /HTTP 403/);
    assert.ok(f.questions[0]!.question.question.startsWith(renderClarificationQuestion(PR, REASON).question));
    await f.pass();
    assert.equal(f.questions.length, 1);
    assert.deepEqual(shim.calls().map(call => call.replace(/ -i$/, "")), [LIST]);
  });
});

test("W1-T18238 criterion 3: invariant:words-only — with no held workflow the question, its count and the disposition stay as they were", async (t) => {
  t.after(removeGithubReadGap());
  const f = fixture(t);
  await withGhShim([{ when: LIST, stdout: '{"total_count":0,"workflow_runs":[]}' }], async (shim) => {
    const before = deriveDisposition(PR, DEFAULT_SWEEP_POLICY, NOW);
    const first = await f.pass();
    assert.deepEqual(f.questions, [{ reason: REASON, question: renderClarificationQuestion(PR, REASON) }]);
    assert.equal(first.byDisposition["blocked-ambiguous"], 1);
    assert.equal(first.actions[0]!.disposition, before.disposition);
    assert.equal(first.actions[0]!.reason, before.reason);
    assert.equal(first.actions[0]!.acted, true);
    const later = await f.pass();
    assert.equal(later.actions[0]!.acted, false);
    assert.equal(f.questions.length, 1);
    assert.deepEqual(shim.calls().map(call => call.replace(/ -i$/, "")), [LIST]);
  });
});

test("an unreadable workflow count is named instead of being treated as no held workflow", async (t) => {
  for (const body of [undefined, {}, { total_count: -1 }, { total_count: "9" }, { total_count: 1.5 }]) {
    const f = fixture(t, async () => body);
    await f.pass();
    assert.equal(f.questions.length, 1);
    assert.match(f.questions[0]!.question.question, /could not be read: held workflow run list has no valid total_count/);
  }
});

test("a young pending head, dry run and other clarification do not list approval-held workflows", async (t) => {
  const f = fixture(t, async () => assert.fail("this path does not list held workflows"));
  await f.pass({ ...PR, checksPendingSince: "2026-12-23T11:54:00Z" });
  assert.equal(f.questions.length, 0);
  f.deps.dryRun = true;
  await f.pass();
  assert.equal(f.questions.length, 0);
  f.deps.dryRun = false;
  const undated = { ...PR, checksPendingSince: undefined, lastActivityAt: "unreadable" };
  await f.pass(undated);
  assert.equal(f.questions.length, 1);
  assert.deepEqual(f.questions[0]!.question, renderClarificationQuestion(undated, f.questions[0]!.reason));
});
