import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T17482";
const fixturePath = "test/permission-fixture.test.ts";
const censusPath = "test/host-capability-fixtures.test.ts";
const key = `${censusPath}#DECLARED`;
const request = `FIX_OUTCOME: NEEDS_SCOPE ${key}`;
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
// Spelled in two parts: the host-capability census reads this file too, and this text is a sample, not a denied mode.
const denied = ["0o", "000"].join("");
const before = `import { chmodSync } from 'node:fs';\nexport const deny = path => chmodSync(path, ${denied});\n`;
const repaired = "import { readFileSync } from 'node:fs';\nimport assert from 'node:assert/strict';\n" +
  "export const deny = directory => assert.throws(() => readFileSync(directory), { code: 'EISDIR' });\n";

async function round(t: TestContext, reports: string[], files = [fixturePath], repair = false) {
  const repo = gitRepo({ scope: t, kind: "host-census-retry" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put(fixturePath, before);
  put(censusPath, "export const DECLARED = [];\n");
  put("plan/tasks.yaml", "[]\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(fixturePath, before + "// initial PR edit\n");
  repo.git("commit", "-qam", "initial PR edit");
  const initialHead = repo.git("rev-parse", "HEAD");
  const rows: Array<Record<string, unknown>> = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  const issues: string[] = [];
  const review = {
    state: "failure" as const, criteria: [], summary: "host census red", headSha: initialHead,
    reviewerOutcome: "failure", capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
  };
  const unexpectedWrite = () => assert.fail("no scope amendment may be written");
  const result = await runFixRung({
    taskId, runId: "host-census-retry", task: { id: taskId, title: "repair host fixture", files },
    prUrl: "https://github.com/acme/remudero/pull/7", branch: `run-${taskId}-1`, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: join(repo.dir, ".git"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    ciFailures: [{ name: "host-capability-fixtures", logTail: `UNDECLARED host-capability fixture: chmod ${denied} in ${fixturePath}` }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async ({ prompt }) => {
        const text = reports[prompts.length];
        assert.ok(text, "unexpected worker dispatch");
        prompts.push(prompt);
        if (repair && prompts.length === 2) put(fixturePath, repaired);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      scopeDeclaredAtCatalogMain: async (_id, paths) => ({ declared: [], undeclared: [...paths], commit: "main" }),
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => ({ path: `plan/tasks.d/${taskId}.yaml`, text: `- id: ${taskId}\n  files: [${files.join(", ")}]\n` }),
        lookupIdentity: () => undefined, probeExisting: unexpectedWrite, worktreePathFor: unexpectedWrite,
        worktreeAdd: unexpectedWrite, worktreeRemove: unexpectedWrite, writeFile: unexpectedWrite,
        gitAdd: unexpectedWrite, gitCommit: unexpectedWrite, gitPush: unexpectedWrite, createPr: unexpectedWrite,
        recordIdentity: unexpectedWrite, updateBranch: unexpectedWrite,
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => files,
      readPrConversation: async () => ({ body: "", instructions: [] }),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      push: (_path, _ref, head) => { pushes.push(head ?? repo.git("rev-parse", "HEAD")); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? initialHead,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: pushes.at(-1) ?? initialHead }),
      issues: { create: (_title, body) => { issues.push(body); return "https://github.com/acme/remudero/issues/1"; }, listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: result => result,
    },
  });
  return { rows, prompts, pushes, issues, result, repo, initialHead };
}

test("W1-T17482: fix-lane-commit-refused-non-test-paths-need-scope-test-path-test-host-capability-fixtures clears without a person", async t => {
  const f = await round(t, [request, "FIX_OUTCOME: FIXED"], [fixturePath], true);
  assert.equal(f.result.outcome, "fixed");
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[1]!, /no exception scope has been granted/);
  assert.match(f.prompts[1]!, /EISDIR or ENOTDIR/);
  assert.match(f.prompts[1]!, /Keep the unhealthy-arm assertion/);
  assert.equal(f.rows.filter(row => row.step === "fix.scope_amendment" && row.outcome === "host-capability-retry").length, 1);
  assert.deepEqual(f.rows.filter(row => row.step === "fix.commit_refused"), []);
  assert.equal(f.pushes.length, 1);
  assert.deepEqual(f.issues, []);
  assert.equal(f.repo.git("show", `HEAD:${fixturePath}`), repaired.trim());
  assert.equal(f.repo.git("diff", "--name-only", f.initialHead, "HEAD"), fixturePath);
  assert.equal(f.repo.git("show", `HEAD:${censusPath}`), "export const DECLARED = [];");
});

test("W1-T17482: fix-lane-commit-refused-non-test-paths-need-scope-test-path-test-host-capability-fixtures leaves other blockers held", async t => {
  for (const [name, reports, files] of [
    ["repeated request", [request, request], [fixturePath]],
    ["other census key", [`FIX_OUTCOME: NEEDS_SCOPE ${censusPath}#OTHER`], [fixturePath]],
    ["mixed scope", [`${request},src/other.ts`], [fixturePath]],
    ["plan-only scope", [request], ["plan/tasks.yaml"]],
  ] as const) {
    await t.test(name, async t => {
      const f = await round(t, [...reports], [...files]);
      assert.equal(f.result.outcome, "stood_down");
      assert.equal(f.result.reason, "non-test paths need scope");
      assert.equal(f.prompts.length, reports.length);
      assert.deepEqual(f.pushes, []);
      assert.equal(f.repo.git("rev-parse", "HEAD"), f.initialHead);
      assert.equal(f.rows.findLast(row => row.step === "fix.scope_amendment")?.reason, "test-path");
      assert.equal(f.rows.filter(row => row.step === "fix.scope_amendment" && row.outcome === "host-capability-retry").length,
        name === "repeated request" ? 1 : 0);
    });
  }
});
