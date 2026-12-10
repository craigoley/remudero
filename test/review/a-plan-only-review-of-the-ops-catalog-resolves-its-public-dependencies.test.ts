import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { planLintCodeRootFor, reviewCommand, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { loadPlan } from "#src/lib/plan.js";
import type { PlanLintOutcome } from "#src/lib/review.js";
import { hostWorktreeGit } from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ID = "OPS-T900001";
// Each lint-plan child loads src/run-task.ts through tsx; under a loaded host one takes minutes
// (test/plan/the-plan-lint-checks-a-plan-that-lives-apart-from-its-code.test.ts bounds its child at 240 s).
// The test that runs two of them carries its own bound instead of the fast tier's 120 s default.
const CHILD_TIMEOUT_MS = 240_000;
const TWO_CHILDREN_TIMEOUT_MS = 2 * CHILD_TIMEOUT_MS + 120_000;
const CLEAN: PlanLintOutcome = { ran: true, label: "fixture", checked: 0, violations: [] };
function unexpected(): never { throw new Error("unexpected review dependency"); }

function fixture(t: TestContext, taskRepo = "remudero", dependency?: string) {
  const root = gitRepo({ scope: t, kind: "ops-plan-review" });
  const target = taskRepo === "remudero-site" ? "remudero-site" : "remudero-ops";
  const dir = join(root.dir, "repos", target);
  mkdirSync(join(root.dir, "repos"), { recursive: true });
  const subject = root.addWorktree(dir, `review-${target}`);
  mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
  const git = subject.git;
  git("remote", "add", "origin", `https://github.com/acme/${target}.git`);
  writeFileSync(join(dir, "plan", "tasks.yaml"), "[]\n");
  const record = `- id: ${ID}
  title: "the catalog status follows merged credit"
  repo: ${JSON.stringify(taskRepo)} # a quoted YAML scalar at the reviewed head
  depends_on: ${JSON.stringify(dependency === undefined ? [] : [dependency])}
  type: implement
  verify: auto
  principles: {tdd: strict}
  budget_usd: 5
  risk: low
  origin: fixture
  files: [src/catalog.ts, test/catalog.test.ts]
  status: queued
  rationale: "The catalog records merged credit."
  design: "Preserve the task record and reconcile its status."
  acceptance:
    - claim: "the catalog status follows merged credit"
      proof: "unit test: the catalog status follows merged credit"
  falsifier: "The catalog already reflects merged credit."
`;
  const path = join(dir, "plan", "tasks.d", `${ID}.yaml`);
  writeFileSync(path, record);
  git("add", ".");
  git("commit", "--quiet", "-m", "chore(plan): initial catalog");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("checkout", "--quiet", "-b", "reconcile-status");
  writeFileSync(path, record.replace("status: queued", "status: done"));
  git("add", ".");
  git("commit", "--quiet", "-m", "chore(plan): reconcile status");
  const head = git("rev-parse", "HEAD");
  // The producer must read the head object, even when the checkout's working plan differs.
  writeFileSync(path, record.replace(`repo: ${JSON.stringify(taskRepo)}`, 'repo: "unrelated"'));
  return { root: root.dir, dir, target, base, head, diff: git("diff", "origin/main...HEAD"), path, record };
}

async function lintChild(f: ReturnType<typeof fixture>, codeRoot?: string) {
  const argv = ["--import", "tsx", join(REPO_ROOT, "src", "run-task.ts"), "lint-plan", "--offline",
    "--repo-root", f.dir, "--plan", join(f.dir, "plan", "tasks.yaml"), "--base", f.base,
    ...(codeRoot === undefined ? [] : ["--code-root", codeRoot])];
  const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, argv, { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], timeout: CHILD_TIMEOUT_MS,
      env:{ ...process.env, RMD_SELF_SYNC_DONE: "1", XDG_CONFIG_HOME: f.root } });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", text => { output += text; });
    child.stderr.setEncoding("utf8").on("data", text => { output += text; });
    child.once("error", reject);
    child.once("close", code => resolve({ code, output }));
  });
  return { argv, ...result };
}

