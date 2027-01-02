import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T20775";
const planPath = "plan/tasks.yaml";
const needed = "src/needed.ts";
const record = (files: string[], extra = "") => `- id: ${taskId}\n  type: implement\n  title: repair\n  repo: repo\n  depends_on: []\n  risk: high\n  verify: auto\n  files: [${files.join(", ")}]\n${extra}`;

type Failure = "moved" | "thrown" | "waiting" | "other";

async function attemptScope(t: TestContext, failures: number, failure: Failure = "moved", blocker = "landing") {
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
  const headSha = commitRecord("[]\n");
  repo.addRemote("origin", origin.dir);
  repo.git("push", "origin", "main");

  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review: ReviewVerdict & { headSha: string; reviewerOutcome: "failure" } = {
    state: "failure", criteria: [{ claim: "repair", proof: "unit test: repair", met: false,
      reason: "broken", proof_exec: "not_executable" }],
    summary: "broken", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false,
    planOnly: false, headSha, reviewerOutcome: "failure",
  };
  mkdirSync(join(repo.dir, "state"));
  writeFileSync(join(repo.dir, "state/plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: [] }));
  const rows: Record<string, unknown>[] = [];
  const openIssue = t.mock.fn(() => "https://github.com/acme/repo/issues/1");
  let cuts = 0;
  const result = await runFixRung({
    taskId, task: { id: taskId, title: "repair", files: ["src/fix.ts"] }, runId: "ops-refusal-fixture",
    prUrl: "https://github.com/acme/repo/pull/42", branch: `run-${taskId}-1`, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review,
    reviewBase: { owner: "acme", repo: "repo", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        writeFileSync(join(repo.dir, needed), "needed repair\n");
        return {
          text: `FIX_OUTCOME: NEEDS_SCOPE ${blocker === "instrument" ? "scripts/source-size-baseline.json" : needed}`, blocks: [], sessionId: "fix", costUsd: 0,
          numTurns: 1, subtype: "success", isError: false, apiError: false, permissionDenials: [],
          childEnvKeys: [], tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          stderr: "", model: "sonnet", effort: "medium", compactionEvents: [], qualitySuspect: false,
          modelUsage: {}, provider: "codex",
        };
      },
      scopeAmendmentPortsIo: { probeExistingPlanPrFn: () => undefined, assertLiveWriteAllowedFn: () => {} },
      opsScopeAmendment: {
        catalogLookup: { opsSnapshot: { outcome: "ok", counts: { treeEntries: 0, shards: 1, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 },
          plan: mergePlanBlobs([{ label: "tasks.yaml", text: record(["src/fix.ts"]) }]) },
          readLastGood: async () => ({ outcome: "none", reason: "no_record" }) },
        io: {
          destination: () => ({ outcome: "named", owner: "acme", repo: "ops", checkoutDir: repo.dir, kinds: [] }),
          readRecord: async () => ({ path: planPath, text: record(["src/fix.ts"]), pin: headSha }),
          land: async () => {
            cuts++;
            const failed = cuts <= failures;
            if (failed && failure === "thrown") {
              throw new Error("ENOENT: no such file or directory, open 'state/task-files-landing-pending/plan/tasks.yaml'");
            }
            return { landed: failed ? [] : [planPath], prUrl: "https://github.com/acme/ops/pull/99",
              refused: [], waiting: failed ? [planPath] : [], setAside: [], pushed: !failed,
              ...(failed && failure === "moved" ? { error: "origin/main moved another record during the plan preflight" } : {}),
              ...(failed && failure === "other" ? { error: "ops-status-source-moved: changed since the pin" } : {}) };
          },
        },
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
  return { result, outcomes, cuts, openIssue };
}

test("W1-T20775: fix-lane-commit-refused-non-test-paths-need-scope-ops-landing-failed clears without a person", async t => {
  for (const failure of ["moved", "thrown"] as const) {
    const f = await attemptScope(t, 1, failure);
    assert.equal(f.cuts, 2, JSON.stringify(f.outcomes));
    assert.equal(f.result.reason, "awaiting scope amendment merge");
    assert.equal(f.outcomes.at(-1)?.outcome, "created");
    assert.equal(f.openIssue.mock.callCount(), 0);
  }
});

test("W1-T20775: fix-lane-commit-refused-non-test-paths-need-scope-ops-landing-failed leaves other blockers held", async t => {
  const instrument = await attemptScope(t, 0, "moved", "instrument");
  assert.equal(instrument.cuts, 0);
  assert.equal(instrument.result.outcome, "stood_down");
  assert.equal(instrument.result.reason, "instrument scope need escalated");

  const waiting = await attemptScope(t, Infinity, "waiting");
  assert.equal(waiting.cuts, 1, JSON.stringify(waiting.outcomes));
  assert.equal(waiting.result.reason, "non-test paths need scope");
  assert.equal(waiting.outcomes.at(-1)?.scope_amendment_refusal, "ops-landing-waiting");

  const other = await attemptScope(t, Infinity, "other");
  assert.equal(other.cuts, 1, JSON.stringify(other.outcomes));
  assert.equal(other.result.reason, "non-test paths need scope");
});

test("W1-T20775: fix-lane-commit-refused-non-test-paths-need-scope-ops-landing-failed still refuses while its cause is real", async t => {
  const f = await attemptScope(t, Infinity);
  assert.equal(f.cuts, 2, JSON.stringify(f.outcomes));
  assert.equal(f.result.reason, "non-test paths need scope");
  assert.equal(f.outcomes.at(-1)?.scope_amendment_refusal, "ops-landing-failed");
});
