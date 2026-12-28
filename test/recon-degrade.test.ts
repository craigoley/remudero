import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runTask, taskRecordContextLine, workerVisibleRecordPath } from "#src/run-task.js";
import { dispatchTaskRecord, unresolvedTaskRecord } from "#src/cli/commands/run-task-verb.js";
import type { Config } from "#src/lib/config.js";
import type { GitHub } from "#src/lib/status.js";
import { cashDivertToolsForLane } from "#src/lib/worker.js";
import type { SpawnWorkerArgs, WorkerResult, spawnWorker } from "#src/lib/worker.js";
import type { ProbeExecResult } from "#src/lib/containment.js";
import type { ProbeExecResult as IsolationProbeExecResult } from "#src/lib/isolation.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { opsTaskRecordContract, renderTaskRecordContext, taskRecordDelivery } from "#src/lib/task-record-context.js";
import * as taskRecordContext from "#src/lib/task-record-context.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// ── W1-T299: a recon worker that runs out of turns must not kill the whole dispatch — a
// read-only preamble failing must never cost the task its ability to ever run again. These
// mirror test/run-task.test.ts's W1-T105 followup-harvest fixture (a REAL local git "origin"
// standing in for GitHub, a fake `gh` on PATH, an injectable `spawn`) to drive the REAL
// runTask() dispatch path all the way to a real implement spawn, never a unit test of the
// retry/degrade logic in isolation. ──────────────────────────────────────────────────────

const runTaskSrc = readFileSync(fileURLToPath(new URL("../src/cli/commands/run-task-verb.ts", import.meta.url)), "utf8");

function result(over: Partial<WorkerResult>): WorkerResult {
  return {
    sessionId: "s",
    costUsd: 0,
    numTurns: 0,
    text: "",
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    model: "default",
    effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {},
    compactionEvents: [],
    qualitySuspect: false,
    ...over,
  };
}

const FIXTURE_PLAN = [
  "- id: T-RECON-DEGRADE",
  "  title: recon-degrade wiring probe",
  "  repo: remudero",
  "  type: implement",
  "  verify: auto",
  "  risk: medium",
  "  files: [src/lib/daemon.ts]",
  "  origin: architect",
  "  status: queued",
  "",
].join("\n");

/** An offline GitHub gateway: projectPlan runs with zero network round-trips. */
const OFFLINE_GITHUB: GitHub = {
  prByRef: () => null,
  findMergedByTrailer: () => null,
  headRefName: () => undefined,
  prBody: () => undefined,
};

/** A containmentExec that reports the outside-cwd write OS-DENIED — containment PASSES. */
const holdingContainmentExec = (token: string): Promise<ProbeExecResult> =>
  Promise.resolve({
    transcript: `touch ../${token}.txt: Operation not permitted`,
    outsideWriteCreated: false,
    insideWriteCreated: true,
    costUsd: 0,
  });

/** An isolationExec reporting zero inherited operator aliases/functions — isolation PASSES. */
const cleanIsolationExec = (): Promise<IsolationProbeExecResult> =>
  Promise.resolve({
    transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -",
    aliasCount: 0,
    functionCount: 0,
    functionNames: "-",
    costUsd: 0,
  });

/** A real, throwaway BARE "origin" + a real clone at `repoDir` (mirrors run-task.test.ts's
 *  own `followupGitFixture`) — `worktreeAdd`'s `git fetch`/`git worktree add` and the run's
 *  later `git push origin HEAD` all run for real, entirely offline. */
