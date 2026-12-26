import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { runFixRung, worktreeContentTree } from "#src/cli/commands/fix.js";
import type { CensusPushRefusal, ReviewRunResult } from "#src/cli/commands/run-task-verb.js";
import type { Config } from "#src/lib/config.js";
import { censusRefusalRepairable } from "#src/lib/fix-census-retry.js";
import { createClaudeExecutableCache, spawnWorker, workerContinuation, workerExecutionForProvider, type SpawnWorkerArgs,
  type WorkerResult } from "#src/lib/worker.js";
import { spawnCodexWorker } from "#src/lib/worker-provider.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { censusPushRefusal, fixCommandHost, writeFixCensusSnapshotAsync } from "#test/helpers/run-task-test.js";

const TASK = "W1-T15270";
const PATH = "repair.txt";
const COUNT_HEADER = "census-precheck: this branch grows 1 census count(s) CI will refuse:";
const FIXTURE_COPY = censusPushRefusal(`${COUNT_HEADER}\n  fixture-copy: ledgerHelperNames 52 > baseline 51`)!;
const REACH = censusPushRefusal(`${COUNT_HEADER}\n  census-suite: test/the-affected-suite-reach-ratchet.test.ts fails — importerCount: new importer`)!;
const SECOND = censusPushRefusal(`${COUNT_HEADER}\n  fixture-copy: ledgerHelperNames 53 > baseline 51`)!;
const COMMIT = "fix(census): reuse the existing builder";
const MOUNT = { model: "sonnet", provider: "claude", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const CODEX_MOUNT = { ...MOUNT, provider: "codex" } as const;
const RUNG_HOST = fixCommandHost();

function worker(text: string, costUsd: number): WorkerResult {
  return {
    text, costUsd, sessionId: "census-session", provider: "claude", numTurns: 1,
    blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
    childEnvKeys: [], model: MOUNT.model, effort: MOUNT.effort,
    tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  };
}

type CensusReading = Awaited<ReturnType<typeof RUNG_HOST.checkFixCensusSnapshotAsync>>;
async function fixRound(t: TestContext, options: {
  firstCheck?: CensusReading;
  secondCheck?: CensusReading;
  secondOutcome?: string;
  spawnFailure?: "abandoned" | "blocked" | "missing-session";
  nextStrike?: boolean;
  saveEdits?: boolean;
  harnessCommits?: boolean;
  outcome?: string;
  mount?: typeof MOUNT | typeof CODEX_MOUNT;
  firstProvider?: WorkerResult["provider"];
  retryWorker?: (args: SpawnWorkerArgs, editsPath: string) => Promise<WorkerResult>;
  nextStrikeSavesNothing?: boolean;
}) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "census-retry" });
  const path = join(repo.dir, PATH);
  writeFileSync(path, "original");
  writeFileSync(join(repo.dir, ".gitignore"), "state/\n");
  repo.git("add", PATH, ".gitignore");
  repo.git("commit", "-m", "seed the fixture");
  const head = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", head);
  const review: ReviewRunResult = {
    state: "failure", criteria: [{ claim: "repair the red", proof: "grep: repair", met: false, reason: "red", proof_exec: "not_executable" }],
    testTheater: false, summary: "red", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    headSha: head, reviewerOutcome: "failure",
  };
  const attempts: SpawnWorkerArgs[] = [];
  const measuredEdits: string[] = [];
  const reports: string[] = [];
  const pushes: string[] = [];
  const accountedCosts: Array<number | undefined> = [];
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const initial = worker(`REPORT\n${options.outcome ?? "FIX_OUTCOME: FIXED"}\nCOMMIT_MESSAGE: ${COMMIT}`, 1);
  const sessionFirst = options.spawnFailure === "missing-session" ? { ...initial, sessionId: "" } : initial;
  const first = options.firstProvider ? { ...sessionFirst, provider: options.firstProvider } : sessionFirst;
  const answer = worker(`REPORT\n${options.secondOutcome ?? "FIX_OUTCOME: FIXED"}\nI saved the revised edits.`, 2);
  const harnessCommits = options.harnessCommits ?? true;
  const result = await runFixRung({
    taskId: TASK, runId: "census-retry-run", task: { id: TASK, title: "repair the red", files: [PATH] },
    prUrl: "https://github.com/fixture/remudero/pull/21191", branch, worktreePath: repo.dir, initialSessionId: "previous",
    mount: options.mount ?? MOUNT, settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, workerProviders: { harnessCommitsFix: harnessCommits } } as Config,
    budgetUsd: 5, strikeCap: options.nextStrike ? 2 : 1, initialReview: review,
    reviewBase: { owner: "fixture", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      writeFixCensusSnapshot: writeFixCensusSnapshotAsync,
      spawnWallClockBoundMs: options.spawnFailure === "abandoned" ? 20 : undefined,
      spawn: async (args) => {
        attempts.push(args);
        if (attempts.length === 1) {
          if (options.saveEdits !== false) writeFileSync(path, "first edits");
          return first;
        }
        if (args.prompt.includes("The harness measured your saved edits")) {
          if (options.spawnFailure === "blocked") throw Object.assign(new Error("toolchain blocked"), { reasonClass: "blocked_toolchain" });
          if (options.spawnFailure === "abandoned") {
            return new Promise<never>((_, reject) => args.signal!.addEventListener("abort", () => reject(args.signal!.reason), { once: true }));
          }
          if (options.retryWorker) return options.retryWorker(args, path);
          writeFileSync(path, "second edits");
          return answer;
        }
        if (options.nextStrikeSavesNothing) return worker(`REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: ${COMMIT}`, 1);
        return worker("REPORT\nFIX_OUTCOME: BASE_RED", 1);
      },
      account: (result) => { accountedCosts.push(result.costUsd); return result; },
      harnessCommitForShellLessWorker: (input) => RUNG_HOST.harnessCommitForShellLessWorker(input, {
        commit: (_root, _paths, message) => {
          reports.push(input.report);
          repo.git("add", PATH);
          repo.git("commit", "-m", message);
          return { committed: true, sha: repo.git("rev-parse", "HEAD"), undeclared: [] };
        },
        ahead: () => 1,
      }),
      fetchPrBody: async () => "REPORT",
      readLiveState: () => ({ ok: true, state: "OPEN" }),
      readMainTip: () => head,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", reviewerOutcome: "pass", criteria: [] }),
      push: (_cwd, _branch, sha) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? head,
      readHeadShaForProvenance: () => pushes.at(-1) ?? head,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/fixture/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "state", "ledger.ndjson"),
      ledgerLines: () => [],
      log: (step, fields = {}) => rows.push({ step, fields }),
      say: () => {},
    },
  }, {
    ...RUNG_HOST,
    checkFixCensusSnapshotAsync: async (_root, snapshot) => {
      if (!snapshot) return undefined;
      const edits = readFileSync(path, "utf8");
      measuredEdits.push(edits);
      return edits === "second edits" ? options.secondCheck : options.firstCheck;
    },
  });
  return {
    result, attempts, first, answer, worktree: repo.dir, measuredEdits, pushes, reports, accountedCosts, rows,
    done: rows.find(row => row.step === "fix.done")?.fields,
    refusal: rows.find(row => row.step === "fix.commit_refused")?.fields,
  };
}

