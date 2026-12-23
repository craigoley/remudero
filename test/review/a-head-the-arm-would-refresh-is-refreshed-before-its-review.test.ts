import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  operatorReviewArgs, reviewCommand, runReview, type ReviewCommandDeps, type ReviewCommandHost,
} from "#src/cli/commands/review.js";
// The namespace form, so this suite still loads (and reddens on behaviour) against a source without the new entry.
import * as arm from "#src/lib/arm-auto-merge.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { OWN_FILES_REFRESH_BOUND, ownFilesRefreshCounts } from "#src/lib/plan-pr-merge-safety.js";
import { REVIEWER_SHADOW_FLAG } from "#src/lib/reviewer-health.js";
import { reviewInputDigest, reviewOutboxEntryPath } from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, REVIEW_RUN_SETTLED_STEPS, withheldEvaluatorsForInput } from "#src/lib/sweep.js";
import { CLAUDE_BIN_ENV_OVERRIDE, spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { withGhShim, type GhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { HOLD_OWNER as OWNER, HOLD_PR as PR, HOLD_PR_URL as PR_URL, HOLD_REPO as REPO, holdInstance, liveReviewHold } from "#test/helpers/review-head-hold-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error The JavaScript census is outside the TypeScript project.
const { censusExpiringFixtures } = await import("#scripts/expiring-fixture-census.mjs") as {
  censusExpiringFixtures: (options: {
    files: string[]; readFile: (file: string) => string; now: number; thresholdDays: number;
  }) => { reported: unknown[]; alreadyExpired: unknown[] };
};

type Row = Record<string, unknown>;

// The review reads its task metadata from this checkout, so the reviewed head is this checkout's own.
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const MERGE_BASE = "1a".repeat(20);
const MAIN_TIP = "2b".repeat(20);
const BRANCH = "codex/t17021-review";
const OWN = "src/cli/commands/review.ts";
const BODY = [
  "## Acceptance",
  "- the review command module defines the review command | grep: export async function reviewCommand( in src/cli/commands/review.ts",
  "",
].join("\n");
const API = `repos/${OWNER}/${REPO}`;
const PUT = `api --method PUT ${API}/pulls/${PR}/update-branch`;

/** One GitHub world: what each REST endpoint the review and arm readers call answers, in GitHub's own shape. */
interface World {
  behindBy?: number | null;
  prFiles?: string[];
  mainFiles?: string[];
  checks?: Row[];
  statuses?: Row[];
  branch?: string;
  draft?: boolean;
  /** Routes that answer before the world's own. */
  first?: GhShimRoute[];
}

const changedFile = (filename: string) => ({ sha: "c".repeat(40), filename, status: "modified", additions: 1, deletions: 1, changes: 2,
  blob_url: `https://github.com/${OWNER}/${REPO}/blob/${HEAD}/${filename}`, patch: "@@ -1 +1 @@\n-before\n+after" });
const checkRun = (name: string, conclusion: string | null) => ({ id: name.length, name, head_sha: HEAD,
  status: conclusion === null ? "in_progress" : "completed", conclusion, started_at: "2026-12-15T20:00:00Z",
  completed_at: conclusion === null ? null : "2026-12-15T20:40:00Z", app: { id: 15368, slug: "github-actions" } });
const GREEN = [checkRun("ci-gate", "success"), checkRun("security-merge-policy", "success")];
/** Stamps follow the test's own clock, so the PR never ages into a stale one. */
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const pullRow = (w: World): Row => ({ number: PR, html_url: PR_URL, state: "open", merged: false, draft: w.draft === true, body: BODY,
  created_at: minutesAgo(100), updated_at: minutesAgo(1), mergeable: true, mergeable_state: "blocked", auto_merge: null, labels: [],
  head: { ref: w.branch ?? BRANCH, sha: HEAD, repo: { full_name: `${OWNER}/${REPO}` } },
  base: { ref: "main", sha: MERGE_BASE, repo: { full_name: `${OWNER}/${REPO}` } } });

function routes(w: World): GhShimRoute[] {
  const json = (when: string, value: unknown): GhShimRoute => ({ when, stdout: JSON.stringify(value) });
  const compare = (files: string[], behindBy: number | null | undefined) => ({ status: "diverged", ahead_by: 1, total_commits: 1,
    ...(behindBy === null ? {} : { behind_by: behindBy }), base_commit: { sha: MAIN_TIP }, merge_base_commit: { sha: MERGE_BASE }, files: files.map(changedFile) });
  return [
    ...w.first ?? [],
    json("/update-branch", { message: "Updating pull request branch.", url: `https://api.github.com/${API}/pulls/${PR}` }),
    json(`/pulls/${PR}/files`, (w.prFiles ?? [OWN]).map(changedFile)),
    json("/rules/branches/main", [{ type: "required_status_checks", ruleset_id: 1, parameters: { strict_required_status_checks_policy: false } }]),
    json(`/commits/${HEAD}/check-runs`, { total_count: (w.checks ?? GREEN).length, check_runs: w.checks ?? GREEN }),
    json(`/commits/${HEAD}/statuses`, w.statuses ?? []),
    json(`/commits/${HEAD}/status`, { state: "pending", sha: HEAD, total_count: (w.statuses ?? []).length, statuses: w.statuses ?? [] }),
    json(`/compare/main...${HEAD}`, compare(w.prFiles ?? [OWN], w.behindBy === undefined ? 3 : w.behindBy)),
    json(`/compare/${MERGE_BASE}...${MAIN_TIP}`, compare(w.mainFiles ?? [OWN, "docs/reviews.md"], 0)),
    json(`/pulls/${PR}`, pullRow(w)),
    { when: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 },
  ];
}

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const host: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: (event) => event,
  ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? spawnWorker,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: () => HEAD,
  readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: () => 60_000,
  reviewSubjectGit: unexpected,
};

interface Run {
  code: number;
  /** Reviews that reached the function that spawns the reviewer, with a reviewer asked for. */
  reviews: number;
  /** Pending statuses posted. */
  pending: number;
  updates: string[];
  rows: Row[];
  said: string[];
  exitCause: string;
  calls: string[];
}

/** W1-T17798: main holds a correction of this head's task record. That is the one cause left that refreshes a head before its
 *  review, so the suites that prove what such a refresh does, and what refuses it, ask with one due. */
const correctedRecord = (ctx: Parameters<typeof arm.refreshHeadBeforeReview>[0]) =>
  arm.refreshHeadBeforeReview({ ...ctx, recordCorrection: async () => ({ state: "due", files: [OWN] }) });

interface Options {
  world?: World;
  /** Judge the head with no correction of its task's record, as production finds nearly every head. */
  uncorrected?: true;
  seed?: Row[];
  rest?: string[];
  deps?: Partial<ReviewCommandDeps>;
  before?: (ledgerPath: string) => void;
  runReview?: (args: Parameters<typeof runReview>[1], shim: GhShim, ledgerPath: string) => ReturnType<typeof runReview>;
}

/** One `rmd review` of the PR against a gh executable answering for GitHub. Production readers and writers run; the review
 *  itself is counted where it would spawn its reviewer. */
async function review(t: TestContext, options: Options = {}): Promise<Run> {
  const { root, ledgerPath, rows } = holdInstance(t);
  const exitPath = join(root, "exit-cause");
  for (const row of options.seed ?? []) appendFileSync(ledgerPath, `${JSON.stringify({ ts: "2026-12-15T12:00:00.000Z", ...row })}\n`);
  options.before?.(ledgerPath);
  const oldCache = process.env.RMD_GH_CACHE_HOME;
  process.env.RMD_GH_CACHE_HOME = root;
  const oldLog = console.log, oldError = console.error;
  const said: string[] = [];
  console.log = (...parts: unknown[]) => { said.push(parts.map(String).join(" ")); };
  console.error = console.log;
  let reviews = 0, pending = 0;
  try {
    return await withGhShim(routes(options.world ?? {}), async (shim) => {
      const deps: ReviewCommandDeps = {
        fetchView: (args) => args.join(" ").endsWith(`/pulls/${PR}`) ? pullRow(options.world ?? {}) : {},
        fetchHead: () => {},
        loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
        postReviewPending: async () => { pending++; return { posted: true }; },
        materialize: () => ({ worktreePath: REPO_ROOT }),
        withMaterialized: async (_path, _repo, run) => run(),
        buildBaseProof: () => ({ baseCheckoutDir: undefined, baseUnreadablePaths: new Set<string>(), baseIsCheckout: false, addedTestFiles: new Set<string>() }),
        reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
        refreshBeforeReview: options.uncorrected ? arm.refreshHeadBeforeReview : correctedRecord,
        runReview: async (args) => {
          if (args.spawnReviewer === true) reviews++;
          if (options.runReview) return options.runReview(args, shim, ledgerPath);
          return { state: "success", headSha: HEAD, reviewerOutcome: "success", criteria: [] } as never;
        },
        ...options.deps,
      };
      const rest = [...operatorReviewArgs(["--repo", `${OWNER}/${REPO}`, ...options.rest ?? []]), "--exit-cause-file", exitPath];
      const code = await withLiveWritesAllowed(() => reviewCommand(host, String(PR), rest, deps));
      const calls = shim.calls();
      return { code, reviews, pending, calls, said, rows: rows().slice(options.seed?.length ?? 0),
        updates: calls.filter((call) => call.includes("/update-branch")),
        exitCause: existsSync(exitPath) ? readFileSync(exitPath, "utf8").trim() : "" };
    });
  } finally {
    console.log = oldLog;
    console.error = oldError;
    if (oldCache === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = oldCache;
  }
}

const steps = (run: Run, step: string) => run.rows.filter((row) => row.step === step);

/** The refusal this suite guards against everywhere else: the head is reviewed exactly as before, and nothing replaced it. */
function assertReviewed(run: Run, label: string): void {
  assert.deepEqual(run.updates, [], `${label}: no branch update`);
  assert.deepEqual(steps(run, "automerge.direct_merge_updated"), [], `${label}: no refresh row`);
  assert.deepEqual(steps(run, "review.stood_down"), [], `${label}: no stand-down`);
  assert.equal(run.pending, 1, `${label}: the pending claim is posted`);
  assert.equal(run.reviews, 1, `${label}: the reviewer runs; said: ${run.said.slice(-4).join(" | ")}`);
}

test("W1-T17021 criterion 1: a head whose own file main already changed is refreshed once and spends no reviewer", async (t) => {
  const run = await review(t);
  assert.equal(run.reviews, 0, "no review reached its reviewer");
  assert.equal(run.pending, 0, "no pending status");
  assert.deepEqual(run.updates, [`${PUT} -f expected_head_sha=${HEAD}`], "one update, bound to the head this review read");
  assert.equal(run.code, 2);
  assert.deepEqual(steps(run, "review.posted"), [], "no verdict");
  assert.ok(!run.calls.some((call) => call.includes(`/statuses/${HEAD}`)), "no status was written");
  const [stood, ...more] = steps(run, "review.stood_down");
  assert.deepEqual(more, []);
  assert.equal(stood?.reason, "refreshed-before-review");
  assert.equal(stood.cause, "overlap");
  assert.deepEqual(stood.main_changed_files, [OWN]);
  assert.equal(stood.head_sha, HEAD);
  assert.equal(run.said.filter((line) => line.startsWith(`rmd review: PR #${PR} not reviewed`) && line.includes(OWN)).length, 1);

  // How the sweep settles it: the cause a fresh-tree child reads as a stand-down, a row that ends the run, and no failed review.
  assert.equal(run.exitCause, "review-claim-held");
  assert.ok(REVIEW_RUN_SETTLED_STEPS.has(String(stood.step)));
  const input = { prUrl: PR_URL, headSha: HEAD, reviewInputDigest: reviewInputDigest(HEAD, BODY) };
  assert.deepEqual(withheldEvaluatorsForInput(input, run.rows), withheldEvaluatorsForInput(input, []), "no evaluator is counted as having failed");
  const update = steps(run, "branch.update_requested");
  assert.deepEqual(update.map((row) => [row.outcome, row.expected_head_sha]), [["updated", HEAD]]);
});

// W1-T17774 reverses W1-T17021's answer here: one package bump on main refreshed 13 open heads in a night, before any review.
const SHARED = ["package.json", "package-lock.json", "scripts/write-only-ledger-step-baseline.json"];

test("W1-T17774 criterion 1: a head is reviewed as it stands when main changed only shared refresh paths and none of its files", async (t) => {
  for (const path of SHARED) assertReviewed(await review(t, { world: { mainFiles: [path, "docs/reviews.md"] }, uncorrected: true }), path);
  assertReviewed(await review(t, { world: { mainFiles: SHARED }, uncorrected: true }), "all of them");
});

test("W1-T17798 criterion 1: a head is reviewed as it stands when main changed its own files, and no file list is read for it", async (t) => {
  const run = await review(t, { world: { mainFiles: [OWN, "package.json"] }, uncorrected: true });
  assertReviewed(run, "main changed its own file");
  assert.ok(!run.calls.some((call) => call.includes(`/compare/${MERGE_BASE}...${MAIN_TIP}`)), "main's own changes are not asked for");
});

test("W1-T17798 criterion 2: invariant:arm-refreshes-after-a-pass — after a pass the arm refreshes that head once and does not arm the old one", async (t) => {
  const after = await armStep(t, {}, []);
  assert.equal(after.outcome, "direct-merge-updated", "the passed head is replaced, so CI and every proof run on the new one");
  assert.equal(after.updates.length, 1);
  const [row] = after.written.filter((written) => written.step === "automerge.direct_merge_updated");
  assert.equal(row?.own_files_cause, "overlap");
  assert.equal(row?.before_review, undefined);
  // Asked again before the new head shows, it neither updates twice nor merges what it passed.
  const again = await armStep(t, {}, [refreshRow(HEAD)]);
  assert.equal(again.outcome, "direct-merge-preflight-refused");
  assert.deepEqual(again.updates, []);
});

test("W1-T17798 criterion 5: invariant:corrected-record-still-refreshes — a corrected task record still refreshes the head before its review", async (t) => {
  const run = await review(t, { world: { mainFiles: ["docs/reviews.md"] } });
  assert.equal(run.reviews, 0);
  assert.equal(run.updates.length, 1);
  assert.equal(steps(run, "review.stood_down")[0]?.cause, "task_record_corrected");
});

test("W1-T17021 criterion 1: the model reviewer is queried for an untouched head and never for a refreshed one", async (t) => {
  const queriedFor = async (world: World): Promise<number> => {
    let queried = 0;
    const oldClaude = process.env[CLAUDE_BIN_ENV_OVERRIDE], oldToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      const reviewerQueryFn = (() => (async function* () {
        queried++;
        throw new Error("reviewer worker unavailable fixture");
      })()) as unknown as Parameters<typeof runReview>[1]["reviewerQueryFn"];
      const reviewerSpawnWorker = (args: SpawnWorkerArgs) => spawnWorker({ ...args, keychain: { platform: "linux", readCredentialFile: () => "{}" } });
      await review(t, {
        world: { ...world, first: [{ when: "pr diff", stdout: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n" }] },
        runReview: (args, shim) => {
          const claude = join(shim.dir, "claude");
          writeFileSync(claude, "#!/bin/sh\nexit 0\n");
          chmodSync(claude, 0o755);
          process.env[CLAUDE_BIN_ENV_OVERRIDE] = claude;
          process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token-never-sent"; // never a real secret: the injected query sends nothing
          return runReview(host, { ...args, reviewerQueryFn, reviewerSpawnWorker, arm: () => "ledger-refused", disarm: () => "not-armed" });
        },
      });
    } finally {
      if (oldClaude === undefined) delete process.env[CLAUDE_BIN_ENV_OVERRIDE]; else process.env[CLAUDE_BIN_ENV_OVERRIDE] = oldClaude;
      if (oldToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = oldToken;
    }
    return queried;
  };
  assert.equal(await queriedFor({ behindBy: 0 }), 1, "positive control: an untouched head reaches the model reviewer");
  assert.equal(await queriedFor({}), 0, "main changed this head's own file");
});

/** What the arm step rules after a PASS in the same world over the same ledger, its arm observed instead of reaching GitHub. */
async function armStep(t: TestContext, world: World, seed: Row[]) {
  const { root, ledgerPath, rows } = holdInstance(t);
  for (const row of seed) appendFileSync(ledgerPath, `${JSON.stringify({ ts: "2026-12-15T12:00:00.000Z", ...row })}\n`);
  const oldCache = process.env.RMD_GH_CACHE_HOME, oldLog = console.log;
  process.env.RMD_GH_CACHE_HOME = root;
  console.log = () => {};
  try {
    return await withGhShim(routes(world), async (shim) => {
      const deps = { ...arm.verdictArmDeps({ ownReviewRunIds: ["review-PR4242-1"] }), armAuto: async () => {},
        closingReferences: async () => ({ state: "clean" as const, defused: [] }), readMergedRatchets: undefined, contributorAdmission: undefined };
      const result = await withLiveWritesAllowed(() => arm.attemptArmAsync(PR_URL, deps, HEAD));
      const written: Row[] = [];
      arm.logArmAttribution((step, extra) => { written.push({ step, ...extra }); }, result.outcome, PR_URL, `PR-${PR}`, "review", {}, undefined, result.directMergePreflight);
      return { outcome: result.outcome, updates: shim.calls().filter((call) => call.includes("/update-branch")), written, rows: rows() };
    });
  } finally {
    console.log = oldLog;
    if (oldCache === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = oldCache;
  }
}

/** An earlier own-file refresh of this PR, as the arm step ledgers it. */
const refreshRow = (head: string, extra: Row = {}): Row => ({ run_id: "review-PR4242-1", task_id: `PR-${PR}`, step: "automerge.direct_merge_updated",
  lane: "review", pr_number: PR, pr_url: PR_URL, prior_head_sha: head, behind_by: 2, mergeability: "MERGEABLE", remedy: "update-branch",
  own_files_cause: "overlap", main_changed_own_files: [OWN], reason: "main_changed_own_files", ...extra });
const earlier = (count: number): Row[] => Array.from({ length: count }, (_, i) => refreshRow(String(i + 3).repeat(40)));

test("W1-T17021 criterion 2: the early refresh writes the arm step's own row and counts toward its bound", async (t) => {
  const early = await review(t);
  const after = await armStep(t, {}, []);
  assert.equal(after.outcome, "direct-merge-updated", "positive control: the arm step refreshes this head");
  const armFields = (rows: Row[]) => rows.filter((row) => row.step === "automerge.direct_merge_updated")
    .map(({ ts: _ts, run_id: _run, host: _host, actor: _actor, actor_pid: _pid, ...row }) => row);
  assert.equal(armFields(early.rows).length, 1);
  // W1-T17030: the same row, plus the field that says no review ran, which keeps it out of the own-file holds.
  assert.deepEqual(armFields(early.rows), armFields(after.written).map((row) => ({ ...row, before_review: true })));
  assert.equal(ownFilesRefreshCounts(early.rows).get(PR_URL), 1);
});

test("W1-T17021 criterion 2: past the bound, or with its head already refreshed, the PR is ruled as the arm step rules it", async (t) => {
  const lastAllowed = await review(t, { seed: earlier(OWN_FILES_REFRESH_BOUND - 1) });
  assert.equal(lastAllowed.updates.length, 1, "the refresh that reaches the bound is still made");
  assert.equal(lastAllowed.reviews, 0);

  const past = earlier(OWN_FILES_REFRESH_BOUND);
  assert.equal((await armStep(t, {}, past)).outcome, "armed", "the arm step merges it past main's changes");
  assertReviewed(await review(t, { seed: past, uncorrected: true }), "past the bound");
  // The bound covers own-file overlaps only; a refresh-relevant change still refreshes, in both places.
  const baseline = { mainFiles: [OWN, "package.json"] };
  assert.equal((await armStep(t, baseline, past)).outcome, "direct-merge-updated");
  assert.equal((await review(t, { world: baseline, seed: past })).updates.length, 1);

  const spent = [refreshRow(HEAD)];
  const waiting = await armStep(t, {}, spent);
  assert.equal(waiting.outcome, "direct-merge-preflight-refused");
  assert.deepEqual(waiting.updates, []);
  const held = await review(t, { seed: spent });
  assert.deepEqual(held.updates, [], "one update per head");
  assert.equal(held.reviews, 0, "it waits for its new head, as the arm step does");
  assert.equal(held.pending, 0);
  assert.equal(steps(held, "review.stood_down")[0]?.branch_updated, false);
  assert.deepEqual(steps(held, "automerge.direct_merge_updated"), [], "and spends no second refresh of the bound");
});

test("W1-T17021 criterion 3: a head with nothing to refresh is reviewed as before", async (t) => {
  const worlds: Array<[string, World]> = [
    ["main changed other files", { mainFiles: ["docs/reviews.md"] }],
    ["the head is on main's tip", { behindBy: 0 }],
    ["main changed only the exempt docs index", { prFiles: ["docs/docs-index.json"], mainFiles: ["docs/docs-index.json"] }],
    ["its branch is Dependabot's", { branch: "dependabot/npm_and_yarn/yaml-2.9.0" }],
    ["only its owner merges it", { branch: "field-trials/daily-field-note" }],
    ["it is a draft", { draft: true }],
  ];
  for (const [label, world] of worlds) assertReviewed(await review(t, { world, uncorrected: true }), label);
});

test("W1-T17021 criterion 3: a red check, a plan-only PR, a shadow and a recorded verdict never refresh the head", async (t) => {
  assertReviewed(await review(t, { world: { checks: [checkRun("ci-gate", "failure"), checkRun("security-merge-policy", "success")] } }), "a red required check");
  const building = await review(t, { world: { checks: [checkRun("ci-gate", null), checkRun("security-merge-policy", "success")] } });
  assert.equal(building.updates.length, 1, "a check still running is not a red one");
  assertReviewed(await review(t, { deps: { planOnlyFiling: true } }), "a plan-only PR");

  const shadow = await review(t, { rest: [REVIEWER_SHADOW_FLAG] });
  assert.deepEqual(shadow.updates, []);
  assert.equal(shadow.reviews, 1, "the shadow judges the head it was given");
  assert.ok(!shadow.calls.some((call) => call.includes("/compare/")), "and reads no refresh rule");

  const posted = { run_id: "review-PR4242-1", task_id: `PR-${PR}`, step: "review.posted", lane: "review", pr_url: PR_URL, head_sha: HEAD,
    review_input_digest: reviewInputDigest(HEAD, BODY), state: "success", proof_exec: ["executed_pass"] };
  assertReviewed(await review(t, { seed: [posted] }), "a verdict recorded for this input");
  const other = await review(t, { seed: [{ ...posted, review_input_digest: reviewInputDigest(HEAD, "an earlier body") }] });
  assert.equal(other.updates.length, 1, "a verdict for another body answers nothing here");
  assertReviewed(await review(t, { before: (ledgerPath) => {
    const entry = reviewOutboxEntryPath(ledgerPath, PR_URL, reviewInputDigest(HEAD, BODY));
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "{}\n");
  } }), "a verdict waiting in the outbox");
});

test("W1-T18048: test/review/a-head-the-arm-would-refresh-is-refreshed-before-its-review.test.ts stays defused across 2026-12-29T20:41:00.000Z", async (t) => {
  const crossing = Date.parse("2026-12-29T20:41:00.000Z");
  const file = "test/review/a-head-the-arm-would-refresh-is-refreshed-before-its-review.test.ts";
  // @source-text-subject: the census judges date expressions in this fixture's actual source.
  const source = readFileSync(join(REPO_ROOT, file), "utf8");
  for (const now of [crossing - 1, crossing + 1, crossing + 400 * 86_400_000]) {
    await t.test(new Date(now).toISOString(), async (st) => {
      st.mock.timers.enable({ apis: ["Date"], now });
      const census = censusExpiringFixtures({ files: [file], readFile: () => source, now, thresholdDays: DEFAULT_SWEEP_POLICY.staleDays });
      assert.deepEqual(census.reported, [], "the fixture has no upcoming clock crossing");
      assert.deepEqual(census.alreadyExpired, [], "the fixture has no expired clock crossing");
      const age = now - Date.parse(String(pullRow({}).updated_at));
      assert.ok(age >= 0 && age < DEFAULT_SWEEP_POLICY.staleDays * 86_400_000, "the fixture's PR is recent at this clock");
      const run = await review(st);
      assert.equal(run.updates.length, 1, "so its behind head is still refreshed before a review");
      assert.equal(run.reviews, 0);
    });
  }
});

test("W1-T17021 criterion 3: a head another review or writer holds is settled by today's steps", async (t) => {
  const claim = { context: "remudero-review", state: "pending", description: "remudero-review: review in progress (owned by run review-PR4242-1797370000000)",
    created_at: minutesAgo(1), updated_at: minutesAgo(1) };
  assertReviewed(await review(t, { world: { statuses: [claim] } }), "another host's reviewer");
  const daemon = await review(t, { world: { statuses: [{ ...claim, description: "remudero-review: review in progress (owned by run DAEMON-1797370000000)" }] } });
  assert.equal(daemon.updates.length, 1, "a daemon's placeholder is no reviewer");

  let release: (() => void) | undefined;
  assertReviewed(await review(t, { before: (ledgerPath) => { release = liveReviewHold(t, ledgerPath, HEAD); } }), "this host's reviewer");
  release?.();

  // A fix round that takes the branch while the rule is being read is seen by the last check before the update.
  let reads = 0;
  const fixing = await review(t, { deps: { refreshBeforeReview: (ctx) => arm.refreshHeadBeforeReview({ ...ctx,
    recordCorrection: async () => ({ state: "due", files: [OWN] }), heldBecause: async () => { reads++; return (await ctx.heldBecause()) ?? "fix round fix-run-1 holds the branch"; } }) } });
  assert.equal(reads, 1);
  assertReviewed(fixing, "a fix round in flight");
});

test("W1-T17021 criterion 3: a read or an update that fails leaves the review to run", async (t) => {
  const fail = (when: string, stderr = "gh: Server Error (HTTP 502)"): World => ({ first: [{ when, stderr, exit: 1 }] });
  const unread: Array<[string, World]> = [
    ["no distance in the compare", { behindBy: null }],
    ["the head compare fails", fail(`/compare/main...${HEAD}`)],
    ["the check runs are unread", fail(`/commits/${HEAD}/check-runs`)],
  ];
  for (const [label, world] of unread) {
    assertReviewed(await review(t, { world }), label);
  }
  for (const stderr of ["gh: expected head sha didn't match current head ref. (HTTP 422)", "gh: merge conflict between base and head (HTTP 422)"]) {
    const run = await review(t, { world: fail("/update-branch", stderr) });
    assert.equal(run.updates.length, 1, "asked once, never retried");
    assert.equal(run.reviews, 1);
    assert.equal(run.pending, 1);
    assert.deepEqual(steps(run, "automerge.direct_merge_updated"), [], "a refused update spends none of the bound");
    assert.deepEqual(steps(run, "review.stood_down"), []);
    assert.ok(run.said.some((line) => line.includes("reviewed as it stands")), "and says why");
  }
});

test("W1-T17021 criterion 3: every refusal the arm step makes before its own-files rule keeps the review", async (t) => {
  const { ledgerPath } = holdInstance(t);
  const readings = { prFiles: [OWN], mainFiles: { files: [OWN], truncated: false } };
  const ruling = async (over: Partial<arm.ArmDeps<true>>, ctx: Partial<Parameters<typeof arm.refreshHeadBeforeReview>[0]> = {}) => {
    const written: Row[] = [];
    const updates: string[][] = [];
    const deps = { headSha: async () => HEAD, ledgerLines: () => [], readMergeFacts: async () => ({ mergeable: "MERGEABLE", behindBy: 3 }),
      readOwnFiles: async () => readings, readPlanTouch: async () => "untouched", updateBranch: async () => ({ ok: true }),
      armAuto: unexpected, mergeDirect: unexpected, disableAuto: unexpected, say: () => {}, ...over } as arm.ArmDeps<true>;
    const answer = await withLiveWritesAllowed(() => arm.refreshHeadBeforeReview({ prUrl: PR_URL, taskId: `PR-${PR}`, headSha: HEAD, ledgerPath,
      headRefName: BRANCH, log: (step, extra) => { written.push({ step, ...extra }); }, ownReviewRunIds: ["review-PR4242-2"],
      heldBecause: async () => undefined, recordCorrection: async () => ({ state: "due", files: [OWN] }), ...ctx }, () => deps, (args) => { updates.push(args); return ""; }));
    return { answer, written, updates };
  };
  const due = await ruling({});
  assert.equal(due.answer.outcome, "refreshed", "positive control: nothing refuses this head");
  assert.equal(due.updates.length, 1);

  const refusals: Array<[string, Partial<arm.ArmDeps<true>>, Parameters<typeof ruling>[1]?]> = [
    ["a shadow instance", { shadowInstance: async () => true }],
    ["a shadow repository", {}, { repoMode: "shadow" }],
    ["a task that awaits the operator", { taskHold: async () => ({ outcome: "unread", taskId: "W1-T17021", reason: "catalog unread" }) }],
    ["an operator hold", { ledgerLines: () => [{ ts: "2026-12-15T12:00:00.000Z", step: "automerge.hold_engaged", pr_number: PR, by: "operator", reason: "wait", authority: "interactive-cli" }] }],
    ["another PR's commits", { sharedCommits: async () => ({ state: "unreadable", parents: [], detail: "compare unread" }) }],
    ["an unmerged stack parent", { stackPrerequisite: async () => ({ state: "waiting", parentNumbers: [4241], detail: "parent #4241 is open" }) as never }],
    ["a merge queue", { mergeQueue: async () => true }],
    ["plan files", { readPlanTouch: async () => "touched" as const }],
    ["an unreadable file list", { readPlanTouch: async () => { throw new Error("files unread"); } }],
  ];
  for (const [label, over, ctx] of refusals) {
    const { answer, written, updates } = await ruling(over, ctx);
    assert.equal(answer.outcome, "not-due", label);
    assert.deepEqual([written, updates], [[], []], `${label}: no row and no update`);
  }
  for (const [label, over, ctx] of [
    ["the merge facts throw", { readMergeFacts: async () => { throw new Error("REST unavailable"); } }],
    ["the last check throws", {}, { heldBecause: async () => { throw new Error("REST unavailable"); } }],
  ] as Array<[string, Partial<arm.ArmDeps<true>>, Parameters<typeof ruling>[1]?]>) {
    const { answer, written, updates } = await ruling(over, ctx);
    assert.deepEqual(answer, { outcome: "unread", why: "REST unavailable" }, label);
    assert.deepEqual([written, updates], [[], []], label);
  }
});

test("W1-T17021 criterion 4: a file main changes while the review runs is still refreshed by the arm step after its PASS", async (t) => {
  let outcome: string | undefined;
  const armed: string[] = [];
  const run = await review(t, {
    world: { mainFiles: ["docs/reviews.md"] },
    uncorrected: true,
    runReview: async (args, shim, ledgerPath) => {
      // Main merges a change to this PR's own file while the reviewer reads the head.
      shim.addRoute(routes({}).find((route) => route.when === `/compare/${MERGE_BASE}...${MAIN_TIP}`)!);
      const log = (step: string, extra: Row = {}) => appendFileSync(ledgerPath, `${JSON.stringify({ ts: "2026-12-15T21:00:00.000Z", run_id: args.runId, task_id: `PR-${PR}`, step, ...extra })}\n`);
      log("review.posted", { pr_url: PR_URL, head_sha: HEAD, state: "success" });
      const ctx = { prUrl: PR_URL, taskId: `PR-${PR}`, headSha: HEAD, ledgerPath, headRefName: BRANCH, log, ownReviewRunIds: [args.runId] };
      outcome = await arm.armIfVerdictPermitsAsync({ state: "success", capped: false, planOnly: false }, ctx, { arm: (url) => arm.attemptArmAsync(url, {
        ...arm.verdictArmDeps(ctx), armAuto: async (armedUrl) => { armed.push(armedUrl); },
        closingReferences: async () => ({ state: "clean", defused: [] }), readMergedRatchets: undefined, contributorAdmission: undefined }, HEAD) });
      return { state: "success", headSha: HEAD, reviewerOutcome: "success", criteria: [] } as never;
    },
  });
  assert.equal(run.reviews, 1, "nothing was due when the review started");
  assert.equal(outcome, "direct-merge-updated");
  assert.deepEqual(armed, [], "the stale head is not armed");
  assert.deepEqual(run.updates, [PUT], "the arm step's own request, unchanged");
  assert.deepEqual(steps(run, "automerge.direct_merge_updated").map((row) => [row.prior_head_sha, row.main_changed_own_files]), [[HEAD, [OWN]]]);
});

test("W1-T17774 criterion 2: invariant:arm-still-refreshes — after a pass, the arm refreshes that head for main's shared change before it merges", async (t) => {
  for (const path of SHARED) {
    const after = await armStep(t, { mainFiles: [path, "docs/reviews.md"] }, []);
    assert.equal(after.outcome, "direct-merge-updated", path);
    assert.deepEqual(after.updates, [PUT], path);
    assert.deepEqual(after.written.filter((row) => row.step === "automerge.direct_merge_updated")
      .map((row) => [row.own_files_cause, row.main_changed_own_files]), [["baseline", [path]]], path);
  }
});
