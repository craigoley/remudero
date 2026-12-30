import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { escalatedReviewerTailBound, REVIEWER_TAIL_STOPPED_STEP, reviewerCommandLimitMs, reviewerDurationTail } from "#src/lib/reviewer-duration-tail.js";
import { WORKER_BASH_MAX_TIMEOUT_MS } from "#src/lib/worker-provider.js";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runReview } from "#test/helpers/run-task-test.js";

const MODEL = "claude-opus-5-6";
const MINUTE = 60_000;
const CLOCK_BOUND_MS = 90 * MINUTE;
/** Healthy reviews of 4 to 6 minutes, as rows of the ledger. */
const HEALTHY = [4, 4.5, 5, 5.5, 6].map((minutes) => call(minutes * MINUTE));
const MEDIAN = 5 * MINUTE;

function call(worker_duration_ms: number, routed_model = MODEL) {
  return { step: "review.reviewer", subtype: "success", verdict: "success", routed_model, worker_duration_ms };
}
function stop(observed_duration_ms: number) {
  return { step: REVIEWER_TAIL_STOPPED_STEP, routed_model: MODEL, observed_duration_ms };
}

type Env = NodeJS.ProcessEnv;

/** The real spawn with a fake CLI: returns the environment the Claude process is launched with. */
async function launch(args: SpawnWorkerArgs, dir: string, envs: Env[]) {
  const settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  return await spawnWorker({
    ...args, settingsFile, mountProvider: "claude", config: { root: dir, claudeBin: "/bin/bash" },
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: {
      env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/bin/bash" }, home: dir, exists: () => true, canExecute: () => true, locations: [],
    } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "fixture", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (({ options }) => (async function* () {
      assert.ok(options?.spawnClaudeCodeProcess);
      const env = { ...options.env };
      const child = options.spawnClaudeCodeProcess({ command: "/bin/bash", args: ["-c", "echo ok"], cwd: dir, env, signal: new AbortController().signal });
      await new Promise<void>((resolve, reject) => { child.on("error", reject); child.on("exit", () => resolve()); });
      envs.push(env);
      yield { type: "result", subtype: "success", is_error: false, result: "REVIEW_VERDICT 1: PASS", session_id: "command-limit", total_cost_usd: 0, num_turns: 1 };
    })()) as SpawnWorkerArgs["queryFn"],
  });
}

