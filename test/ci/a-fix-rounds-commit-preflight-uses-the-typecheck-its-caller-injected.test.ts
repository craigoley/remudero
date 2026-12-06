import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { transformSync } from "@swc/core";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { defaultMergeProbeGit, type MergedTypecheckPorts } from "#src/lib/merge-probe.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T16276";
const branch = `run-${taskId}-1796589862433`;
const prUrl = "https://github.com/acme/remudero/pull/7";
const candidate = "src/candidate.ts";

async function round(t: TestContext, ports?: MergedTypecheckPorts, broken = false) {
  const repo = gitRepo({ scope: t, branch });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), content);
  };
  write(".gitignore", "node_modules\nstate/\n");
  write("package.json", '{"type":"module"}');
  write("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "nodenext", strict: true,
    skipLibCheck: true, types: ["node"] }, include: ["src/**/*.ts"] }));
  write(candidate, 'export const reviewed: string = "initial";\n');
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "test(fix): seed the typecheck fixture");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", branch, "HEAD:refs/heads/main");
  const fx = { repo, write, start: repo.git("rev-parse", "HEAD"), remoteHead: () => remote.git("rev-parse", `refs/heads/${branch}`) };
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const pushes: string[] = [];
  const gitCalls: Array<readonly string[]> = [];
  const git = defaultMergeProbeGit(repo.dir);
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: fx.start, reviewerOutcome: "ci-log" };
  await runFixRung({
    taskId, runId: "injected-typecheck-round", task: { id: taskId, title: "repair the original check", files: [candidate] },
    prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial", mount,
    settingsFile: join(fx.repo.dir, "settings.json"),
    config: { root: fx.repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: review,
    ...(ports === undefined ? {} : { partialRepairTypecheck: {
      git: async args => { gitCalls.push(args); return git(args); }, ...ports,
    } }),
    ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        fx.write(candidate, `export const reviewed: string = ${broken ? "42" : '"changed"'};\n`);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false,
          text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(ci): repair the original check", blocks: [], stderr: "",
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        } satisfies WorkerResult;
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readRemoteBranchHead: async () => fx.remoteHead(),
      readHeadShaForProvenance: () => fx.remoteHead(),
      push: async (dir, ref, sha, lease) => {
        assert.equal(dir, fx.repo.dir);
        assert.equal(sha, fx.repo.git("rev-parse", "HEAD"));
        assert.equal(lease, fx.start);
        fx.repo.git("push", "-q", `--force-with-lease=refs/heads/${ref}:${lease}`, "origin", `${sha}:refs/heads/${ref}`);
        pushes.push(sha!);
      },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, ...fields }), say: () => {}, account: worker => worker,
    },
  }, { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => ({}) });
  const head = fx.repo.git("rev-parse", "HEAD");
  assert.notEqual(head, fx.start, "the harness must have committed the worker's edits");
  assert.equal(fx.repo.git("rev-parse", `${head}^`), fx.start);
  assert.equal(fx.repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  return { ...fx, head, rows, pushes, gitCalls };
}

test("W1-T16276 criterion 1: commit preflight calls the injected typecheck without spawning tsc", async t => {
  const checked: string[] = [];
  const spawned: string[] = [];
  const run = await round(t, {
    typecheck: async (dir, modules) => {
      assert.equal(modules, join(dir, "node_modules"));
      checked.push(readFileSync(join(dir, candidate), "utf8"));
      return { status: 0, output: "", timedOut: false };
    },
    spawn: (file, args, options) => {
      spawned.push(file);
      return spawn(file, args, options);
    },
  });
  assert.deepEqual(checked, ['export const reviewed: string = "changed";\n']);
  assert.deepEqual(run.gitCalls.filter(args => args[0] === "archive").map(args => args.at(-1)), [run.head]);
  assert.deepEqual(spawned, []);
  assert.deepEqual(run.pushes, [run.head]);
  assert.equal(run.remoteHead(), run.head);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
});

