import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { buildFixProgressInput } from "#src/lib/fix-progress-judge.js";
import type { MergedTypecheckPorts } from "#src/lib/merge-probe.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
type RunWithTypecheckPort = Run & { partialRepairTypecheck: MergedTypecheckPorts };
const taskId = "W1-T14818";
const branch = "run-W1-T14818-1795370113977";
const declared = "src/declared.ts";
const refused = "src/refused.ts";
const unrelated = "src/other.ts";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
/** How the refused edit leaves the publishable tree: the scope check strips it from a candidate that
 *  holds it (refused.ts in task.files), or the harness commit leaves it out (refused.ts undeclared). */
const removals = [["stripped", [declared, refused]], ["left-out", [declared]]] as const;
type Problem = "changed-type" | "missing-file" | "none" | "candidate-fails";

/** A judge of the two fixture files as the compiler would read them: each tree it is handed is judged on its own
 *  contents, so the stripped tree and the worker's whole edit can get different verdicts. */
function fixtureTypecheck(dir: string): { status: number; output: string; timedOut: false } {
  const errors: string[] = [];
  const source = readFileSync(join(dir, declared), "utf8");
  if (source.includes('"#src/refused.js"')) {
    if (!existsSync(join(dir, refused))) errors.push("src/declared.ts(1,24): error TS2307: Cannot find module '#src/refused.js'.");
    else if (/answer = "/.test(readFileSync(join(dir, refused), "utf8"))) {
      errors.push("src/declared.ts(2,14): error TS2322: Type 'string' is not assignable to type 'number'.");
    }
  }
  if (source.includes('broken: number = "')) errors.push("src/declared.ts(3,14): error TS2322: Type 'string' is not assignable to type 'number'.");
  if (existsSync(join(dir, unrelated)) && /broken: number = "/.test(readFileSync(join(dir, unrelated), "utf8"))) {
    errors.push("src/other.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
  }
  return { status: errors.length === 0 ? 0 : 2, output: errors.join("\n"), timedOut: false };
}

async function runRepair(t: TestContext, problem: Problem, files: readonly string[], unrelatedBroken = false) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ bare: true, scope: t });
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  mkdirSync(join(repo.dir, "src"));
  const write = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  write(".gitignore", "node_modules\n");
  write("tsconfig.json", JSON.stringify({ compilerOptions: { types: [], noEmit: true, strict: true, paths: { "#src/*": ["./src/*"] } }, include: ["src"] }));
  write(declared, "export const version = 1;\n");
  write(unrelated, "export const stable: number = 1;\n");
  if (problem !== "missing-file") write(refused, 'export const answer = "old";\n');
  repo.git("add", "--", ".gitignore", "src", "tsconfig.json");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  const require = createRequire(import.meta.url);
  const modules = dirname(dirname(realpathSync(require.resolve("typescript/package.json"))));
  symlinkSync(modules, join(repo.dir, "node_modules"));
  repo.git("checkout", "-qb", branch);
  write(declared, "export const version = 2;\n");
  repo.git("commit", "-qam", "build");
  repo.git("push", "-q", "origin", branch);
  const start = repo.git("rev-parse", "HEAD");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const checked: Array<{ refused?: string; unrelatedBroken: boolean; verdict: number }> = [];
  // What the worker's checkout held for src/other.ts while the gate ran: the worker's edit, still uncommitted.
  const worktreeAtCheck: Array<{ unrelated: string; status: string }> = [];
  let pushes = 0;
  const shouldNotWrite = () => assert.fail("this fixture refuses the scope amendment before it writes");
  const review = {
    state: "failure", criteria: [{ claim: "declared repair", proof: "unit test: declared repair", met: false,
      reason: "red", proof_exec: "not_executable" }], summary: "red", headSha: start, reviewerOutcome: "failure",
    capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
  } satisfies Run["initialReview"];
  const options: RunWithTypecheckPort = {
    taskId, runId: "partial-typecheck-fixture", task: { id: taskId, title: "fix declared surface", files: [...files] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir, initialSessionId: "initial", mount,
    partialRepairTypecheck: { typecheck: async (dir) => {
      const run = fixtureTypecheck(dir);
      worktreeAtCheck.push({ unrelated: readFileSync(join(repo.dir, unrelated), "utf8"),
        status: repo.git("--no-optional-locks", "status", "--porcelain", "--", unrelated) });
      checked.push({ refused: existsSync(join(dir, refused)) ? readFileSync(join(dir, refused), "utf8") : undefined,
        unrelatedBroken: /broken/.test(readFileSync(join(dir, unrelated), "utf8")), verdict: run.status });
      return run;
    } },
    settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review, guardRoundHead: true,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async () => {
        write(declared, problem === "none" ? "export const result = 42;\n" :
          'import { answer } from "#src/refused.js";\nexport const result: number = answer;\n' +
          (problem === "candidate-fails" ? 'export const broken: number = "x";\n' : ""));
        write(refused, "export const answer = 42;\n");
        if (unrelatedBroken) write(unrelated, 'export const unrelated: number = "broken";\n');
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: "FIX_OUTCOME: NEEDS_SCOPE src/refused.ts",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
          childEnvKeys: [], model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => "Remudero-Task: " + taskId,
      fetchPrDiffFiles: async () => [declared],
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => undefined, lookupIdentity: () => undefined, probeExisting: () => undefined,
        worktreePathFor: shouldNotWrite, worktreeAdd: shouldNotWrite, worktreeRemove: shouldNotWrite, writeFile: shouldNotWrite,
        gitAdd: shouldNotWrite, gitCommit: shouldNotWrite, gitPush: shouldNotWrite, createPr: shouldNotWrite,
        recordIdentity: shouldNotWrite, updateBranch: shouldNotWrite,
      },
      push: (_path, ref, head, prior) => {
        pushes++;
        assert.equal(prior, start);
        repo.git("push", "-q", "origin", head + ":refs/heads/" + ref);
      },
      readRemoteBranchHead: async () => remote.git("rev-parse", "refs/heads/" + branch),
      waitForCiGreen: async () => assert.fail("a scope refusal still needs its declared files"),
      runReview: async () => assert.fail("a partial repair still needs scope"),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: (worker) => worker,
    },
  };
  await runFixRung(options);
  const head = remote.git("rev-parse", "refs/heads/" + branch);
  const summary = JSON.stringify({ checked, rows: rows.filter(row =>
    row.step === "fix.scope_amendment" || row.step === "fix.partial_repair_refused" || row.step === "fix.commit_refused" ||
    row.step === "fix.partial_repair_typecheck")
    .map(({ step, outcome, reason, paths }) => ({ step, outcome, reason, paths })) });
  return { pushes, rows, start, head, checked, worktreeAtCheck, summary, remoteFile: (path: string) => remote.git("show", `${head}:${path}`) };
}

