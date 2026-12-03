import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { worktreeAdd } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

test("W1-T11038: fix-lane-commit-refused-non-test-paths-need-scope-shard-drifted-the-amendment-base-differ clears without a person", async (t) => {
  const taskId = "W1-T11038";
  const repo = gitRepo({ scope: t });
  const origin = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const planPath = "plan/tasks.yaml";
  const needed = "src/needed.ts";
  mkdirSync(join(repo.dir, "plan"));
  mkdirSync(join(repo.dir, "src"));
  const setFiles = (files: string[]) => {
    writeFileSync(join(repo.dir, planPath), `- id: ${taskId}\n  files: [${files.join(", ")}]\n`);
    repo.git("add", planPath);
    repo.git("commit", "-qm", "update task scope");
    return repo.git("rev-parse", "HEAD");
  };
  const headSha = setFiles(["src/fix.ts"]);
  repo.addRemote("origin", origin.dir);
  repo.git("push", "origin", "main");
  const concurrentFiles = ["src/concurrent-first.ts", "src/concurrent-second.ts"];
  const advances = concurrentFiles.map((_, index) => setFiles(["src/fix.ts", ...concurrentFiles.slice(0, index + 1)]));
  repo.git("push", "origin", "main:prepared-advances");
  repo.git("checkout", "--detach", headSha);

  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review: ReviewVerdict & { headSha: string; reviewerOutcome: "failure" } = {
    state: "failure", criteria: [{ claim: "repair", proof: "unit test: repair", met: false,
      reason: "broken", proof_exec: "not_executable" }],
    summary: "broken", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false,
    planOnly: false, headSha, reviewerOutcome: "failure",
  };
  const rows: Record<string, unknown>[] = [];
  const openIssue = t.mock.fn(() => "https://github.com/acme/repo/issues/1");
  let cuts = 0;
  let amendedFiles: string[] | undefined;
  const result = await runFixRung({
    taskId, task: { id: taskId, title: "repair", files: ["src/fix.ts"] }, runId: "scope-drift-fixture",
    prUrl: "https://github.com/acme/repo/pull/42", branch: `run-${taskId}-1`, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review,
    reviewBase: { owner: "acme", repo: "repo", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        writeFileSync(join(repo.dir, needed), "needed repair\n");
        return {
          text: `FIX_OUTCOME: NEEDS_SCOPE ${needed}`, blocks: [], sessionId: "fix", costUsd: 0,
          numTurns: 1, subtype: "success", isError: false, apiError: false, permissionDenials: [],
          childEnvKeys: [], tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          stderr: "", model: "sonnet", effort: "medium", compactionEvents: [], qualitySuspect: false,
          modelUsage: {}, provider: "codex",
        };
      },
      scopeAmendmentPortsIo: {
        worktreeAddFn: (repoDir, path, branch, base, deps) => {
          // Model a merge arriving after the shard read and before Git fetches the amendment base.
          const advance = advances[cuts++];
          if (advance) origin.git("update-ref", "refs/heads/main", advance);
          worktreeAdd(repoDir, path, branch, base, deps);
        },
        gitPushFn: (_path, _branch, sha) => {
          amendedFiles = parse(repo.git("show", `${sha}:${planPath}`))[0].files;
          const amendmentBase = repo.git("rev-parse", `${sha}^`);
          const baseFiles = parse(repo.git("show", `${amendmentBase}:${planPath}`))[0].files;
          assert.deepEqual(amendedFiles, [...baseFiles, needed]);
        },
        probeExistingPlanPrFn: () => undefined,
        assertLiveWriteAllowedFn: () => {},
        createPlanPrRestFn: () => ({ prUrl: "https://github.com/acme/repo/pull/99", prNumber: 99 }),
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      push: () => assert.fail("implementation must wait for the scope amendment"),
      waitForCiGreen: async () => assert.fail("no CI wait before scope merges"),
      runReview: async () => review,
      issues: { create: openIssue, listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ step, ...extra }); }, say: () => {}, account: (r) => r,
    },
  }, fixCommandHost());

  const outcomes = rows.filter((row) => row.step === "fix.scope_amendment" || row.step === "fix.commit_refused");
  assert.equal(result.reason, "awaiting scope amendment merge", JSON.stringify(outcomes));
  assert.ok(cuts > 0, "the amendment must race a real update to main");
  assert.ok(amendedFiles?.includes(needed), "the amendment must grant the requested file");
  assert.equal(outcomes.some((row) => row.step === "fix.commit_refused"), false);
  assert.equal(openIssue.mock.callCount(), 0);
});
