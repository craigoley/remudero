// A refused PR open used to strand its branch: both push paths land the run branch on origin BEFORE the
// checked opener runs its filed proofs, and a refusal then threw `run.error` naming no branch. Five runs on
// 2026-09-28 (W1-T3720, 3741, 3745, 3759, 3765) left pushed, PR-less branches holding finished work that
// nothing recorded. These tests drive the REAL runTask against a local origin and assert the refusal now
// names the branch and head it left behind, and escalates only the class a rebuild cannot clear.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { reclaimRunWorktree, runTask, runTaskBody, type RunTaskContext } from "#src/run-task.js";
import type { Config } from "#src/lib/config.js";
import type { ProbeExecResult } from "#src/lib/containment.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import type { ProbeExecResult as IsolationProbeExecResult } from "#src/lib/isolation.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlan } from "#src/lib/plan.js";
import { REFUSED_HEAD_KEPT_STEP } from "#src/lib/refused-build-head.js";
import { bodyWithFailingProofAtOpen, openPullRequestChecked, PrOpenRefusedError, recordRefusedPrOpen } from "#src/lib/pr-open.js";
import type { GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import type { FixSelfCheckRunArgs, FixSelfCheckRunResult } from "#src/lib/fix-self-check.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TASK_ID = "W1-T990071";
const FIXTURE_OWNER = "acme";

type FixtureTaskType = "implement" | "manual";

interface RunFixtureOptions {
  taskType?: FixtureTaskType;
  repo?: string;
  files?: string[];
  baseTool?: string;
  installRoot?: string;
  beforeReport?: (cwd: string) => void;
}

function planFor(proof: string, { taskType = "implement", repo = "remudero", files = ["README.md"] }: RunFixtureOptions = {}): string {
  return [
    `- id: ${TASK_ID}`,
    "  title: a refused pr open names its branch",
    `  repo: ${repo}`,
    `  type: ${taskType}`,
    "  verify: auto",
    "  risk: medium",
    `  files: ${JSON.stringify(files)}`,
    "  origin: test",
    "  status: queued",
    "  acceptance:",
    "    - claim: the readme carries the mark",
    `      proof: "${proof}"`,
    "",
  ].join("\n");
}

const OFFLINE_GITHUB: GitHub = {
  prByRef: () => null,
  findMergedByTrailer: () => null,
  headRefName: () => undefined,
  prBody: () => undefined,
};

const holdingContainmentExec = (token: string): Promise<ProbeExecResult> =>
  Promise.resolve({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 });

const cleanIsolationExec = (): Promise<IsolationProbeExecResult> =>
  Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 });

function workerResult(over: Partial<WorkerResult>): WorkerResult {
  return {
    sessionId: "test-session",
    costUsd: 0.02,
    numTurns: 1,
    text: "",
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    model: "test",
    effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {},
    compactionEvents: [],
    qualitySuspect: false,
    ...over,
  };
}

/** A bare origin seeded with the plan, and the clone runTask works from. */
function buildRun(proof: string, options: RunFixtureOptions = {}): { root: string; planPath: string; config: Config; origin: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refused-open-root-`));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, planFor(proof, options));
  const origin = gitRepo({ bare: true, kind: "refused-open-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "refused-open-seed" });
  writeFileSync(join(seed.dir, "README.md"), "seed\n");
  if (options.baseTool) {
    mkdirSync(dirname(join(seed.dir, options.baseTool)), { recursive: true });
    writeFileSync(join(seed.dir, options.baseTool), "// Seeded main tool\n");
  }
  mkdirSync(join(seed.dir, "plan"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), planFor(proof, options));
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  const repoDir = join(root, "repos", options.repo ?? "remudero");
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "fixture@remudero.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero test fixture"]);
  return {
    root,
    planPath,
    origin: origin.dir,
    config: { claudeBin: "/bin/true", root, installRoot: options.installRoot ?? process.cwd() },
    cleanup: () => {
      origin.cleanup();
      seed.cleanup();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function readLedger(root: string): Array<Record<string, unknown>> {
  return readFileSync(join(root, "state", "ledger.ndjson"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Recon succeeds; the implement worker commits a change and reports no PR, so the harness pushes and opens. */
const committingSpawn: typeof spawnWorker = (() => {
  let calls = 0;
  return async (args: { cwd: string }) => {
    calls += 1;
    if (calls % 2 === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
    writeFileSync(join(args.cwd, "README.md"), "seed\nthe worker's change\n");
    execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qam", "fix: the worker's change"]);
    return workerResult({ text: "REPORT\ncommitted, no PR opened\n" });
  };
})() as unknown as typeof spawnWorker;

function originBranches(origin: string): Map<string, string> {
  const out = execFileSync("git", ["--git-dir", origin, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/"], { encoding: "utf8" });
  return new Map(out.split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]));
}

const blockedPapercutReport = [
  "REPORT: implementation blocked",
  "PAPERCUT: tool=git | tried=private-trial | expected=private-target | happened=private-outcome | suggested-fix=private-remedy",
  "The checkout could not be updated.",
].join("\n");
const blockedReportExcerpt = "REPORT: implementation blocked\nThe checkout could not be updated.";

async function blockedRun(options: RunFixtureOptions, ...impl: WorkerResult[]) {
  const fx = buildRun("grep: seed in README.md", options);
  let calls = 0;
  const prompts: string[] = [];
  const toolBounds: Array<readonly string[] | undefined> = [];
  const spawn: typeof spawnWorker = async args => {
    const index = calls++;
    if (index === 0) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
    prompts.push(args.prompt);
    toolBounds.push(args.tools);
    const attempt = impl[index - 1];
    assert.ok(attempt, `unexpected implement attempt ${index}`);
    if (index === 1) options.beforeReport?.(args.cwd);
    return attempt;
  };
  try {
    const result = await withLiveWritesAllowed(() => runTask(TASK_ID, {
      skipGitSync: true, owner: FIXTURE_OWNER, planPath: fx.planPath, config: fx.config, github: OFFLINE_GITHUB, spawn,
      containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, otherOpenPrReader: async () => [],
      prCreateExec: () => assert.fail("a blocked worker cannot open a PR"),
    }));
    return { result, rows: readLedger(fx.root), attempts: calls - 1, prompts, toolBounds };
  } finally {
    fx.cleanup();
  }
}

const blockedImplement = (...impl: WorkerResult[]) => blockedRun({}, ...impl);

test("W1-T15815: the manual implementation route records friction with its offered web tools", async () => {
  const text = [
    "REPORT: implementation blocked",
    "PAPERCUT: tool=WebFetch | happened=private-web-fetch",
    "PAPERCUT: tool=WebSearch | happened=private-web-search",
  ].join("\n");
  const reported = await blockedRun({ taskType: "manual" }, workerResult({ provider: "claude", text }));
  assert.equal(reported.result.verdict, "no_pr");
  assert.ok(reported.prompts[0]?.includes("`PAPERCUT: tool=<tool name>"));
  assert.ok(reported.toolBounds[0]?.includes("WebFetch"));
  assert.ok(reported.toolBounds[0]?.includes("WebSearch"));
  assert.deepEqual(reported.rows.filter(row => row.step === "worker.papercut").map(row => [row.provider, row.tool]),
    [["claude", "webfetch"], ["claude", "websearch"]]);
  assert.doesNotMatch(JSON.stringify(reported.rows), /private-web-(?:fetch|search)/);

  const silent = await blockedRun({ taskType: "manual" }, workerResult({ provider: "claude", text: "REPORT: implementation blocked" }));
  assert.equal(silent.result.verdict, "no_pr");
  assert.equal(silent.rows.some(row => row.step === "worker.papercut"), false);
});

