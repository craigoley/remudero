import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { worktreeAdd } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T11038";
const planPath = "plan/tasks.yaml";
const needed = "src/needed.ts";
const record = (files: string[], extra = "") => `- id: ${taskId}\n  files: [${files.join(", ")}]\n${extra}`;

/** Runs one fix round whose NEEDS_SCOPE amendment races main: every amendment cut lands the next of `advances`
 *  (task-record texts) on origin/main after the writer read the shard and before Git fetches the amendment base. */
async function raceScopeAmendment(t: TestContext, advances: readonly string[]) {
  const repo = gitRepo({ scope: t });
  const origin = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  mkdirSync(join(repo.dir, "plan"));
  mkdirSync(join(repo.dir, "src"));
  const commitRecord = (text: string) => {
    writeFileSync(join(repo.dir, planPath), text);
    repo.git("add", planPath);
    repo.git("commit", "-qm", "update task record");
    return repo.git("rev-parse", "HEAD");
  };
  const headSha = commitRecord(record(["src/fix.ts"]));
  repo.addRemote("origin", origin.dir);
  repo.git("push", "origin", "main");
  const advanceShas = advances.map(commitRecord);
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
  const pushed: Array<{ files: string[]; baseText: string }> = [];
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
          const advance = advanceShas[cuts++];
          if (advance) origin.git("update-ref", "refs/heads/main", advance);
          worktreeAdd(repoDir, path, branch, base, deps);
        },
        gitPushFn: (_path, _branch, sha) => {
          pushed.push({ files: parse(repo.git("show", `${sha}:${planPath}`))[0].files,
            baseText: repo.git("show", `${sha}^:${planPath}`) });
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
  // A scope_amendment row with no outcome only marks the ask starting; the decisions carry an outcome.
  const outcomes = rows.filter((row) => (row.step === "fix.scope_amendment" && row.outcome) || row.step === "fix.commit_refused");
  return { result, outcomes, cuts, pushed, openIssue };
}

test("W1-T11038: fix-lane-commit-refused-non-test-paths-need-scope-shard-drifted-the-amendment-base-differ clears without a person", async (t) => {
  const concurrent = ["src/concurrent-first.ts", "src/concurrent-second.ts"];
  const advances = concurrent.map((_, index) => record(["src/fix.ts", ...concurrent.slice(0, index + 1)]));
  const { result, outcomes, cuts, pushed, openIssue } = await raceScopeAmendment(t, advances);

  assert.equal(result.reason, "awaiting scope amendment merge", JSON.stringify(outcomes));
  assert.equal(cuts, 1, "the first ask must clear the race, not a lucky retry");
  assert.equal(pushed.length, 1);
  // The amendment is cut from the raced base and keeps the grant that merged there, appending only the asked path.
  assert.equal(pushed[0]!.baseText, advances[0]!.trimEnd(), "the fixture's git() trims its output");
  assert.deepEqual(pushed[0]!.files, ["src/fix.ts", "src/concurrent-first.ts", needed]);
  assert.deepEqual(outcomes.map((row) => [row.step, row.outcome, row.reason]), [["fix.scope_amendment", "created", undefined]]);
  assert.equal(openIssue.mock.callCount(), 0);
});

test("W1-T11038: a drift beyond a concurrent files grant still refuses the amendment", async (t) => {
  const grown = ["src/fix.ts", "src/concurrent.ts"];
  // Each case lands two such changes, so the fix lane's fresh-read retry races one as well.
  for (const [label, advances] of [
    ["the base dropped an observed path", [record(["src/other.ts"]), record(["src/another.ts"])]],
    ["the base changed another field of the record",
      [record(grown, "  verify: human\n"), record(grown, "  verify: human\n  priority: 2\n")]],
    ["the base changed the shard outside the record", [`# re-ruled on main\n${record(grown)}`, `# twice\n# re-ruled on main\n${record(grown)}`]],
  ] as const) {
    await t.test(label, async (sub) => {
      const { result, outcomes, cuts, pushed } = await raceScopeAmendment(sub, advances);
      assert.deepEqual(pushed, [], "nothing is written over a record that changed in a way that matters");
      assert.equal(cuts, 2, "both the ask and its retry raced the base");
      assert.deepEqual(outcomes.filter((row) => row.step === "fix.scope_amendment").map((row) => [row.reason, row.detail]),
        [0, 1].map(() => ["shard-drifted", "the amendment base differs from the observed task shard"]));
      assert.equal(outcomes.find((row) => row.step === "fix.commit_refused")?.scope_amendment_refusal, "shard-drifted");
      assert.equal(result.reason, "non-test paths need scope");
    });
  }
});
