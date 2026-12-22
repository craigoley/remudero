/**
 * W1-T17608 — A REVIEW-ELIGIBLE HEAD THAT MAIN MUST REFRESH IS UPDATED WHEN IT TURNS ELIGIBLE, NOT WHEN A REVIEWER SLOT OPENS.
 *
 * OBSERVED 2026-12-14..21 (core ledger): 85 reviews stood down `refreshed-before-review` in 7 days. The refresh rule
 * (W1-T17021/W1-T17037) was asked only inside `rmd review`, after a slot was granted, so each refresh cost one wait for a
 * slot and a second one behind the new CI (about 1,267 minutes a week). The light pass now puts the same ask, on the same
 * context, when it first records the head review-eligible; `rmd review` still asks at its start as the backstop.
 *
 * The suites drive the real light pass and the review command's real ask against a gh executable answering for GitHub.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { refreshHeadAtEligibility, reviewCommand, operatorReviewArgs, type BeforeReviewRefreshContext, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import * as arm from "#src/lib/arm-auto-merge.js";
import type { Config } from "#src/lib/config.js";
import { acquireInflightLock } from "#src/lib/inflight-lock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import * as sweep from "#src/lib/sweep.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { withGhShim, type GhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { HOLD_OWNER as OWNER, HOLD_PR as PR, HOLD_PR_URL as PR_URL, HOLD_REPO as REPO, holdInstance } from "#test/helpers/review-head-hold-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;

// `rmd review` reads its task metadata from this checkout, so the head both asks judge is this checkout's own.
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const MERGE_BASE = "1a".repeat(20);
const MAIN_TIP = "2b".repeat(20);
const TASK = "W1-T17608";
const BRANCH = "codex/t17608-review";
const OWN = "src/lib/sweep.ts";
const API = `repos/${OWNER}/${REPO}`;
const PUT = `api --method PUT ${API}/pulls/${PR}/update-branch`;
const BODY = "## Acceptance\n- the sweep module exists | grep: export async function runSweepLightPass in src/lib/sweep.ts\n";
const NOW = Date.now();

/** What each REST endpoint answers, in GitHub's own shape. */
interface World { behindBy?: number; mainFiles?: string[]; checks?: Row[]; statuses?: Row[]; alsoOpen?: number[] }

const changedFile = (filename: string) => ({ sha: "c".repeat(40), filename, status: "modified", additions: 1, deletions: 1, changes: 2,
  blob_url: `https://github.com/${OWNER}/${REPO}/blob/${HEAD}/${filename}`, patch: "@@ -1 +1 @@\n-before\n+after" });
const checkRun = (name: string, conclusion: string) => ({ id: name.length, name, head_sha: HEAD, status: "completed", conclusion,
  started_at: "2026-12-21T10:00:00Z", completed_at: "2026-12-21T10:40:00Z", app: { id: 15368, slug: "github-actions" } });
const GREEN = [checkRun("ci-gate", "success"), checkRun("security-merge-policy", "success")];
const RED = [checkRun("ci-gate", "failure"), checkRun("security-merge-policy", "success")];
const urlOf = (n: number): string => PR_URL.replace(new RegExp(`${PR}$`), String(n));
const pullRow = (n = PR): Row => ({ number: n, html_url: urlOf(n), state: "open", merged: false, draft: false, body: BODY,
  created_at: "2026-12-21T09:00:00Z", updated_at: "2026-12-21T10:41:00Z", mergeable: true, mergeable_state: "blocked", auto_merge: null,
  labels: [], head: { ref: BRANCH, sha: HEAD, repo: { full_name: `${OWNER}/${REPO}` } },
  base: { ref: "main", sha: MERGE_BASE, repo: { full_name: `${OWNER}/${REPO}` } } });