function installFixture(t: TestContext, withOrigin = true): string {
  const checkout = gitRepo({ scope: t, kind: "papercut-install" });
  if (withOrigin) checkout.addRemote("origin", `https://github.com/${FIXTURE_OWNER}/remudero.git`);
  symlinkSync(join(REPO_ROOT, "settings"), join(checkout.dir, "settings"));
  symlinkSync(join(REPO_ROOT, "hooks"), join(checkout.dir, "hooks"));
  return checkout.dir;
}

test("W1-T15815: path friction uses the task base and exact declared branch files", async t => {
  const installRoot = installFixture(t);
  const baseTool = "scripts/papercut-fixture/added-on-main.mts";
  const branchTool = "scripts/papercut-fixture/declared-tool.local.mts";
  const outsideContract = "scripts/papercut-fixture/private-branch-marker.mts";
  const link = "scripts/papercut-fixture/declared-tool.local.py";
  const text = ["REPORT: implementation blocked", ...[baseTool, branchTool, outsideContract, link, "git"].map(tool => `PAPERCUT: tool=${tool}`)].join("\n");
  const result = workerResult({ provider: "claude", isError: true, subtype: "error_max_budget_usd", text });
  const options = {
    installRoot, baseTool, files: [branchTool, link],
    beforeReport: (cwd: string) => {
      writeFileSync(join(cwd, branchTool), "// Declared regular tool\n");
      writeFileSync(join(cwd, outsideContract), "// Tool name absent from the task contract\n");
      symlinkSync("../README.md", join(cwd, link));
      execFileSync("git", ["-C", cwd, "add", "--", branchTool, outsideContract, link]);
      execFileSync("git", ["-C", cwd, "commit", "-qm", "test: add branch tools"]);
    },
  };
  const core = await blockedRun(options, result);
  assert.equal(core.result.verdict, "blocked_budget");
  assert.deepEqual(core.rows.filter(row => row.step === "worker.papercut").map(row => row.tool), [baseTool, branchTool, "git"]);
  assert.doesNotMatch(JSON.stringify(core.rows), /private-branch-marker/);

  // A task can authorize work in a whole directory without authorizing arbitrary new ledger names.
  const directoryScope = await blockedRun({ ...options, files: ["scripts/papercut-fixture"] }, result);
  assert.equal(directoryScope.result.verdict, "blocked_budget");
  assert.deepEqual(directoryScope.rows.filter(row => row.step === "worker.papercut").map(row => row.tool), [baseTool, "git"]);

  const foreign = await blockedRun({ ...options, repo: "satellite" }, result);
  assert.equal(foreign.result.verdict, "blocked_budget");
  assert.deepEqual(foreign.rows.filter(row => row.step === "worker.papercut").map(row => row.tool), ["git"]);

  const unreadable = await blockedRun({ ...options, installRoot: installFixture(t, false) }, result);
  assert.equal(unreadable.result.verdict, "blocked_budget");
  assert.deepEqual(unreadable.rows.filter(row => row.step === "worker.papercut").map(row => row.tool), ["git"]);
});

test("W1-T15815: a worker blocked before it can commit keeps papercut details out of the run ledger", async () => {
  const text = blockedPapercutReport.replace("REPORT:", "REPORT —");
  const { result, rows } = await blockedImplement(workerResult({ provider: "codex", text }));
  assert.equal(result.verdict, "no_pr");
  const findings = rows.filter(row => row.step === "worker.papercut");
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.tool, "git");
  const verdict = rows.find(row => row.step === "verdict" && row.verdict === "no_pr");
  assert.equal(verdict?.report_excerpt, blockedReportExcerpt.replace("REPORT:", "REPORT —"));
  assert.doesNotMatch(JSON.stringify(rows), /private-(?:trial|target|outcome|remedy)/);
});

test("W1-T15815: a tool quota in a papercut does not shut the worker usage window", async (t: TestContext) => {
  // The doesNotMatch checks below forbid "03:17" anywhere in the ledger rows, and every row carries a wall-clock
  // `ts`. A CI run on 2026-12-05 wrote its rows at 03:17:30Z, so the papercut never leaked; the timestamps
  // matched. Run this test's clock forward from noon UTC (still ticking, so deadlines elapse) so the only way
  // "03:17" can reach a row is the papercut text leaking. Restored by t.after, so the assertions stay as on main.
  const nativeDate = globalThis.Date;
  const offsetMs = nativeDate.parse("2026-12-05T12:00:00.000Z") - nativeDate.now();
  const shiftedNow = () => nativeDate.now() + offsetMs;
  globalThis.Date = new Proxy(nativeDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [shiftedNow()], newTarget),
    get: (target, property, receiver) => property === "now" ? shiftedNow : Reflect.get(target, property, receiver),
  });
  t.after(() => { globalThis.Date = nativeDate; });
  const text = [
    "REPORT: implementation reached its turn cap",
    "PAPERCUT: tool=git | happened=tool says you've hit your usage limit, resets 03:17 (UTC)",
    "The checkout could not be updated.",
  ].join("\n");
  const capped = workerResult({ provider: "codex", text, subtype: "error_max_turns", isError: true });
  const ordinary = await blockedImplement(capped, workerResult({ provider: "codex", text: "REPORT: no change made" }));
  assert.equal(ordinary.attempts, 2);
  assert.equal(ordinary.result.verdict, "no_pr");
  assert.equal(ordinary.rows.find(row => row.step === "retry.classified")?.class, "strike");
  assert.equal(ordinary.rows.some(row => row.step === "retry.usage_limit"), false);
  assert.equal(ordinary.rows.filter(row => row.step === "worker.papercut").length, 1);
  assert.doesNotMatch(JSON.stringify(ordinary.rows), /you've hit your usage limit|03:17/);

  const provider = await blockedImplement({ ...capped, stderr: "You've hit your session limit. Resets 17:25 (UTC)." });
  assert.equal(provider.attempts, 1);
  const shutdown = provider.rows.find(row => row.step === "retry.usage_limit");
  assert.equal(shutdown?.matched, "You've hit your session limit");
  assert.equal(shutdown?.resets_at_text, "17:25 (UTC)");
  assert.doesNotMatch(JSON.stringify(provider.rows), /you've hit your usage limit|03:17/);
});

