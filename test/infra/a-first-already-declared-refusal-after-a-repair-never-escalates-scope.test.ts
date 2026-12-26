import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { MergedTypecheckPorts } from "#src/lib/merge-probe.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

// W1-T16600: the amendment writer reads its own shard while the fix round reads the record at catalog main. When only the
// writer says a path is already declared, the first such answer corrects the worker; a person is asked on a repeat.

type Run = Parameters<typeof runFixRung>[0];
type Row = { step: string } & Record<string, unknown>;
const taskId = "W1-T900600";
const branch = `run-${taskId}-1`;
const declared = "src/declared.ts";
const refused = "src/refused.ts";
const untouched = "src/untouched.ts";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const shard = (extra = "") => `- id: ${taskId}\n  files: [${declared}, ${refused}]\n${extra}`;
const operatorShard = `- id: ${taskId}\n  files: [${declared}]\n  author_class: machine\n  origin: operator-session#fixture\n`;

interface Turn { edits: readonly string[]; asks?: readonly string[] }

async function fix(t: TestContext, shardText: string, turns: readonly Turn[]) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const path of [declared, refused, untouched]) write(path, "original\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  write(declared, "initial PR change\n");
  repo.git("commit", "-qam", "build");
  repo.git("push", "-q", "origin", branch);
  const start = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  const rows: Row[] = [];
  const issues: string[] = [];
  const prompts: string[] = [];
  const pushed: string[] = [];
  const review = {
    state: "failure", criteria: [{ claim: "declared repair", proof: "unit test: declared repair", met: false,
      reason: "red", proof_exec: "not_executable" }], summary: "red", headSha: start, reviewerOutcome: "failure",
    capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
  } satisfies Run["initialReview"];
  const unexpectedWrite = () => assert.fail("the scope amendment is refused before any write");
  const options: Run & { partialRepairTypecheck: MergedTypecheckPorts } = {
    taskId, runId: "already-declared-fixture", task: { id: taskId, title: "repair declared surface", files: [declared] },
    partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir, initialSessionId: "initial",
    mount, settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review, guardRoundHead: true,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async ({ prompt }) => {
        const turn = turns[prompts.length];
        assert.ok(turn, "unexpected worker round");
        prompts.push(prompt);
        for (const path of turn.edits) write(path, `repaired in round ${prompts.length}\n`);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1,
          text: turn.asks ? `FIX_OUTCOME: NEEDS_SCOPE ${turn.asks.join(",")}` : "FIX_OUTCOME: FIXED",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      // Catalog main lacks the asked path, so only the writer's shard can say it is declared.
      scopeDeclaredAtCatalogMain: async (_taskId, paths) => ({ declared: [], undeclared: [...paths], commit: "main-commit" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [declared],
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => ({ path: "plan/tasks.d/fixture.yaml", text: shardText }),
        lookupIdentity: () => undefined, probeExisting: () => undefined,
        worktreePathFor: unexpectedWrite, worktreeAdd: unexpectedWrite, worktreeRemove: unexpectedWrite, writeFile: unexpectedWrite,
        gitAdd: unexpectedWrite, gitCommit: unexpectedWrite, gitPush: unexpectedWrite, createPr: unexpectedWrite,
        recordIdentity: unexpectedWrite, updateBranch: unexpectedWrite,
      },
      push: (_path, ref, head) => {
        pushed.push(head ?? repo.git("rev-parse", "HEAD"));
        repo.git("push", "-q", "origin", `${pushed.at(-1)}:refs/heads/${ref}`);
      },
      readRemoteBranchHead: async () => remoteHead(),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: remoteHead() }),
      issues: { create: (_title, body) => { issues.push(body); return "https://github.com/acme/remudero/issues/1"; },
        listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: (worker) => worker,
    },
  };
  const result = await runFixRung(options);
  const scopeRows = () => rows.filter((row) => row.step === "fix.scope_amendment");
  const landed = (path: string) => remote.git("show", `${remoteHead()}:${path}`);
  return { start, result, rows, scopeRows, issues, prompts, pushed, landed };
}

test("W1-T16600 criterion 1: an already-declared refusal after a pushed repair opens no scope issue", async (t) => {
  const f = await fix(t, shard(), [{ edits: [declared, refused], asks: [refused] }, { edits: [] }]);
  assert.equal(f.issues.length, 0, "a declared path never asks a person");
  assert.equal(f.result.outcome, "fixed", f.result.reason);
  const carried = f.scopeRows().find((row) => row.outcome === "already-declared");
  assert.deepEqual([carried?.paths, carried?.carried_from, carried?.head_sha], [[refused], f.start, f.pushed[0]]);
  assert.equal(f.prompts.length, 2, "the same rung hands the correction to the next worker");
  assert.ok(f.prompts[1]!.includes(`${refused} are declared in ${taskId}'s files`));
  assert.match(f.prompts[1]!, /Edit them, do not report NEEDS_SCOPE for them/);
  assert.equal(f.landed(refused), "repaired in round 1", "the held edit lands once it is in scope");
  assert.equal(f.rows.find((row) => row.step === "fix.done")?.subtype, "scope_already_declared");
  assert.equal(f.rows.find((row) => row.step === "fix.done")?.pushed_head_sha, f.pushed[0]);
});

test("W1-T16600 criterion 2: an operator-origin refusal after a pushed repair still opens its scope issue", async (t) => {
  const f = await fix(t, operatorShard, [{ edits: [declared, refused], asks: [refused] }]);
  assert.equal(f.pushed.length, 1);
  assert.equal(f.rows.find((row) => row.step === "fix.commit_refused")?.scope_amendment_refusal, "operator-origin");
  assert.equal(f.issues.length, 1);
  assert.ok(f.issues[0]!.includes(refused));
  assert.ok(f.issues[0]!.includes(f.pushed[0]!));
  assert.equal(f.result.outcome, "stood_down");
  assert.ok(!f.scopeRows().some((row) => row.outcome === "already-declared"));
});

test("W1-T16600 criterion 3: a repeated already-declared refusal for the same paths still opens its scope issue", async (t) => {
  const turn = { edits: [declared, refused], asks: [refused] };
  const f = await fix(t, shard(), [turn, turn]);
  assert.equal(f.prompts.length, 2, "the first refusal corrected the worker instead of asking a person");
  assert.equal(f.pushed.length, 2);
  assert.equal(f.issues.length, 1);
  assert.ok(f.issues[0]!.includes("already-declared"));
  assert.ok(f.issues[0]!.includes(refused));
  assert.equal(f.result.outcome, "stood_down");
});

test("W1-T16600: a path the writer was never asked for is not carried as declared", async (t) => {
  const f = await fix(t, shard(), [{ edits: [declared, refused], asks: [refused, untouched] }, { edits: [] }]);
  const carried = f.scopeRows().find((row) => row.outcome === "already-declared");
  assert.deepEqual([carried?.paths, carried?.dropped_paths], [[refused], [untouched]]);
  assert.ok(f.prompts[1]!.includes(`${refused} are declared in ${taskId}'s files`));
  assert.ok(!f.prompts[1]!.includes(`${untouched} are declared`));
  assert.equal(f.issues.length, 0);
});
