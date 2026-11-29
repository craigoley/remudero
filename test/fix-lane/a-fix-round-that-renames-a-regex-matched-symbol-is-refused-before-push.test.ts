import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { classifyGateRepair } from "#src/lib/gate-gardener.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import type { RunTaskCommandHost } from "#src/cli/commands/run-task-verb.js";
import { gitRepo } from "#test/helpers/git-repo.js";
const { runFixRung, harnessCommitForShellLessWorker } = await import(["#src", "run-task.js"].join("/"));

const OLD = "publishReviewStatusLocked";
const NEXT = "publishReviewStatusImpl";
const SOURCE = "src/publish.ts";
const READER = "test/status-census.test.ts";
const REGEX_READER = `// This census reads the call sites.\nconst publishCall = /\\b${OLD}\\(/g;\n`;
const BEFORE = `function ${OLD}() {}\nexport function call() { ${OLD}(); }\n`;
const AFTER = `function ${NEXT}() {}\nconst ${OLD} = ${NEXT};\nexport function call() { ${NEXT}(); }\n`;
const TASK = "W1-T15207";

function patch(path: string, before: string, after: string): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@",
    ...before.trimEnd().split("\n").map((line) => `-${line}`), ...after.trimEnd().split("\n").map((line) => `+${line}`)].join("\n");
}

test("W1-T15207 criterion 1: one identifier changes and the gardener preserves its repair classes", async () => {
  const { pureIdentifierRename } = await import("#src/lib/gate-gardener.js");
  assert.deepEqual(pureIdentifierRename(`call(${OLD});`, `call(${NEXT});`), { old: OLD, next: NEXT });
  for (const [before, after] of [
    ["call(old);", "call(old);"],
    ["call(old);", "other(next);"],
    ["old(old);", "next(next);"],
    ["old(1);", "next(2);"],
    ["return value;", "throw value;"],
    ['call("old");', 'call("next");'],
    ["call(/old/);", "call(/next/);"],
    ["call(old);", "call(next, 1);"],
  ] as const) assert.equal(pureIdentifierRename(before, after), undefined, before);

  const pair = { pr: 21071, gate: "census", redSha: "red", greenSha: "green", state: "repaired" as const, repairFiles: [SOURCE] };
  for (const [before, after, expected] of [
    [`call(${OLD});`, `call(${NEXT});`, "rename-dodge"],
    [`${OLD}(${OLD});`, `${NEXT}(${NEXT});`, "rename-dodge"],
    [`call("${OLD}");`, 'call("publishReview" + "StatusLocked");', "token-dodge"],
    [`call(${OLD});`, `other(${NEXT});`, "genuine"],
  ] as const) assert.equal(classifyGateRepair(pair, patch(SOURCE, before, after), [], new RegExp(OLD)), expected);
});

test("W1-T15207 criterion 2: moving the call sites and leaving an alias still starves both readers", async () => {
  const { renamePairs, renameDodgeRefusal } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  const script = "scripts/status-census.mjs";
  const diff = patch(SOURCE, BEFORE, AFTER);
  const pairs = renamePairs(diff);
  assert.deepEqual(pairs, [{ old: OLD, next: NEXT }]);
  assert.deepEqual(renamePairs(patch("test/ignored.ts", BEFORE, AFTER)), []);
  assert.deepEqual(renamePairs(patch(SOURCE, `// ${OLD}`, `// ${NEXT}`)), []);
  assert.deepEqual(renamePairs(`diff --git a/${SOURCE} b/${SOURCE}\n@@ -1 +1 @@\n-${OLD}();\n@@ -3 +3 @@\n+${NEXT}();`), []);
  const reason = await renameDodgeRefusal({
    pairs,
    changedPaths: new Set(),
    listReaders: () => [READER, script],
    readFile: (path: string) => path === READER ? REGEX_READER : `const needle = \`
${OLD}(\`;\n`,
  });
  assert.equal(reason, `census-rename-dodge: ${OLD} → ${NEXT} leaves an unchanged reader at ${READER}:2, ${script}:2`);
});

