/**
 * W1-T17487: an ordinary merge-conflict fix round merges current main into the PR head before its worker runs, so
 * the round's commit carries every change main made since the branch point. Before this task the gate-loosening
 * guard judged main's own edits to gate paths (src/lib/review.ts, scripts/*-baseline.json) as the round's, and
 * refused the push (core #22866, 2026-12-19). Every fixture is real git driven through the real runFixRung: a bare
 * origin, a branch cut from main, main advanced on origin afterwards, the real shell-less merge start, the real
 * harness commit and the real gate. The file contents are excerpts of the real #22866 blobs: the adjacent import
 * lines of src/lib/inbox.ts that conflicted (their module specifiers in the alias form), and main's own hunks to
 * review.ts and the plan-reader baseline.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung as runFixRungDirect } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { saveScopeAmendmentWork, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { fixCommandHost, runFixRung } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
type Row = { step: string } & Record<string, unknown>;

const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const TASK_ID = "W1-T17487";
const BRANCH = `run-${TASK_ID}-1`;
const INBOX = "src/lib/inbox.ts";
const REVIEW = "src/lib/review.ts";
const CATALOG_BASELINE = "scripts/plan-reader-catalog-baseline.json";
const UNTOUCHED_BASELINE = "scripts/comment-load-baseline.json";

const lines = (...rows: string[]) => `${rows.join("\n")}\n`;
const PLAN_IMPORT_BASE = 'import { isPlacedTestPath, missingDeclaredPaths, placementImports, placementSubsystemMap, parseTasksFromYaml, PlanError, RETIREMENT_REASONS, TASK_TYPES, unmetDependencies } from "#src/lib/plan.js";';
const PLAN_IMPORT_MAIN = 'import { isPlacedTestPath, missingDeclaredPaths, placementImports, placementSubsystemMap, parseTasksFromYaml, PlanError, RETIREMENT_REASONS, TASK_TYPES, unmetDependencies, loadPlanAtRefAsync, type PlanBlobCache } from "#src/lib/plan.js";';
const LINTER_IMPORT_BASE = 'import { declaresDesignInvariant, designContractChanged, designCreatedPaths, lintPlan, lintTask, MINTED_TASK_ID_RE, promoteIntroducedPlanOnlyDiagnostics, type LintOpts, type LintViolation } from "#src/lib/task-linter.js";';
const LINTER_IMPORT_PR = 'import { declaresDesignInvariant, designContractChanged, designCreatedPaths, INVARIANT_DECL_RE, invariantSlugViolations, lintPlan, lintTask, MINTED_TASK_ID_RE, NO_INVARIANTS_RE, promoteIntroducedPlanOnlyDiagnostics, type LintOpts, type LintViolation } from "#src/lib/task-linter.js";';
const INBOX_HEAD = 'import type { MergedResolver, Plan, Task } from "#src/lib/plan.js";';
const INBOX_TAIL = 'import { DUPLICATE_SLUG_SHINGLE_K, literalTestTitlesIn } from "#src/lib/task-linter.js";';
const inbox = (plan: string, linter: string) => lines(INBOX_HEAD, plan, linter, INBOX_TAIL);

const reviewSource = (argvLine: string, added: string[] = []) => lines(
  "/** A failed proof's bounded, reproducible record: the argv, the exit status, and the last",
  " *  {@link PROOF_FAILURE_EXCERPT_LINES} lines of stdout then stderr. */",
  "export function proofFailureExcerpt(command: string, args: readonly string[], status: number, stdout: string, stderr = \"\"): string {",
  "  const argv = [command, ...args].join(\" \");",
  "  const kept = proofFailureTail(stdout, stderr);",
  "  return [",
  argvLine,
  "    `exit ${status}`,",
  "    kept === \"\" ? \"(no output)\" : kept,",
  "  ].join(\"\\n\");",
  "}",
  ...added,
);
const REVIEW_BASE = reviewSource("    `$ ${argv.length > 400 ? `${argv.slice(0, 400)}…` : argv}`,");
const REVIEW_MAIN = reviewSource("    `$ ${argv}`,", [
  "",
  "/** W1-T14952: bwrap's own stderr and exit status from a failed start check, as a proof's failure excerpt. */",
  "function startFailureOutput(f: SandboxStartFailure): string {",
  "  const exit = f.signal ? `signal ${f.signal}` : `exit ${f.exitCode ?? \"unknown\"}`;",
  "  return `sandbox start check failed\\n${exit}\\n${proofFailureTail(\"\", f.stderr) || \"(no output)\"}`;",
  "}",
]);
const CATALOG_ROWS = [
  '  { "file": "src/lib/improvement-thread.ts", "catalog": "public-by-design", "reason": "The path check binds an improvement to the selected instance\'s repository plan." },',
  '  { "file": "src/lib/inbox-gardener.ts", "catalog": "gap", "reason": "The persisted Inbox gardener classifies against its instance plan file. Its background report still lacks ops referents." },',
  '  { "file": "src/lib/instance-gateway.ts", "catalog": "public-by-design", "reason": "The gateway loads the mounted instance\'s own plan to keep each instance\'s routes scoped to its repository." }',
];
const CATALOG_BASE = lines("[", ...CATALOG_ROWS, "]");
const CATALOG_MAIN = lines("[", CATALOG_ROWS[0]!, CATALOG_ROWS[1]!,
  '  { "file": "src/lib/inbox.ts", "catalog": "public-by-design", "reason": "Draft batches parse the triage worktree\'s plan once (loadPlanAtRefAsync at HEAD) and reuse it to check each draft\'s files before filing, the same public read triage.ts makes." },',
  CATALOG_ROWS[2]!, "]");

