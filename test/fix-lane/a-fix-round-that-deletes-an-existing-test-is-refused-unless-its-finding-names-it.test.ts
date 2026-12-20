import assert from "node:assert/strict";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { harnessCommitForShellLessWorker, runFixRung } from "#test/helpers/run-task-test.js";

const TASK = "W1-T15091";
const PR = "https://github.com/craigoley/remudero/pull/21035";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const FIRST = "test/sweep/first.test.ts";
const SECOND = "test/sweep/second.test.ts";
const FIXTURE = "test/sweep/fixture.json";

async function fixRound(t: TestContext, options: {
  deleted: string[]; criterion?: string; workerCommits?: boolean; inherited?: string;
  findings?: { path: string; criterion?: number; verified?: boolean }[];
  moved?: { from: string; to: string };
}) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "test-deletion" });
  const { deleted, criterion, findings = [], workerCommits, inherited, moved } = options;
  const files = [...new Set([...deleted, ...(inherited ? [inherited] : [])])];
  if (moved) files.push(moved.from);
  if (findings.length > 0) {
    repo.git("branch", "main");
    writeFileSync(join(repo.dir, "README.md"), "The PR still changes a file after the test is removed.\n");
    repo.git("add", "--", "README.md");
  }
  for (const path of files) {
    mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
    writeFileSync(join(repo.dir, path), path.endsWith(".ts")
      ? `import { test } from "node:test";\ntest(${JSON.stringify(path)}, () => {});\n` : "{}\n");
  }
  repo.git("add", "--", ...files);
  repo.git("commit", "-m", "seed files");
  if (findings.length === 0) repo.git("branch", "main");
  if (inherited) {
    repo.git("checkout", "main");
    repo.git("rm", "--", inherited);
    repo.git("commit", "-m", "retire a test on main");
    repo.git("checkout", branch);
    repo.git("commit", "--allow-empty", "-m", "PR branch diverges from main");
  }
  repo.git("update-ref", "refs/remotes/origin/main", "main");
  const base = repo.git("rev-parse", "HEAD");
  const rows: Array<Record<string, unknown>> = findings.map(({ path, criterion = 1, verified = true }, index) => {
    const status = verified ? "verified" : "unsupported";
    return {
      step: "review.finding", task_id: TASK, pr_url: PR, head_sha: base,
      finding_id: String(index).padStart(64, "0"), criterion_index: criterion, category: "wiring", severity: "medium", capture_state: status,
      mechanism: "a retired behavior has a dedicated test", remedy: null,
      anchor: { path, line: verified ? 2 : 99, kind: "changed", status, evidenceDigest: "b".repeat(64) },
    };
  });
  const pushes: string[] = [];
  const harnessCommits: string[] = [];
  let spawned = false;
  const review = (headSha: string, met: boolean) => ({
    headSha, state: met ? "success" as const : "failure" as const, reviewerOutcome: met ? "pass" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [
      { claim: "retired behavior is removed", proof: "unit test: another behavior", met,
        reason: criterion ?? "retired behavior still exists", proof_exec: "not_executable" as const },
      { claim: "the other behavior is preserved", proof: "unit test: retained behavior", met: true,
        reason: "already holds", proof_exec: "not_executable" as const },
    ],
  });
  const workerPaths = moved ? [...deleted, moved.from, moved.to] : deleted;
  const commit = () => {
    repo.git("add", "--", ...workerPaths);
    repo.git("commit", "-m", "fix(review): retire old behavior");
    return repo.git("rev-parse", "HEAD");
  };
  await runFixRung({
    taskId: TASK, runId: "test-deletion-round",
    task: { id: TASK, title: "Retire old behavior", files: moved ? [...files, moved.to] : files, acceptance: [] },
    prUrl: PR, branch, worktreePath: repo.dir, initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: !workerCommits } } as Parameters<typeof runFixRung>[0]["config"],
    budgetUsd: 10, strikeCap: 1, initialReview: review(base, false),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async () => {
        if (!spawned) {
          spawned = true;
          if (inherited) repo.git("merge", "--no-commit", "--no-ff", "main");
          for (const path of deleted) unlinkSync(join(repo.dir, path));
          if (moved) renameSync(join(repo.dir, moved.from), join(repo.dir, moved.to));
          if (workerCommits) commit();
        }
        return {
          sessionId: "test-deletion-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): retire old behavior",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        };
      },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => review(repo.git("rev-parse", "HEAD"), true),
      push: (_cwd, _branch, sha) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => rows.push({ step, task_id: TASK, run_id: "test-deletion-round", ts: new Date().toISOString(), ...extra }),
      say: () => {}, account: (result) => result,
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          const sha = commit();
          harnessCommits.push(sha);
          return { committed: true, sha, undeclared: [] };
        },
        ahead: () => 1,
      }),
    },
  });
  const refusal = rows.find((row) => row.step === "fix.commit_refused");
  return {
    refusal,
    pushes,
    harnessCommits,
    committedPaths: repo.git("show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean),
  };
}

test("W1-T15091 criterion 1: a round that deletes an unnamed test file is refused and names it", async (t) => {
  const run = await fixRound(t, {
    deleted: [FIRST, SECOND], criterion: "Retire test/other/first.test.ts",
    findings: [{ path: FIRST, verified: false }, { path: SECOND, criterion: 2 }],
  });
  assert.deepEqual(run.pushes, []);
  assert.deepEqual(run.harnessCommits, []);
  assert.equal(run.refusal?.reason, `fix-round-test-deletion: the round deletes test files its answered review evidence does not name: ${FIRST}, ${SECOND}`);
});

test("a worker-owned commit is refused when the finding names only one of its deleted tests", async (t) => {
  const run = await fixRound(t, { deleted: [FIRST, SECOND], findings: [{ path: FIRST }], workerCommits: true });
  assert.deepEqual(run.pushes, []);
  assert.equal(run.refusal?.reason, `fix-round-test-deletion: the round deletes test files its answered review evidence does not name: ${SECOND}`);
});

test("the deletion lands when a verified finding or an unmet criterion names the file", async (t) => {
  for (const evidence of [{ findings: [{ path: FIRST }] }, { criterion: `Retire \`${FIRST}\` with its feature` }]) {
    const run = await fixRound(t, { deleted: [FIRST], ...evidence });
    assert.equal(run.refusal, undefined);
    assert.deepEqual(run.pushes, run.harnessCommits);
    assert.equal(run.pushes.length, 1);
    assert.deepEqual(run.committedPaths, [FIRST]);
  }
});

test("W1-T5532: test admission includes a deletion named by an unmet criterion", async (t) => {
  const run = await fixRound(t, { deleted: [FIRST], criterion: `Retire \`${FIRST}\` with its feature` });
  assert.equal(run.refusal, undefined);
  assert.deepEqual(run.pushes, run.harnessCommits);
  assert.equal(run.pushes.length, 1);
  assert.deepEqual(run.committedPaths, [FIRST]);
});

test("a test deleted by main and a non-test fixture deleted by the worker can land together", async (t) => {
  const run = await fixRound(t, { deleted: [FIXTURE], inherited: FIRST });
  assert.equal(run.refusal, undefined);
  assert.deepEqual(run.pushes, run.harnessCommits);
  assert.equal(run.pushes.length, 1);
});

test("an unstaged test rename still lands without a named deletion", async (t) => {
  const run = await fixRound(t, { deleted: [], moved: { from: FIRST, to: "test/sweep/renamed.test.ts" } });
  assert.equal(run.refusal, undefined);
  assert.deepEqual(run.pushes, run.harnessCommits);
  assert.equal(run.pushes.length, 1);
});