test("W1-T15207 criterion 3: a changed reader, a comment or identifier, and no reader each allow the rename", async () => {
  const { renamePairs, renameDodgeRefusal } = await import(["#src/lib", "fix-round-rename-dodge.js"].join("/"));
  const pairs = renamePairs(patch("scripts/publish update.mjs", BEFORE, AFTER));
  assert.deepEqual(pairs, [{ old: OLD, next: NEXT }]);
  for (const [changedPaths, readers, text] of [
    [[READER], [READER], REGEX_READER.replace(OLD, NEXT)],
    [[], [READER], `/* "${OLD}" */\nconst ${OLD} = size / ${OLD} / 2; // /${OLD}/\n`],
    [[], [READER], 'const needle = \`value: ${' + OLD + '}\`;\n'],
    [[], [], ""],
  ] as const) {
    assert.equal(await renameDodgeRefusal({
      pairs, changedPaths: new Set(changedPaths), listReaders: () => readers, readFile: () => text,
    }), undefined);
  }
});

const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Row = Record<string, unknown> & { step: string };
type RoundKind = "harness" | "worker" | "worker-dirty-reader" | "genuine";

function review(headSha: string, met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the call sites still count", proof: "grep: fixture", met, reason: "census", proof_exec: "not_executable" }] };
}

async function fixRung(t: TestContext, kind: RoundKind) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "rename-dodge" });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "src"));
  mkdirSync(join(repo.dir, "test"));
  put(SOURCE, BEFORE);
  put(READER, REGEX_READER);
  repo.git("add", "--", SOURCE, READER);
  repo.git("commit", "-m", "seed the reader and its call sites");
  const base = repo.git("rev-parse", "HEAD");
  const rows: Row[] = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  const harnessCommits: string[] = [];
  const outcome = await runFixRung({
    taskId: TASK, runId: "rename-dodge-run", task: { id: TASK, title: "fix the census", files: [SOURCE, READER] },
    prUrl: "https://github.com/craigoley/remudero/pull/21071", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: kind === "harness" || kind === "genuine" } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review(base, false),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args: SpawnWorkerArgs) => {
        prompts.push(String(args.prompt));
        if (prompts.length === 1) {
          put(SOURCE, AFTER);
          if (kind === "genuine") put(READER, REGEX_READER.replace(OLD, NEXT));
          if (kind === "worker" || kind === "worker-dirty-reader") {
            repo.git("add", "--", SOURCE);
            repo.git("commit", "-m", "fix(review): move the call sites");
          }
          if (kind === "worker-dirty-reader") put(READER, REGEX_READER.replace(OLD, NEXT));
        } else if (kind === "worker-dirty-reader") {
          put(READER, REGEX_READER);
        }
        return {
          sessionId: "rename-dodge-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): repair the census",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => review(repo.git("rev-parse", "HEAD"), true),
      push: (_cwd: string, _branch: string, sha: string) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => [],
      log: (step: string, extra?: Record<string, unknown>) => rows.push({ step, task_id: TASK, run_id: "rename-dodge-run", ts: new Date().toISOString(), ...extra }),
      say: () => {}, account: (result: WorkerResult) => result,
      harnessCommitForShellLessWorker: (
        input: Parameters<RunTaskCommandHost["harnessCommitForShellLessWorker"]>[0],
      ) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          repo.git("add", "--", SOURCE, READER);
          repo.git("commit", "-m", "fix(review): repair the census");
          const sha = repo.git("rev-parse", "HEAD");
          harnessCommits.push(sha);
          return { committed: true, sha, undeclared: [] };
        },
        ahead: () => 1,
      }),
    },
  });
  return { outcome, rows, prompts, pushes, harnessCommits };
}

test("W1-T15207 criterion 4: both commit ownership modes refuse the dodge and tell the next strike how to rework it", async (t) => {
  for (const kind of ["harness", "worker", "worker-dirty-reader"] as const) {
    const run = await fixRung(t, kind);
    assert.deepEqual(run.pushes, [], kind);
    assert.deepEqual(run.harnessCommits, [], kind);
    const refusals = run.rows.filter((row) => row.step === "fix.commit_refused");
    assert.equal(refusals.length, 2, kind);
    const reason = refusals[0]!.reason;
    assert.equal(reason, `census-rename-dodge: ${OLD} → ${NEXT} leaves an unchanged reader at ${READER}:2`);
    assert.ok(run.prompts[1]?.includes(reason as string), kind);
    assert.match(run.prompts[1]!, /never rename, re-spell or relocate code so a census or test regex stops seeing it; rework the change to the gate's convention, or report NEEDS_DESIGN naming the gate if the gate itself is wrong\./);
  }
  const genuine = await fixRung(t, "genuine");
  assert.equal(genuine.harnessCommits.length, 1);
  assert.deepEqual(genuine.pushes, genuine.harnessCommits);
  assert.equal(genuine.rows.some((row) => row.step === "fix.commit_refused"), false);
});