test("W1-T15815: the diagnosis sees ordinary failure evidence without papercut declarations", async () => {
  const failed = workerResult({
    provider: "codex", text: blockedPapercutReport, stderr: "The worker hit its turn cap.",
    subtype: "error_max_turns", isError: true,
  });
  const { prompts } = await blockedImplement(
    failed, failed,
    workerResult({ text: "DIAGNOSE REPORT\nEVIDENCE: The checkout could not be updated." }),
    workerResult({ text: "REPORT: no change made" }),
  );
  const diagnosis = prompts.find(prompt => prompt.includes("## PRIOR FAILURE EVIDENCE"));
  assert.ok(diagnosis, "two strikes send a real diagnose prompt");
  assert.ok(diagnosis.includes(`${blockedReportExcerpt}\nThe worker hit its turn cap.`));
  assert.doesNotMatch(diagnosis, /private-(?:trial|target|outcome|remedy)/);
});

test("W1-T15815: papercut prose cannot replace a separately declared operator question", async () => {
  const question = "Can the checkout be read from the mirror?";
  const text = `REPORT: implementation blocked\nPAPERCUT: tool=git | happened=QUESTION: private-tool-clarification\nQUESTION: ${question}`;
  const { result, rows } = await blockedImplement(workerResult({ provider: "codex", text }));
  assert.equal(result.verdict, "no_pr");
  assert.equal(rows.find(row => row.step === "question.logged" || row.step === "question.log_failed")?.question, question);
  assert.doesNotMatch(JSON.stringify(rows), /private-tool-clarification/);
});

test("W1-T15815: a decision marker in papercut prose cannot resume the worker", async () => {
  const text = "REPORT: no change made\nPAPERCUT: tool=git | happened=DECISION_REQUEST private-marker-prose\n- The checkout is stale.";
  const { result, rows, attempts } = await blockedImplement(
    workerResult({ provider: "codex", text }),
    workerResult({ provider: "codex", text: "REPORT: no change made" }),
  );
  assert.equal(result.verdict, "no_pr");
  assert.equal(attempts, 1);
  assert.equal(rows.some(row => row.step === "decision.autochoose"), false);
  assert.equal(rows.filter(row => row.step === "worker.papercut").length, 1);
  const verdict = rows.find(row => row.step === "verdict" && row.verdict === "no_pr");
  assert.equal(verdict?.report_excerpt, "REPORT: no change made\n- The checkout is stale.");
  assert.deepEqual(rows.filter(row => JSON.stringify(row).includes("private-marker-prose")).map(row => row.step), []);
});

test("W1-T15815: an exhausted cash attempt keeps papercut details out of its retry and verdict", async () => {
  const text = blockedPapercutReport.replace("PAPERCUT: tool=git",
    "PAPERCUT: tool=RunCheck | tried=private-trial\nPAPERCUT: tool=run_check");
  const { result, rows } = await blockedImplement(workerResult({
    provider: "cash", text, stderr: "The next request was refused.",
    subtype: "cash_allowance_exhausted", isError: true, cashAllowanceResetAt: "2026-12-04T00:00:00.000Z",
  }));
  assert.equal(result.verdict, "blocked_transient");
  const retry = rows.find(row => row.step === "retry.cash_allowance_exhausted");
  const verdict = rows.find(row => row.step === "verdict" && row.verdict === "blocked_transient");
  const reason = `cash daily allowance exhausted until 2026-12-04T00:00:00.000Z: ${blockedReportExcerpt}\nThe next request was refused.`;
  assert.equal(retry?.reason, reason);
  assert.equal(verdict?.reason, reason);
  assert.deepEqual(rows.filter(row => row.step === "worker.papercut").map(row => [row.provider, row.tool]), [["cash", "run_check"]]);
  assert.doesNotMatch(JSON.stringify(rows), /private-(?:trial|target|outcome|remedy)/);
});

// 2026-10-09: a branch-gap refusal still stranded the finished work — W1-T7243's build pushed, refused at open on
// one failing proof, and sat with no PR for hours until an operator found it (#10551). It was then opened red, and
// each such PR cost a hosted proof-discrimination round (W1-T10355). The refusal is now RECORDED instead: the row
// names the branch, head and proof, the branch stays on origin, and the orphan-branch grace re-dispatches it.
test("a build whose filed proof fails at open is refused with that proof named and its branch kept, never opened red", async () => {
  const fx = buildRun("grep: NEVER_WRITTEN_MARK in README.md");
  try {
    const created: string[][] = [];
    const proofRuns: string[] = [];
    const result = await withLiveWritesAllowed(() =>
      runTask(TASK_ID, {
        skipGitSync: true,
        // Named, not read from the checkout's origin: a fresh checkout with no `remote.origin.url` (the
        // reviewer's sandbox) would otherwise make runTask throw OwnerRepoUnresolvableError before any open.
        owner: FIXTURE_OWNER,
        planPath: fx.planPath,
        config: fx.config,
        github: OFFLINE_GITHUB,
        spawn: committingSpawn,
        containmentExec: holdingContainmentExec,
        isolationExec: cleanIsolationExec,
        otherOpenPrReader: async () => [],
        prOpenProofRunner: async (proof) => {
          proofRuns.push(proof);
          return { status: 1, stdout: "verdict:    fail\ncause:      grep finds no match" };
        },
        prCreateExec: (_command, args) => {
          created.push(args);
          return "";
        },
      }),
    );
    const ledger = readLedger(fx.root);
    assert.deepEqual(proofRuns, ["grep: NEVER_WRITTEN_MARK in README.md"], "the filed proof ran once and failed cleanly");
    assert.equal(ledger.filter((row) => row.step === "pr.opened_with_failing_proof").length, 0, "a failing proof never opens red");
    assert.deepEqual(created, [], "the PR create never ran for a known-red build");
    const refused = ledger.filter((row) => row.step === "pr.open_refused");
    assert.equal(refused.length, 1, "the refusal names the branch it left behind");
    assert.equal(refused[0]?.refusal_class, "branch-gap");
    assert.equal(refused[0]?.proof, "grep: NEVER_WRITTEN_MARK in README.md");
    assert.match(String(refused[0]?.proof_output), /grep finds no match/);
    assert.equal(originBranches(fx.origin).get(String(refused[0]?.branch)), refused[0]?.head_sha, "the branch is kept on origin");
    assert.equal(result.verdict, "failed");
  } finally {
    fx.cleanup();
  }
});