function routes(w: World): GhShimRoute[] {
  const json = (when: string, value: unknown): GhShimRoute => ({ when, stdout: JSON.stringify(value) });
  const compare = (files: string[], behindBy: number) => ({ status: "diverged", ahead_by: 1, total_commits: 1, behind_by: behindBy,
    base_commit: { sha: MAIN_TIP }, merge_base_commit: { sha: MERGE_BASE }, files: files.map(changedFile) });
  const statuses = w.statuses ?? [];
  return [
    json("/update-branch", { message: "Updating pull request branch.", url: `https://api.github.com/${API}/pulls/${PR}` }),
    json(`/pulls/${PR}/files`, [changedFile(OWN)]),
    json("/rules/branches/main", [{ type: "required_status_checks", ruleset_id: 1, parameters: { strict_required_status_checks_policy: false } }]),
    json(`/commits/${HEAD}/check-runs`, { total_count: (w.checks ?? GREEN).length, check_runs: w.checks ?? GREEN }),
    json(`/commits/${HEAD}/statuses`, statuses),
    json(`/commits/${HEAD}/status`, { state: "pending", sha: HEAD, total_count: statuses.length, statuses }),
    json(`/compare/main...${HEAD}`, compare([OWN], w.behindBy ?? 3)),
    json(`/compare/${MERGE_BASE}...${MAIN_TIP}`, compare(w.mainFiles ?? [OWN, "docs/sweep.md"], 0)),
    json(`/pulls/${PR}`, pullRow()),
    ...(w.alsoOpen ?? []).flatMap((n) => [json(`/pulls/${n}/files`, [changedFile(OWN)]), json(`/pulls/${n}`, pullRow(n))]),
    { when: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 },
  ];
}

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const host = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value: unknown) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: (event: unknown) => event, ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected, readHeadShaRest: () => HEAD, readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: () => {} } }), reviewPostedDescription: (verdict: { summary: string }) => verdict.summary,
  reviewWorkerLockId: (runId: string) => runId, reviewerClockBoundMs: () => 60_000, reviewSubjectGit: unexpected,
  fixBranchClaimKey: (owner: string, repo: string, branch: string) => `fix-${owner}-${repo}-${branch.replaceAll("/", "-")}`,
} as unknown as ReviewCommandHost;

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD, headRefName: BRANCH, reviewInputDigest: `v2:${HEAD}`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, isPlanFiling: false,
    priorReviewAttemptsForInput: 0, mergeState: "clean", lastActivityAt: new Date(NOW - 60_000).toISOString(),
    createdAt: new Date(NOW - 3_600_000).toISOString(), ...over };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