test("W1-T16276 criterion 2: a failing injected typecheck refuses the commit and pushes nothing", async t => {
  let calls = 0;
  const run = await round(t, { typecheck: async () => {
    calls++;
    return { status: 1, output: "injected compiler rejected the candidate", timedOut: false };
  } });
  assert.equal(calls, 1);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.equal(refusal.detail, "injected compiler rejected the candidate");
  assert.equal(refusal.candidate_head_sha, run.head);
});

test("W1-T16276 criterion 3: both test wrappers default only the missing typecheck port", async () => {
  type Helper = typeof import("#test/helpers/run-task-test.js");
  type Options = Parameters<Helper["runFixRung"]>[0];
  const captured: Options[] = [];
  const exports: Record<string, unknown> = {};
  // Execute the helper with an options-capturing rung in place of its production import.
  const { code } = transformSync(readFileSync(join(REPO_ROOT, "test/helpers/run-task-test.ts"), "utf8"), {
    filename: "run-task-test.ts", jsc: { parser: { syntax: "typescript" }, target: "es2022" }, module: { type: "commonjs" },
  });
  new Function("require", "exports", code)((specifier: string) => specifier.endsWith("/run-task.js")
    ? { runFixRung: async (options: Options) => { captured.push(options); return "captured"; } } : {}, exports);
  const helper = exports as Helper & { fixtureTypecheck: NonNullable<MergedTypecheckPorts["typecheck"]> };
  const git: NonNullable<MergedTypecheckPorts["git"]> = async () => ({ status: 0, stdout: "", stderr: "" });
  const child: NonNullable<MergedTypecheckPorts["spawn"]> = () => { throw new Error("unexpected compiler spawn"); };
  const testSlot = { dir: "/unused-fixture-slot", slots: 1 };
  const ownTypecheck: NonNullable<MergedTypecheckPorts["typecheck"]> = async () => ({ status: 1, output: "own", timedOut: false });
  const ownJudge: typeof helper.fixtureCeilingJudge = async () => ({ verdict: "continue", reason: "caller's judge" });
  assert.equal(typeof helper.fixtureTypecheck, "function");
  assert.deepEqual(await helper.fixtureTypecheck("unused", "unused"), { status: 0, output: "", timedOut: false });
  for (const wrapper of [helper.runFixRung, helper.runFixRungJudged]) {
    for (const ports of [undefined, { git, spawn: child, mainRef: "fixture/main", testSlot },
      { git, spawn: child, mainRef: "fixture/main", testSlot, typecheck: ownTypecheck }]) {
      const deps = { fixProgressJudge: ownJudge };
      const options = { taskId: "W1-T16276", deps, partialRepairTypecheck: ports } as Options;
      const before = { ...options, deps: { ...deps }, partialRepairTypecheck: ports && { ...ports } };
      assert.equal(await wrapper(options), "captured");
      const actual = captured.at(-1)!;
      const expected: Options = { ...options,
        partialRepairTypecheck: { ...ports, typecheck: ports?.typecheck ?? helper.fixtureTypecheck } };
      assert.deepEqual(actual, expected);
      assert.equal(actual.partialRepairTypecheck?.typecheck, ports?.typecheck ?? helper.fixtureTypecheck);
      assert.equal(actual.partialRepairTypecheck?.git, ports?.git);
      assert.equal(actual.partialRepairTypecheck?.spawn, ports?.spawn);
      assert.equal(actual.partialRepairTypecheck?.testSlot, ports?.testSlot);
      assert.equal(actual.deps.fixProgressJudge, deps.fixProgressJudge);
      assert.deepEqual(options, before, "the caller's options must not be mutated");
    }
  }
  await helper.runFixRungJudged({ deps: {} } as Options);
  assert.equal(captured.at(-1)?.deps.fixProgressJudge, helper.fixtureCeilingJudge);
  assert.equal(captured.at(-1)?.partialRepairTypecheck?.typecheck, helper.fixtureTypecheck);
});

test("W1-T16276 criterion 4: no port still runs the harness compiler and refuses a broken candidate", async t => {
  const run = await round(t, undefined, true);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.match(String(refusal.detail), /candidate\.ts.*TS2322/);
  assert.equal(refusal.candidate_head_sha, run.head);
});