/** One real review of a one-line change, with `history` as the ledger's earlier reviews. */
async function review(t: TestContext, history: readonly Record<string, unknown>[]) {
  const prUrl = "https://github.com/acme/remudero/pull/19981";
  const repo = gitRepo({ scope: t, kind: "reviewer-command-limit" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/marker.ts"), "export const READY = true;\n");
  repo.git("add", "src/marker.ts");
  repo.git("commit", "-qm", "fixture source");
  const headSha = repo.git("rev-parse", "HEAD");
  const ledgerPath = join(repo.dir, ".git", "ledger.ndjson");
  writeFileSync(ledgerPath, history.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const report = "the marker is present";
  const shim = ghShim([{ when: "pulls/19981", stdout: JSON.stringify({ number: 19981, state: "open", body: report,
    head: { ref: "fixture", sha: headSha }, html_url: prUrl }) },
  { when: "pr diff", stdout: "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+export const READY = true;\n" },
  { when: "/statuses?", stdout: "[[]]" }, { when: "api", stdout: "{}" }]);
  const home = ownedFixtureDir(t, "reviewer-command-limit-home").dir;
  const previous = { PATH: process.env.PATH, HOME: process.env.HOME };
  t.after(() => { Object.assign(process.env, previous); });
  process.env.PATH = `${shim.dir}:${previous.PATH ?? ""}`;
  process.env.HOME = home;
  const envs: Env[] = [];
  const spawns: SpawnWorkerArgs[] = [];
  const models: Array<string | undefined> = [];
  await runReview({ owner: "acme", repo: "remudero", prUrl, report, platform: "linux", runId: "command-limit",
    task: { id: "W1-T1", files: ["src/marker.ts"], risk: "low", budget_usd: 0.5,
      acceptance: [{ claim: report, proof: "grep: READY in src/marker.ts" }] },
    settingsFile: join(home, "settings.json"), config: { root: repo.dir, claudeBin: "/unused" } as never,
    requireSemanticReview: true, headCheckoutDir: repo.dir, ledgerPath,
    log: (step, fields = {}) => appendLedger(ledgerPath, { step, run_id: "command-limit", task_id: "W1-T1", ...fields }),
    say: () => {}, account: (result) => result, budgetUsd: 0.5, reviewerClockBoundMs: CLOCK_BOUND_MS,
    reviewerMount: { model: MODEL, effort: "high", maxTurns: 11, contextBudget: 120_000 },
    reviewerSpawnWorker: (args) => {
      spawns.push(args);
      const assigned = args.onSelectionAssignment;
      return launch({ ...args, onSelectionAssignment: (assignment) => { models.push(assignment.selected.model); assigned?.(assignment); } }, home, envs);
    },
    readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused" });
  Object.assign(process.env, previous);
  assert.equal(models[0], MODEL, "the history is of the model the spawn chose");
  return { env: envs[0]!, spawn: spawns[0]!, rows: readFileSync(ledgerPath, "utf8") };
}

test("W1-T19981: a reviewer's command limit leaves an ordinary review's time before the bound", () => {
  const bound = escalatedReviewerTailBound(reviewerDurationTail(HEALTHY, MODEL), 0, CLOCK_BOUND_MS)!;
  const limit = reviewerCommandLimitMs(HEALTHY, MODEL, bound, WORKER_BASH_MAX_TIMEOUT_MS)!;
  assert.equal(limit, Math.floor(bound - MEDIAN));
  assert.ok(bound - limit >= MEDIAN, "a command that runs to its limit leaves a median review's time");
  const doubled = escalatedReviewerTailBound(reviewerDurationTail(HEALTHY, MODEL), 1, CLOCK_BOUND_MS)!;
  assert.equal(reviewerCommandLimitMs(HEALTHY, MODEL, doubled, WORKER_BASH_MAX_TIMEOUT_MS), Math.floor(2 * bound - MEDIAN));
  // Neither a stopped review nor another model's is a healthy review of this model.
  const mixed = [...HEALTHY, stop(40 * MINUTE), stop(41 * MINUTE), call(1, "claude-sonnet-5-6"), call(1, "claude-sonnet-5-6")];
  assert.equal(reviewerCommandLimitMs(mixed, MODEL, bound, WORKER_BASH_MAX_TIMEOUT_MS), limit);
});

test("W1-T19981: the reviewer is started with its own command limit", async (t) => {
  const { env, spawn } = await review(t, HEALTHY);
  const bound = reviewerDurationTail(HEALTHY, MODEL)!;
  assert.equal(env.BASH_MAX_TIMEOUT_MS, String(Math.floor(bound - MEDIAN)));
  assert.equal(env.BASH_DEFAULT_TIMEOUT_MS, env.BASH_MAX_TIMEOUT_MS);
  // `env` stands in for the daemon's own environment where a blocked spawn looks for its paid fallback, so it stays unset.
  assert.equal(spawn.env, undefined);
});

test("W1-T19981: no review bound sets no command limit, and none exceeds the worker maximum", async (t) => {
  assert.equal(reviewerCommandLimitMs(HEALTHY, MODEL, undefined, WORKER_BASH_MAX_TIMEOUT_MS), undefined, "no bound");
  assert.equal(reviewerCommandLimitMs([stop(MINUTE)], MODEL, MINUTE, WORKER_BASH_MAX_TIMEOUT_MS), undefined, "no healthy review");
  assert.equal(reviewerCommandLimitMs(HEALTHY, MODEL, MEDIAN, WORKER_BASH_MAX_TIMEOUT_MS), undefined, "no time beside the median");
  assert.equal(reviewerCommandLimitMs(HEALTHY, MODEL, 80 * MINUTE, WORKER_BASH_MAX_TIMEOUT_MS), WORKER_BASH_MAX_TIMEOUT_MS);
  const { env } = await review(t, HEALTHY.slice(0, 2));
  assert.equal(env.BASH_MAX_TIMEOUT_MS, String(WORKER_BASH_MAX_TIMEOUT_MS));
  assert.equal(env.BASH_DEFAULT_TIMEOUT_MS, String(WORKER_BASH_MAX_TIMEOUT_MS));
});

test("W1-T19981: other workers keep the 30-minute command limit", async (t) => {
  const { dir } = ownedFixtureDir(t, "worker-command-limit");
  const previousHome = process.env.HOME;
  t.after(() => { process.env.HOME = previousHome; });
  process.env.HOME = dir;
  const envs: Env[] = [];
  await launch({ cwd: dir, prompt: "build", permissionMode: "bypassPermissions", settingsFile: "" }, dir, envs);
  assert.equal(envs[0]!.BASH_MAX_TIMEOUT_MS, "1800000");
  assert.equal(envs[0]!.BASH_DEFAULT_TIMEOUT_MS, "1800000");
});

test("W1-T19981: the review bound and its doubling stay as they were", () => {
  const log = MEDIAN * Math.exp(3 * 1.4826 * Math.log(5 / 4.5));
  const raw = MEDIAN + 3 * 1.4826 * 0.5 * MINUTE;
  const bound = reviewerDurationTail(HEALTHY, MODEL)!;
  assert.ok(Math.abs(bound - Math.max(raw, log, 5.5 * MINUTE)) < 1e-6);
  assert.equal(escalatedReviewerTailBound(bound, 1, CLOCK_BOUND_MS), 2 * bound);
  assert.equal(escalatedReviewerTailBound(bound, 9, CLOCK_BOUND_MS), undefined);
});