interface Fixture { wt: GitRepo; root: string; prHead: string; mainSha: string }

function write(repo: GitRepo, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
}

/** origin/main seeds the files; the PR edits one inbox import; main then edits the adjacent import and two gate paths. */
function fixture(t: TestContext, kind: string): Fixture {
  const root = ownedFixtureDir(t, `w1t17487-${kind}-state`).dir;
  const origin = gitRepo({ scope: t, kind: `w1t17487-${kind}-origin`, bare: true });
  const author = gitRepo({ scope: t, kind: `w1t17487-${kind}-author` });
  const commit = (repo: GitRepo, files: Record<string, string>, subject: string) => {
    write(repo, files);
    repo.git("add", "-A");
    repo.git("commit", "-qm", subject);
  };
  commit(author, { [INBOX]: inbox(PLAN_IMPORT_BASE, LINTER_IMPORT_BASE), [REVIEW]: REVIEW_BASE,
    [CATALOG_BASELINE]: CATALOG_BASE, [UNTOUCHED_BASELINE]: "{}\n" }, "seed");
  author.addRemote("origin", origin.dir);
  author.git("push", "-q", "origin", "main");

  const wt = gitRepo({ scope: t, kind: `w1t17487-${kind}-wt`, cloneFrom: origin.dir });
  // The code under test shells git without the fixture's env.
  wt.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  wt.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  wt.git("checkout", "-q", "-b", BRANCH);
  commit(wt, { [INBOX]: inbox(PLAN_IMPORT_BASE, LINTER_IMPORT_PR) }, "fix(inbox): the pre-mint invariant check");

  commit(author, { [INBOX]: inbox(PLAN_IMPORT_MAIN, LINTER_IMPORT_BASE) }, "feat: an inbox draft batch reads its plan once");
  commit(author, { [REVIEW]: REVIEW_MAIN, [CATALOG_BASELINE]: CATALOG_MAIN }, "feat: keep a non-passing proof's argv");
  author.git("push", "-q", "origin", "main");
  return { wt, root, prHead: wt.git("rev-parse", "HEAD"), mainSha: author.git("rev-parse", "HEAD") };
}

function worker(): WorkerResult {
  return {
    sessionId: "fix-session", costUsd: 1, numTurns: 2,
    text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: chore(merge): merge origin/main and resolve the inbox.ts imports",
    blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
    childEnvKeys: [], model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
  };
}

function review(state: "success" | "failure", headSha: string): Run["initialReview"] {
  return {
    state, criteria: [{ claim: "the merge state resolves", proof: "proof", met: state === "success", reason: "dirty",
      proof_exec: "not_executable" }], testTheater: false, summary: state, floorDegraded: false, capped: false,
    keywordOnly: false, planOnly: false, headSha, reviewerOutcome: "success",
  } as Run["initialReview"];
}

/** One conflict round; the worker resolves the inbox conflict as the operator did (the union) plus `extra`. The harness
 *  commit stages only the task's `files:` (and registered regenerable baselines), so an edit to review.ts lands only
 *  when the task declares it, as a task that changes the reviewer does. */