test("a pr open refused on a stale proof escalates naming the branch", async () => {
  const fx = buildRun("grep: seed in README.md");
  try {
    const created: Array<{ title: string; body: string }> = [];
    const issues: IssueGateway = {
      create: (title, body) => {
        created.push({ title, body });
        return "https://github.com/acme/remudero/issues/7";
      },
      listOpen: () => [],
      ensureLabel: () => true,
    };
    const plan = loadPlan(fx.planPath);
    const ctx: RunTaskContext = {
      config: fx.config,
      fetchPrBodyFn: async () => {
        throw new Error("PR body fetch is unreachable in this fixture");
      },
      github: OFFLINE_GITHUB,
      isMerged: () => false,
      ledgerPath: join(fx.root, "state", "ledger.ndjson"),
      log: () => {},
      openTaskIds: new Set([TASK_ID]),
      opts: { containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, prOpenRefusalIssues: issues },
      owner: "acme",
      plan,
      planPath: fx.planPath,
      recordDecisionFn: () => ({ landed: false, files: [] }),
      repoRoot: REPO_ROOT,
      runId: `${TASK_ID}-1`,
      runReviewFn: async () => {
        throw new Error("review is unreachable in this fixture");
      },
      say: () => {},
      spawn: committingSpawn,
      task: plan.byId.get(TASK_ID)!,
      taskId: TASK_ID,
      workerStateSensor: { observer: () => {}, startPolling: () => () => {}, setRunawayBound: () => {} },
    };
    const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
    ctx.log = (step, extra) => rows.push({ step, extra });
    const result = await withLiveWritesAllowed(() => runTaskBody(ctx));
    assert.equal(result.verdict, "failed");
    const refused = rows.find((row) => row.step === "pr.open_refused")?.extra ?? {};
    assert.equal(refused.refusal_class, "stale-proof");
    assert.equal(created.length, 1, "one escalation issue");
    assert.ok(created[0]?.body.includes(String(refused.branch)), "the escalation names the kept branch");
    assert.ok(created[0]?.body.includes(String(refused.head_sha)), "and its head");
    const verdict = rows.find((row) => row.step === "verdict")?.extra ?? {};
    assert.equal(verdict.issue_url, "https://github.com/acme/remudero/issues/7");
  } finally {
    fx.cleanup();
  }
});

test("the opener classifies a proof that already passes at the merge base as a stale proof", () => {
  const repo = gitRepo({ kind: "refused-open-classify" });
  try {
    mkdirSync(join(repo.dir, "plan"), { recursive: true });
    writeFileSync(join(repo.dir, "plan", "tasks.yaml"), planFor("grep: seed in README.md"));
    writeFileSync(join(repo.dir, "README.md"), "seed\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "seed");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const refuse = (stdout: string) => () => ({ status: stdout.includes("executed_stale") ? 5 : 1, stdout, stderr: "" });
    const classOf = (stdout: string): string => {
      try {
        openPullRequestChecked("", `run-${TASK_ID}-1`, repo.dir, "origin/main", refuse(stdout));
      } catch (err) {
        assert.ok(err instanceof PrOpenRefusedError);
        assert.match(err.message, /^openPullRequestChecked: /, "the message keeps the prefix runErrorCause reads");
        return err.refusalClass;
      }
      return assert.fail("the opener must refuse");
    };
    assert.equal(classOf("discrimination: executed_stale — this proof matches BOTH head and base"), "stale-proof");
    assert.equal(classOf("verdict:    fail\ncause:      absent"), "branch-gap");
  } finally {
    repo.cleanup();
  }
});

test("a branch-gap refusal records the branch without raising an escalation", () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const issues: IssueGateway = {
    create: () => assert.fail("a branch gap must not open an issue"),
  };
  const url = recordRefusedPrOpen(
    new PrOpenRefusedError("branch-gap", "W1-T1 proof did not pass against merge base (grep: x in y)"),
    { taskId: "W1-T1", branch: "run-W1-T1-1", headSha: "a".repeat(40) },
    (step, extra) => rows.push({ step, extra }),
    { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "W1-T1-1" },
  );
  assert.equal(url, null);
  assert.deepEqual(rows.map((row) => row.step), ["pr.open_refused"]);
  assert.equal(rows[0]?.extra?.branch, "run-W1-T1-1");
  assert.equal(rows[0]?.extra?.head_sha, "a".repeat(40));
});

test("a worktree that cannot be removed is ledgered and never replaces the refused verdict", () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  reclaimRunWorktree("/repo", "/repo/wt", "pr_open.refused", (step, extra) => rows.push({ step, extra }), () => {
    throw new Error("fixture: worktree is busy");
  });
  assert.deepEqual(rows, [{ step: "worktree.remove.error", extra: { on: "pr_open.refused", error: "fixture: worktree is busy" } }]);
});

test("a branch-gap proof refusal carries the checked body and the failing proof; a stale-proof one carries neither", () => {
  const repo = gitRepo({ kind: "refused-open-carry" });
  try {
    mkdirSync(join(repo.dir, "plan"), { recursive: true });
    writeFileSync(join(repo.dir, "plan", "tasks.yaml"), planFor("grep: NEVER_WRITTEN_MARK in README.md"));
    writeFileSync(join(repo.dir, "README.md"), "seed\n");
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", "seed");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const refusalFor = (stdout: string): PrOpenRefusedError => {
      try {
        openPullRequestChecked("", `run-${TASK_ID}-1`, repo.dir, "origin/main", () => ({
          status: stdout.includes("executed_stale") ? 5 : 1,
          stdout,
          stderr: "",
        }));
      } catch (err) {
        assert.ok(err instanceof PrOpenRefusedError);
        return err;
      }
      return assert.fail("the opener must refuse");
    };
    const gap = refusalFor("verdict:    fail\ncause:      absent");
    assert.equal(gap.failingProof?.proof, "grep: NEVER_WRITTEN_MARK in README.md");
    assert.match(gap.failingProof?.checkedBody ?? "", /Remudero-Task: W1-T990071/);
    assert.equal(refusalFor("discrimination: executed_stale — matches BOTH head and base").failingProof, undefined);
    assert.throws(
      () => openPullRequestChecked("", `run-${TASK_ID}-1`, repo.dir, "origin/main", () => ({
        status: null,
        error: "proof runner unavailable",
      })),
      (err) => err instanceof PrOpenRefusedError && err.failingProof === undefined,
      "an unavailable runner is a refusal, not a proof failure eligible to open",
    );
    assert.throws(
      () => openPullRequestChecked("", `run-${TASK_ID}-1`, repo.dir, "origin/main", () => ({
        status: 4,
        stdout: "verdict:    exec_error",
      })),
      (err) => err instanceof PrOpenRefusedError && err.failingProof === undefined,
      "a completed check-proof execution error cannot open as a failed proof",
    );
  } finally {
    repo.cleanup();
  }
});