test("W1-T15270 criterion 1: a counted refusal resumes the same session, rechecks saved edits, and commits once", async (t) => {
  for (const refusal of [FIXTURE_COPY, REACH]) {
    const run = await fixRound(t, { firstCheck: { refusal }, secondCheck: {} });
    assert.equal(run.attempts.length, 2);
    const [first, retry] = run.attempts;
    assert.equal(retry!.resumeSessionId, run.first.sessionId);
    assert.deepEqual(retry!.continuation, workerContinuation(run.first, first!.prompt, run.worktree));
    assert.equal(workerExecutionForProvider(retry!, "claude").receipt?.mode, "resumed");
    assert.ok(retry!.prompt.includes(refusal.text));
    assert.deepEqual(run.measuredEdits, ["first edits", "second edits"]);
    assert.deepEqual(run.reports, [`${run.first.text}\n${run.answer.text}`]);
    assert.ok(run.rows.some(row => row.step === "worker.attempt" &&
      String(row.fields.worker_run_id).startsWith("census-retry-run-fix1-census-")));
    assert.equal(run.pushes.length, 1);
    assert.equal(run.refusal, undefined);
    assert.deepEqual(run.accountedCosts, [1, 2]);
    assert.equal(run.done?.census_retry, "cleared");
    assert.equal(run.done?.cost_usd, 3);
  }
});

