import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T10598";
const generatedDir = "docs";
const baseline = posix.join(generatedDir, "docs-index.json");
const instrument = "scripts/comment-load-baseline.json";
const unrelated = posix.join(generatedDir, "unregistered.json");
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };

async function runRound(t: TestContext, requested: string[], edits: string[], declared = "README.md") {
  const repo = gitRepo({ scope: t, kind: "fix-generated-scope" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  mkdirSync(join(repo.dir, generatedDir));
  mkdirSync(join(repo.dir, "scripts"));
  writeFileSync(join(repo.dir, baseline), "{}\n");
  writeFileSync(join(repo.dir, instrument), "{}\n");
  repo.git("add", "--", baseline, instrument);
  repo.git("commit", "-qm", "seed baseline");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(repo.dir, declared), "PR change\n");
  repo.git("add", "--", declared);
  repo.git("commit", "-qm", "seed PR change");
  const headSha = repo.git("rev-parse", "HEAD");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const pushes: string[] = [];
  const scopeAmendmentWritePorts: ProofAmendmentWritePorts = {
    repoDir: repo.dir, findShard: () => undefined, probeExisting: () => undefined,
    lookupIdentity: () => undefined,
    worktreePathFor: () => assert.fail("unexpected amendment worktree"),
    worktreeAdd: () => assert.fail("unexpected amendment worktree"),
    worktreeRemove: () => assert.fail("unexpected amendment worktree"),
    writeFile: () => assert.fail("unexpected amendment write"),
    gitAdd: () => assert.fail("unexpected amendment write"),
    gitCommit: () => assert.fail("unexpected amendment write"),
    gitPush: () => assert.fail("unexpected amendment push"),
    createPr: () => assert.fail("unexpected amendment PR"),
    recordIdentity: () => assert.fail("unexpected amendment identity"),
    updateBranch: () => assert.fail("unexpected branch update"),
  };
  const review: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
    state: "failure", criteria: [{ claim: "baseline matches source", proof: "unit test: baseline",
      met: false, reason: "red", proof_exec: "not_executable" }],
    summary: "red", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false,
    planOnly: false, headSha, reviewerOutcome: "failure",
  };
  const result = await runFixRung({
    taskId, runId: "scope-fixture", task: { id: taskId, title: "repair baseline", files: [declared] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch: `run-${taskId}-1`,
    worktreePath: repo.dir, initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 1, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        for (const path of edits) writeFileSync(join(repo.dir, path), '{"repaired":true}\n');
        return {
          sessionId: "fix", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${requested.join(",")}`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
          childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        };
      },
      fetchPrDiffFiles: async () => [declared],
      fetchPrBody: async () => "",
      scopeAmendmentWritePorts,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", criteria: [], headSha: repo.git("rev-parse", "HEAD"),
        reviewerOutcome: "success" }),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
      push: (_dir, _branch, sha) => { pushes.push(sha!); },
      issues: { create: () => assert.fail("unexpected operator issue"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {}, account: result => result,
    },
  });
  return { result, repo, headSha, rows, pushes };
}

test("W1-T10598 criterion 1: a saved registered baseline repair proceeds through the fix lane without a scope amendment", async t => {
  const { repo, headSha, rows, pushes } = await runRound(t, [baseline], [baseline]);
  const repairedHead = repo.git("rev-parse", "HEAD");
  assert.notEqual(repairedHead, headSha);
  assert.equal(repo.git("diff", "--name-only", headSha, repairedHead), baseline);
  assert.equal(repo.git("show", `HEAD:${baseline}`), '{"repaired":true}');
  assert.deepEqual(pushes, [repairedHead]);
  assert.equal(rows.some(row => row.step === "fix.scope_needed" || row.step === "fix.commit_refused"), false);
  assert.equal(rows.find(row => row.step === "fix.scope_amendment")?.outcome, "regenerable-admitted");
  assert.equal(rows.find(row => row.step === "fix.done")?.fix_outcome, "FIXED");
});

test("a mixed scope request still requires scope even when its registered baseline is saved", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [baseline, unrelated], [baseline, unrelated]);
  assert.equal(result.reason, "non-test paths need scope");
  assert.ok(rows.some(row => row.step === "fix.scope_needed"));
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("a requested registered baseline without a saved change still requires scope", async t => {
  const { result, repo, headSha, pushes } = await runRound(t, [baseline], []);
  assert.equal(result.reason, "non-test paths need scope");
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("a plan-only fix round keeps the scope boundary for registered documentation", async t => {
  const { result, repo, headSha, pushes } = await runRound(t, [baseline], [baseline], "MASTER-PLAN.md");
  assert.equal(result.reason, "non-test paths need scope");
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("a saved generated repair cannot carry a protected instrument edit past scope review", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [baseline], [baseline, instrument]);
  assert.equal(result.reason, "non-test paths need scope");
  assert.equal(rows.some(row => row.outcome === "regenerable-admitted"), false);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("a registered instrument baseline still requires operator scope approval", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [instrument], [instrument]);
  assert.equal(result.reason, "instrument scope escalation undelivered");
  assert.equal(rows.some(row => row.outcome === "regenerable-admitted"), false);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});