/** The reviewer's precondition, read while the gate ran: the worker's broken src/other.ts was still an unstaged
 *  worktree edit, so the harness commit (commitWorkerEdits) left it out of the candidate. */
function assertWorkerLeftUnrelatedEditOut(result: Awaited<ReturnType<typeof runRepair>>, removal: string): void {
  assert.ok(result.worktreeAtCheck.length > 0, `${removal}: the gate typechecked`);
  for (const seen of result.worktreeAtCheck) {
    assert.match(seen.unrelated, /broken/, removal);
    assert.match(seen.status, /^M src\/other\.ts$/, removal);
  }
}

test("W1-T14818 criterion 1: a stripped tree that fails to typecheck is not pushed", async (t) => {
  for (const [removal, files] of removals) {
    // This is the reviewed class: an unrelated tracked worker edit is broken, while the
    // harness candidate and refused-scope-only tree pass. It must not turn the comparison
    // into a skipped typecheck and allow the failing stripped tree to be pushed.
    const result = await runRepair(t, "changed-type", files, true);
    assert.equal(result.pushes, 0, `${removal}: ${result.summary}`);
    assert.equal(result.head, result.start, removal);
    // The publishable tree kept the old string answer; the comparison (candidate plus refused scope edits only,
    // never the broken src/other.ts) held the number answer and passed.
    assertWorkerLeftUnrelatedEditOut(result, removal);
    assert.deepEqual(result.checked, [{ refused: 'export const answer = "old";\n', unrelatedBroken: false, verdict: 2 },
      { refused: "export const answer = 42;\n", unrelatedBroken: false, verdict: 0 }], removal);
    const receipt = result.rows.find(row => row.step === "fix.partial_repair_refused");
    assert.deepEqual(receipt?.blocked_paths, [refused], removal);
    assert.equal(receipt?.head_sha, result.start, removal);
    assert.match(String(receipt?.typecheck_output), /TS2322/, removal);
    const progress = buildFixProgressInput({ ledger: result.rows, taskId, prNumber: 7, headSha: result.start, currentRed: ["fixture"] });
    assert.match(String(progress.rounds.at(-1)?.partialRepairRefusal), /TS2322/, removal);
  }
});