function gitFixture(root: string, seedFiles: Record<string, string> = {}): { repoDir: string } {
  const originGit = mkdtempSync(join(tmpdir(), "runtask-recon-degrade-origin-"));
  execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", originGit]);
  const seed = mkdtempSync(join(tmpdir(), "runtask-recon-degrade-seed-"));
  execFileSync("git", ["clone", "-q", originGit, seed]);
  execFileSync("git", ["-C", seed, "config", "user.email", "recon-degrade-test@example.invalid"]);
  execFileSync("git", ["-C", seed, "config", "user.name", "recon-degrade-test"]);
  writeFileSync(join(seed, "README.md"), "seed\n");
  for (const [name, text] of Object.entries(seedFiles)) {
    const path = join(seed, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  execFileSync("git", ["-C", seed, "add", "-A"]);
  execFileSync("git", ["-C", seed, "commit", "-q", "-m", "seed"]);
  execFileSync("git", ["-C", seed, "push", "-q", "origin", "main"]);

  const repoDir = join(root, "repos", "remudero");
  mkdirSync(join(root, "repos"), { recursive: true });
  execFileSync("git", ["clone", "-q", originGit, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "recon-degrade-test@example.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "recon-degrade-test"]);
  return { repoDir };
}

/** A fake `gh` on PATH answering the handful of subcommands this run reaches, red on CI so
 *  the run reaches its terminal verdict right after the implement spawn (mirrors
 *  run-task.test.ts's own `followupFakeGh`). */
function fakeGh(branch: string): string {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "runtask-recon-degrade-bin-"));
  const fakeGhPath = join(fakeBinDir, "gh");
  writeFileSync(
    fakeGhPath,
    [
      "#!/bin/bash",
      "set -e",
      "if [[ \"$1\" == 'pr' && \"$2\" == 'view' ]]; then",
      `  if [[ "$5" == 'headRefName' ]]; then echo '{"headRefName":"${branch}"}'; exit 0; fi`,
      "  if [[ \"$5\" == 'body' ]]; then echo '{\"body\":\"\"}'; exit 0; fi",
      "  if [[ \"$5\" == 'statusCheckRollup' ]]; then echo '{\"statusCheckRollup\":[{\"name\":\"ci\",\"conclusion\":\"FAILURE\"}]}'; exit 0; fi",
      "fi",
      "if [[ \"$1\" == 'pr' && \"$2\" == 'edit' ]]; then exit 0; fi",
      // W1-T2268: `pollToGate`/`waitForCiGreen` no longer spend `gh pr view --json state,
      // statusCheckRollup` (GraphQL) — they read the rollup over REST — so the three argv shapes
      // below are what production now asks for. Answering them keeps this fixture's ORIGINAL
      // contract intact -- red CI on the first poll -- rather than changing what the test asserts.
      "if [[ \"$1\" == 'api' ]]; then",
      "  case \"$2\" in",
      "    */check-runs*) echo '{\"check_runs\":[{\"name\":\"ci\",\"status\":\"completed\",\"conclusion\":\"failure\"}]}'; exit 0 ;;",
      "    */status) echo '{\"state\":\"failure\",\"statuses\":[]}'; exit 0 ;;",
      `    */pulls/*) echo '{"number":1,"state":"open","merged":false,"head":{"sha":"deadbee","ref":"${branch}"}}'; exit 0 ;;`,
      "  esac",
      "fi",
      "exit 1",
      "",
    ].join("\n"),
  );
  chmodSync(fakeGhPath, 0o755);
  return fakeBinDir;
}

/** Runs a fixture dispatch with the given `spawn`, returning the RunResult and the parsed
 *  ledger lines. Shared by every behavioral test below. */
async function runFixture(
  t: import("node:test").TestContext,
  spawn: typeof spawnWorker,
  // `planText` and the returned `planPath` exist for the record-path tests at the end of this
  // file, which need a task record carrying acceptance criteria AND need to assert on the exact
  // path the prompt names. Defaulted, so every test above is untouched.
  planText: string = FIXTURE_PLAN,
  // Files committed to the fixture repo, so they reach the worktree the run cuts from it.
  seedFiles: Record<string, string> = {},
  workerRuleHeadlinesEnabled?: boolean,
  workerPlan: { text?: string; file?: string; omit?: boolean } = {},
  maskRecon?: boolean,
): Promise<{
  res: Awaited<ReturnType<typeof runTask>>;
  ledger: Array<Record<string, unknown>>;
  planPath: string;
}> {
  const root = mkdtempSync(join(tmpdir(), "runtask-recon-degrade-root-"));
  const planFile = workerPlan.file ?? "plan/tasks.yaml";
  const planPath = join(root, planFile);
  mkdirSync(dirname(planPath));
  writeFileSync(planPath, planText);
  const config: Config = { claudeBin: "/bin/true", root, installRoot: process.cwd() };

  // `omit` leaves the plan file out of the committed tree, so the worker's checkout lacks the record file.
  gitFixture(root, { ...(workerPlan.omit ? {} : { [planFile]: workerPlan.text ?? planText }), ...seedFiles });

  const FIXED_TS = 1785100000000;
  const branch = `run-T-RECON-DEGRADE-${FIXED_TS}`;
  const fakeBinDir = fakeGh(branch);
  const savedPath = process.env.PATH;
  process.env.PATH = `${fakeBinDir}:${savedPath}`;
  const dateNowSpy = t.mock.method(Date, "now", () => FIXED_TS);

  const { withLiveWritesAllowed } = await import("#src/lib/live-write-guard.js");
  try {
    const res = await withLiveWritesAllowed(() =>
      runTask("T-RECON-DEGRADE", {
        skipGitSync: true,
        planPath,
        config,
        github: OFFLINE_GITHUB,
        spawn,
        containmentExec: holdingContainmentExec,
        isolationExec: cleanIsolationExec,
        ...(workerRuleHeadlinesEnabled === undefined ? {} : { workerRuleHeadlinesEnabled }),
        ...(maskRecon === undefined ? {} : { maskRecon }),
      }),
    );
    const ledger = readFileSync(join(root, "state", "ledger.ndjson"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return { res, ledger, planPath };
  } finally {
    dateNowSpy.mock.restore();
    process.env.PATH = savedPath;
    rmSync(root, { recursive: true, force: true });
  }
}

// ── Static: the source actually implements the ledger line + prompt note ─────────────────

test("recon.degraded is ledgered in src/run-task.ts, naming the subtype", () => {
  assert.match(runTaskSrc, /log\("recon\.degraded"/, "run-task.ts must log a recon.degraded ledger line");
  const idx = runTaskSrc.indexOf('log("recon.degraded"');
  const block = runTaskSrc.slice(idx, idx + 400);
  assert.match(block, /subtype:\s*recon\.subtype/, "the recon.degraded line must name the subtype");
});

test("the implement prompt gets an EXPLICIT recon-absence claim on degrade, never a silent omission", () => {
  assert.match(runTaskSrc, /reconDegradedContextNote/, "a degraded recon must render an explicit absence note");
  const fnIdx = runTaskSrc.indexOf("function reconDegradedContextNote");
  const fnBlock = runTaskSrc.slice(fnIdx, fnIdx + 800);
  assert.match(fnBlock, /RECON CONTEXT ABSENT/, "the note must say, in words, that recon context is absent");
  assert.match(fnBlock, /citation\(`recon#\$\{taskId\}`\)/, "the absence note still carries a recon# citation (provenance gate)");
});

// ── Behavioral: recon errors ONCE then succeeds — no degrade, implement gets real context ──

test("BEHAVIORAL: a recon that errors once and succeeds on retry reaches implement with REAL recon context — never degraded", async (t) => {
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length === 1) {
      // First recon attempt: error_max_turns — the measured dominant recon failure shape.
      return result({ sessionId: "s-recon-1", subtype: "error_max_turns", isError: true, numTurns: 20 });
    }
    if (spawnCalls.length === 2) {
      // Retry succeeds — a real OBSERVED line for the implement prompt to cite.
      return result({
        sessionId: "s-recon-2",
        text: "RECON REPORT\nOBSERVED: the repo has a README.md\nINFERRED: nothing\nCOULDN'T-VERIFY: nothing\n",
      });
    }
    // Implement.
    return result({ sessionId: "s-implement", text: "REPORT\nPR_URL: https://github.com/acme/remudero/pull/1\n" });
  };

  const { res, ledger } = await runFixture(t, spawn);

  assert.equal(res.verdict, "blocked_ci", "the run reaches implement and its post-PR terminal verdict");
  assert.equal(spawnCalls.length, 3, "recon attempt 1 (error), recon attempt 2 (retry), implement — no fourth spawn");

  assert.equal(ledger.filter((l) => l.step === "recon.retry").length, 1, "exactly one bounded retry is ledgered");
  assert.equal(ledger.filter((l) => l.step === "recon.degraded").length, 0, "a retry that SUCCEEDS never degrades");

  const implementSpawn = spawnCalls[2];
  assert.match(String(implementSpawn.prompt), /the repo has a README\.md/, "the real recon OBSERVED line reaches the implement prompt");
  assert.doesNotMatch(String(implementSpawn.prompt), /RECON CONTEXT ABSENT/, "a successful retry never injects the absence note");
});

// ── Behavioral: recon errors TWICE — degrades, implement still spawns with the absence note ─

test("BEHAVIORAL: a recon that errors twice in a row DEGRADES (never aborts the run) — implement still spawns with an explicit absent-context note, and the degrade is ledgered naming the subtype", async (t) => {
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length <= 2) {
      // Both recon attempts die on the turn cap.
      return result({ sessionId: `s-recon-${spawnCalls.length}`, subtype: "error_max_turns", isError: true, numTurns: 20 });
    }
    // Implement still runs — a REAL dispatch, per the task's mandate.
    return result({ sessionId: "s-implement", text: "REPORT\nPR_URL: https://github.com/acme/remudero/pull/1\n" });
  };

  const { res, ledger } = await runFixture(t, spawn);

  assert.equal(res.verdict, "blocked_ci", "the run reaches implement and a real terminal verdict — never fatal at recon");
  assert.equal(spawnCalls.length, 3, "recon attempt 1, recon attempt 2 (retry), implement — the bounded retry, then degrade");

  assert.equal(ledger.filter((l) => l.step === "recon.retry").length, 1, "the one bounded retry is ledgered");
  const degraded = ledger.filter((l) => l.step === "recon.degraded");
  assert.equal(degraded.length, 1, "the second failure is ledgered as recon.degraded, exactly once");
  assert.equal(degraded[0].subtype, "error_max_turns", "recon.degraded names the subtype that caused it");

  // implement must still be a REAL run.start dispatch (the per-task breaker's own counter) —
  // this run's run.start line was ledgered before recon ever spawned, unconditionally.
  assert.equal(ledger.filter((l) => l.step === "run.start" && l.task_id === "T-RECON-DEGRADE").length, 1);
  assert.equal(ledger.filter((l) => l.step === "verdict" && l.stage === "recon").length, 0, "recon never produces its own terminal verdict on a degrade — the run is NOT killed");

  const implementSpawn = spawnCalls[2];
  assert.match(String(implementSpawn.prompt), /RECON CONTEXT ABSENT/, "implement is explicitly told recon context is absent");
  assert.match(String(implementSpawn.prompt), /error_max_turns/, "the absence note names the subtype, same as the ledger line");
});

// ── Behavioral: a BUDGET breach at recon is the ONE exception the task carved out — it stays
// FATAL (never retried, never degraded) exactly like every other stage, on EITHER attempt ────

test("BEHAVIORAL: a recon budget breach on the FIRST attempt is FATAL — no retry, no implement, blocked_budget", async (t) => {
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    // The lone spawn breaches maxBudgetUsd — workerErrorVerdict's own doc says dollars are
    // the hard backstop and are NEVER retried, recon included.
    return result({ sessionId: "s-recon-1", subtype: "error_max_budget_usd", isError: true, numTurns: 5 });
  };

  const { res, ledger } = await runFixture(t, spawn);

  assert.equal(res.verdict, "blocked_budget", "a recon budget breach still ends the run as blocked_budget");
  assert.equal(spawnCalls.length, 1, "no bounded retry and no implement spawn follow a budget breach");

  assert.equal(ledger.filter((l) => l.step === "recon.retry").length, 0, "a budget breach is never retried");
  assert.equal(ledger.filter((l) => l.step === "recon.degraded").length, 0, "a budget breach degrades nothing — it is fatal");
  const verdicts = ledger.filter((l) => l.step === "verdict" && l.stage === "recon");
  assert.equal(verdicts.length, 1, "the budget breach is ledgered as the run's one terminal verdict");
  assert.equal(verdicts[0].verdict, "blocked_budget");
  assert.equal(verdicts[0].subtype, "error_max_budget_usd");
});

