import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pendingScopeAmendmentFor } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

// A round that needs a path outside its task's files opens an amendment and stands down. These tests move the pull
// request's head between that request and the next round, with real git repositories and the rung's injected ports.

type Row = Record<string, unknown>;
type RungOptions = Parameters<typeof runFixRung>[0];
const taskId = "W1-T14135";
const prUrl = "https://github.com/acme/repo/pull/42";
const amendmentUrl = "https://github.com/acme/repo/pull/99";
const branch = `run-${taskId}-1`;
const granted = "src/lib/rule-suites.ts";
const shardPath = `plan/tasks.d/${taskId}-fixture.yaml`;
const shard = `- id: ${taskId}\n  title: repair\n  repo: remudero\n  type: implement\n  verify: auto\n  files: [src/existing.ts]\n  acceptance:\n    - claim: repaired\n      proof: 'unit test: repaired'\n`;
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const FIXED = "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(scope): repair the admitted file";

function fixture(t: TestContext) {
  const origin = gitRepo({ scope: t, bare: true });
  const repo = gitRepo({ scope: t });
  repo.git("config", "user.name", "scope fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  mkdirSync(join(repo.dir, "plan/tasks.d"), { recursive: true });
  mkdirSync(join(repo.dir, "src/lib"), { recursive: true });
  writeFileSync(join(repo.dir, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(repo.dir, shardPath), shard);
  writeFileSync(join(repo.dir, "src/existing.ts"), "export const existing = 1;\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  repo.addRemote("origin", origin.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  const head = () => repo.git("rev-parse", "HEAD");
  const commit = (path: string, text: string) => {
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", path);
    repo.git("commit", "-qm", `change ${path}`);
    return head();
  };
  commit("src/existing.ts", "export const existing = 2;\n");

  const rows: Row[] = [];
  const spawnedAt: string[] = [];
  let merged = false;
  let identity = false;
  let created = 0;
  let updates = 0;
  let report = `REPORT\nFIX_OUTCOME: NEEDS_SCOPE ${granted}`;
  const ports: ProofAmendmentWritePorts = {
    repoDir: repo.dir, findShard: () => ({ path: shardPath, text: shard }),
    worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: () => {}, gitAdd: () => {},
    gitCommit: () => "amendment", gitPush: () => {}, probeExisting: () => undefined,
    createPr: () => { created++; return { prUrl: amendmentUrl, prNumber: 99 }; },
    worktreePathFor: () => "/amendment",
    lookupIdentity: () => identity ? { amendmentUrl, amendmentNumber: 99, merged } : undefined,
    recordIdentity: () => { identity = true; },
    updateBranch: () => { updates++; return { ok: true }; },
  };
  const reviewAt = (state: "failure" | "success") => ({ state, criteria: state === "success" ? [] : [{ claim: "repaired",
    proof: "unit test: repaired", met: false, reason: "broken", proof_exec: "executed_fail" }], summary: state,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    headSha: head(), reviewerOutcome: state }) as RungOptions["initialReview"];
  /** One invocation of the rung at the worktree's current head, as a later sweep starts it. */
  const round = (files: string[] = ["src/existing.ts"], extra: Partial<RungOptions["deps"]> = {}) => runFixRung({
    guardRoundHead: true, taskId, runId: "scope-round", task: { id: taskId, title: "repair", files },
    prUrl, branch, worktreePath: repo.dir, initialSessionId: "initial", mount,
    settingsFile: join(origin.dir, "settings.json"),
    config: { root: join(origin.dir, "state-root"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: reviewAt("failure"),
    ciFailures: [{ name: "typecheck", logTail: `missing ${granted}` }],
    reviewBase: { owner: "acme", repo: "repo", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      spawn: async () => {
        spawnedAt.push(head());
        writeFileSync(join(repo.dir, granted), `export const round = ${spawnedAt.length};\n`);
        return { text: report, blocks: [], sessionId: "fix", costUsd: 1, numTurns: 1, subtype: "success", isError: false,
          apiError: false, permissionDenials: [], childEnvKeys: [], tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          stderr: "", model: "sonnet", effort: "medium", compactionEvents: [], qualitySuspect: false, modelUsage: {},
          provider: "codex" } as WorkerResult;
      },
      scopeAmendmentWritePorts: ports, fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      push: () => {}, readRemoteBranchHead: async () => head(),
      waitForCiGreen: async () => "green", runReview: async () => reviewAt("success"),
      issues: { create: () => assert.fail("must not escalate"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(origin.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, ...fields }); }, say: () => {}, account: (r) => r,
      ...extra,
    },
  });
  const onMain = (path: string, text: string) => {
    repo.git("checkout", "-q", "main");
    const sha = commit(path, text);
    repo.git("push", "-q", "origin", "main");
    repo.git("checkout", "-q", branch);
    return sha;
  };
  const mergeAmendment = () => {
    merged = true;
    report = FIXED;
    return onMain(shardPath, shard.replace("[src/existing.ts]", `[src/existing.ts, ${granted}]`));
  };
  return { repo, rows, round, commit, head, onMain, mergeAmendment, spawnedAt,
    contains: (sha: string, at: string) => repo.git("rev-list", at).split("\n").includes(sha),
    outcomes: () => rows.filter((row) => row.step === "fix.scope_amendment" && row.outcome !== undefined).map((row) => row.outcome),
    setReport: (text: string) => { report = text; }, counts: () => ({ created, updates }) };
}

/** Ask for scope at H1, then move the pull request's head to H2, a descendant, before the next round. */
async function askThenMove(t: TestContext) {
  const f = fixture(t);
  const asked = await f.round();
  assert.equal(asked.reason, "awaiting scope amendment merge", JSON.stringify(f.rows));
  rmSync(join(f.repo.dir, granted));
  const movedTo = f.commit("src/existing.ts", "export const existing = 3;\n");
  return { ...f, movedTo };
}

test("W1-T14135 criterion 1: an amendment asked for at one head and merged is taken by the round at a later head", async (t) => {
  const f = await askThenMove(t);
  const mainSha = f.mergeAmendment();
  const result = await f.round();
  assert.equal(result.outcome, "fixed", JSON.stringify({ result, rows: f.rows }));
  assert.equal(f.spawnedAt.length, 2, "the asking worker, then one worker that could commit the granted path");
  assert.ok(f.contains(mainSha, f.spawnedAt[1]!), "main was merged into the branch before the worker started");
  assert.ok(f.contains(f.movedTo, f.spawnedAt[1]!), "the commit that moved the head is kept");
  assert.deepEqual(f.outcomes(), ["created", "amendment_merged"]);
  const taken = f.rows.findLast((row) => row.step === "fix.scope_amendment")!;
  assert.deepEqual([taken.head_sha, taken.merge_sha, taken.recovery_status], [f.movedTo, f.spawnedAt[1], "restored"]);
  assert.equal(f.rows.filter((row) => row.step === "fix.scope_needed").length, 1, "only the asking round needed scope");
  assert.equal(f.repo.git("show", "--format=", "--name-only", "HEAD"), granted);
  assert.deepEqual(f.counts(), { created: 1, updates: 0 });
});

test("W1-T14135 criterion 1: an amendment already in the branch is not taken again at later heads", async (t) => {
  const f = await askThenMove(t);
  f.mergeAmendment();
  assert.equal((await f.round()).outcome, "fixed");
  const later = f.onMain("src/unrelated.ts", "export const unrelated = 1;\n");
  const result = await f.round(["src/existing.ts", granted]);
  assert.equal(result.outcome, "fixed", JSON.stringify({ result, rows: f.rows }));
  assert.equal(f.contains(later, "HEAD"), false, "a taken amendment never merges main again");
  assert.deepEqual(f.outcomes(), ["created", "amendment_merged"]);
});

test("W1-T14135 criterion 1: a local merge that never reached the pull request is taken again", async (t) => {
  const f = await askThenMove(t);
  const mainSha = f.mergeAmendment();
  f.rows.push({ step: "fix.scope_amendment", task_id: taskId, pr_number: 42, head_sha: f.movedTo, outcome: "amendment_merged",
    paths: [granted], amendment_number: 99, merge_sha: "0".repeat(40) });
  assert.equal((await f.round()).outcome, "fixed");
  assert.ok(f.contains(mainSha, f.spawnedAt[1]!));
});

test("W1-T14135 criterion 2: an amendment still pending stands the round down at a later head", async (t) => {
  const f = await askThenMove(t);
  const result = await f.round();
  assert.equal(result.outcome, "stood_down");
  assert.equal(result.reason, "awaiting scope amendment branch update");
  assert.equal(result.strikes, 0);
  assert.equal(f.spawnedAt.length, 1, "no worker is spent while the amendment is open");
  assert.deepEqual(f.outcomes(), ["created", "resumed"]);
  assert.deepEqual(f.counts(), { created: 1, updates: 0 });
  assert.equal(f.head(), f.movedTo);
});

test("W1-T14135 criterion 2: a refusal stands the round down at the asking head only", async (t) => {
  const refuse = { fetchPrBody: async () => { throw new Error("body unreadable"); } };
  const same = fixture(t);
  await same.round();
  rmSync(join(same.repo.dir, granted));
  assert.equal((await same.round(undefined, refuse)).reason, "awaiting scope amendment branch update");
  assert.equal(same.spawnedAt.length, 1);
  assert.equal(same.rows.filter((row) => row.step === "fix.commit_refused").length, 1);

  const moved = await askThenMove(t);
  moved.setReport(FIXED);
  await moved.round(undefined, refuse);
  assert.equal(moved.spawnedAt[1], moved.movedTo, "a later head still gets its ordinary round");
});

const row = (over: Row = {}): Row => ({ step: "fix.scope_amendment", task_id: taskId, pr_number: 42, head_sha: "h1",
  outcome: "created", paths: [granted], amendmentUrl, amendmentNumber: 99, ...over });
async function find(rows: Row[], over: { headSha?: string; files?: string[]; ancestors?: string[] } = {}) {
  const asked: string[] = [];
  const found = await pendingScopeAmendmentFor(rows, taskId, 42, over.headSha ?? "h2", over.files ?? ["src/existing.ts"], async (sha) => {
    asked.push(sha);
    return (over.ancestors ?? ["h1"]).includes(sha);
  });
  return { found, asked };
}

test("W1-T14135 criterion 2: only this task's and pull request's row at the head or an ancestor is taken", async () => {
  for (const outcome of ["created", "resumed", "branch_update_requested"]) {
    const taken = row({ outcome });
    assert.equal((await find([taken])).found, taken, outcome);
  }
  for (const other of [row({ pr_number: 43 }), row({ task_id: "W1-T1" }), row({ outcome: "refused" }), row({ step: "fix.scope_needed" }),
    row({ paths: undefined }), row({ head_sha: undefined })]) {
    assert.equal((await find([other])).found, undefined, JSON.stringify(other));
  }
  assert.equal((await find([row()], { ancestors: [] })).found, undefined, "a replaced history is not an ancestor");
  const older = row({ paths: ["src/older.ts"] });
  assert.equal((await find([older, row({ head_sha: "replaced" })])).found, older, "a replaced head never hides an ancestor's row");
});

test("W1-T14135 criterion 2: a row at the current head is found without reading history", async () => {
  const same = row({ head_sha: "h2" });
  const { found, asked } = await find([same, row()], { files: ["src/existing.ts", granted] });
  assert.equal(found, same);
  assert.deepEqual(asked, []);
});

test("W1-T14135 criterion 2: a taken or closed amendment is not pending", async () => {
  assert.equal((await find([row()], { files: ["src/existing.ts", "src/lib/"] })).found, undefined, "the head already declares the path");
  const ops = row({ catalog: "ops" });
  assert.equal((await find([ops], { files: ["src/existing.ts", granted] })).found, ops, "an ops record is current before its saved work is restored");
  assert.equal((await find([ops, row({ catalog: "ops", outcome: "amendment_merged", head_sha: "h2" })])).found, undefined);
  for (const headSha of ["h1", "h2"]) {
    const closed = { step: "pr.terminal", pr_number: 99, pr_url: amendmentUrl, state: "closed" };
    assert.equal((await find([row(), closed], { headSha })).found, undefined, headSha);
    assert.equal((await find([row({ amendmentUrl: undefined }), { ...closed, pr_url: undefined }], { headSha })).found, undefined);
    assert.ok((await find([row(), { ...closed, state: "merged" }], { headSha })).found);
    assert.ok((await find([row(), { ...closed, pr_url: "https://github.com/acme/other/pull/99" }], { headSha })).found, "another repository's number");
  }
});

test("W1-T14135 criterion 2: an unreadable ancestry is said, and the round goes on as it did before", async (t) => {
  const f = await askThenMove(t);
  f.rows.find((asked) => asked.outcome === "created")!.head_sha = "f".repeat(40);
  f.setReport(FIXED);
  const said: string[] = [];
  await f.round(undefined, { say: (line: string) => { said.push(line); } });
  assert.equal(f.spawnedAt[1], f.movedTo);
  assert.ok(said.some((line) => /scope amendment.*ffffffffffff.*unreadable/.test(line)), said.join("\n"));
});