async function round(f: Fixture, extra: Record<string, string> = {}, files: string[] = [INBOX]) {
  const rows: Row[] = [];
  const pushes: Array<string | undefined> = [];
  const run: Run = {
    taskId: TASK_ID, runId: `${TASK_ID}-run`, task: { id: TASK_ID, title: "resolve the inbox import conflict", files },
    prUrl: "https://github.com/acme/remudero/pull/22866", branch: BRANCH, worktreePath: f.wt.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(f.root, "settings.json"),
    config: { root: f.root, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review("failure", f.prHead),
    mergeConflict: { files: [{ path: INBOX, oursDeleted: 1, theirsDeleted: 1 }], oursLog: "ours", theirsLog: "theirs" },
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: f.root, reviewerMount: MOUNT },
    escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
    deps: {
      spawn: async () => {
        assert.equal(f.wt.git("rev-parse", "MERGE_HEAD"), f.mainSha, "the harness merged current main before the worker");
        write(f.wt, { [INBOX]: inbox(PLAN_IMPORT_MAIN, LINTER_IMPORT_PR), ...extra });
        return worker();
      },
      waitForCiGreen: async () => "green" as const,
      runReview: async () => review("success", f.wt.git("rev-parse", "HEAD")),
      fetchPrBody: async () => "REPORT",
      // readPrConversation's own shape for a PR whose owner gave the fix lane no instruction.
      readPrConversation: async () => ({ body: "REPORT", instructions: [] }),
      push: (_worktree: string, _branch: string, sha?: string) => { pushes.push(sha); },
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(f.root, "ledger.ndjson"),
      ledgerLines: () => rows,
      log: (step: string, fields?: Record<string, unknown>) => rows.push({ step, task_id: TASK_ID, ...(fields ?? {}) }),
      say: () => {},
      account: (r: WorkerResult) => r,
      readHeadShaForProvenance: () => f.wt.git("rev-parse", "HEAD"),
    } as Run["deps"],
  };
  const outcome = await runFixRung(run);
  return { outcome, rows, pushes };
}

const gateRefusals = (rows: Row[]) => rows.filter(row => row.step === "fix.commit_refused" &&
  (row.reason === "gate-loosening" || row.reason === "census-map-key-added"));

test("W1-T17487 criterion 1: a conflict round whose merge carried main's gate-path edits unchanged is pushed", async (t) => {
  const f = fixture(t, "carried");

  const r = await round(f);

  const head = f.wt.git("rev-parse", "HEAD");
  assert.deepEqual(r.rows.filter(row => row.step === "fix.commit_refused"), [],
    "main's own review.ts and baseline edits are not the round's loosening");
  assert.ok(r.rows.some(row => row.step === "fix.merge_started"), "the harness started the round's merge");
  assert.equal(f.wt.git("rev-parse", "HEAD^1"), f.prHead);
  assert.equal(f.wt.git("rev-parse", "HEAD^2"), f.mainSha, "the round's commit is the merge of current main");
  for (const path of [REVIEW, CATALOG_BASELINE]) {
    assert.equal(f.wt.git("rev-parse", `HEAD:${path}`), f.wt.git("rev-parse", `${f.mainSha}:${path}`), `${path} is main's copy`);
    assert.notEqual(f.wt.git("rev-parse", `HEAD:${path}`), f.wt.git("rev-parse", `${f.prHead}:${path}`), `${path} moved on main`);
  }
  assert.equal(readFileSync(join(f.wt.dir, INBOX), "utf8"), inbox(PLAN_IMPORT_MAIN, LINTER_IMPORT_PR));
  assert.deepEqual(r.pushes, [head], "the round's commit is pushed");
  assert.equal(r.outcome.outcome, "fixed", r.outcome.reason);
});

test("W1-T17487 criterion 1: a refused round names only its own gate edit, never a file main carried in unchanged", async (t) => {
  const f = fixture(t, "names-own");

  const r = await round(f, { [UNTOUCHED_BASELINE]: '{"src/lib/inbox.ts":1}\n' });

  const refused = gateRefusals(r.rows);
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.reason, "gate-loosening");
  assert.deepEqual(refused[0]!.files, [UNTOUCHED_BASELINE]);
  assert.deepEqual(r.pushes, []);
});