test("W1-T14818 criterion 2: an in-scope import of a refused new file holds the push", async (t) => {
  for (const [removal, files] of removals) {
    // Exercise the reported producer path: the unrelated tracked edit also fails, but it is
    // not part of either comparison tree and cannot make this missing import look skipped.
    const result = await runRepair(t, "missing-file", files, true);
    assert.equal(result.pushes, 0, `${removal}: ${result.summary}`);
    assert.equal(result.head, result.start, removal);
    assertWorkerLeftUnrelatedEditOut(result, removal);
    assert.deepEqual(result.checked, [{ refused: undefined, unrelatedBroken: false, verdict: 2 },
      { refused: "export const answer = 42;\n", unrelatedBroken: false, verdict: 0 }], removal);
    const receipt = result.rows.find(row => row.step === "fix.partial_repair_refused");
    assert.deepEqual(receipt?.blocked_paths, [refused], removal);
    assert.match(String(receipt?.typecheck_output), /Cannot find module '#src\/refused\.js'/, removal);
  }
});

test("W1-T14818: unrelated broken worker edits do not mask either refused-scope failure class", async (t) => {
  for (const problem of ["changed-type", "missing-file"] as const) {
    const result = await runRepair(t, problem, [declared, refused], true);
    assert.equal(result.pushes, 0, problem);
    assert.equal(result.head, result.start, problem);
    const receipt = result.rows.find(row => row.step === "fix.partial_repair_refused");
    assert.ok(receipt, problem);
    assert.match(String(receipt.typecheck_output), problem === "changed-type" ? /TS2322/ : /Cannot find module '#src\/refused\.js'/, problem);
    assert.equal(result.checked[0]?.verdict, 2, `${problem}: stripped tree fails`);
    assert.equal(result.checked[1]?.verdict, 0, `${problem}: harness candidate passes despite unrelated worker edit`);
  }
});

test("W1-T14818 criterion 3: a stripped tree that typechecks is still pushed", async (t) => {
  for (const [removal, files] of removals) {
    const result = await runRepair(t, "none", files);
    assert.equal(result.pushes, 1, `${removal}: ${result.summary}`);
    assert.notEqual(result.head, result.start, removal);
    assert.equal(result.remoteFile(declared), "export const result = 42;", removal);
    assert.equal(result.remoteFile(refused), 'export const answer = "old";', removal);
    assert.deepEqual(result.checked.map(check => check.verdict), [0], removal);
    assert.equal(result.rows.some(row => row.step === "fix.partial_repair_refused"), false, removal);
  }
});

test("W1-T14818: an unrelated broken worker edit never holds a stripped tree that typechecks", async (t) => {
  for (const [removal, files] of removals) {
    // The worker's broken undeclared src/other.ts is in no tree the harness publishes or compares,
    // so the clean partial repair is pushed exactly as without it, and other.ts stays as main has it.
    const result = await runRepair(t, "none", files, true);
    assert.equal(result.pushes, 1, `${removal}: ${result.summary}`);
    assert.notEqual(result.head, result.start, removal);
    assert.equal(result.remoteFile(declared), "export const result = 42;", removal);
    assert.equal(result.remoteFile(unrelated), "export const stable: number = 1;", removal);
    assert.deepEqual(result.checked.map(check => check.verdict), [0], removal);
    assert.equal(result.rows.some(row => row.step === "fix.partial_repair_refused"), false, removal);
  }
});

test("W1-T14818: a stripped tree whose error the candidate shares is pushed as before, its row naming why", async (t) => {
  for (const [removal, files] of removals) {
    const result = await runRepair(t, "candidate-fails", files);
    assert.equal(result.pushes, 1, `${removal}: ${result.summary}`);
    assert.notEqual(result.head, result.start, removal);
    assert.deepEqual(result.checked.map(check => check.verdict), [2, 2], removal);
    assert.equal(result.rows.some(row => row.step === "fix.partial_repair_refused"), false, removal);
    const skipped = result.rows.find(row => row.step === "fix.partial_repair_typecheck" && row.outcome === "skipped");
    assert.match(String(skipped?.reason), /candidate fails to typecheck too/, removal);
    assert.deepEqual(skipped?.blocked_paths, [refused], removal);
    // The skip is not a scope-amendment outcome: readers of the latest fix.scope_amendment row never see it.
    assert.equal(result.rows.some(row => row.step === "fix.scope_amendment" && String(row.outcome).includes("typecheck")), false, removal);
  }
});
