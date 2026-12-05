/**
 * W1-T15277 criterion 5: the fix rung's NEEDS_SCOPE branch reads the task record at catalog main through one named
 * function, scopeDeclaredAtCatalogMain, before it asks the amendment writer. The rung takes that function as a deps
 * seam; this suite records each call to it and the order of the rung's own scope rows.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runFixRung, type FixRungOptions } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { ScopeAtCatalogMain } from "#src/lib/fix-outcome.js";
import type { OpenIssue } from "#src/lib/escalate.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T900530";
const kept = "src/kept.ts";
const asked = "src/asked.ts";
const branch = `run-${taskId}-1`;
const prUrl = "https://github.com/acme/remudero/pull/8";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const contract = [{ claim: "the red is repaired", proof: `grep: repaired in ${kept}` }];

/** One public-task fix rung whose worker answers NEEDS_SCOPE for `asked` once, then FIXED. */
async function scopeRound(t: TestContext, roundFiles: string[], atMain: ScopeAtCatalogMain) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const path of [kept, asked]) put(path, "original\n");
  put("plan/tasks.yaml", "[]");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  put(kept, "initial PR edit\n");
  repo.git("commit", "-qam", "initial PR edit");
  repo.git("push", "-q", "origin", branch);
  const state = join(repo.dir, ".git", "state");
  mkdirSync(state);
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);

  const events: string[] = [];
  const reads: Array<[string, string[]]> = [];
  const rows: Array<Record<string, unknown>> = [];
  const issues: OpenIssue[] = [];
  const reports = [`FIX_OUTCOME: NEEDS_SCOPE ${asked}`, "FIX_OUTCOME: FIXED"];
  const refused = () => assert.fail("the fixture's amendment writer refuses before any write");
  const review = {
    state: "failure", criteria: [{ ...contract[0]!, met: false, reason: "red", proof_exec: "not_executable" }],
    summary: "red", headSha: remoteHead(), reviewerOutcome: "failure", capped: false, floorDegraded: false,
    keywordOnly: false, planOnly: false, testTheater: false,
  } satisfies FixRungOptions["initialReview"];
  let call = 0;
  await runFixRung({
    taskId, runId: "scope-read-order", task: { id: taskId, title: "repair the fixture", catalog: "public", files: roundFiles, acceptance: contract },
    prUrl, branch, worktreePath: repo.dir, initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: join(repo.dir, ".git"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review, guardRoundHead: true,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async () => {
        const text = reports[call++];
        assert.ok(text, "unexpected worker round");
        put(text.includes("NEEDS_SCOPE") ? kept : asked, `repaired in round ${call}\n`);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      scopeDeclaredAtCatalogMain: async (id, paths) => {
        events.push("scopeDeclaredAtCatalogMain");
        reads.push([id, [...paths]]);
        return atMain;
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [kept],
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: refused, lookupIdentity: refused, probeExisting: refused,
        worktreePathFor: refused, worktreeAdd: refused, worktreeRemove: refused, writeFile: refused,
        gitAdd: refused, gitCommit: refused, gitPush: refused, createPr: refused,
        recordIdentity: refused, updateBranch: refused,
      },
      push: (_path, ref, head) => { repo.git("push", "-q", "origin", `${head}:refs/heads/${ref}`); },
      readRemoteBranchHead: async () => remoteHead(),
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: remoteHead() }),
      issues: {
        create: (title, body) => {
          const url = `https://github.com/acme/remudero/issues/${issues.length + 1}`;
          issues.push({ number: issues.length + 1, title, body, url });
          return url;
        },
        listOpen: () => issues,
        closeWithComment: () => {},
      },
      ledgerPath: join(state, "ledger.ndjson"),
      log: (step, fields) => {
        rows.push({ step, ...fields });
        if (step === "fix.scope_needed" || step === "fix.scope_amendment") events.push(step);
      },
      say: () => {}, account: result => result,
    },
  }, fixCommandHost());
  return { events, reads, rows };
}

test("W1-T15277 criterion 5: the NEEDS_SCOPE branch reads the record at catalog main through scopeDeclaredAtCatalogMain before it asks the amendment writer", async t => {
  // The record at main lacks the path: the rung reads it first, then asks the amendment writer for exactly that path.
  const undeclared = await scopeRound(t, [kept], { declared: [], undeclared: [asked], commit: "main-commit" });
  assert.deepEqual(undeclared.reads, [[taskId, [asked]]]);
  assert.equal(undeclared.events[0], "scopeDeclaredAtCatalogMain", undeclared.events.join(", "));
  assert.ok(undeclared.events.includes("fix.scope_needed"), undeclared.events.join(", "));
  assert.deepEqual(undeclared.rows.find(row => row.step === "fix.scope_needed")?.paths, [asked]);

  // The record at main and the round's contract both declare the path: the same read answers it, and no one is asked.
  const declared = await scopeRound(t, [kept, asked], { declared: [asked], undeclared: [], commit: "main-commit" });
  assert.deepEqual(declared.reads, [[taskId, [asked]]]);
  assert.ok(!declared.events.includes("fix.scope_needed"), declared.events.join(", "));
  const answered = declared.rows.find(row => row.step === "fix.scope_amendment");
  assert.deepEqual([answered?.outcome, answered?.paths, answered?.record_commit], ["already-declared", [asked], "main-commit"]);
});