test("W1-T17487 criterion 2: a carried gate file the worker changed by one byte is still refused as gate-loosening", async (t) => {
  const f = fixture(t, "edited-carried");

  const edited = REVIEW_MAIN.replace("`$ ${argv}`,", "`$ ${argv}!`,");
  assert.equal(edited.length, REVIEW_MAIN.length + 1);
  const r = await round(f, { [REVIEW]: edited }, [INBOX, REVIEW]);

  assert.equal(f.wt.git("show", `HEAD:${REVIEW}`), edited.trimEnd(), "the round's commit holds the worker's edited copy");
  const refused = gateRefusals(r.rows);
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.reason, "gate-loosening");
  assert.ok((refused[0]!.files as string[]).includes(REVIEW), "the edited copy is judged as the round's own");
  assert.deepEqual(r.pushes, [], "nothing is pushed without the operator's grant");
  assert.equal(r.outcome.outcome, "stood_down");
});

test("W1-T17487 criterion 2: a gate file main did not change, edited by the worker, is still refused as gate-loosening", async (t) => {
  const f = fixture(t, "untouched");

  const r = await round(f, { [UNTOUCHED_BASELINE]: '{"src/lib/inbox.ts":1}\n' });

  const refused = gateRefusals(r.rows);
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.reason, "gate-loosening");
  assert.ok((refused[0]!.files as string[]).includes(UNTOUCHED_BASELINE));
  assert.deepEqual(r.pushes, []);
  assert.equal(r.outcome.outcome, "stood_down");
});

// Criterion 3 reuses the W1-T10598 scope-amendment conflict-repair fixture shape
// (test/worker/run-task/fix-lane-commit-refused-non-test-paths-need-scope.test.ts): a merged scope amendment whose
// local merge of main conflicts, a refused branch update, and main updating a protected instrument baseline.
const SCOPE_TASK = "W1-T10598";
const SCOPE_BRANCH = `run-${SCOPE_TASK}-1`;
const IMPORTER = "src/importer.ts";
const IMPORTER_CONTENT = 'export { ruleSuites } from "#fixture/rule-suites";\n';
const MISSING_SOURCE = "src/lib/rule-suites.ts";
const SOURCE_CONTENT = "export const ruleSuites = [\"source-fixture\"];\n";
const INSTRUMENT = "scripts/comment-load-baseline.json";