test("BEHAVIORAL: a recon budget breach on the SECOND (retry) attempt is still FATAL — never degraded to implement", async (t) => {
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length === 1) {
      // First attempt: an ordinary (non-budget) error — earns the ONE bounded retry.
      return result({ sessionId: "s-recon-1", subtype: "error_max_turns", isError: true, numTurns: 20 });
    }
    // The retry itself breaches maxBudgetUsd — still fatal, never degraded to implement.
    return result({ sessionId: "s-recon-2", subtype: "error_max_budget_usd", isError: true, numTurns: 5 });
  };

  const { res, ledger } = await runFixture(t, spawn);

  assert.equal(res.verdict, "blocked_budget", "the retry's budget breach ends the run as blocked_budget, never a degrade");
  assert.equal(spawnCalls.length, 2, "recon attempt 1 (error), recon attempt 2 (budget breach) — implement never spawns");

  assert.equal(ledger.filter((l) => l.step === "recon.retry").length, 1, "the one bounded retry is still ledgered before the breach");
  assert.equal(ledger.filter((l) => l.step === "recon.degraded").length, 0, "a budget breach on the retry is fatal, not a degrade");
  const verdicts = ledger.filter((l) => l.step === "verdict" && l.stage === "recon");
  assert.equal(verdicts.length, 1, "the retry's budget breach is ledgered as the run's one terminal verdict");
  assert.equal(verdicts[0].verdict, "blocked_budget");
  assert.equal(verdicts[0].subtype, "error_max_budget_usd");
});

// ── THE DEGRADED WORKER IS TOLD WHERE TO LOOK ────────────────────────────────────────────────
// `reconDegradedContextNote` has always ended "rely only on the CONTEXT/TASK below and your own
// read-only inspection" and never said WHERE. Nothing else in the prompt carries the task's own
// text: `renderImplementPrompt` renders `task.prompt ?? task.title` (MEASURED: zero of 425 task
// records carry `prompt:`), `.design` has ZERO reads anywhere in src/, and `task.acceptance` is
// consumed by `runReview` — the REVIEWER. So recon is the sole transport for the specification,
// and a degraded run loses it entirely. MEASURED on W1-T399: 138 turns, zero commits.
//
// THESE ARE BEHAVIOURAL ON PURPOSE. Asserting the string exists in the note function would prove
// nothing about what a worker receives — the degraded path could render a different template, or
// the provenance linter could reject the added CONTEXT block and kill the run. Both tests drive
// the REAL runTask degrade and assert on `spawnCalls[2].prompt`, the bytes implement is handed.

const FIXTURE_PLAN_WITH_ACCEPTANCE = [
  "- id: T-RECON-DEGRADE",
  "  title: recon-degrade wiring probe",
  "  repo: remudero",
  "  type: implement",
  "  verify: auto",
  "  risk: medium",
  "  files: [src/lib/daemon.ts]",
  "  origin: architect",
  "  status: queued",
  "  acceptance:",
  '    - claim: "the widget is load-bearing"',
  '      proof: "unit test: the widget bears load"',
  '    - claim: "the second criterion is also carried"',
  '      proof: "grep: WIDGET in src/lib/daemon.ts"',
  "",
].join("\n");

const FIXTURE_POINTER = "- YOUR TASK'S OWN RECORD IS AT plan/tasks.yaml — READ IT FIRST. It carries the design, " +
  "rationale and acceptance criteria that recon would otherwise have relayed, and nothing else in this prompt contains them. " +
  "[src: plan#T-RECON-DEGRADE]";

test("BEHAVIORAL: a degraded implement prompt NAMES the task's own record path and carries its acceptance criteria — the healthy and degraded call sites render a resolvable record byte-identically", async (t) => {
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length <= 2) {
      return result({ sessionId: `s-recon-${spawnCalls.length}`, subtype: "error_max_turns", isError: true, numTurns: 20 });
    }
    return result({ sessionId: "s-implement", subtype: "error_max_budget_usd", isError: true });
  };

  const { ledger, planPath } = await runFixture(t, spawn, FIXTURE_PLAN_WITH_ACCEPTANCE);

  // THE FIXTURE MUST REACH THE DEGRADE BRANCH — asserted before anything is concluded from the
  // prompt. A run that never degraded would also "not contain a wrong note".
  assert.equal(spawnCalls.length, 3, "recon, retry, implement — the fixture reached the degrade");
  assert.equal(ledger.filter((l) => l.step === "recon.degraded").length, 1, "the degrade branch actually ran");

  const prompt = String(spawnCalls[2].prompt);
  assert.match(prompt, /RECON CONTEXT ABSENT/, "the pre-existing absence note is still there");
  // W1-T501: the pointer is now TREE-RELATIVE. It must still name the record the loader would
  // resolve, but as a path the worker can open in its OWN worktree — the absolute orchestrator
  // form is what sent workers writing into the daemon's checkout.
  const relRecord = relative(dirname(dirname(planPath)), planPath);
  assert.ok(
    prompt.includes(relRecord),
    `the prompt must name the record the loader would resolve, tree-relative (${relRecord})`,
  );
  assert.ok(!prompt.includes(planPath), "and NEVER the orchestrator's absolute path");
  assert.match(prompt, /READ IT FIRST/, "and tell the worker to open it before anything else");
  assert.match(prompt, /the widget is load-bearing/, "the acceptance criteria travel with it");
  assert.match(prompt, /the second criterion is also carried/, "every criterion, not just the first");
  assert.match(prompt, /unit test: the widget bears load/, "including each criterion's proof");
  assert.equal(prompt.split("\n").find((line) => line.startsWith("- YOUR TASK'S OWN RECORD IS AT")), FIXTURE_POINTER);
  assert.equal(ledger.find((row) => row.step === "prompt.linted")?.record_delivery, "pointer");
});

// ── AND SO IS THE HEALTHY ONE ────────────────────────────────────────────────────────────────
// This assertion USED TO READ THE OTHER WAY — "a NON-degraded implement prompt gets no record
// note — recon already relayed it" — and #1525's call-site comment gave that as the reason. The
// premise is false at any sha, and the code says so three ways:
//   (1) recon is NEVER TOLD WHICH TASK it is reconning: the spawn passes
//       `renderReconPrompt(planIndexBlock, operatorNotesBlock)` — no task id, no title, no path,
//       and `operatorNotesBlock` is "" for a task with no console notes;
//   (2) only `OBSERVED:` survives `reconObservedToContext`, so a recon that reads the shard and
//       summarises the design under INFERRED has it dropped;
//   (3) that section can be EMPTY, yielding the silently-empty CONTEXT block the degraded note's
//       own doc says must never happen.
// So the pointer was injected exactly when recon FAILED and withheld whenever it worked — while
// the healthy path is the one that runs on every dispatch.
test("BEHAVIORAL: a NON-degraded implement prompt ALSO names the task's own record path — the healthy and degraded call sites render a resolvable record byte-identically", async (t) => {
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length === 1) {
      // A REAL report shape. `parseReconReport` returns null unless the text contains
      // "RECON REPORT", so the bare `OBSERVED:` line this fixture used before parsed to NOTHING —
      // meaning the healthy-path test that preceded this one never actually had recon context to
      // be redundant with. The empty-OBSERVED case is now its own test below, deliberately.
      return result({
        sessionId: "s-recon",
        text: "RECON REPORT\nOBSERVED: the repo has a README.md\nINFERRED: it is a node project\n",
      });
    }
    return result({ sessionId: "s-implement", subtype: "error_max_budget_usd", isError: true });
  };

  const { ledger, planPath } = await runFixture(t, spawn, FIXTURE_PLAN_WITH_ACCEPTANCE);

  // THE FIXTURE MUST REACH THE HEALTHY BRANCH — asserted before anything is concluded from the
  // prompt. A run that degraded would also contain the record path, via the other arm entirely.
  assert.equal(spawnCalls.length, 2, "recon succeeded first time — fixture reached implement without degrading");
  assert.equal(ledger.filter((l) => l.step === "recon.degraded").length, 0, "nothing degraded");

  const prompt = String(spawnCalls[1].prompt);
  assert.doesNotMatch(prompt, /RECON CONTEXT ABSENT/, "still no absence note on the healthy path");
  const relRecord = relative(dirname(dirname(planPath)), planPath);
  assert.ok(prompt.includes(relRecord), `the healthy prompt names the record path too (${relRecord})`);
  assert.ok(!prompt.includes(planPath), "tree-relative on the healthy path as well (W1-T501)");
  assert.match(prompt, /YOUR TASK'S OWN RECORD IS AT/, "with the same READ IT FIRST instruction");
  assert.equal(prompt.split("\n").find((line) => line.startsWith("- YOUR TASK'S OWN RECORD IS AT")), FIXTURE_POINTER);
  assert.equal(ledger.find((row) => row.step === "prompt.linted")?.record_delivery, "pointer");
  assert.match(prompt, /the repo has a README\.md/, "and recon's OBSERVED lines are still relayed");

  // CRITERIA DO NOT TRAVEL HERE. The pointer costs one line; the criteria cost N, recon may
  // already have relayed them, and the record itself carries the design that criteria alone
  // would not give. This is the one asymmetry between the two arms that IS deliberate.
  assert.doesNotMatch(prompt, /Acceptance criteria, verbatim from that record/, "no criteria block");
  assert.doesNotMatch(prompt, /the widget is load-bearing/, "the criteria themselves stay out");
});