test("W1-T15270 criterion 2: a second refusal or a retry that could not spawn spends one strike and preserves the deciding refusal", async (t) => {
  for (const spawnFailure of [undefined, "abandoned", "blocked", "missing-session"] as const) {
    const run = await fixRound(t, { firstCheck: { refusal: FIXTURE_COPY }, secondCheck: { refusal: SECOND }, spawnFailure, nextStrike: true });
    const reason = spawnFailure ? FIXTURE_COPY.text : SECOND.text;
    const status = spawnFailure ? "not-spawned" : "still-refused";
    assert.equal(run.refusal?.reason, reason);
    assert.equal(run.refusal?.strike, 1);
    assert.equal(run.refusal?.census_retry, status);
    assert.equal(run.done?.census_retry, status);
    assert.equal(run.done?.cost_usd, spawnFailure ? 1 : 3);
    assert.equal(run.attempts.length, spawnFailure === "missing-session" ? 2 : 3);
    assert.ok(run.attempts.at(-1)!.prompt.includes(`the harness could not commit it — ${reason}`));
    assert.deepEqual(run.reports, []);
    assert.deepEqual(run.pushes, []);
  }
  const nonCommitAnswer = await fixRound(t, { firstCheck: { refusal: FIXTURE_COPY }, secondCheck: { refusal: SECOND }, secondOutcome: "FIX_OUTCOME: FLAKE" });
  assert.equal(nonCommitAnswer.refusal?.reason, SECOND.text);
  assert.equal(nonCommitAnswer.refusal?.fix_outcome, "FLAKE");
  assert.equal(nonCommitAnswer.result.strikes, 1);
});

test("W1-T15270 criterion 3: non-counted, inherited, clean and non-commit rounds buy no census turn", async (t) => {
  const noCount = (reason: string): CensusPushRefusal => ({ text: `census-precheck: NOT MEASURED — ${reason}`, censuses: [], offeredBaselines: [] });
  const inherited: CensusPushRefusal = { ...REACH, inheritedMain: { state: "inherited", headSha: "head", mainSha: "main", mergeBase: "base", baselinePath: "baseline.json" } };
  assert.equal(censusRefusalRepairable(FIXTURE_COPY, { harnessCommits: true, leftEdits: true, action: "legacy" }), true);
  for (const options of [
    { firstCheck: { refusal: noCount("controller budget UNKNOWN") } },
    { firstCheck: { refusal: noCount("census precheck child: unavailable") } },
    { firstCheck: { refusal: inherited } },
    { firstCheck: { refusal: FIXTURE_COPY }, saveEdits: false },
    { firstCheck: { refusal: FIXTURE_COPY }, harnessCommits: false },
    { firstCheck: { refusal: FIXTURE_COPY }, outcome: "FIX_OUTCOME: NEEDS_SCOPE .github/workflows/ci.yml" },
    { firstCheck: { refusal: FIXTURE_COPY }, outcome: "FIX_OUTCOME: NEEDS_DESIGN architectural decision needed" },
    { firstCheck: { refusal: FIXTURE_COPY }, outcome: "FIX_OUTCOME: FLAKE" },
    { firstCheck: { refusal: FIXTURE_COPY }, outcome: "FIX_OUTCOME: BASE_RED" },
    { firstCheck: {} },
    { firstCheck: { unmeasured: "reach census timed out" } },
  ]) {
    const run = await fixRound(t, options);
    assert.equal(run.attempts.length, 1, JSON.stringify(options));
    assert.equal(run.accountedCosts.length, 1);
    assert.ok(run.done, JSON.stringify(options));
    assert.equal(run.done?.census_retry, undefined);
  }
});

test("W1-T15270 criterion 4: instructions are appended only to the repair turn and preserve the outcome contract", async (t) => {
  const run = await fixRound(t, { firstCheck: { refusal: FIXTURE_COPY }, secondCheck: {} });
  const [first, retry] = run.attempts.map(args => args.prompt);
  assert.ok(retry?.startsWith(first + "\n\n"));
  assert.ok(!first!.includes(FIXTURE_COPY.text));
  const appended = retry!.slice(first!.length);
  assert.ok(appended.includes(FIXTURE_COPY.text));
  assert.match(appended, /Reuse the test\/helpers\/ builder the refusal names/);
  assert.match(appended, /Never raise a census baseline/);
  assert.match(appended, /never rename, re-spell or relocate code to get under a count/);
  assert.match(appended, /report FIX_OUTCOME as before/);
  assert.doesNotMatch(appended, /FIX_OUTCOME:/);
});