async function scopeRepairRound(t: TestContext, workerStagesInstrument: boolean) {
  const repo = gitRepo({ scope: t, kind: "w1t17487-scope-repair" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  write(repo, { "docs/docs-index.json": "{}\n", [INSTRUMENT]: "{}\n", "package.json": JSON.stringify({ type: "module" }),
    [IMPORTER]: "export const old = true;\n" });
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed baseline");
  const mainSha = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", mainSha);
  repo.git("switch", "-qc", SCOPE_BRANCH);
  write(repo, { [IMPORTER]: IMPORTER_CONTENT });
  repo.git("add", "--", IMPORTER);
  repo.git("commit", "-qm", "seed PR change");
  const headSha = repo.git("rev-parse", "HEAD");
  const rows: Row[] = [];
  const pushes: string[] = [];
  const configRoot = ownedFixtureDir(t, "w1t17487-scope-state").dir;
  const origin = gitRepo({ scope: t, bare: true });
  repo.addRemote("origin", origin.dir);
  repo.git("push", "-q", "origin", SCOPE_BRANCH);
  repo.git("switch", "-q", "main");
  write(repo, { "plan/tasks.yaml": "[]\n",
    [`plan/tasks.d/${SCOPE_TASK}-fixture.yaml`]: `- id: ${SCOPE_TASK}\n  title: repair missing source\n  repo: remudero\n  type: implement\n  verify: auto\n  files: [${IMPORTER}, ${MISSING_SOURCE}]\n  acceptance:\n    - claim: repair missing source\n      proof: 'unit test: repair missing source'\n`,
    [IMPORTER]: "export const fromMain = true;\n", [INSTRUMENT]: '{"fromMain":true}\n' });
  repo.git("add", "plan", IMPORTER, INSTRUMENT);
  repo.git("commit", "-qm", "merge scope amendment for missing source");
  repo.git("push", "-q", "origin", "main");
  repo.git("switch", "-q", SCOPE_BRANCH);
  write(repo, { [MISSING_SOURCE]: SOURCE_CONTENT });
  await saveScopeAmendmentWork({ root: configRoot, worktreePath: repo.dir, taskId: SCOPE_TASK, prNumber: 7,
    amendmentNumber: 8, paths: [MISSING_SOURCE] });
  unlinkSync(join(repo.dir, MISSING_SOURCE));
  rows.push({ step: "fix.scope_amendment", task_id: SCOPE_TASK, pr_number: 7, head_sha: headSha, outcome: "created",
    paths: [MISSING_SOURCE] });
  const noWrite = () => assert.fail("unexpected amendment write");
  const scopeAmendmentWritePorts: ProofAmendmentWritePorts = {
    repoDir: repo.dir, findShard: () => undefined, probeExisting: () => undefined,
    lookupIdentity: () => ({ amendmentNumber: 8, amendmentUrl: "https://github.com/acme/remudero/pull/8", merged: true }),
    worktreePathFor: noWrite, worktreeAdd: noWrite, worktreeRemove: noWrite, writeFile: noWrite, gitAdd: noWrite,
    gitCommit: noWrite, gitPush: noWrite, createPr: noWrite, recordIdentity: noWrite,
    updateBranch: () => ({ ok: false, error: "HTTP 422" }),
  };
  const verdict: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
    state: "failure", criteria: [{ claim: "baseline matches source", proof: "unit test: baseline", met: false,
      reason: "red", proof_exec: "not_executable" }],
    summary: "red", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    headSha, reviewerOutcome: "failure",
  };
  const result = await runFixRungDirect({
    taskId: SCOPE_TASK, runId: "scope-fixture", task: { id: SCOPE_TASK, title: "repair baseline", files: [IMPORTER] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch: SCOPE_BRANCH, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: configRoot, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 1, strikeCap: 1, initialReview: verdict,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async ({ prompt }) => {
        assert.equal(readFileSync(join(repo.dir, MISSING_SOURCE), "utf8"), SOURCE_CONTENT);
        if (!prompt.includes("REPRODUCTION REQUIRED")) {
          assert.equal(repo.git("rev-parse", "MERGE_HEAD"), repo.git("rev-parse", "origin/main"));
          writeFileSync(join(repo.dir, IMPORTER), IMPORTER_CONTENT + "export const fromMain = true;\n");
        }
        if (workerStagesInstrument) {
          writeFileSync(join(repo.dir, INSTRUMENT), '{"changedByWorker":true}\n');
          repo.git("add", "--", INSTRUMENT);
        }
        return { ...worker(), sessionId: "fix", text: `FIX_OUTCOME: NEEDS_SCOPE ${MISSING_SOURCE}` };
      },
      fetchPrDiffFiles: async () => [IMPORTER],
      readMainTip: () => mainSha,
      scopeDeclaredAtCatalogMain: async () => ({ unreadable: "fixture catalog is not the task catalog" }),
      fetchPrBody: async () => "",
      scopeAmendmentWritePorts,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...verdict, state: "success", criteria: [], headSha: repo.git("rev-parse", "HEAD"),
        reviewerOutcome: "success" }),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
      push: (_dir, ref, sha) => {
        assert.ok(sha);
        repo.git("push", "-q", "origin", `${sha}:refs/heads/${ref}`);
        pushes.push(sha);
      },
      issues: { create: () => assert.fail("unexpected operator issue"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {}, account: r => r,
    },
  }, fixCommandHost());
  return { result, repo, headSha, rows, pushes };
}

test("W1-T17487 criterion 3: a scope-amendment conflict repair carries main's unchanged instrument and pushes, as on main", async (t) => {
  const { result, repo, headSha, rows, pushes } = await scopeRepairRound(t, false);
  assert.equal(result.outcome, "fixed", result.reason);
  assert.equal(repo.git("rev-parse", "HEAD^1"), headSha);
  assert.equal(repo.git("show", `HEAD:${INSTRUMENT}`), repo.git("show", `origin/main:${INSTRUMENT}`));
  assert.equal(repo.git("show", `HEAD:${MISSING_SOURCE}`), SOURCE_CONTENT.trim());
  assert.deepEqual(rows.find(row => row.outcome === "merged-scope-admitted")?.paths, [MISSING_SOURCE]);
  assert.deepEqual(gateRefusals(rows), []);
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);
});

test("W1-T17487 criterion 3: a scope-amendment conflict repair whose worker changed the carried instrument stands down, as on main", async (t) => {
  const { result, repo, headSha, rows, pushes } = await scopeRepairRound(t, true);
  assert.equal(result.outcome, "stood_down");
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
  assert.deepEqual(pushes, []);
  assert.equal(rows.some(row => row.outcome === "merged-scope-admitted"), false);
});