test("BEHAVIORAL: the healthy path names the record even when recon's OBSERVED section is EMPTY — a resolvable record keeps the pointer as its record delivery", async (t) => {
  // THE CASE THAT KILLS THE OLD RATIONALE OUTRIGHT. "recon already relayed all of this" assumed
  // recon produced something; an unparseable report yields `parsed?.observed ?? ""` → a CONTEXT
  // block with nothing in it. Before this change that worker got a title and no pointer, without
  // ever tripping the degrade branch that exists to make exactly that absence explicit.
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length === 1) return result({ sessionId: "s-recon", text: "no report shape at all, just prose" });
    return result({ sessionId: "s-implement", subtype: "error_max_budget_usd", isError: true });
  };

  const { ledger, planPath } = await runFixture(t, spawn, FIXTURE_PLAN_WITH_ACCEPTANCE, {}, undefined, { file: "plan/dispatch-tasks.yaml" });

  assert.equal(spawnCalls.length, 2, "recon 'succeeded' — no degrade, so the healthy arm rendered");
  assert.equal(ledger.filter((l) => l.step === "recon.degraded").length, 0, "nothing degraded");
  // W1-T3726 / W1-T2905: the recon dispatch `...cashDivertSpawnFields("recon")` spread must
  // actually reach the spawn args — the wiring, not just the helper (test/a-blocked-auction-
  // falls-back-to-cash.test.ts documents this as its behavioral proof, so a dropped spread here
  // fails a REAL dispatch instead of a text grep).
  assert.deepEqual(
    spawnCalls[0].cashTools,
    cashDivertToolsForLane("recon"),
    "the recon spawn must carry the cash divert surface for recon, or the auction fallback still judges its Claude tools",
  );
  const relRecord = relative(dirname(dirname(planPath)), planPath);
  assert.ok(String(spawnCalls[1].prompt).includes(relRecord), "the pointer is there even with no OBSERVED lines");
  assert.ok(!String(spawnCalls[1].prompt).includes(planPath), "and still tree-relative (W1-T501)");
  assert.equal(ledger.find((row) => row.step === "prompt.linted")?.record_delivery, "pointer");
});