const RETRY_REPORT = "REPORT\nFIX_OUTCOME: FIXED\nI saved the revised edits.";
const WORKER_SETTINGS = join(REPO_ROOT, "settings", "worker.json");

interface ProviderBoundary { argv?: string[]; prompt?: string; resume?: string; result?: WorkerResult; withheld: unknown[] }

/** The census turn through the real router (spawnWorker) and the real Codex adapter; only the child process is a stand-in.
 *  `root` is the worker's state root, outside the worktree, where the router materializes the worker home. */
function codexRetry(seen: ProviderBoundary, root: string) {
  return async (args: SpawnWorkerArgs, editsPath: string): Promise<WorkerResult> => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    let prompt = "";
    stdin.on("data", (chunk: Buffer) => { prompt += chunk.toString(); });
    const result = await spawnWorker({
      ...args, settingsFile: WORKER_SETTINGS,
      config: { root, claudeBin: "/unused/claude", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh",
        codexModel: "gpt-6-luna", codexHome: join(root, "codex-home"), harnessCommitsFix: true } } as Config,
      providerRouting: { ...args.providerRouting, spawnCodex: spawnCodexWorker },
      containment: {
        spawn: (spawned) => {
          seen.argv = spawned.args;
          writeFileSync(editsPath, "second edits");
          stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "codex-census-turn" })}\n`);
          stdout.write(`${JSON.stringify({ type: "turn.started" })}\n`);
          stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: RETRY_REPORT } })}\n`);
          stdout.write(`${JSON.stringify({ type: "turn.completed", usage: {} })}\n`);
          stdout.end();
          queueMicrotask(() => child.emit("exit", 0));
          return { process: child as never, pid: 37_921 };
        },
        teardown: () => {},
      },
    });
    seen.prompt = prompt;
    seen.result = result;
    return result;
  };
}

/** The census turn through the real router and the real Claude adapter; only the SDK query is a stand-in. */
function claudeRetry(seen: ProviderBoundary, root: string) {
  return async (args: SpawnWorkerArgs, editsPath: string): Promise<WorkerResult> => {
    const result = await spawnWorker({
      ...args, settingsFile: WORKER_SETTINGS,
      config: { root, claudeBin: "/unused/claude", workerProviders: { enabled: ["claude"], harnessCommitsFix: true } } as Config,
      claudeExecutable: { cache: createClaudeExecutableCache(), deps: {
        env: { RMD_CLAUDE_BIN: "/fixture/claude" }, home: root, exists: () => true,
        which: () => "/fixture/claude", canExecute: () => true, locations: [],
      } },
      keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({
        claudeAiOauth: { accessToken: "fixture-only", expiresAt: Date.now() + 3_600_000 },
      }) },
      queryFn: ((query: { prompt: string; options: { resume?: string } }) => {
        seen.prompt = query.prompt;
        seen.resume = query.options.resume;
        writeFileSync(editsPath, "second edits");
        return (async function* () {
          yield { type: "result", subtype: "success", is_error: false, result: RETRY_REPORT,
            session_id: "census-session", total_cost_usd: 2, num_turns: 1 };
        })();
      }) as SpawnWorkerArgs["queryFn"],
    });
    seen.result = result;
    return result;
  };
}

test("W1-T15270 criterion 1: a writable Codex census turn is a provider-fresh-only handoff at the provider boundary", async (t) => {
  const seen: ProviderBoundary = { withheld: [] };
  const run = await fixRound(t, { mount: CODEX_MOUNT, firstProvider: "codex", firstCheck: { refusal: FIXTURE_COPY }, secondCheck: {},
    retryWorker: codexRetry(seen, ownedFixtureDir(t, "codex-worker-root").dir) });
  assert.equal(run.attempts.length, 2);
  const argv = seen.argv!;
  assert.ok(argv, "the Codex adapter built a real argv");
  assert.deepEqual(seen.result?.continuation, { mode: "fresh-handoff", reason: "codex-writer-fresh-only", from: "codex", to: "codex" });
  assert.equal(argv[0], "exec");
  assert.equal(argv.includes("resume"), false, "a writable Codex turn never takes the containment-less resume form");
  assert.equal(argv.includes(run.first.sessionId), false);
  assert.equal(argv[argv.indexOf("-C") + 1], run.worktree, "the fresh turn keeps the worktree cwd");
  assert.deepEqual(argv.flatMap((arg, index) => arg === "--add-dir" ? [argv[index + 1]] : []),
    [join(realpathSync(homedir()), ".cache", "remudero", "swc-native")], "the writer keeps its one --add-dir");
  assert.ok(argv.includes('permissions.rmd_writer.extends=":workspace"'), "the writable sandbox is kept");
  assert.ok(seen.prompt!.includes(run.attempts[0]!.prompt), "the handoff carries the round prompt");
  assert.ok(seen.prompt!.includes(FIXTURE_COPY.text), "and the refusal text");
  assert.deepEqual(run.measuredEdits, ["first edits", "second edits"]);
  assert.equal(run.pushes.length, 1);
  assert.equal(run.done?.census_retry, "cleared");
});

