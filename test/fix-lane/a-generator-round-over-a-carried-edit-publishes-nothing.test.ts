/**
 * W1-T15825 — INVARIANT generator-round-never-publishes-carried-edit: a generator round publishes only
 * generator-written paths; a carried source edit the generator rewrites is never published through the
 * recovery path, and the round stands down to the ordinary strike. Real git, real digest snapshot and
 * real commit; only the generator script and the push are injected.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { carriedSourceEditDigests, commitGeneratorOutputViaGit, runFixRung, runGeneratorFixForCiFailures } from "#test/helpers/run-task-test.js";

const runTask = { carriedSourceEditDigests, commitGeneratorOutputViaGit, runFixRung, runGeneratorFixForCiFailures } as unknown as {
  carriedSourceEditDigests(cwd: string): Map<string, string>;
  commitGeneratorOutputViaGit(opts: { cwd: string; message: string; carried?: ReadonlyMap<string, string> }): { sha: string; changed: boolean };
  runFixRung: (opts: Record<string, unknown>) => Promise<unknown>;
  runGeneratorFixForCiFailures: (opts: Record<string, unknown>) => Promise<{
    applied: boolean; generators: string[]; commitSha?: string; carriedOverlap?: string[]; escalate?: unknown;
  }>;
};

const SCRIPTS = { "docs-index": "node scripts/docs-index.mjs", "docs-index:check": "node scripts/docs-index.mjs --check" };
const FAILURES = [{ name: "docs-index-check", logTail: "Run 'npm run docs-index' and commit the result." }];

function seed() {
  const repo = gitRepo({ kind: "t15825-generator-round" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  writeFileSync(join(repo.dir, "src.txt"), "base\n", "utf8");
  writeFileSync(join(repo.dir, "generated.txt"), "old\n", "utf8");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "base");
  // The worker's refused edit, left dirty before the generator runs.
  writeFileSync(join(repo.dir, "src.txt"), "refused edit\n", "utf8");
  return repo;
}

async function round(generatorWrites: Record<string, string>) {
  const repo = seed();
  const headBefore = repo.git("rev-parse", "HEAD");
  const pushes: string[] = [];
  const scripts: string[] = [];
  const result = await runTask.runGeneratorFixForCiFailures({
    failures: FAILURES, scripts: SCRIPTS, worktreePath: repo.dir, taskId: "W1-T15825", branch: "run-W1-T15825-1",
    deps: {
      carriedSourceEditDigests: (cwd: string) => runTask.carriedSourceEditDigests(cwd),
      runScript: async (script: string) => {
        scripts.push(script);
        if (!script.endsWith(":check")) for (const [path, text] of Object.entries(generatorWrites)) writeFileSync(join(repo.dir, path), text, "utf8");
        return { status: 0, stdout: "", stderr: "" };
      },
      commit: (o: { cwd: string; message: string; carried?: ReadonlyMap<string, string> }) => runTask.commitGeneratorOutputViaGit(o),
      push: (o: { expectedHeadSha?: string }) => { pushes.push(String(o.expectedHeadSha)); },
    },
  });
  return { repo, result, pushes, scripts, headBefore };
}

test("W1-T15825 criterion 1: a generator round whose output rewrites a carried refused edit pushes nothing and records the overlap", async () => {
  const { repo, result, pushes, scripts, headBefore } = await round({ "src.txt": "generated over the refused edit\n", "generated.txt": "new\n" });
  assert.deepEqual(scripts, ["docs-index", "docs-index:check"]);
  assert.equal(result.applied, false);
  assert.deepEqual(result.carriedOverlap, ["src.txt"]);
  assert.equal(result.escalate, undefined, "an overlap stands down to the ordinary strike; it is not a generator failure");
  assert.equal(result.commitSha, undefined);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headBefore, "no commit was made");
});

test("W1-T15825 criterion 2: a generator round over an untouched carried edit pushes only the generator's own paths", async () => {
  const { repo, result, pushes } = await round({ "generated.txt": "new\n" });
  assert.equal(result.applied, true);
  assert.equal(result.carriedOverlap, undefined);
  assert.deepEqual(pushes, [result.commitSha]);
  assert.deepEqual(execFileSync("git", ["-C", repo.dir, "show", "--name-only", "--format=", "HEAD"], { encoding: "utf8" }).trim().split("\n"), ["generated.txt"]);
  assert.equal(execFileSync("git", ["-C", repo.dir, "status", "--porcelain=v1"], { encoding: "utf8" }).trimEnd(), " M src.txt", "the refused edit stays dirty and unpublished");
});

async function rungOverlap(wireDigests: boolean) {
  const repo = seed();
  const head = repo.git("rev-parse", "HEAD");
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const pushes: string[] = [];
  let spawns = 0;
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
  const outcome = await runTask.runFixRung({
    taskId: "W1-T15825", runId: "t15825-run", task: { id: "W1-T15825", title: "regenerate the docs index" },
    prUrl: "https://github.com/craigoley/remudero/pull/1", branch: "run-W1-T15825-1", worktreePath: repo.dir,
    initialSessionId: "", mount, settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir }, budgetUsd: 10, strikeCap: 1,
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    initialReview: { state: "failure", criteria: [], testTheater: false, summary: "ci-log dispatch", floorDegraded: false, capped: false,
      keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "sweep-reconstructed-ci-log" },
    ciFailures: FAILURES, requiredContexts: ["ci-gate"],
    deps: {
      spawn: async () => { spawns++; throw new Error("the ordinary strike reached the worker"); },
      waitForCiGreen: async () => "green",
      push: (_cwd: string, _branch: string, sha: string) => { pushes.push(String(sha)); },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => [],
      log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, extra }); },
      say: () => {}, account: (r: unknown) => r,
      packageScripts: SCRIPTS,
      ...(wireDigests ? { carriedSourceEditDigests: (cwd: string) => runTask.carriedSourceEditDigests(cwd) } : {}),
      runGeneratorScript: async (script: string) => {
        if (!script.endsWith(":check")) writeFileSync(join(repo.dir, "src.txt"), "generated over the refused edit\n", "utf8");
        return { status: 0, stdout: "", stderr: "" };
      },
      commitGeneratorOutput: (o: { cwd: string; message: string; carried?: ReadonlyMap<string, string> }) => runTask.commitGeneratorOutputViaGit(o),
    },
  }).catch((error: unknown) => ({ thrown: String(error) }));
  return { rows, pushes, spawns, outcome, repo, head };
}

test("W1-T15825 criterion 1: a generator round whose output rewrites a carried refused edit pushes nothing and records the overlap (rung)", async () => {
  const { rows, pushes, spawns, outcome, repo, head } = await rungOverlap(true);
  const overlap = rows.filter((row) => row.step === "fix.generator_fix_carried_overlap");
  assert.equal(overlap.length, 1);
  assert.deepEqual(overlap[0]?.extra?.paths, ["src.txt"]);
  assert.deepEqual(pushes, []);
  assert.equal(rows.some((row) => row.step === "fix.generator_fix"), false, "an overlap is not a generator fix");
  assert.equal(rows.some((row) => row.step === "fix.generator_fix_escalate"), false, "an overlap is not a generator failure");
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.ok(spawns > 0, `the ordinary strike took the round: ${JSON.stringify(outcome)}`);
});

test("W1-T15825 criterion 1: a generator round whose output rewrites a carried refused edit pushes nothing and records the overlap (rung, host snapshot when the caller wires none)", async () => {
  const { rows, pushes, spawns, outcome, repo, head } = await rungOverlap(false);
  const overlap = rows.filter((row) => row.step === "fix.generator_fix_carried_overlap");
  assert.equal(overlap.length, 1);
  assert.deepEqual(overlap[0]?.extra?.paths, ["src.txt"]);
  assert.deepEqual(pushes, []);
  assert.equal(rows.some((row) => row.step === "fix.generator_fix"), false, "an overlap is not a generator fix");
  assert.equal(rows.some((row) => row.step === "fix.generator_fix_escalate"), false, "an overlap is not a generator failure");
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.ok(spawns > 0, `the ordinary strike took the round: ${JSON.stringify(outcome)}`);
});

test("W1-T15825: a generator round whose dirty-path snapshot cannot be read runs nothing and stands down to the ordinary strike", async () => {
  const repo = seed();
  const head = repo.git("rev-parse", "HEAD");
  const scripts: string[] = [];
  const pushes: string[] = [];
  const result = await runTask.runGeneratorFixForCiFailures({
    failures: FAILURES, scripts: SCRIPTS, worktreePath: repo.dir, taskId: "W1-T15825", branch: "run-W1-T15825-1",
    deps: {
      carriedSourceEditDigests: () => { throw new Error("git status failed"); },
      runScript: async (script: string) => { scripts.push(script); return { status: 0, stdout: "", stderr: "" }; },
      commit: () => runTask.commitGeneratorOutputViaGit({ cwd: repo.dir, message: "never" }),
      push: (o: { expectedHeadSha?: string }) => { pushes.push(String(o.expectedHeadSha)); },
    },
  });
  assert.equal(result.applied, false);
  assert.match(String((result.escalate as { detail: string }).detail), /snapshot is unreadable: git status failed/);
  assert.deepEqual(scripts, []);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
});