test("the failing-proof note sits before the task trailer so the trailer stays last", () => {
  const body = bodyWithFailingProofAtOpen({
    proof: "grep: X in y",
    detail: "verdict: fail",
    checkedBody: "Intro\n\n## Acceptance\n\n- c | grep: X in y\n\nRemudero-Task: W1-T1",
  });
  assert.ok(body.indexOf("## Pre-open proof failure") < body.indexOf("Remudero-Task: W1-T1"));
  assert.match(body, /Remudero-Task: W1-T1$/);
});

test("a stale proof on a test-only build records it as satisfied by main instead of escalating", () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const issues: IssueGateway = {
    create: () => assert.fail("a build that found nothing to change must not open an issue"),
  };
  const url = recordRefusedPrOpen(
    new PrOpenRefusedError("stale-proof", "W1-T1 proof did not pass against merge base (unit test: x): executed_stale"),
    { taskId: "W1-T1", branch: "run-W1-T1-1", headSha: "b".repeat(40), changedFiles: ["test/x.test.ts"] },
    (step, extra) => rows.push({ step, extra }),
    { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "W1-T1-1" },
  );
  assert.equal(url, null);
  assert.deepEqual(rows.map((row) => row.step), ["pr.open_refused", "pr.open_satisfied_by_main"]);
  assert.equal(rows[1]?.extra?.task_id, "W1-T1");
  assert.deepEqual(rows[1]?.extra?.changed_files, ["test/x.test.ts"]);
});

test("a stale proof on a build that touched source, or whose diff could not be read, still escalates", () => {
  for (const changedFiles of [["test/x.test.ts", "src/x.ts"], undefined, []]) {
    let raised = 0;
    const issues: IssueGateway = {
      create: () => {
        raised += 1;
        return "https://github.com/acme/remudero/issues/9";
      },
      listOpen: () => [],
      ensureLabel: () => true,
    };
    const rows: string[] = [];
    recordRefusedPrOpen(
      new PrOpenRefusedError("stale-proof", "W1-T1 proof did not pass against merge base (unit test: x): executed_stale"),
      { taskId: "W1-T1", branch: "run-W1-T1-1", headSha: "c".repeat(40), changedFiles },
      (step) => rows.push(step),
      { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "W1-T1-1" },
    );
    assert.equal(raised, 1, `escalates for ${JSON.stringify(changedFiles)}`);
    assert.ok(!rows.includes("pr.open_satisfied_by_main"));
  }
});

