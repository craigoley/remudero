import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixCommand, type FixCommandHost } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { FixProgressInput, FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { OpenPrView, RollupCheckEntry } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { routeFix, runFixRung } from "#test/helpers/run-task-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const owner = "example-owner", repo = "judged-gates-fixture", TASK = "W1-T918818", PR = 8;
const prUrl = `https://github.com/${owner}/${repo}/pull/${PR}`, HEAD = "a".repeat(40), DISPATCHED = "b".repeat(40);

/** The CI workflow files of a managed repository, whose `lint-plan` is a skipped stub until the `small-gates` job posts its result. */
function ciWorkflows(t: TestContext, contract = true) {
  const root = ownedFixtureDir(t, "judged-gates").dir, workflows = join(root, "repos", repo, ".github", "workflows");
  mkdirSync(workflows, { recursive: true });
  mkdirSync(join(root, "state"));
  if (contract) writeFileSync(join(workflows, "ci-gate.yml"), `jobs:\n  ci-gate:\n    env:\n      REQUIRED: '["build", "lint-plan", "types"]'\n`);
  writeFileSync(join(workflows, "ci.yml"), ["jobs:", "  poster:", "    name: small-gates", "    steps:", "      - id: report-gates",
    "        run: |", '          report "lint-plan" "$OUTCOME"', "  lint-plan:", "    if: false", ""].join("\n"));
  const config = { root, claudeBin: "/bin/true" }, ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  return { config, ledgerPath };
}

const check = (name: string, conclusion: string): RollupCheckEntry => ({ name, status: "COMPLETED", conclusion });
const partial = [check("build", "FAILURE"), check("lint-plan", "SKIPPED"), { name: "types", status: "IN_PROGRESS" }, { name: "small-gates", status: "QUEUED" }];
const settled = [check("build", "FAILURE"), check("lint-plan", "SUCCESS"), check("types", "SUCCESS"), check("small-gates", "SUCCESS")];

/** One finished round that was sent at a red `lint-plan` and pushed the head being judged. */
const priorRound: Row[] = [
  { task_id: TASK, step: "fix.dispatch", round_id: "r1", pr_number: PR, head_sha: DISPATCHED, ci_failures: [{ check: "lint-plan" }], strike: 1 },
  { task_id: TASK, step: "fix.done", round_id: "r1", pr_number: PR, head_sha: DISPATCHED, pushed_head_sha: HEAD, fix_outcome: "FIXED", subtype: "success" },
];

const finished = { provider: "claude", model: "test-model", routedModel: "test-model", servedModel: "test-model", effort: "low", subtype: "success",
  isError: false, sessionId: "fixture", costUsd: 0, numTurns: 1, text: "done", blocks: [], stderr: "", apiError: false, permissionDenials: [],
  childEnvKeys: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
} as WorkerResult;

/** The real rung up to a judgment with no answer. With `timedOutRound`, one round runs first and its CI wait times out. */
async function judgedByRung(t: TestContext, readCiRollup: () => Promise<RollupCheckEntry[]>, contract = true, timedOutRound = false, rooted = true) {
  const { config, ledgerPath } = ciWorkflows(t, contract), judged: FixProgressInput[] = [], rows: Row[] = [];
  const review = { state: "failure", criteria: [], testTheater: false, summary: "red", floorDegraded: false, capped: false, keywordOnly: false,
    planOnly: false, headSha: HEAD, reviewerOutcome: "success" } as ReviewVerdict & { headSha: string; reviewerOutcome: string };
  const mount = { model: "test-model", effort: "low" as const, maxTurns: 1, contextBudget: 10000 };
  const unexpected = (what: string) => async () => assert.fail(`no ${what} may run without a judgment`);
  const outcome = await runFixRung({ taskId: TASK, runId: "rung-fixture", task: { id: TASK, title: "fixture", files: ["src/x.ts"] },
    prUrl, branch: `run-${TASK}-1`, worktreePath: config.root, initialSessionId: "fixture", mount, settingsFile: "/unused/settings", config: rooted ? config : {} as Config,
    budgetUsd: 1, strikeCap: 3, initialReview: review, ciFailures: [{ name: "build", logTail: "not ok 1 - red" }],
    reviewBase: { owner, repo, headCheckoutDir: config.root, reviewerMount: mount },
    deps: { ...(timedOutRound ? { spawn: async () => finished, waitForCiGreen: async () => "timeout" as const, push: () => {} }
      : { spawn: unexpected("worker"), waitForCiGreen: unexpected("CI wait"), push: unexpected("push") }), runReview: unexpected("review"),
      fetchPrBody: async () => "", fetchPrDiffFiles: async () => [], fetchCiFailures: async () => [{ name: "build", logTail: "not ok 1 - still red" }],
      readLiveState: () => ({ ok: true, state: "OPEN" }), readCiRollup, issues: { create: () => assert.fail("no issue expected") },
      ledgerPath, ledgerLines: () => priorRound, log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {},
      account: result => result, fixProgressJudge: async input => {
        judged.push(input);
        return timedOutRound && judged.length === 1 ? { verdict: "continue", reason: "fixture first round" } : undefined;
      } } });
  assert.equal(outcome.outcome, "handed_off");
  assert.equal(judged.length > 0, true, "the rung reached its judge");
  return { input: judged[timedOutRound ? 1 : 0]!, rows };
}

test("the fix rung tells its judge which required checks have not reported on the head", async t => {
  const { input, rows } = await judgedByRung(t, async () => partial);
  assert.deepEqual(input.pendingChecks, ["lint-plan", "types"]);
  assert.equal(input.rounds.at(-1)?.redAfterPartial, true, "lint-plan's absence from the red is not read as fixed");
  const judgment = rows.find(row => row.site === "fix-strike" && Array.isArray(row.pending_checks));
  assert.deepEqual(judgment?.pending_checks, ["lint-plan", "types"], "the judgment's row names what its input saw");
});

test("the fix rung names no pending check when every one reported or the list cannot be read", async t => {
  const cases: [string, () => Promise<RollupCheckEntry[]>, boolean][] = [
    ["every check reported", async () => settled, true],
    ["the checks cannot be read", async () => { throw new Error("fixture outage"); }, true],
    ["the repository has no required list", async () => partial, false],
  ];
  for (const [name, read, contract] of cases) await t.test(name, async child => {
    const { input, rows } = await judgedByRung(child, read, contract);
    assert.equal(input.pendingChecks, undefined);
    assert.equal(rows.some(row => "pending_checks" in row), false);
  });
});

test("after a CI wait that timed out, the judge hears that CI is pending when the names cannot be read", async t => {
  const { input } = await judgedByRung(t, async () => partial, false, true);
  assert.deepEqual(input.pendingChecks, ["CI"]);
  const named = await judgedByRung(t, async () => partial, true, true);
  assert.deepEqual(named.input.pendingChecks, ["lint-plan", "types"], "a list that can be read names the checks instead");
});

test("a required list that cannot be located leaves the judge asked and the failed read on record", async t => {
  const { input, rows } = await judgedByRung(t, async () => partial, true, false, false);
  assert.equal(input.pendingChecks, undefined);
  const failed = rows.filter(row => row.step === "fix.gate_read_error");
  assert.deepEqual(failed.map(row => row.read), ["pending_checks"], "the rollup read that guards the round is not reported as failed");
});

test("rmd fix tells its judge which required checks have not reported on the head", async t => {
  const { config, ledgerPath } = ciWorkflows(t), judged: FixProgressInput[] = [], rows: Row[] = [];
  const livePr = { number: PR, html_url: prUrl, state: "open", draft: false, title: "fixture", body: `Remudero-Task: ${TASK}`,
    head: { sha: HEAD, ref: `run-${TASK}-1`, repo: { full_name: `${owner}/${repo}` } }, base: { ref: "main" }, mergeable_state: "clean",
    commits: 1, changed_files: 1, updated_at: new Date().toISOString() };
  let view: OpenPrView | undefined;
  const judge: FixProgressJudge = async input => { judged.push(input); return undefined; };
  await fixCommand([String(PR), "--repo", repo], {
    config, self: { owner, repo: "remudero" }, readRequiredContexts: () => ["build"], contributorAdmission: async () => {},
    fetch: args => {
      const path = args.at(-1) ?? "";
      if (path.endsWith(`/pulls/${PR}`)) return livePr;
      if (path.includes("/check-runs?")) return { check_runs: partial.map(entry => ({ ...entry, status: entry.status!.toLowerCase(),
        ...(entry.conclusion ? { conclusion: entry.conclusion.toLowerCase() } : {}) })) };
      return path.endsWith("/status") ? { statuses: [] } : [];
    },
    route: async (state, pr) => {
      view = { ...pr, priorStrikes: 1, ciFailures: [{ name: "build", logTail: "not ok 1 - red" }] };
      return routeFix(state, view, { ledgerPath, ledgerLines: () => priorRound, log: (step, fields) => { rows.push({ step, ...fields }); },
        dispatchFix: async () => assert.fail("no round may start without a judgment"), escalate: async () => assert.fail("no escalation expected"),
        fixProgressJudge: judge });
    },
  }, { workerBoundaryStack: { loadedModule: undefined }, buildSweepEffects: () => ({}) } as unknown as FixCommandHost);
  assert.ok(view, "the command resolved the pull request");
  assert.deepEqual(view.pendingRequiredChecks, ["types"], "the list that hand-offs and merges wait on is unchanged");
  assert.deepEqual(judged[0]?.pendingChecks, ["lint-plan", "types"]);
  assert.equal(judged[0]?.rounds.at(-1)?.redAfterPartial, true);
  assert.deepEqual(rows.find(row => row.step === "fix.progress_judged")?.pending_checks, ["lint-plan", "types"]);
});