/** One instance under a private HOME, with the GH read cache kept inside it. */
function instance(t: TestContext) {
  const made = holdInstance(t);
  const oldCache = process.env.RMD_GH_CACHE_HOME;
  process.env.RMD_GH_CACHE_HOME = made.root;
  t.after(() => { if (oldCache === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = oldCache; });
  sweep.resetEligibilityRefreshes();
  return made;
}

/** W1-T17798: main also holds a correction of the head's task record, the one cause left that refreshes a head before its review. */
const CORRECTED: Partial<Parameters<typeof refreshHeadAtEligibility>[2]> = { refreshBeforeReview: (ctx) =>
  arm.refreshHeadBeforeReview({ ...ctx, recordCorrection: async () => ({ state: "due", files: [OWN] }) }) };

/** The ask the production sweep effects hand the light pass (src/cli/commands/sweep.ts), over this instance. */
function productionAsk(root: string, ledgerPath: string, asked: string[], over: Partial<Parameters<typeof refreshHeadAtEligibility>[2]> = {}) {
  return (pr: OpenPrView, ledger: ReadonlyArray<Record<string, unknown>>) => {
    asked.push(`${pr.prNumber}@${pr.headSha}`);
    // The ask runs detached from the pass, so its own containment is scoped here, around the stubbed gh it writes through.
    return withLiveWritesAllowed(() => refreshHeadAtEligibility(host, { prUrl: pr.prUrl, prNumber: pr.prNumber, headSha: pr.headSha, headRefName: pr.headRefName!,
      isDraft: pr.isDraft, taskId: pr.taskId! }, { owner: OWNER, repo: REPO, ledgerPath, runId: "SWEEP-T17608", configRoot: root,
      subjectRepoDir: REPO_ROOT, findTask: async () => ({ outcome: "absent" }), ...over,
      reviewLedger: over.reviewLedger ?? ledger }));
  };
}

/** A light pass over `prs`; `reviewed` collects every head it admitted a review for. */
async function lightPass(t: TestContext, ledgerPath: string, prs: OpenPrView[], ask: SweepDeps["refreshHeadAtEligibility"], reviewed: string[]) {
  const deps: SweepDeps = {
    log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async (pr) => { reviewed.push(`${pr.prNumber}@${pr.headSha}`); },
    ledgerPath, runId: "SWEEP-T17608", now: () => NOW, refreshHeadAtEligibility: ask,
  };
  void t;
  // Only the ask writes (through the stubbed gh), and it scopes its own containment: the pass settles before it does.
  await runSweepLightPass(prs, deps, DEFAULT_SWEEP_POLICY);
}

const updated = (rows: Row[]) => rows.filter((row) => row.step === "automerge.direct_merge_updated");

test("W1-T17608 criterion 1: the sweep updates a review-eligible head main changed the files of, and admits no review for it", async (t) => {
  const { root, ledgerPath, rows } = instance(t);
  await withGhShim(routes({}), async (shim: GhShim) => {
    const asked: string[] = [], reviewed: string[] = [];
    const ask = productionAsk(root, ledgerPath, asked, CORRECTED);
    await lightPass(t, ledgerPath, [view()], ask, reviewed);
    assert.deepEqual(reviewed, [], "THE CLAIM: no review is admitted for the head while its refresh runs");
    await settle();
    const calls = shim.calls();
    assert.deepEqual(calls.filter((call) => call.includes("/update-branch")), [`${PUT} -f expected_head_sha=${HEAD}`],
      "THE CLAIM: the sweep updated the branch once, bound to the head it saw");
    const [row, ...more] = updated(rows());
    assert.deepEqual(more, []);
    assert.equal(row?.before_review, true, `the same row as rmd review's refresh, with before_review: ${JSON.stringify(row)}`);
    assert.equal(row?.prior_head_sha, HEAD);
    assert.equal(row?.reason, "main_changed_own_files");
    assert.ok(!rows().some((r) => r.step === "review.stood_down"), "no review was started, so none stood down");
    // The next pass, before the list shows the new head, reads the ruling and still admits no review for this head.
    await lightPass(t, ledgerPath, [view()], ask, reviewed);
    await settle();
    assert.deepEqual(reviewed, [], "the refreshed head is never reviewed");
    assert.deepEqual(asked, [`${PR}@${HEAD}`], "the ask is put once per head");
    // Its new head is reviewed as any other: here main changed nothing it owns, so the ask rules not-due and it is admitted.
    const next = view({ headSha: "3c".repeat(20), reviewInputDigest: "v2:next" });
    await lightPass(t, ledgerPath, [next], async () => ({ outcome: "not-due", why: "the head is not behind its base" }), reviewed);
    await settle();
    assert.deepEqual(reviewed, [`${PR}@${next.headSha}`], "the new head is admitted");
  });
});

test("W1-T17608 criterion 1: a full pass that first sees the head eligible updates it the same way and admits no review", async (t) => {
  const { root, ledgerPath, rows } = instance(t);
  await withGhShim(routes({}), async (shim: GhShim) => {
    const asked: string[] = [], reviewed: string[] = [];
    const deps: SweepDeps = {
      log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
      postReview: async (pr) => { reviewed.push(`${pr.prNumber}@${pr.headSha}`); },
      ledgerPath, runId: "SWEEP-T17608-FULL", now: () => NOW, refreshHeadAtEligibility: productionAsk(root, ledgerPath, asked, CORRECTED),
    };
    // A one-shot `rmd sweep` full pass, not the daemon's light pass, is the first to see the head eligible.
    await sweep.runSweep([view()], deps, DEFAULT_SWEEP_POLICY);
    await settle();
    assert.deepEqual(asked, [`${PR}@${HEAD}`], "THE CLAIM: the full pass put the ask");
    assert.deepEqual(reviewed, [], "THE CLAIM: the full pass admitted no review for the head while its refresh ran");
    assert.equal(shim.calls().filter((call) => call.includes("/update-branch")).length, 1, "the full pass's ask updated the branch once");
    assert.equal(updated(rows())[0]?.before_review, true);
    await sweep.runSweep([view()], deps, DEFAULT_SWEEP_POLICY);
    await settle();
    assert.deepEqual(reviewed, [], "a later full pass reads the ruling and still admits no review for the refreshed head");
  });
});

test("W1-T17608 criterion 1: a head main holds a correction of its task record for is held the same way", async (t) => {
  const { root, ledgerPath } = instance(t);
  const reviewed: string[] = [];
  const ruling: arm.BeforeReviewRefresh = { outcome: "refreshed", updated: true, cause: "task_record_corrected", files: [], correctedFiles: [OWN] };
  const ask = productionAsk(root, ledgerPath, [], { refreshBeforeReview: async () => ruling });
  await lightPass(t, ledgerPath, [view()], ask, reviewed);
  await settle();
  await lightPass(t, ledgerPath, [view()], ask, reviewed);
  await settle();
  assert.deepEqual(reviewed, [], "THE CLAIM: a corrected-record refresh admits no review for the old head");
});

test("W1-T17798 criterion 6: heads already green when the daemon boots are all reviewed as they stand, with no burst of updates", async (t) => {
  // OBSERVED 2026-12-22: a daemon booted at 03:08Z, and from 03:16Z to 03:19Z main was merged into 17 green heads.
  const boot = [PR, PR + 1, PR + 2, PR + 3];
  const { root, ledgerPath, rows } = instance(t);
  await withGhShim(routes({ mainFiles: [OWN, "package.json"], alsoOpen: boot.slice(1) }), async (shim) => {
    const asked: string[] = [], rulings: arm.BeforeReviewRefresh[] = [], reviewed: string[] = [];
    const put = productionAsk(root, ledgerPath, asked);
    const ask: SweepDeps["refreshHeadAtEligibility"] = async (pr, ledger) => { const ruling = await put(pr, ledger); rulings.push(ruling); return ruling; };
    const heads = boot.map((n) => view({ prNumber: n, prUrl: urlOf(n) }));
    await lightPass(t, ledgerPath, heads, ask, reviewed);
    await settle();
    assert.deepEqual([...asked].sort(), boot.map((n) => `${n}@${HEAD}`), "the first pass after a boot asks about every green head");
    assert.deepEqual(rulings.map((r) => r.outcome), boot.map(() => "not-due"), JSON.stringify(rulings));
    assert.deepEqual(shim.calls().filter((call) => call.includes("/update-branch")), [], "THE CLAIM: main changed their files, and none is updated");
    assert.deepEqual(updated(rows()), []);
    await lightPass(t, ledgerPath, heads, ask, reviewed);
    await settle();
    assert.ok(reviewed.length > 0, "their reviews start on the heads as they stand");
  });
});

test("W1-T17608 criterion 2: the sweep-time ask and rmd review's ask put the same context to the same rule, and rmd review still asks", async (t) => {
  const worlds: Array<[string, World]> = [
    ["main changed the head's own file", {}],
    ["the head is not behind", { behindBy: 0 }],
    ["main changed nothing the head owns", { mainFiles: ["docs/sweep.md"] }],
    ["a check is red", { checks: RED }],
  ];
  for (const [label, world] of worlds) {
    const atSweep = await (async () => {
      const { root, ledgerPath, rows } = instance(t);
      let ctx: BeforeReviewRefreshContext | undefined;
      const ruling = await withGhShim(routes(world), () => withLiveWritesAllowed(() => productionAsk(root, ledgerPath, [], {
        refreshBeforeReview: (given) => { ctx = given; return arm.refreshHeadBeforeReview(given); } })(view(), rows())));
      return { ruling, ctx: ctx!, rows: updated(rows()) };
    })();
    const atReview = await (async () => {
      const { root, ledgerPath, rows } = instance(t);
      let ctx: BeforeReviewRefreshContext | undefined;
      let asked = 0;
      let ruling: arm.BeforeReviewRefresh | undefined;
      const deps: ReviewCommandDeps = {
        fetchView: (args) => args.join(" ").endsWith(`/pulls/${PR}`) ? pullRow() : {},
        fetchHead: () => {},
        loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
        postReviewPending: async () => ({ posted: true }),
        materialize: () => ({ worktreePath: REPO_ROOT }),
        withMaterialized: async (_path, _repo, run) => run(),
        buildBaseProof: () => ({ baseCheckoutDir: undefined, baseUnreadablePaths: new Set<string>(), baseIsCheckout: false, addedTestFiles: new Set<string>() }),
        reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
        refreshBeforeReview: async (given) => { asked++; ctx = given; ruling = await arm.refreshHeadBeforeReview(given); return ruling; },
        runReview: async () => ({ state: "success", headSha: HEAD, reviewerOutcome: "success", criteria: [] }) as never,
      };
      const oldLog = console.log, oldError = console.error;
      console.log = () => {}; console.error = () => {};
      try {
        await withGhShim(routes(world), () => withLiveWritesAllowed(() =>
          reviewCommand(host, String(PR), operatorReviewArgs(["--repo", `${OWNER}/${REPO}`]), deps)));
      } finally { console.log = oldLog; console.error = oldError; }
      return { asked, ruling: ruling!, ctx: ctx!, rows: updated(rows()) };
    })();
    assert.equal(atReview.asked, 1, `${label}: THE BACKSTOP: rmd review still asks at its own start`);
    assert.deepEqual(atSweep.ruling, atReview.ruling, `${label}: THE CLAIM: the same ruling`);
    assert.deepEqual(atSweep.rows.map((r) => [r.reason, r.prior_head_sha, r.before_review]), atReview.rows.map((r) => [r.reason, r.prior_head_sha, r.before_review]),
      `${label}: the same refresh rows`);
    // The same context: every fact the rule reads, and the same last word before an update.
    const facts = (c: BeforeReviewRefreshContext) => ({ prUrl: c.prUrl, headSha: c.headSha, headRefName: c.headRefName,
      isDraft: c.isDraft, repoMode: c.repoMode, recordCorrection: typeof c.recordCorrection, heldBecause: typeof c.heldBecause });
    assert.deepEqual(facts(atSweep.ctx), facts(atReview.ctx), `${label}: the same context`);
  }
});

test("W1-T17608 criterion 3: no update for a head a fix round is writing, one with a pending review status or a red check, or one already updated", async (t) => {
  const run = async (label: string, prs: OpenPrView[], world: World, seed: (ledgerPath: string, root: string) => void = () => {}) => {
    const { root, ledgerPath, rows } = instance(t);
    seed(ledgerPath, root);
    const asked: string[] = [];
    return withGhShim(routes(world), async (shim) => {
      await lightPass(t, ledgerPath, prs, productionAsk(root, ledgerPath, asked, CORRECTED), []);
      await settle();
      assert.deepEqual(shim.calls().filter((call) => call.includes("/update-branch")), [], `${label}: THE CLAIM: no update`);
      return { asked, rows: updated(rows()) };
    });
  };
  // Positive control: the same world updates the head when nothing writes it.
  const control = await (async () => {
    const { root, ledgerPath } = instance(t);
    return withGhShim(routes({}), async (shim) => {
      await lightPass(t, ledgerPath, [view()], productionAsk(root, ledgerPath, [], CORRECTED), []);
      await settle();
      return shim.calls().filter((call) => call.includes("/update-branch")).length;
    });
  })();
  assert.equal(control, 1, "positive control: an unwritten head is updated");

  const fixing = await run("a fix round holds the head's branch", [view()], {}, (_ledgerPath, root) => {
    mkdirSync(`${root}/state/inflight`, { recursive: true });
    const lock = acquireInflightLock(`${root}/state/inflight`, `fix-${OWNER}-${REPO}-${BRANCH.replaceAll("/", "-")}`, { run_id: "fix-T17608", reclaim: false });
    t.after(() => lock.release());
  });
  assert.deepEqual(fixing.asked, [`${PR}@${HEAD}`], "the ask is put, and its own last word holds the head");
  assert.deepEqual(fixing.rows, []);
  const pending = await run("the head has a pending review status", [view({ reviewState: "pending" })], {});
  assert.deepEqual(pending.asked, [], "a head under review is not asked about");
  const redView = await run("the head's checks are red", [view({ checksState: "red" })], {});
  assert.deepEqual(redView.asked, [], "a red head is not asked about");
  const redNow = await run("a check turned red since the list was read", [view()], { checks: RED });
  assert.deepEqual(redNow.asked, [`${PR}@${HEAD}`], "the fresh rollup read holds it");
  const once = await run("the head was already updated once", [view()], {}, (ledgerPath) => {
    appendFileSync(ledgerPath, `${JSON.stringify({ ts: new Date(NOW - 60_000).toISOString(), step: "automerge.direct_merge_updated",
      pr_url: PR_URL, prior_head_sha: HEAD, reason: "main_changed_own_files", own_files_cause: "overlap", own_files: [OWN] })}\n`);
  });
  assert.deepEqual(once.rows.length, 1, "only the earlier update's row; none added");
});

test("W1-T17608 criterion 4: the pass starts the ask and does not wait on it; a later pass reads it, and other heads are admitted meanwhile", async (t) => {
  const { ledgerPath } = instance(t);
  const slow = view();
  const other = view({ prNumber: PR + 1, prUrl: PR_URL.replace(String(PR), String(PR + 1)), headSha: "4d".repeat(20), reviewInputDigest: "v2:other" });
  let finish!: (ruling: arm.BeforeReviewRefresh) => void;
  const asked: string[] = [];
  const ask = (pr: OpenPrView): Promise<arm.BeforeReviewRefresh> => {
    asked.push(`${pr.prNumber}@${pr.headSha}`);
    return pr.prNumber === PR ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ outcome: "not-due", why: "not behind" });
  };
  const reviewed: string[] = [];
  await lightPass(t, ledgerPath, [slow, other], ask, reviewed);
  await settle();
  assert.deepEqual(reviewed, [`${other.prNumber}@${other.headSha}`], "THE CLAIM: the pass settled with the ask still running, and admitted the other head");
  await lightPass(t, ledgerPath, [slow], ask, reviewed);
  await settle();
  assert.deepEqual(asked, [`${PR}@${HEAD}`, `${other.prNumber}@${other.headSha}`], "a pass that comes back starts no second ask");
  assert.equal(reviewed.length, 1, "the running ask still holds its head");
  finish({ outcome: "not-due", why: "main changed none of its own files" });
  await settle();
  await lightPass(t, ledgerPath, [slow], ask, reviewed);
  await settle();
  assert.deepEqual(reviewed, [`${other.prNumber}@${other.headSha}`, `${PR}@${HEAD}`], "THE CLAIM: a later pass reads the ruling and admits the head");
});

test("W1-T17608: an ask that throws reads unread, names why, and records the throw rather than erasing it", async (t) => {
  const { root, ledgerPath } = instance(t);
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => { logged.push(line); });
  const ruling = await productionAsk(root, ledgerPath, [], { refreshBeforeReview: async () => { throw new Error("ask exploded"); } })(view(), []);
  assert.deepEqual(ruling, { outcome: "unread", why: "ask exploded" });
  assert.equal(logged.filter((line) => line.includes("ask threw") && line.includes("ask exploded")).length, 1, "the throw is recorded");
});