const testOnlySpawn: typeof spawnWorker = (() => {
  let calls = 0;
  return async (args: { cwd: string }) => {
    calls += 1;
    if (calls % 2 === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
    mkdirSync(join(args.cwd, "test"), { recursive: true });
    writeFileSync(join(args.cwd, "test", "a-regression.test.ts"), "// the behaviour already ships\n");
    execFileSync("git", ["-C", args.cwd, "add", "test/a-regression.test.ts"]);
    execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qm", "test: pin the shipped behaviour"]);
    return workerResult({ text: "REPORT\nnothing to change; committed a regression test\n" });
  };
})() as unknown as typeof spawnWorker;

test("a run whose test-only build meets a stale proof is retired as satisfied by main, not escalated", async () => {
  const fx = buildRun("grep: seed in README.md");
  try {
    const issues: IssueGateway = {
      create: () => assert.fail("no escalation for a build that found nothing to change"),
      listOpen: () => [],
      ensureLabel: () => true,
    };
    const plan = loadPlan(fx.planPath);
    const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
    const ctx: RunTaskContext = {
      config: fx.config,
      fetchPrBodyFn: async () => {
        throw new Error("PR body fetch is unreachable in this fixture");
      },
      github: OFFLINE_GITHUB,
      isMerged: () => false,
      ledgerPath: join(fx.root, "state", "ledger.ndjson"),
      log: (step, extra) => rows.push({ step, extra }),
      openTaskIds: new Set([TASK_ID]),
      opts: { containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, prOpenRefusalIssues: issues },
      owner: "acme",
      plan,
      planPath: fx.planPath,
      recordDecisionFn: () => ({ landed: false, files: [] }),
      repoRoot: REPO_ROOT,
      runId: `${TASK_ID}-1`,
      runReviewFn: async () => {
        throw new Error("review is unreachable in this fixture");
      },
      say: () => {},
      spawn: testOnlySpawn,
      task: plan.byId.get(TASK_ID)!,
      taskId: TASK_ID,
      workerStateSensor: { observer: () => {}, startPolling: () => () => {}, setRunawayBound: () => {} },
    };
    await withLiveWritesAllowed(() => runTaskBody(ctx));
    const satisfied = rows.find((row) => row.step === "pr.open_satisfied_by_main")?.extra ?? {};
    assert.deepEqual(satisfied.changed_files, ["test/a-regression.test.ts"]);
    assert.equal(satisfied.task_id, TASK_ID);
  } finally {
    fx.cleanup();
  }
});

test("a guard task whose test-only build meets a stale proof is never retired, and is routed to a proof amendment", () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const created: Array<{ title: string; body: string }> = [];
  const issues: IssueGateway = {
    create: (title, body) => {
      created.push({ title, body });
      return "https://github.com/acme/remudero/issues/11";
    },
    listOpen: () => [],
    ensureLabel: () => true,
  };
  recordRefusedPrOpen(
    new PrOpenRefusedError("stale-proof", "W1-T2 proof did not pass against merge base (unit test: guard): executed_stale"),
    {
      taskId: "W1-T2",
      branch: "run-W1-T2-1",
      headSha: "e".repeat(40),
      changedFiles: ["test/a-guard.test.ts"],
      declaredFiles: ["test/a-guard.test.ts"],
    },
    (step, extra) => rows.push({ step, extra }),
    { issues, ledgerPath: join(tmpdir(), "unused-ledger.ndjson"), runId: "W1-T2-1" },
  );
  const steps = rows.map((row) => row.step);
  assert.ok(!steps.includes("pr.open_satisfied_by_main"), "a guard is never retired as satisfied by main");
  assert.ok(steps.includes("pr.open_guard_proof_amendment"), "its proof is flagged for amendment");
  const amendment = rows.find((row) => row.step === "pr.open_guard_proof_amendment")?.extra ?? {};
  assert.deepEqual(amendment.proposed_proofs, ["grep: test( in test/a-guard.test.ts"]);
  assert.equal(created.length, 1, "the escalation still carries the decision");
  assert.match(created[0]!.body, /GUARD task/);
  assert.match(created[0]!.body, /grep: test\( in test\/a-guard\.test\.ts/);
});

// W1-T15527 criterion 3, end to end: the pre-open reviewer self-check sits between the pre-open gate and the open,
// and hands an uncleared criterion back to the implement session. In this file, which already drives the real runTask.
{
  const selfCheckTASK_ID = "W1-T990527";
  function selfCheckPlanFor(proof: string): string {
    return [`- id: ${selfCheckTASK_ID}`, "  title: an implement build self-checks before its pr opens", "  repo: remudero", "  type: implement",
      "  verify: auto", "  risk: medium", "  files: [README.md]", "  origin: test", "  status: queued", "  acceptance:",
      "    - claim: the readme carries the mark", `      proof: "${proof}"`, ""].join("\n");
  }
  const selfCheckOFFLINE_GITHUB: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
  const selfCheckHoldingContainmentExec = (token: string): Promise<ProbeExecResult> =>
    Promise.resolve({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 });
  const selfCheckCleanIsolationExec = (): Promise<IsolationProbeExecResult> =>
    Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 });
  function selfCheckWorkerResult(text: string): WorkerResult {
    return { sessionId: "impl-session", costUsd: 0.02, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false,
      apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
      tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
  }
  function selfCheckBuildRun(proof: string, installRoot = process.cwd()) {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}implement-self-check-root-`));
    const planPath = join(root, "tasks.yaml");
    writeFileSync(planPath, selfCheckPlanFor(proof));
    const origin = gitRepo({ bare: true, kind: "implement-self-check-origin" });
    const seed = gitRepo({ cloneFrom: origin.dir, kind: "implement-self-check-seed" });
    writeFileSync(join(seed.dir, "README.md"), "seed\n");
    mkdirSync(join(seed.dir, "scripts"));
    writeFileSync(join(seed.dir, "scripts/core-boot-causes.mts"), "// Seeded main tool\n");
    mkdirSync(join(seed.dir, "plan"), { recursive: true });
    writeFileSync(join(seed.dir, "plan", "tasks.yaml"), selfCheckPlanFor(proof));
    seed.git("add", "-A");
    seed.git("commit", "-q", "-m", "seed");
    seed.git("push", "-q", "origin", "main");
    mkdirSync(join(root, "repos"), { recursive: true });
    const repoDir = join(root, "repos", "remudero");
    execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.email", "fixture@remudero.invalid"]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero test fixture"]);
    const config: Config = { claudeBin: "/bin/true", root, installRoot };
    return { root, planPath, config, cleanup: () => { origin.cleanup(); seed.cleanup(); rmSync(root, { recursive: true, force: true }); } };
  }
  /** Recon, then the implement worker commits; any later call is a continuation that commits again. */
  function selfCheckSpawnRecording(papercut?: string, stderr?: string) {
    const prompts: Array<{ prompt: string; resumeSessionId?: string }> = [];
    let calls = 0;
    const spawn: typeof spawnWorker = async (args) => {
      calls += 1;
      if (calls === 1) return selfCheckWorkerResult("RECON REPORT\nOBSERVED: fixture\n");
      prompts.push({ prompt: args.prompt, resumeSessionId: args.resumeSessionId });
      writeFileSync(join(args.cwd, "README.md"), `seed\nthe worker's change ${calls}\n`);
      execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qam", `fix: the worker's change ${calls}`]);
      const result = selfCheckWorkerResult("REPORT\ncommitted, no PR opened\n");
      if (papercut !== undefined) {
        result.provider = calls === 2 ? "codex" : "claude";
        if (calls === 2) {
          result.text = `**REPORT**\n${papercut}\ncommitted, no PR opened\n`;
          args.streamObserver?.({ kind: "working", tsMs: Date.now(), text: papercut });
        } else {
          args.streamObserver?.({ kind: "tool-executing", tsMs: Date.now(), toolName: "Read" });
          args.streamObserver?.({ kind: "working", tsMs: Date.now(), text: "I will verify the correction." });
          args.streamObserver?.({ kind: "tool-executing", tsMs: Date.now(), toolName: "Bash" });
        }
      }
      if (calls === 2 && stderr !== undefined) result.stderr = stderr;
      return result;
    };
    return { spawn, prompts };
  }

  async function selfCheckDrive(
    implementSelfCheck: ((args: FixSelfCheckRunArgs) => Promise<FixSelfCheckRunResult>) | undefined,
    papercut?: string,
    stderr?: string,
    installRoot?: string,
  ) {
    const fx = selfCheckBuildRun("grep: NEVER_WRITTEN_MARK in README.md", installRoot);
    const worker = selfCheckSpawnRecording(papercut, stderr);
    const order: string[] = [];
    let proofCalls = 0;
    try {
      const result = await withLiveWritesAllowed(() => runTask(selfCheckTASK_ID, {
        skipGitSync: true, owner: "acme", planPath: fx.planPath, config: fx.config, github: selfCheckOFFLINE_GITHUB, spawn: worker.spawn,
        containmentExec: selfCheckHoldingContainmentExec, isolationExec: selfCheckCleanIsolationExec, otherOpenPrReader: async () => [],
        preopenGate: async () => { order.push("gate"); return { kind: "pass", durationMs: 0 }; },
        ...(implementSelfCheck === undefined ? {} : { implementSelfCheck: async (args: FixSelfCheckRunArgs) => { order.push("self-check"); return implementSelfCheck(args); } }),
        // The gate's filed proof passes; the open's re-run fails, so the run ends at a recorded refusal and never reaches GitHub.
        prOpenProofRunner: async () => {
          proofCalls += 1;
          order.push(proofCalls === 1 ? "gate-proof" : "open-proof");
          return proofCalls === 1 ? { status: 0, stdout: "verdict:    pass\n" } : { status: 1, stdout: "verdict:    fail\ncause:      grep finds no match" };
        },
        prCreateExec: () => { order.push("pr-create"); return ""; },
      }));
      const rows = readLedger(fx.root);
      const tailPath = join(fx.root, "state", "runs", `${result.runId}.tail`);
      const tail = existsSync(tailPath) ? readFileSync(tailPath, "utf8") : "";
      const archivePath = rows.find(row => row.step === "transcript.archived" && row.rung === "implement")?.path;
      const transcript = typeof archivePath === "string" ? readFileSync(archivePath, "utf8") : "";
      return { result, rows, order, prompts: worker.prompts, tail, transcript };
    } finally {
      fx.cleanup();
    }
  }

  test("W1-T15527 criterion 3: runTask runs the self-check after the pre-open gate and before the open, and a missing runner changes nothing", async () => {
    const without = await selfCheckDrive(undefined);
    assert.equal(without.rows.filter((r) => r.step === "implement.self_check").length, 0, "no runner: no self-check row");
    assert.equal(without.order.includes("self-check"), false);

    const judged: FixSelfCheckRunArgs[] = [];
    const clear = await selfCheckDrive(async (args) => { judged.push(args); return { transcript: "REVIEW_VERDICT 1: PASS" }; });
    assert.equal(judged.length, 1);
    assert.match(judged[0]!.prompt, /SELF-CHECK BEFORE THE PULL REQUEST OPENS/);
    assert.match(judged[0]!.prompt, /CLAIM: the readme carries the mark/);
    assert.match(judged[0]!.worktreePath, new RegExp(selfCheckTASK_ID));
    const at = (o: string) => clear.order.indexOf(o);
    assert.ok(at("gate") < at("self-check") && at("self-check") < at("open-proof"), clear.order.join(" > "));
    const steps = clear.rows.map((r) => r.step);
    const row = clear.rows.find((r) => r.step === "implement.self_check")!;
    assert.equal(row.state, "clear");
    assert.equal(row.head_sha, judged[0]!.commitSha);
    assert.ok(steps.indexOf("preopen_gate") < steps.indexOf("implement.self_check"), steps.join(" > "));
    assert.equal(clear.prompts.length, 1, "a clear check spawns no continuation");
    // The open went on exactly as without the check: the same refusal, never a refusal by the check.
    assert.equal(clear.result.verdict, without.result.verdict);
    assert.deepEqual(clear.rows.filter((r) => r.step === "pr.open_refused").map((r) => r.refusal_class),
      without.rows.filter((r) => r.step === "pr.open_refused").map((r) => r.refusal_class));
  });

  test("W1-T15527 criterion 3: runTask hands an uncleared criterion to a resumed implement session, then checks the new head", async () => {
    const heads: string[] = [];
    const out = await selfCheckDrive(async (args) => {
      heads.push(args.commitSha);
      return { transcript: heads.length === 1 ? "REVIEW_VERDICT 1: FAIL (a) the mark is missing" : "REVIEW_VERDICT 1: PASS" };
    });
    assert.equal(out.prompts.length, 2, "one implement turn, one continuation");
    assert.equal(out.prompts[1]?.resumeSessionId, "impl-session", "the continuation resumes the implement session");
    assert.match(out.prompts[1]!.prompt, /SELF-CHECK UNCLEARED/);
    assert.match(out.prompts[1]!.prompt, /criterion 1: the readme carries the mark\n {2}reviewer: \(a\) the mark is missing/);
    assert.equal(heads.length, 2);
    assert.notEqual(heads[0], heads[1], "the second check judges the continuation's commit");
    assert.deepEqual(out.rows.filter((r) => r.step === "implement.self_check").map((r) => r.state), ["uncleared", "clear"]);
    assert.equal(out.rows.filter((r) => r.step === "implement.preopen_continued" && r.continued_by === "self_check").length, 1,
      "the continuation is priced as the pre-open continuation it is");
  });

  const privatePapercut = "PAPERCUT: tool=rmd preflight | tried=private-dir/token | happened=secret marker | suggested-fix=private fix";

  test("W1-T15815: an implement report survives a silent self-check continuation", async t => {
    let checks = 0;
    const report = `${privatePapercut}\nPAPERCUT: tool=scripts/core-boot-causes.mts | happened=private script cause`;
    const out = await selfCheckDrive(async () => ({
      transcript: ++checks === 1 ? "REVIEW_VERDICT 1: FAIL (a) the mark is missing" : "REVIEW_VERDICT 1: PASS",
    }), report, undefined, installFixture(t));
    assert.equal(checks, 2);
    assert.equal(out.rows.filter((r) => r.step === "implement.preopen_continued" && r.continued_by === "self_check").length, 1);
    const rows = out.rows.filter((r) => r.step === "worker.papercut");
    assert.deepEqual(rows.map(row => row.tool), ["rmd preflight", "scripts/core-boot-causes.mts"]);
    assert.equal(rows[0]?.provider, "codex");
    assert.equal(rows[0]?.task_class, "docs");
    assert.equal(rows[0]?.run_id, out.result.runId);
    const activity = out.rows.filter(row => row.step === "worker.activity" && row.event_kind === "tool-executing");
    assert.deepEqual(activity.map(row => [row.tool_name, row.tool_reason]), [
      ["Read", undefined], ["Bash", "I will verify the correction."],
    ]);
    assert.match(out.tail, /I will verify the correction/);
    assert.doesNotMatch(out.tail, /private-dir|secret marker|private fix/);
    assert.doesNotMatch(JSON.stringify(out.rows), /private-dir|secret marker|private fix|private script cause/);
    assert.equal(out.transcript.split("\n---\n")[1], "**REPORT**\ncommitted, no PR opened\n\n");
    assert.match(out.prompts[0]?.prompt ?? "", /Start the final report with `REPORT:`[\s\S]*PAPERCUT: tool=/);
    assert.match(out.prompts[0]?.prompt ?? "", /exact worker tool name \(for example, run_check\)/);
    assert.match(out.prompts[0]?.prompt ?? "", /tracked repository-relative file under scripts\/ or \.github\/workflows\//);
    assert.match(String(out.rows.find(row => row.step === "anchor.built")?.anchor),
      /Start the final report with `REPORT:`[\s\S]*PAPERCUT: tool=/);
  });

  test("W1-T15815: a papercut report keeps its details out of fallback-push evidence", async () => {
    const auth = "gh: Bad credentials (HTTP 401)";
    const papercut = privatePapercut.replace("secret marker", `secret marker: git push printed "${auth}"`);
    const report = "**REPORT**\ncommitted, no PR opened";
    const out = await selfCheckDrive(undefined, papercut);
    const fallback = out.rows.find(row => row.step === "fallback_push.cause");
    assert.equal(fallback?.cause, "push_not_attempted");
    assert.equal(fallback?.evidence, report);
    assert.doesNotMatch(JSON.stringify(out.rows), /private-dir|secret marker|private fix|Bad credentials/);

    const genuine = await selfCheckDrive(undefined, papercut, auth);
    const authFallback = genuine.rows.find(row => row.step === "fallback_push.cause");
    assert.equal(authFallback?.cause, "credential_expired");
    assert.equal(authFallback?.evidence, `${report}\n\n${auth}`);
    assert.doesNotMatch(JSON.stringify(genuine.rows), /private-dir|secret marker|private fix/);
  });
}