test("W1-T15270 criterion 1: a Claude census turn resumes the first turn's session at the provider boundary", async (t) => {
  const seen: ProviderBoundary = { withheld: [] };
  const run = await fixRound(t, { firstCheck: { refusal: REACH }, secondCheck: {}, retryWorker: claudeRetry(seen, ownedFixtureDir(t, "claude-worker-root").dir) });
  assert.equal(run.attempts.length, 2);
  assert.equal(seen.resume, run.first.sessionId);
  assert.deepEqual(seen.result?.continuation, { mode: "resumed", reason: "same-provider", from: "claude", to: "claude" });
  assert.ok(seen.prompt!.includes(REACH.text));
  assert.equal(seen.prompt!.includes("Fresh-session handoff"), false, "a real resume carries no handoff context");
  assert.equal(run.pushes.length, 1);
  assert.equal(run.done?.census_retry, "cleared");
});

test("W1-T15270 criterion 2: an operator pause between turns leaves the first refusal deciding, census_retry not-spawned", async (t) => {
  const seen: ProviderBoundary = { withheld: [] };
  const run = await fixRound(t, { firstCheck: { refusal: FIXTURE_COPY }, secondCheck: {}, nextStrike: true,
    retryWorker: (args) => spawnWorker({ ...args, readWorkerAdmissionHold: () => ({ control: "PAUSE", detail: "operator pause" }),
      logWorkerSpawnWithheld: (row) => { seen.withheld.push(row); } }) });
  assert.equal(seen.withheld.length, 1, "the real worker boundary withheld the census turn before launch");
  assert.deepEqual(run.measuredEdits, ["first edits", "first edits"], "one census per strike, none for a turn that never started");
  assert.deepEqual(run.accountedCosts, [1, 1], "only the two strikes' workers, which ran, are accounted");
  assert.equal(run.refusal?.reason, FIXTURE_COPY.text);
  assert.equal(run.refusal?.strike, 1);
  assert.equal(run.refusal?.census_retry, "not-spawned");
  assert.equal(run.done?.census_retry, "not-spawned");
  assert.equal(run.done?.cost_usd, 1);
  assert.ok(run.attempts.at(-1)!.prompt.includes(`the harness could not commit it — ${FIXTURE_COPY.text}`));
  assert.deepEqual(run.reports, []);
  assert.deepEqual(run.pushes, []);
});

test("W1-T15270 criterion 3: edits an earlier strike left buy no census turn when this strike's worker saved nothing", async (t) => {
  const run = await fixRound(t, { firstCheck: { refusal: FIXTURE_COPY }, secondCheck: { refusal: SECOND }, nextStrike: true,
    nextStrikeSavesNothing: true });
  const censusTurns = run.attempts.filter(args => args.prompt.includes("The harness measured your saved edits"));
  assert.equal(censusTurns.length, 1, "strike 1's worker saved edits and bought the one census turn");
  assert.equal(run.attempts.length, 3, "strike 2's worker saved nothing new, so no census turn follows it");
  const refusals = run.rows.filter(row => row.step === "fix.commit_refused").map(row => row.fields);
  assert.deepEqual(refusals.map(row => [row.strike, row.census_retry, row.reason]),
    [[1, "still-refused", SECOND.text], [2, undefined, SECOND.text]]);
  assert.equal(run.result.strikes, 2);
  assert.deepEqual(run.pushes, []);
  const said: string[] = [];
  assert.equal(await worktreeContentTree(ownedFixtureDir(t, "not-a-worktree").dir, line => said.push(line)), undefined);
  assert.match(said.join("\n"), /saved edits could not be read/);
});