test("the record line says it is absent, not thrown, when the record cannot be resolved", () => {
  // A caller without a full task contract can still render a cited notice and its supplied criteria.
  // mkdtemp-callsite-check counts quotes inside this file's regexes, so the apostrophes must stay paired.
  const absent = taskRecordContextLine("T-NOT-IN-ANY-PLAN", undefined, [{ claim: "unreachable", proof: "unit test: unreachable" }]);
  assert.match(absent, /^- TASK T-NOT-IN-ANY-PLAN'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH/, "an unresolved record says so, naming the task");

  // AND THE CITED SHAPE, since `assertProvenance` is what a malformed line would kill the run at.
  const line = taskRecordContextLine("T-X", "/plan/tasks.d/T-X.yaml");
  assert.match(line, /^- YOUR TASK'S OWN RECORD IS AT \/plan\/tasks\.d\/T-X\.yaml/, "one bullet, path named");
  assert.match(line, /\[src: plan#T-X\]$/, "cited with an ACCEPTED_KIND, on the block's last line");

  // Criteria render as NON-BULLET continuation lines: `contextBlocks` absorbs them into this same
  // block, so they never open uncited blocks of their own.
  const withCriteria = taskRecordContextLine("T-X", "/plan/tasks.d/T-X.yaml", [{ claim: "c1", proof: "p1" }]);
  for (const l of withCriteria.split("\n").slice(1)) {
    assert.doesNotMatch(l, /^\s*[-*+]\s/, `continuation line must not be a bullet: ${JSON.stringify(l)}`);
  }
});

// ── W1-T501: THE RECORD PATH MUST MEAN THE WORKER'S TREE ────────────────────────────────────
//
// THE DEFECT. `taskRecordPath` resolves against the ORCHESTRATOR's `planPath` — the daemon's own
// checkout — and that absolute answer went straight into the worker's prompt. Workers followed it:
// counting Write/Edit calls only, 12 of 41 surviving transcripts wrote into the daemon's checkout
// and 7 wrote there exclusively; 29 wrote only to their worktree (the control that makes those two
// populations distinguishable). The harm is the STALENESS PIN, not lost work — a dirty parent makes
// `daemonFreshnessFromService` report the daemon fresh, so it never restarts onto merged code.
//
// A STRING ASSERTION WOULD PROVE NOTHING, so these RESOLVE the emitted path against a worktree and
// against the orchestrator's tree, and assert which one it lands in. The falsifier drives the SAME
// helper with the pre-fix absolute form and shows it fails that assertion.

/** The two trees a record path could land in, laid out the way production has them. */
function twoTrees(): { orchestrator: string; worktree: string; planPath: string; record: string } {
  const base = mkdtempSync(join(tmpdir(), "w1t501-"));
  const orchestrator = join(base, "remudero");
  const worktree = join(base, "worktrees", "run-W1-T501-1");
  mkdirSync(join(orchestrator, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(worktree, "plan", "tasks.d"), { recursive: true });
  return {
    orchestrator,
    worktree,
    planPath: join(orchestrator, "plan", "tasks.yaml"),
    record: join(orchestrator, "plan", "tasks.d", "W1-T501-x.yaml"),
  };
}

/** Pull the path back out of the rendered bullet, exactly as a worker reading it would. */
function pathFromLine(line: string): string {
  const m = line.match(/^- YOUR TASK'S OWN RECORD IS AT (\S+) —/);
  assert.ok(m, `the bullet must name a path: ${JSON.stringify(line.slice(0, 90))}`);
  return m![1];
}

test("W1-T501: the task record line never names the orchestrator checkout", () => {
  const { orchestrator, worktree, planPath, record } = twoTrees();
  const line = taskRecordContextLine("W1-T501", workerVisibleRecordPath(planPath, record));
  const emitted = pathFromLine(line);

  // THE ASSERTION THAT MATTERS: resolved against the WORKER's cwd it lands inside the worktree,
  // and it does NOT land in the orchestrator's tree. Both directions, because a path that resolved
  // nowhere would also satisfy "not in the orchestrator".
  assert.equal(isAbsolute(emitted), false, "the emitted path must not be absolute");
  const inWorktree = resolve(worktree, emitted);
  assert.ok(inWorktree.startsWith(worktree + "/"), `must resolve inside the worktree, got ${inWorktree}`);
  assert.ok(!inWorktree.startsWith(orchestrator + "/"), "and must not reach the orchestrator's tree");
  assert.equal(emitted, join("plan", "tasks.d", "W1-T501-x.yaml"), "and it is the plain repo-relative path");

  // FALSIFIER: the pre-W1-T501 form is the raw absolute answer. Same helper, same extraction — it
  // resolves into the ORCHESTRATOR's tree, which is exactly the write that dirtied the daemon.
  const before = pathFromLine(taskRecordContextLine("W1-T501", record));
  assert.equal(isAbsolute(before), true, "sanity: the old form really was absolute");
  assert.ok(
    resolve(worktree, before).startsWith(orchestrator + "/"),
    "the falsifier must land in the orchestrator's tree — otherwise this test proves nothing",
  );
});

test("W1-T501: an absent worktree shard degrades without naming a foreign path", () => {
  const { planPath } = twoTrees();

  // Unresolvable record: the bullet says the record is absent rather than pointing anywhere.
  assert.equal(workerVisibleRecordPath(planPath, undefined), undefined, "nothing in, nothing out");
  assertAbsenceNamesNoPath(taskRecordContextLine("W1-T501", workerVisibleRecordPath(planPath, undefined)));

  // AND THE ESCAPE CASE, which is the one that could smuggle a foreign tree back in: a record that
  // sits OUTSIDE the plan's own root would relativise to `../…`. Refuse it — an omitted advisory
  // line is strictly better than a path that climbs out of the worker's tree.
  const foreign = join(mkdtempSync(join(tmpdir(), "w1t501-foreign-")), "plan", "tasks.d", "W1-T501-x.yaml");
  const escaped = workerVisibleRecordPath(planPath, foreign);
  assert.equal(escaped, undefined, "a record outside the plan's root is refused, not emitted as ../..");
  const refused = taskRecordContextLine("W1-T501", escaped);
  assertAbsenceNamesNoPath(refused);
  assert.ok(!refused.includes(foreign), "and the refused foreign path is never named");
});

/** The absence bullet names the task and the two record locations, and no absolute path. */
function assertAbsenceNamesNoPath(line: string): void {
  assert.match(line, /^- TASK W1-T501'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH/, "the bullet names the task");
  assert.ok(line.includes("plan/tasks.yaml") && line.includes("plan/tasks.d/<id>-<slug>.yaml"), "both record locations");
  assert.doesNotMatch(line, /(^|\s)\/[\w.-]+\//, "no absolute path is interpolated");
}

test("W1-T15536 criterion 1: an unresolvable task record renders an explicit absence bullet, never the empty string — an absent task record renders an explicit cited bullet, never the empty string", () => {
  const line = taskRecordContextLine("W1-T15536", undefined);
  assert.notEqual(line, "");
  assert.equal(line.split("\n").length, 1, "exactly one bullet when no criteria are passed");
  assert.match(line, /^- TASK W1-T15536'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH/);
  assert.match(line, /not in the worker's tree/);
  assert.match(line, /plan\/tasks\.yaml or plan\/tasks\.d\/<id>-<slug>\.yaml on origin\/main/);
  assert.match(line, /\[src: plan#W1-T15536\]$/);
  assert.doesNotMatch(line, /W1-T15536[^\s]*\.ya?ml/);
  assert.doesNotMatch(line, /(^|\s)\/[\w.-]+\//, "never an absolute path");
});

test("W1-T15536 criterion 2: the absence bullet never throws and carries a citation on its first line — an unresolvable record never throws out of context building", () => {
  for (const criteria of [undefined, [], [{ claim: "c", proof: "unit test: c" }]]) {
    let line = "";
    assert.doesNotThrow(() => { line = taskRecordContextLine("W1-T15536", undefined, criteria); });
    assert.match(line.split("\n")[0], /\[src: plan#W1-T15536\]$/, "cited on the first line");
  }
});

const ABSENT_PUBLIC_PLAN = FIXTURE_PLAN_WITH_ACCEPTANCE + [
  '    - claim: "private fixture claim"',
  '      proof: "unit test: private fixture proof"',
  '      holdout: true',
  '  design: |',
  '    Deliver the fixture design from the dispatch plan.',
  '',
].join("\n");

async function dispatchWithoutRecord(t: import("node:test").TestContext, degrade: boolean) {
  const prompts: string[] = [];
  const spawn: typeof spawnWorker = async ({ cwd, prompt }) => {
    assert.equal(existsSync(join(cwd, "plan", "tasks.yaml")), true);
    assert.equal(readFileSync(join(cwd, "plan", "tasks.yaml"), "utf8"), "[]\n");
    prompts.push(String(prompt));
    if (prompts.length <= (degrade ? 2 : 1)) {
      return degrade
        ? result({ subtype: "error_max_turns", isError: true })
        : result({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
    }
    return result({ subtype: "error_max_budget_usd", isError: true });
  };
  const { ledger } = await runFixture(t, spawn, ABSENT_PUBLIC_PLAN, {}, undefined, { text: "[]\n" });
  assert.equal(prompts.length, degrade ? 3 : 2);
  assert.equal(ledger.some((row) => row.step === "recon.degraded"), degrade);
  return { prompts, ledger };
}

test("an absent public record is delivered inline from the in-memory task contract", async (t) => {
  const { prompts, ledger } = await dispatchWithoutRecord(t, false);
  for (const prompt of prompts) {
    assert.match(prompt, /not in the worker's tree.*\[src: plan#T-RECON-DEGRADE\]/);
    assert.match(prompt, /Title:\n {6}\| recon-degrade wiring probe/);
    assert.match(prompt, /Files:\n {6}\| src\/lib\/daemon\.ts/);
    assert.match(prompt, /Design:\n {6}\| Deliver the fixture design from the dispatch plan\./);
    assert.match(prompt, /the widget is load-bearing\n {8}proof: unit test: the widget bears load/);
    assert.doesNotMatch(prompt, /YOUR TASK'S OWN RECORD IS AT/);
  }
  assert.equal(ledger.find((row) => row.step === "prompt.linted")?.record_delivery, "inline");
  // W1-T18822: neither the implement prompt nor the anchor sends the worker to a record file.
  for (const contract of [prompts.at(-1)!, String(ledger.find((row) => row.step === "anchor.built")?.anchor)]) {
    assert.match(contract, /BEFORE EDITING, read the task contract given inline in CONTEXT/);
    assert.doesNotMatch(contract, /open your task record/);
  }
});

test("W1-T17447 criterion 1: an unlocatable record yields one absence row naming the task id", async (t) => {
  const { ledger } = await dispatchWithoutRecord(t, false);
  const rows = ledger.filter((row) => row.step === "task_record.absent");
  assert.equal(rows.length, 1, "exactly one task_record.absent row per dispatch");
  assert.equal(rows[0]!.task_id, "T-RECON-DEGRADE", "the row names the task");
  assert.equal(rows[0]!.resolver, "worker-plan-lookup", "and the resolver that came back empty");
});

test("W1-T17447 criterion 2: the two absence causes map to two distinct resolver values", (t) => {
  const { dir } = ownedFixtureDir(t, "task-record-resolvers");
  const planPath = join(dir, "plan", "tasks.yaml");
  mkdirSync(dirname(planPath));
  writeFileSync(planPath, "[]\n");
  const task = parseTasksFromYaml(ABSENT_PUBLIC_PLAN, planPath)[0]!;
  const missing = dispatchTaskRecord(task, planPath, dir);
  assert.equal(missing.workerRecordPath, undefined);
  assert.deepEqual(taskRecordContext.taskRecordAbsentFields(task.id, missing.workerContract, missing.workerRecordPath),
    { task_id: task.id, resolver: "worker-plan-lookup" });

  writeFileSync(planPath, ABSENT_PUBLIC_PLAN);
  // A checkout can remove the file between lookup and the worker presence check.
  const vanished = dispatchTaskRecord(task, planPath, dir, undefined, (path) => {
    rmSync(path);
    return existsSync(path);
  });
  assert.equal(vanished.workerRecordPath, planPath);
  assert.equal(vanished.recordPath, undefined);
  assert.deepEqual(taskRecordContext.taskRecordAbsentFields(task.id, vanished.workerContract, vanished.workerRecordPath),
    { task_id: task.id, resolver: "worker-anchor" });
});

test("W1-T17447 criterion 5: building the absence row never throws for an unlocatable record", () => {
  const task = parseTasksFromYaml(ABSENT_PUBLIC_PLAN, "plan/tasks.yaml")[0]!;
  const contract = Object.freeze(taskRecordContext.taskRecordContractForWorker(task, undefined, undefined));
  for (const path of [undefined, "/unavailable/plan/tasks.yaml"]) {
    let fields;
    assert.doesNotThrow(() => { fields = taskRecordContext.taskRecordAbsentFields(task.id, contract, path); });
    assert.deepEqual(fields, { task_id: task.id, resolver: path === undefined ? "worker-plan-lookup" : "worker-anchor" });
  }
  assert.equal(contract?.absentInWorktree, true);
  assert.equal(taskRecordContext.TASK_RECORD_ABSENT_STEP, "task_record.absent");
});

test("W1-T17447 criterion 3: a resolvable record yields no absence row and keeps its pointer", async (t) => {
  let calls = 0;
  const prompts: string[] = [];
  const spawn: typeof spawnWorker = async ({ prompt }) => {
    prompts.push(String(prompt));
    calls += 1;
    if (calls === 1) return result({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
    return result({ subtype: "error_max_budget_usd", isError: true });
  };
  const { ledger } = await runFixture(t, spawn, FIXTURE_PLAN_WITH_ACCEPTANCE);
  assert.equal(ledger.some((row) => row.step === "prompt.linted" && row.record_delivery === "pointer"), true, "CONTROL: the record resolved as a pointer");
  assert.equal(ledger.filter((row) => row.step === "task_record.absent").length, 0);
  assert.equal(prompts.at(-1)!.split("\n").find((line) => line.startsWith("- YOUR TASK'S OWN RECORD IS AT")), FIXTURE_POINTER);
  assert.equal(taskRecordContext.taskRecordAbsentFields("T-RECON-DEGRADE", undefined, "plan/tasks.yaml"), undefined);
});

test("every implement dispatch appends one dispatch.task_record row naming its record state", async (t) => {
  for (const { state, delivery, workerPlan } of [
    { state: "present", delivery: "pointer", workerPlan: FIXTURE_PLAN_WITH_ACCEPTANCE },
    { state: "absent", delivery: "inline", workerPlan: "[]\n" },
  ]) {
    let calls = 0;
    const { ledger, res } = await runFixture(t, async () => {
      if (++calls === 1) return result({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
      return result({ subtype: "error_max_budget_usd", isError: true });
    }, FIXTURE_PLAN_WITH_ACCEPTANCE, {}, undefined, { text: workerPlan });
    assert.equal(calls, 2);
    const rows = ledger.filter((row) => row.step === "dispatch.task_record");
    assert.deepEqual(rows.map(({ task_id, run_id, state, delivery }) => ({ task_id, run_id, state, delivery })), [
      { task_id: "T-RECON-DEGRADE", run_id: res.runId, state, delivery },
    ]);
  }
});

test("an absent record is ledgered absent with the inline delivery it received", async (t) => {
  const { prompts, ledger } = await dispatchWithoutRecord(t, false);
  assert.equal(ledger.find((row) => row.step === "run.start")?.task_record_in_base, "present", "the plan file exists");
  assert.match(prompts[1]!, /Design:\n {6}\| Deliver the fixture design from the dispatch plan\./);
  assert.doesNotMatch(prompts[1]!, /YOUR TASK'S OWN RECORD IS AT/);
  const rows = ledger.filter((row) => row.step === "dispatch.task_record");
  assert.deepEqual(rows.map(({ state, delivery }) => ({ state, delivery })), [{ state: "absent", delivery: "inline" }]);
});

test("the dispatch.task_record row adds no prompt text", async (t) => {
  const { prompts, ledger } = await dispatchWithoutRecord(t, false);
  assert.ok(ledger.some((row) => row.step === "dispatch.task_record"));
  const recordBlock = /- TASK T-RECON-DEGRADE'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH[^\n]*\n(?:    [^\n]+\n?)+/;
  const reconRecord = prompts[0]!.match(recordBlock)?.[0].trimEnd();
  assert.ok(reconRecord);
  assert.equal(prompts[1]!.match(recordBlock)?.[0].trimEnd(), reconRecord);
  for (const prompt of prompts) assert.doesNotMatch(prompt, /dispatch\.task_record/);
});

test("the existing dispatch ledger rows keep their step names and fields", async (t) => {
  const { prompts, ledger } = await dispatchWithoutRecord(t, false);
  const steps = ["task_record.absent", "prompt.linted", "dispatch.task_record"];
  const rows = ledger.filter((row) => steps.includes(String(row.step)));
  assert.deepEqual(rows.map(({ ts, host, actor_pid, actor, gardener_origin, run_id, lane, ...fields }) => fields), [
    { step: "task_record.absent", task_id: "T-RECON-DEGRADE", resolver: "worker-plan-lookup" },
    {
      step: "prompt.linted", task_id: "T-RECON-DEGRADE", provenance: "clean", record_delivery: "inline",
      prompt_template_hash: createHash("sha256").update(prompts[1]!).digest("hex"),
      record_label: "path", task_record: "present",
    },
    { step: "dispatch.task_record", task_id: "T-RECON-DEGRADE", state: "absent", delivery: "inline" },
  ]);
});

test("a context build appends at most one dispatch.task_record row", async (t) => {
  let calls = 0;
  const implementPrompts: string[] = [];
  const { ledger } = await runFixture(t, async ({ prompt }) => {
    if (++calls === 1) return result({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
    implementPrompts.push(String(prompt));
    return result({ subtype: implementPrompts.length === 1 ? "error_max_turns" : "error_max_budget_usd", isError: true });
  });
  assert.equal(ledger.filter((row) => row.step === "implement.done").length, 2);
  assert.equal(implementPrompts.length, 2);
  assert.equal(implementPrompts[1], implementPrompts[0]);
  assert.equal(ledger.filter((row) => row.step === "dispatch.task_record").length, 1);
});

test("the task_record.absent row names no absolute path or guessed filename", async (t) => {
  const { ledger } = await dispatchWithoutRecord(t, true);
  const rows = ledger.filter((row) => row.step === "task_record.absent");
  assert.equal(rows.length, 1, "CONTROL: the row exists even when recon degrades");
  const text = JSON.stringify(rows[0]);
  assert.doesNotMatch(text, /"\/|\s\/[\w.-]+\//, "no absolute path");
  assert.doesNotMatch(text, /\.ya?ml|tasks\.d|plan\/tasks/, "no guessed filename");
  assert.deepEqual(rows[0]!.resolver, "worker-plan-lookup", "the resolver names the failed lookup, never a location");
});

test("a holdout criterion never renders on the absent-record path", async (t) => {
  const { prompts } = await dispatchWithoutRecord(t, true);
  for (const prompt of prompts) {
    assert.match(prompt, /Deliver the fixture design from the dispatch plan\./);
    assert.match(prompt, /the widget is load-bearing/);
    assert.doesNotMatch(prompt, /private fixture claim|private fixture proof/);
  }
  assert.match(prompts.at(-1)!, /^- the widget bears load \[src: plan#T-RECON-DEGRADE\]$/m);
});

test("W1-T17447 criterion 4: an ops-catalog contract yields no absence row and still reports inline", () => {
  const task = parseTasksFromYaml(ABSENT_PUBLIC_PLAN, "tasks.d/fixture.yaml")[0]!;
  const contract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task });
  assert.equal(taskRecordDelivery(contract), "inline");
  assert.equal(taskRecordContext.taskRecordAbsentFields(task.id, contract, undefined), undefined);
  assert.equal(renderTaskRecordContext({ taskId: task.id, recordPath: undefined, contract }), [
    "- YOUR TASK'S OWN CONTRACT, verbatim from its ops-catalog record (that record is not in your worktree; nothing else in this prompt contains it). [src: plan#T-RECON-DEGRADE]",
    "    Title:",
    "      | recon-degrade wiring probe",
    "    Files:",
    "      | src/lib/daemon.ts",
    "    Acceptance criteria:",
    "    (a) the widget is load-bearing",
    "        proof: unit test: the widget bears load",
    "    (b) the second criterion is also carried",
    "        proof: grep: WIDGET in src/lib/daemon.ts",
    "    (c) private fixture claim",
    "        proof: unit test: private fixture proof",
    "    Design:",
    "      | Deliver the fixture design from the dispatch plan.",
    '    Proof labels: a proof of the form `grep: T-RECON-DEGRADE criterion N in <test>` means the test proving criterion N must be titled "T-RECON-DEGRADE criterion N: ...".',
  ].join("\n"));
});

test("W1-T15536 criterion 3: a holdout criterion never reaches the worker on the absent-pointer path", () => {
  const line = taskRecordContextLine("W1-T15536", undefined, [
    { claim: "a visible claim", proof: "unit test: visible" },
    { claim: "a hidden claim", proof: "unit test: hidden", holdout: true },
  ]);
  assert.match(line, /a visible claim/, "the visible criterion travels");
  assert.match(line, /proof: unit test: visible/);
  assert.doesNotMatch(line, /hidden/, "the holdout criterion does not");
  for (const l of line.split("\n").slice(1)) {
    assert.doesNotMatch(l, /^\s*[-*+]\s/, `continuation must not be a bullet: ${JSON.stringify(l)}`);
  }
});

test("W1-T15536 criterion 4: a resolvable task record renders unchanged beside the absence bullet", () => {
  const line = taskRecordContextLine("T-X", "plan/tasks.d/T-X.yaml", [{ claim: "c1", proof: "p1" }]);
  assert.equal(
    line,
    "- YOUR TASK'S OWN RECORD IS AT plan/tasks.d/T-X.yaml — READ IT FIRST. It carries the design, rationale and " +
      "acceptance criteria that recon would otherwise have relayed, and nothing else in this prompt contains them. " +
      "[src: plan#T-X]\n    Acceptance criteria, verbatim from that record:\n    (a) c1\n        proof: p1",
  );
  assert.doesNotMatch(line, /COULD NOT BE LOCATED/);
});

test("W1-T501: no worker prompt text carries an orchestrator absolute path", async (t) => {
  // BEHAVIOURAL — the REAL dispatch, not the helper. Whatever the implement worker is handed must
  // contain no absolute path into the tree the plan was loaded from.
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length === 1) return result({ sessionId: "s-recon", text: "REPORT\nOBSERVED: a thing\n" });
    return result({ sessionId: "s-implement", text: "REPORT\nPR_URL: https://github.com/acme/remudero/pull/1\n" });
  };
  const { planPath } = await runFixture(t, spawn, FIXTURE_PLAN_WITH_ACCEPTANCE);
  assert.equal(spawnCalls.length, 2, "the fixture reached a real implement spawn");

  const prompt = String(spawnCalls[1].prompt);
  // The pointer must be relative to the worker's checkout, even when the same record also exists
  // in the orchestrator's plan directory.
  const planDir = dirname(planPath);
  assert.ok(!prompt.includes(planPath), "the plan's own absolute path must not appear");
  for (const line of prompt.split("\n")) {
    assert.ok(
      !line.includes(`${planDir}/`),
      `no prompt line may carry an orchestrator-rooted absolute path: ${JSON.stringify(line.slice(0, 100))}`,
    );
  }
  // POSITIVE CONTROL on that sweep: the pointer really is present, so the zero above is a real
  // absence rather than a prompt that simply never mentioned the record.
  assert.match(prompt, /YOUR TASK'S OWN RECORD IS AT /, "the record bullet is still emitted");
});

/** The implement prompt of one real dispatch with rule headlines on, and the folder the plan lives in. */
async function headlinesOnImplementPrompt(
  t: import("node:test").TestContext,
  seedFiles: Record<string, string>,
): Promise<{ prompt: string; planDir: string }> {
  const spawnCalls: SpawnWorkerArgs[] = [];
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length === 1) return result({ sessionId: "s-recon", text: "REPORT\nOBSERVED: a thing\n" });
    return result({ sessionId: "s-implement", text: "REPORT\nPR_URL: https://github.com/acme/remudero/pull/1\n" });
  };
  const { planPath } = await runFixture(t, spawn, FIXTURE_PLAN_WITH_ACCEPTANCE, seedFiles, true);
  assert.equal(spawnCalls.length, 2, "the fixture reached a real implement spawn");
  return { prompt: String(spawnCalls[1].prompt), planDir: dirname(planPath) };
}

function assertNoLineNames(prompt: string, dir: string): void {
  for (const line of prompt.split("\n")) {
    assert.ok(!line.includes(`${dir}/`), `no prompt line may carry an orchestrator-rooted absolute path: ${JSON.stringify(line.slice(0, 100))}`);
  }
}

test("W1-T501: the rule headline part reads the worktree's own CLAUDE.md and names it relative to the worktree", async (t) => {
  // The worktree is cut under the plan's folder here, so an absolute CLAUDE.md path trips the sweep. A read that is
  // relative to the process cwd instead finds the remudero checkout's own CLAUDE.md, which lacks the fixture headline.
  const claudeMd = "# Fixture rules\n\n- **A FIXTURE-ONLY HEADLINE** a body the index never carries.\n";
  const { prompt, planDir } = await headlinesOnImplementPrompt(t, { "CLAUDE.md": claudeMd });
  assert.ok(prompt.includes("A FIXTURE-ONLY HEADLINE"), "the index is read from the worktree's own CLAUDE.md");
  assert.equal(prompt.includes("a body the index never carries"), false, "headlines only");
  assert.match(prompt, /from CLAUDE\.md in your own worktree/, "the pointer names the file relative to the worktree");
  assertNoLineNames(prompt, planDir);
});

test("W1-T501: a worktree with no CLAUDE.md degrades to a line naming it relative to the worktree", async (t) => {
  const { prompt, planDir } = await headlinesOnImplementPrompt(t, {});
  assert.match(prompt, /unavailable — could not read rule source CLAUDE\.md\)/, "degraded, never silent");
  assertNoLineNames(prompt, planDir);
});

test("W1-T501: the acceptance criteria still render beside the record line", () => {
  const { planPath, record } = twoTrees();
  const line = taskRecordContextLine("W1-T501", workerVisibleRecordPath(planPath, record), [
    { claim: "the path resolves in the worker's tree", proof: "unit test: resolves in tree" },
    { claim: "the second criterion also travels", proof: "grep: second in src/run-task.ts" },
  ]);
  assert.match(line, /Acceptance criteria, verbatim from that record:/);
  assert.match(line, /the path resolves in the worker's tree/, "the first criterion travels");
  assert.match(line, /the second criterion also travels/, "and every later one");
  assert.match(line, /proof: unit test: resolves in tree/, "including each proof");
  // The continuation lines must stay NON-BULLET so `contextBlocks` keeps them in this cited block.
  for (const l of line.split("\n").slice(1)) {
    assert.doesNotMatch(l, /^\s*[-*+]\s/, `continuation must not be a bullet: ${JSON.stringify(l)}`);
  }
});

// ── W1-T15362: a task whose record cannot be located is said, and ledgered, never silently omitted ──

const ABSENT_LINE_RE = /^- TASK T-RECON-DEGRADE'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH[^\n]*/m;

test("absence-is-said-not-silent: one absence line names the task and both locations, and one ledger row names the task", async (t) => {
  const { prompts, ledger } = await dispatchWithoutRecord(t, false);
  for (const prompt of prompts) {
    const line = prompt.match(ABSENT_LINE_RE)?.[0];
    assert.ok(line, "the prompt carries the explicit absence line");
    assert.equal(prompt.match(new RegExp(ABSENT_LINE_RE.source, "gm"))!.length, 1, "exactly one absence line");
    assert.ok(line.includes("plan/tasks.yaml") && line.includes("plan/tasks.d/<id>-<slug>.yaml"), "both record locations");
    assert.doesNotMatch(line, /(^|\s)\/[\w.-]+\//, "no absolute path");
  }
  const rows = ledger.filter((row) => row.step === "task_record.absent");
  assert.equal(rows.length, 1, "ledgered once");
  assert.equal(rows[0]!.task_id, "T-RECON-DEGRADE");
});

test("an unresolved task record renders an explicit absence line naming the task id", () => {
  const line = taskRecordContextLine("W1-T15362", undefined);
  assert.notEqual(line, "");
  assert.match(line, /^- TASK W1-T15362'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH/);
  assert.match(line, /\[src: plan#W1-T15362\]$/);
});

test("an unresolved task record is ledgered once as task_record.absent naming the task id", async (t) => {
  const { ledger } = await dispatchWithoutRecord(t, false);
  const rows = ledger.filter((row) => row.step === "task_record.absent");
  assert.equal(rows.length, 1, "once per dispatch");
  assert.equal(rows[0]!.task_id, "T-RECON-DEGRADE");
});

test("an unresolved task record never throws and never names an absolute path", () => {
  for (const criteria of [undefined, [], [{ claim: "c", proof: "unit test: c" }]]) {
    let line = "";
    assert.doesNotThrow(() => { line = taskRecordContextLine("W1-T15362", undefined, criteria); });
    assert.doesNotMatch(line, /(^|\s)\/[\w.-]+\//, "no absolute path");
    assert.doesNotMatch(line, /W1-T15362[^\s]*\.ya?ml/, "no guessed filename");
  }
});

test("a resolvable task record renders byte-identically to the pointer line it rendered before", () => {
  assert.equal(
    taskRecordContextLine("T-X", "plan/tasks.d/T-X.yaml"),
    "- YOUR TASK'S OWN RECORD IS AT plan/tasks.d/T-X.yaml — READ IT FIRST. It carries the design, rationale and " +
      "acceptance criteria that recon would otherwise have relayed, and nothing else in this prompt contains them. " +
      "[src: plan#T-X]",
  );
});

// ── W1-T16702: a resolvable record's holdout criteria stay out of the record bullet ──────────

// A `grep:` holdout proof, so the whole-prompt assertion is about the record bullet: the
// proof-title list is built by lib/prompt-render.ts, not by the record renderer under test.
const HOLDOUT_PLAN = FIXTURE_PLAN_WITH_ACCEPTANCE +
  ['    - claim: "private holdout claim"', '      proof: "grep: PRIVATE_HOLDOUT in src/lib/daemon.ts"', "      holdout: true", ""].join("\n");

const UNIT_TEST_HOLDOUT_PLAN = FIXTURE_PLAN_WITH_ACCEPTANCE +
  ['    - claim: "private recon criterion"', '      proof: "unit test: private recon proof"', "      holdout: true", ""].join("\n");

const FIXTURE_POINTER_WITH_CRITERIA = FIXTURE_POINTER +
  "\n    Acceptance criteria, verbatim from that record:" +
  "\n    (a) the widget is load-bearing\n        proof: unit test: the widget bears load" +
  "\n    (b) the second criterion is also carried\n        proof: grep: WIDGET in src/lib/daemon.ts";

/** The implement prompt of one real dispatch whose recon degraded, or was masked. */
async function promptWithoutRecon(t: import("node:test").TestContext, planText: string, path: "degraded" | "masked"): Promise<string> {
  const spawnCalls: SpawnWorkerArgs[] = [];
  const reconSpawns = path === "masked" ? 0 : 2;
  const spawn: typeof spawnWorker = async (args) => {
    spawnCalls.push(args);
    if (spawnCalls.length <= reconSpawns) return result({ subtype: "error_max_turns", isError: true, numTurns: 20 });
    return result({ subtype: "error_max_budget_usd", isError: true });
  };
  const { ledger } = await runFixture(t, spawn, planText, {}, undefined, {}, path === "masked");
  assert.equal(spawnCalls.length, reconSpawns + 1, `the fixture reached implement on the ${path} path`);
  assert.equal(ledger.filter((row) => row.step === `recon.${path}`).length, 1, `the ${path} branch ran`);
  assert.equal(ledger.find((row) => row.step === "prompt.linted")?.record_delivery, "pointer", "the record resolved");
  return String(spawnCalls.at(-1)!.prompt);
}

test("a holdout criterion on a resolvable record never reaches the worker prompt", async (t) => {
  for (const path of ["degraded", "masked"] as const) {
    const prompt = await promptWithoutRecon(t, HOLDOUT_PLAN, path);
    assert.ok(prompt.includes(FIXTURE_POINTER_WITH_CRITERIA), `the visible criteria still travel on the ${path} path`);
    assert.doesNotMatch(prompt, /private holdout claim|PRIVATE_HOLDOUT/, `no holdout text on the ${path} path`);
  }
});

test("W1-T17474 criterion 1: degraded recon excludes holdout claims and proofs", async (t) => {
  const prompt = await promptWithoutRecon(t, UNIT_TEST_HOLDOUT_PLAN, "degraded");
  assert.doesNotMatch(prompt, /private recon criterion|private recon proof/);
});

test("W1-T17474 criterion 2: degraded recon retains visible acceptance criteria", async (t) => {
  const prompt = await promptWithoutRecon(t, UNIT_TEST_HOLDOUT_PLAN, "degraded");
  assert.ok(prompt.includes(FIXTURE_POINTER_WITH_CRITERIA), "the record includes both visible claims and proofs");
  assert.match(prompt, /^- the widget bears load \[src: plan#T-RECON-DEGRADE\]$/m);
});

test("a resolvable record without holdout criteria renders byte-identically on the degraded path", async (t) => {
  const prompt = await promptWithoutRecon(t, FIXTURE_PLAN_WITH_ACCEPTANCE, "degraded");
  assert.ok(prompt.includes(FIXTURE_POINTER_WITH_CRITERIA), "pointer and criteria block, byte for byte");
});

test("the resolved and absent-record bullets filter holdouts through one visibleCriteria", () => {
  const criteria = [
    { claim: "a hidden claim", proof: "unit test: hidden", holdout: true },
    { claim: "a visible claim", proof: "unit test: visible" },
  ];
  const block = "\n    (a) a visible claim\n        proof: unit test: visible";
  const resolved = taskRecordContextLine("T-X", "plan/tasks.d/T-X.yaml", criteria);
  const bullets = [
    resolved,
    taskRecordContextLine("T-X", undefined, criteria),
    renderTaskRecordContext({ taskId: "T-X", recordPath: undefined, criteria }),
  ];
  for (const bullet of bullets) {
    assert.ok(bullet.endsWith(`:${block}`), `only the visible criterion, lettered from (a): ${JSON.stringify(bullet)}`);
    assert.doesNotMatch(bullet, /hidden/);
  }
  assert.equal(
    taskRecordContextLine("T-X", "plan/tasks.d/T-X.yaml", criteria.slice(0, 1)),
    taskRecordContextLine("T-X", "plan/tasks.d/T-X.yaml"),
    "a record whose every criterion is held out renders the bare pointer, with no empty heading",
  );
});

// ── W1-T16535: an unresolvable task record is ledgered as a named, non-refusing row ──

/** Dispatch a plan whose record file never reaches the worker's checkout: recon, then implement, both run. */
async function dispatchWithRecordNotInTree(t: import("node:test").TestContext) {
  const prompts: string[] = [];
  const spawn: typeof spawnWorker = async ({ prompt }) => {
    prompts.push(String(prompt));
    if (prompts.length === 1) return result({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
    return result({ subtype: "error_max_budget_usd", isError: true });
  };
  const out = await runFixture(t, spawn, ABSENT_PUBLIC_PLAN, {}, undefined, { omit: true });
  return { ...out, prompts };
}

test("an absent task record is ledgered once as task_record.unresolved with its reason", async (t) => {
  const { ledger } = await dispatchWithRecordNotInTree(t);
  const rows = ledger.filter((row) => row.step === "task_record.unresolved");
  assert.equal(rows.length, 1, "exactly one task_record.unresolved row per dispatch");
  assert.equal(rows[0]!.task, "T-RECON-DEGRADE", "the row names the task id");
  assert.equal(rows[0]!.reason, "absent_in_worktree");
  assert.equal(rows[0]!.path, "plan/tasks.yaml", "the worker-visible relative path");
  assert.doesNotMatch(JSON.stringify(rows[0]), /"\//, "never an absolute path");
  // The other two reasons, decided by the same function the call site uses.
  const tree = mkdtempSync(join(tmpdir(), "rmd-runtask-unresolved-"));
  try {
    assert.deepEqual(unresolvedTaskRecord(tree, true, undefined), { reason: "no_record" });
    assert.deepEqual(unresolvedTaskRecord(tree, false, undefined), { reason: "escapes_tree" });
    assert.deepEqual(unresolvedTaskRecord(tree, false, "plan/tasks.yaml"), { reason: "absent_in_worktree", path: "plan/tasks.yaml" });
    mkdirSync(join(tree, "plan"));
    writeFileSync(join(tree, "plan", "tasks.yaml"), "[]\n");
    assert.equal(unresolvedTaskRecord(tree, false, "plan/tasks.yaml"), undefined);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

test("an unresolved task record still dispatches and never refuses the run", async (t) => {
  const { ledger, prompts, res } = await dispatchWithRecordNotInTree(t);
  assert.ok(ledger.some((row) => row.step === "task_record.unresolved"), "CONTROL: the row was written");
  assert.equal(prompts.length, 2, "recon and implement both dispatched");
  assert.equal(ledger.some((row) => row.step === "run.refused" || row.step === "dispatch.refused"), false);
  assert.notEqual(res.verdict, "refused");
  for (const prompt of prompts) assert.doesNotMatch(prompt, /task_record\.unresolved/, "the row adds no prompt text");
});

test("a resolvable task record writes no task_record row and renders identical prompt bytes", async (t) => {
  const prompts: string[] = [];
  const { ledger } = await runFixture(t, async ({ prompt }) => {
    prompts.push(String(prompt));
    if (prompts.length === 1) return result({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
    return result({ subtype: "error_max_budget_usd", isError: true });
  }, FIXTURE_PLAN_WITH_ACCEPTANCE);
  assert.equal(ledger.some((row) => row.step === "prompt.linted" && row.record_delivery === "pointer"), true, "CONTROL: the record resolved as a pointer");
  assert.equal(ledger.filter((row) => String(row.step).startsWith("task_record.")).length, 0);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /task_record|COULD NOT BE LOCATED/);
  }
  assert.equal(prompts.at(-1)!.split("\n").find((line) => line.startsWith("- YOUR TASK'S OWN RECORD IS AT")), FIXTURE_POINTER, "the pointer line renders as before");
});

test("W1-T16535 criterion 4: the task_record.unresolved step is wired at the context-build call site", () => {
  assert.match(runTaskSrc, /log\("task_record\.unresolved"/);
});