// A finished build refused for its filed proof is opened by the next run after the record is corrected, from the branch
// it left on origin: these drive runTask several times against one origin and one ledger.
const WRONG_PROOF = "grep: NEVER_WRITTEN_MARK in README.md";
const RIGHT_PROOF = "grep: the worker's change in README.md";

/** One origin and one ledger that several runs of the task share, with the plan rewritten between them. */
function sharedOrigin() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refused-reopen-root-`));
  const planPath = join(root, "tasks.yaml");
  const origin = gitRepo({ bare: true, kind: "refused-reopen-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "refused-reopen-seed" });
  const land = (files: Record<string, string>): void => {
    mkdirSync(join(seed.dir, "plan"), { recursive: true });
    for (const [path, text] of Object.entries(files)) writeFileSync(join(seed.dir, path), text);
    seed.git("add", "-A");
    seed.git("commit", "-q", "-m", "land");
    seed.git("push", "-q", "origin", "main");
  };
  const amend = (plan: string, files: Record<string, string> = {}): void => {
    writeFileSync(planPath, plan);
    land({ "plan/tasks.yaml": plan, ...files });
  };
  amend(planFor(WRONG_PROOF), { "README.md": "seed\n" });
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(join(root, "repos"), { recursive: true });
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "fixture@remudero.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero test fixture"]);
  const rows = (): Array<Record<string, unknown>> =>
    readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  /** One run: how many workers it asked, the branch heads it tried to open, and the rows it added. */
  const run = async () => {
    const before = (() => { try { return rows().length; } catch (error) { void error; return 0; } })();
    execFileSync("git", ["-C", repoDir, "fetch", "-q", "origin"]);
    let workers = 0;
    const opened: string[] = [];
    const spawn = (async (args: { cwd: string }) => {
      workers += 1;
      if (workers === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
      writeFileSync(join(args.cwd, "README.md"), "seed\nthe worker's change\n");
      execFileSync("git", ["-C", args.cwd, "add", "-A"]);
      execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qm", "fix: the worker's change"]);
      return workerResult({ text: "REPORT\ncommitted, no PR opened\n" });
    }) as unknown as typeof spawnWorker;
    const outcome = await withLiveWritesAllowed(() => runTask(TASK_ID, {
      skipGitSync: true, owner: FIXTURE_OWNER, planPath, config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT }, github: OFFLINE_GITHUB, spawn,
      containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, otherOpenPrReader: async () => [],
      prOpenProofRunner: async (proof) => proof === RIGHT_PROOF
        ? { status: 0, stdout: "verdict:    pass" } : { status: 1, stdout: "verdict:    fail\ncause:      grep finds no match" },
      prCreateExec: (_command, args) => { opened.push(args.join(" ")); throw new Error("the fixture stops at the create"); },
    })).then((result) => result.verdict, (error) => String(error));
    return { workers, opened, outcome, rows: rows().slice(before) };
  };
  return { amend, run, origin: origin.dir, cleanup: () => { origin.cleanup(); seed.cleanup(); rmSync(root, { recursive: true, force: true }); } };
}

test("a refused finished build reopens from its kept branch once its record's proof is corrected", async () => {
  const fx = sharedOrigin();
  try {
    const first = await fx.run();
    assert.equal(first.outcome, "failed");
    assert.equal(first.workers, 2, "the first run built the task");
    const kept = first.rows.find((row) => row.step === REFUSED_HEAD_KEPT_STEP);
    assert.ok(kept, "the refusal records the finished branch");

    fx.amend(planFor("grep: ANOTHER_WRONG_MARK in README.md"));
    const second = await fx.run();
    assert.equal(second.workers, 0, "the finished branch is re-checked without a rebuild");
    assert.equal(second.outcome, "failed");
    assert.ok(second.rows.some((row) => row.step === REFUSED_HEAD_KEPT_STEP), "the second refusal is recorded against the new proof");
    assert.equal(second.rows.some((row) => row.step === "implement.checkpoint_kept"), false, "nothing is queued for an immediate retry");

    fx.amend(planFor(RIGHT_PROOF), { "OTHER.md": "main moved on\n" });
    const third = await fx.run();
    assert.equal(third.workers, 0, "no recon and no rebuild");
    assert.equal(third.rows.find((row) => row.step === "implement.checkpoint_restored")?.refused_open_corrected, true);
    assert.equal(third.opened.length, 1, `the finished branch reaches the PR create: ${third.outcome}`);
  } finally {
    fx.cleanup();
  }
});

test("a refused build whose main now conflicts goes to a worker instead of straight to open", async () => {
  const fx = sharedOrigin();
  try {
    await fx.run();
    fx.amend(planFor(RIGHT_PROOF), { "README.md": "seed\nmain wrote here too\n" });
    const second = await fx.run();
    assert.ok(second.workers >= 2, "a worker resolves the conflict");
    assert.equal(second.rows.find((row) => row.step === "implement.checkpoint_restored")?.reconciled, "merge");
  } finally {
    fx.cleanup();
  }
});

test("a refused build whose branch moved is dropped, and the next run builds afresh", async () => {
  const fx = sharedOrigin();
  try {
    const first = await fx.run();
    const kept = first.rows.find((row) => row.step === REFUSED_HEAD_KEPT_STEP);
    execFileSync("git", ["--git-dir", fx.origin, "update-ref", `refs/heads/${String(kept?.source_branch)}`, "main"]);
    fx.amend(planFor(RIGHT_PROOF));
    const second = await fx.run();
    assert.equal(second.outcome, "no_pr");
    assert.ok(second.rows.some((row) => row.step === "implement.checkpoint_dropped" && row.head_sha === kept?.head_sha));
    const third = await fx.run();
    assert.equal(third.workers, 2, "the task is built afresh");
  } finally {
    fx.cleanup();
  }
});