async function drive(f: ReturnType<typeof fixture>, realLint = false, core = false) {
  const calls: Parameters<ReviewCommandHost["lintPlanForReview"]>[] = [];
  let commandArgs: Parameters<typeof runReview>[1] | undefined;
  let verdict: Awaited<ReturnType<typeof runReview>> | undefined;
  const host: ReviewCommandHost = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: () => undefined, attributeWorkerStreamEvent: unexpected,
    ledgeredNonDispatchSpawn: unexpected, liveWorkerRunIds: new Set(), materializeReviewWorktree: unexpected,
    readHeadShaRest: () => f.head, readMainPlanTreeSha: unexpected,
    realDeps: () => ({ reviewWorktree: { fetch: unexpected } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: verdict => verdict.summary, reviewWorkerLockId: id => id,
    reviewerClockBoundMs: unexpected, reviewSubjectGit: hostWorktreeGit,
    lintPlanForReview: async (...args) => {
      calls.push(args);
      if (!realLint) return CLEAN;
      assert.equal(args[0], f.dir);
      const child = await lintChild(f, args[3]?.codeRoot);
      assert.equal(child.code, 0, child.output);
      assert.match(child.output, /rmd lint-plan: 0 task\(s\) checked/);
      assert.deepEqual(child.argv.slice(-2), ["--code-root", REPO_ROOT]);
      return CLEAN;
    },
  };
  const target = core ? "remudero" : f.target;
  const prUrl = `https://github.com/acme/${target}/pull/23`;
  const body = "Reconcile catalog status.\n\nAcceptance:\n" +
    "- the catalog status follows merged credit | the catalog status follows merged credit\n";
  const pull = { number: 23, html_url: prUrl, body, state: "open", updated_at: "fixture",
    head: { sha: f.head, ref: "reconcile-status" } };
  return withGhShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "api repos/", stdout: JSON.stringify(pull) },
    { when: "pr diff", stdout: f.diff },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
  ], async shim => {
    const code = await reviewCommand(host, "23", core ? [] : ["--repo", `acme/${target}`], {
      resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }),
      fetchView: () => pull, fetchHead: () => {},
      loadConfig: () => ({ root: f.root, installRoot: REPO_ROOT }) as Config,
      startPhasesLedgerPath: join(f.root, "state", "ledger.ndjson"),
      enforceReviewSubjectCheckout: true, refreshSubjectInstall: () => {}, readCoAuthors: async () => [],
      postReviewPending: async () => ({ posted: true }),
      materialize: () => ({ worktreePath: f.dir }),
      withMaterialized: (_path, _fallback, fn) => fn(),
      buildBaseProof: async () => ({ baseCheckoutDir: undefined, baseUnreadablePaths: new Set(), baseIsCheckout: false, addedTestFiles: new Set() }),
      reviewerCodeFreshness: async () => ({ status: "fresh", codeSha: f.head, originMainSha: f.head, advance: "none" }),
      runReview: async args => {
        commandArgs = args;
        verdict = await runReview(host, { ...args, runtimeImageSha: null, readReviewReuseFacts: () => undefined,
          readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }), arm: () => "no-task-id", disarm: () => "not-armed",
          fileReviewFollowUps: null, reviewNotePorts: null });
        return verdict;
      },
    });
    assert.ok(verdict, "the production command must reach runReview");
    assert.equal(code, 0, verdict.summary);
    assert.equal(calls.length, 1);
    return { calls, commandArgs: commandArgs!, verdict, posts: shim.calls() };
  });
}

test("a satellite plan-only review lints with the reviewer checkout as code root", async t => {
  const f = fixture(t);
  const result = await drive(f);
  assert.equal(result.commandArgs.planLintCodeRoot, REPO_ROOT);
  assert.equal(result.calls[0]![3]?.codeRoot, REPO_ROOT);
  assert.equal(planLintCodeRootFor({ satelliteTarget: true, reviewerRepository: "acme/remudero",
    headTaskRepos: ["remudero-site", "remudero"], reviewerCheckout: REPO_ROOT }), REPO_ROOT);
});

test("an ops plan-only review whose record depends on a public task passes", { timeout: TWO_CHILDREN_TIMEOUT_MS }, async t => {
  const dependency = loadPlan(join(REPO_ROOT, "plan", "tasks.yaml")).tasks[0]!.id;
  const f = fixture(t, "remudero", dependency);
  // Materialization supplies the head plan to lint-plan; the command's earlier scan used the head object.
  writeFileSync(f.path, f.record.replace("status: queued", "status: done"));
  // W1-T16243: an origin naming another repository now resolves a core record's dependency in the running code
  // checkout's plan on its own, so the "without --code-root" control reads the checkout with its origin out of reach.
  const origin = `https://github.com/acme/${f.target}.git`;
  execFileSync("git", ["-C", f.dir, "remote", "set-url", "origin", "no-owner-name-segment"], { stdio: "ignore" });
  const baseline = await lintChild(f);
  execFileSync("git", ["-C", f.dir, "remote", "set-url", "origin", origin], { stdio: "ignore" });
  assert.equal(baseline.code, 2, baseline.output);
  assert.ok(baseline.output.includes(`task ${ID}: depends_on unknown task '${dependency}'`), baseline.output);
  const result = await drive(f, true);
  assert.equal(result.verdict.planOnly, true);
  assert.equal(result.verdict.state, "success", result.verdict.summary);
  assert.match(result.verdict.summary, /PASS.*plan-only/);
  assert.ok(result.posts.some(call => call.includes("state=success") && call.includes("statuses/")), result.posts.join("\n"));
});

test("W1-T16236 criterion 3: own-and-foreign-plans-lint-unchanged", async t => {
  const foreign = fixture(t, "remudero-site");
  for (const core of [false, true]) {
    const result = await drive(foreign, false, core);
    assert.equal(Object.hasOwn(result.commandArgs, "planLintCodeRoot"), false);
    const [head, git, run, options] = result.calls[0]!;
    assert.equal(head, foreign.dir);
    assert.equal(git, undefined);
    assert.equal(run, undefined);
    assert.deepEqual(Object.keys(options!).sort(), ["log", "signal"]);
  }
  const unreadable = await drive({ ...foreign, head: "f".repeat(40) });
  assert.equal(Object.hasOwn(unreadable.commandArgs, "planLintCodeRoot"), false);
  assert.deepEqual(Object.keys(unreadable.calls[0]![3]!).sort(), ["log", "signal"]);
  for (const input of [
    { satelliteTarget: false, reviewerRepository: "acme/remudero", headTaskRepos: ["remudero"] },
    { satelliteTarget: true, reviewerRepository: "acme/remudero", headTaskRepos: ["remudero-site"] },
    { satelliteTarget: true, reviewerRepository: "acme/remudero", headTaskRepos: [] },
    { satelliteTarget: true, reviewerRepository: undefined, headTaskRepos: ["remudero"] },
  ]) assert.equal(planLintCodeRootFor({ ...input, reviewerCheckout: REPO_ROOT }), undefined);
});
