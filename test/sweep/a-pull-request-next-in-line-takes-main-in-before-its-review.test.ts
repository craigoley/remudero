/**
 * W1-T17850 — A PULL REQUEST THAT MUST TAKE IN MAIN BEFORE IT CAN MERGE IS REFRESHED WHEN IT IS NEXT IN LINE FOR A REVIEW.
 *
 * OBSERVED 2026-12-22: #23115 changed ci.yml on main at 05:13Z, and from 05:34Z seven pull requests passed review and none
 * merged. The merge step refreshed each one, so each waited for new CI and for a second review slot to re-run its proofs.
 * The 14 days before had 486 refreshes after a pass. The light pass now asks for that refresh just before the review.
 *
 * The suites drive the real light pass and the review command's real ask against a gh executable answering for GitHub.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { refreshHeadAtEligibility, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { realArmDepsAsync, refreshHeadBeforeReview, type BeforeReviewRefresh } from "#src/lib/arm-auto-merge.js";
import { WRITE_ONLY_LEDGER_BASELINE } from "#src/lib/baseline-self-serve.js";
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
const TASK = "W1-T17850";
const BRANCH = "codex/t17850-review";
const OWN = "src/lib/sweep.ts";
const API = `repos/${OWNER}/${REPO}`;
const BODY = "## Acceptance\n- the sweep module exists | grep: export async function runSweepLightPass in src/lib/sweep.ts\n";
const NOW = Date.now();

/** What each REST endpoint answers, in GitHub's own shape. */
interface World { mainFiles?: string[]; alsoOpen?: number[]; filesUnread?: true; conflicts?: true }

const changedFile = (filename: string) => ({ sha: "c".repeat(40), filename, status: "modified", additions: 1, deletions: 1, changes: 2,
  blob_url: `https://github.com/${OWNER}/${REPO}/blob/${HEAD}/${filename}`, patch: "@@ -1 +1 @@\n-before\n+after" });
const checkRun = (name: string, conclusion: string) => ({ id: name.length, name, head_sha: HEAD, status: "completed", conclusion,
  started_at: "2026-12-21T10:00:00Z", completed_at: "2026-12-21T10:40:00Z", app: { id: 15368, slug: "github-actions" } });
const GREEN = [checkRun("ci-gate", "success"), checkRun("security-merge-policy", "success")];
const urlOf = (n: number): string => PR_URL.replace(new RegExp(`${PR}$`), String(n));
const pullRow = (n = PR): Row => ({ number: n, html_url: urlOf(n), state: "open", merged: false, draft: false, body: BODY,
  created_at: "2026-12-21T09:00:00Z", updated_at: "2026-12-21T10:41:00Z", mergeable: true, mergeable_state: "blocked", auto_merge: null,
  labels: [], head: { ref: BRANCH, sha: HEAD, repo: { full_name: `${OWNER}/${REPO}` } },
  base: { ref: "main", sha: MERGE_BASE, repo: { full_name: `${OWNER}/${REPO}` } } });

function routes(w: World): GhShimRoute[] {
  const json = (when: string, value: unknown): GhShimRoute => ({ when, stdout: JSON.stringify(value) });
  const compare = (files: string[], behindBy: number) => ({ status: "diverged", ahead_by: 1, total_commits: 1, behind_by: behindBy,
    base_commit: { sha: MAIN_TIP }, merge_base_commit: { sha: MERGE_BASE }, files: files.map(changedFile) });
  const statuses: Row[] = [];
  return [
    ...(w.filesUnread ? [{ when: `/compare/${MERGE_BASE}...${MAIN_TIP}`, stderr: "gh: Bad Gateway (HTTP 502)", exit: 1 }] : []),
    json("/update-branch", { message: "Updating pull request branch.", url: `https://api.github.com/${API}/pulls/${PR}` }),
    json(`/pulls/${PR}/files`, [changedFile(OWN)]),
    json("/rules/branches/main", [{ type: "required_status_checks", ruleset_id: 1, parameters: { strict_required_status_checks_policy: false } }]),
    json(`/commits/${HEAD}/check-runs`, { total_count: GREEN.length, check_runs: GREEN }),
    json(`/commits/${HEAD}/statuses`, statuses),
    json(`/commits/${HEAD}/status`, { state: "pending", sha: HEAD, total_count: statuses.length, statuses }),
    json(`/compare/main...${HEAD}`, compare([OWN], 3)),
    json(`/compare/${MERGE_BASE}...${MAIN_TIP}`, compare(w.mainFiles ?? [OWN, "docs/sweep.md"], 0)),
    json(`/pulls/${PR}`, { ...pullRow(), ...(w.conflicts ? { mergeable: false, mergeable_state: "dirty" } : {}) }),
    ...(w.alsoOpen ?? []).flatMap((n) => [json(`/pulls/${n}/files`, [changedFile(OWN)]), json(`/pulls/${n}`, pullRow(n))]),
    { when: "", stderr: "gh: Not Found (HTTP 404)", exit: 1 },
  ];
}

const host = { fixBranchClaimKey: (owner: string, repo: string, branch: string) =>
  `fix-${owner}-${repo}-${branch.replaceAll("/", "-")}` } as unknown as ReviewCommandHost;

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

type Ask = NonNullable<SweepDeps["refreshHeadAtEligibility"]>;

/** The ask with the merge step's check of the merged tree wired, as it is outside a test run. No ask may start that check. */
const withMergedHeadCheck: typeof refreshHeadBeforeReview = (ctx, _base, exec) => refreshHeadBeforeReview(ctx, () => ({ ...realArmDepsAsync(),
  judgeMergedHead: () => Promise.reject(new Error("a head no review has passed is never checked on the merged tree")),
  mergedHeadMoved: async () => undefined }), exec);

/** The ask the production sweep effects hand the light pass (src/cli/commands/sweep.ts), over this instance. */
function productionAsk(root: string, ledgerPath: string, rulings: Array<[number, BeforeReviewRefresh]>,
  refreshBeforeReview?: typeof refreshHeadBeforeReview): Ask {
  return async (pr, ledger, released, nextInLine) => {
    const ruling = await refreshHeadAtEligibility(host, { prUrl: pr.prUrl, prNumber: pr.prNumber, headSha: pr.headSha,
      headRefName: pr.headRefName!, isDraft: pr.isDraft, taskId: pr.taskId! }, { owner: OWNER, repo: REPO, ledgerPath, runId: "SWEEP-T17850",
      configRoot: root, findTask: async () => ({ outcome: "absent" }), reviewLedger: ledger, released, nextInLine, refreshBeforeReview });
    rulings.push([pr.prNumber, ruling]);
    return ruling;
  };
}

/** A light pass over `prs`; `reviewed` collects every head it admitted a review for. */
async function lightPass(ledgerPath: string, prs: OpenPrView[], ask: Ask, reviewed: string[] = [],
  during: () => Promise<void> = async () => {}) {
  const deps: SweepDeps = {
    log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async (pr) => { reviewed.push(`${pr.prNumber}@${pr.headSha}`); await during(); },
    ledgerPath, runId: "SWEEP-T17850", now: () => NOW, refreshHeadAtEligibility: ask,
  };
  // Several asks run at once, detached from the pass, and each writes only through the stubbed gh.
  await withLiveWritesAllowed(async () => {
    await runSweepLightPass(prs, deps, DEFAULT_SWEEP_POLICY);
    await settle();
  });
}

const LANES = DEFAULT_SWEEP_POLICY.reviewLanes;
/** `count` green heads on their own branches, oldest first. */
const line = (count: number): OpenPrView[] => Array.from({ length: count }, (_, i) => view({ prNumber: PR + i, prUrl: urlOf(PR + i),
  createdAt: new Date(NOW - (count - i) * 3_600_000).toISOString() }));
const numbers = (prs: readonly OpenPrView[]) => prs.map((pr) => pr.prNumber);
const updated = (rows: Row[]) => rows.filter((row) => row.step === "automerge.direct_merge_updated");
const updateCalls = (shim: GhShim) => shim.calls().filter((call) => call.includes("/update-branch"));

test("W1-T17850 criterion 1: a pull request next in line takes main in before its review when main changed its own files", async (t) => {
  const { root, ledgerPath, rows } = instance(t);
  await withGhShim(routes({}), async (shim) => {
    const reviewed: string[] = [];
    await lightPass(ledgerPath, [view()], productionAsk(root, ledgerPath, []), reviewed);
    assert.equal(updateCalls(shim).length, 1, "THE CLAIM: the branch was updated once, before any review");
    const [row] = updated(rows());
    assert.deepEqual([row?.prior_head_sha, row?.own_files_cause, row?.before_review, row?.next_in_line], [HEAD, "overlap", true, true]);
    assert.deepEqual(reviewed, [], "the head being replaced is not reviewed");
    const next = view({ headSha: "3c".repeat(20), reviewInputDigest: "v2:next", checksState: "pending" });
    await lightPass(ledgerPath, [next], async () => ({ outcome: "not-due", why: "the head is not behind its base" }), reviewed);
    assert.deepEqual(reviewed, [`${PR}@${next.headSha}`], "its new head is reviewed while its CI runs");
  });
});

test("W1-T17850 criterion 2: a pull request next in line takes main in before its review when main changed a shared CI file", async (t) => {
  const { root, ledgerPath, rows } = instance(t);
  await withGhShim(routes({ mainFiles: [".github/workflows/ci.yml", "docs/sweep.md"] }), async (shim) => {
    await lightPass(ledgerPath, [view()], productionAsk(root, ledgerPath, []));
    assert.equal(updateCalls(shim).length, 1, "THE CLAIM: the refresh its pass would lead to is made before the review");
    assert.equal(updated(rows())[0]?.own_files_cause, "baseline");
  });
});

test("W1-T17850 criterion 3: only the first heads in line are refreshed, and the refresh never walks down the line", async (t) => {
  const { root, ledgerPath, rows } = instance(t);
  const prs = line(LANES + 3);
  await withGhShim(routes({ alsoOpen: numbers(prs).slice(1) }), async (shim) => {
    const rulings: Array<[number, BeforeReviewRefresh]> = [];
    // The list arrives newest first, so the order that counts is the queue's own.
    await lightPass(ledgerPath, [...prs].reverse(), productionAsk(root, ledgerPath, rulings));
    assert.equal(rulings.length, prs.length, "positive control: every head was asked about");
    const front = numbers(prs).slice(0, LANES);
    assert.deepEqual(rulings.filter(([, r]) => r.outcome === "refreshed").map(([n]) => n).sort(), front, "THE CLAIM: the oldest heads, one per review lane");
    assert.equal(updateCalls(shim).length, LANES);
    // Each refreshed head keeps its place until its verdict, so later passes flag no other head.
    const moved = prs.map((pr) => front.includes(pr.prNumber) ? { ...pr, headSha: "5e".repeat(20), reviewInputDigest: `v2:${pr.prNumber}` } : pr);
    const frontAs = (over: Partial<OpenPrView>) => moved.map((pr) => front.includes(pr.prNumber) ? { ...pr, ...over } : pr);
    const flaggedBy = async (views: OpenPrView[], during?: () => Promise<void>): Promise<number[]> => {
      const flagged: number[] = [];
      await lightPass(ledgerPath, views, async (pr, _ledger, _released, next) => {
        if (next === true) flagged.push(pr.prNumber);
        return { outcome: "not-due", why: "stub" };
      }, [], during);
      return flagged;
    };
    assert.deepEqual(await flaggedBy(frontAs({ checksState: "red" })), [], "THE CLAIM: a red check frees no place");
    assert.deepEqual(await flaggedBy(frontAs({ reviewState: "pending" })), [], "THE CLAIM: a review running elsewhere frees no place");
    let endReviews = (): void => {};
    const reviewing = new Promise<void>((resolve) => { endReviews = resolve; });
    const underReview: string[] = [];
    const held = lightPass(ledgerPath, moved.slice(0, LANES), async () => ({ outcome: "not-due", why: "stub" }), underReview, () => reviewing);
    await settle();
    assert.ok(underReview.length > 0, "positive control: this process is reviewing refreshed heads");
    assert.deepEqual(await flaggedBy(moved, () => reviewing), [], "THE CLAIM: a refreshed head under review keeps its place");
    endReviews();
    await held;
    // One has its verdict, so one more head comes next, though it was asked about while it was far back.
    const judged = moved.map((pr, i) => i === 0 ? { ...pr, reviewState: "success" as const } : pr);
    assert.deepEqual(await flaggedBy(judged), [prs[LANES]!.prNumber], "THE CLAIM: the next head is asked about again once it is next in line");
    assert.equal(updated(rows()).length, LANES);
  });
});

test("W1-T17850 criterion 4: a pull request is refreshed for being next in line once, and is then reviewed as it stands", async (t) => {
  const { root, ledgerPath } = instance(t);
  appendFileSync(ledgerPath, `${JSON.stringify({ ts: new Date(NOW - 60_000).toISOString(), step: "automerge.direct_merge_updated", pr_url: PR_URL,
    pr_number: PR, prior_head_sha: "6f".repeat(20), own_files_cause: "overlap", before_review: true, next_in_line: true })}\n`);
  await withGhShim(routes({}), async (shim) => {
    // Asked as next in line, so the rule itself refuses a second refresh whoever ranks the head.
    const ruling = await productionAsk(root, ledgerPath, [])(view(), [], undefined, true);
    assert.equal(ruling.outcome, "not-due", JSON.stringify(ruling));
    assert.deepEqual(updateCalls(shim), [], "THE CLAIM: main changed its files again, and the head keeps its CI");
  });
});

test("W1-T17850: a head next in line is reviewed as it stands when main's files are unread or touch nothing that matters", async (t) => {
  for (const [world, outcome] of [[{ filesUnread: true }, "unread"], [{ mainFiles: ["docs/sweep.md"] }, "not-due"]] as Array<[World, string]>) {
    const { root, ledgerPath } = instance(t);
    await withGhShim(routes(world), async (shim) => {
      const rulings: Array<[number, BeforeReviewRefresh]> = [];
      await lightPass(ledgerPath, [view()], productionAsk(root, ledgerPath, rulings));
      assert.deepEqual(rulings.map(([, r]) => r.outcome), [outcome], JSON.stringify(rulings));
      assert.deepEqual(updateCalls(shim), []);
    });
  }
});

test("W1-T18019 criterion 1: a head whose files main changed is reviewed as it stands when the merge step can check the change", async (t) => {
  for (const mainFiles of [[OWN, "docs/sweep.md"], [OWN, WRITE_ONLY_LEDGER_BASELINE]]) {
    const { root, ledgerPath, rows } = instance(t);
    await withGhShim(routes({ mainFiles }), async (shim) => {
      const rulings: Array<[number, BeforeReviewRefresh]> = [];
      const ask = productionAsk(root, ledgerPath, rulings, withMergedHeadCheck);
      const reviewed: string[] = [];
      await lightPass(ledgerPath, [view()], ask, reviewed);
      await lightPass(ledgerPath, [view()], ask, reviewed);
      assert.deepEqual(rulings.map(([, ruling]) => ruling), [{ outcome: "not-due",
        why: `the merge step checks main's change to ${OWN} on the merged tree after a pass` }]);
      assert.equal(updateCalls(shim).length, 0, `THE CLAIM: main's change to ${mainFiles.join(", ")} sends the head through no second CI run`);
      assert.deepEqual([updated(rows()).length, reviewed], [0, [`${PR}@${HEAD}`]], "the same head goes to its review");
    });
  }
});

test("W1-T18019 criterion 2: invariant:a-change-the-merge-step-cannot-check-still-refreshes — a conflict, a compiler file and an instance with no such check", async (t) => {
  const cases: Array<[string, World, typeof refreshHeadBeforeReview | undefined]> = [
    ["a head that conflicts with main", { conflicts: true }, withMergedHeadCheck],
    ["a compiler file beside the overlap", { mainFiles: [OWN, "tsconfig.json"] }, withMergedHeadCheck],
    ["no check of the merged tree", {}, undefined],
  ];
  for (const [name, world, refresh] of cases) {
    const { root, ledgerPath, rows } = instance(t);
    await withGhShim(routes(world), async (shim) => {
      await lightPass(ledgerPath, [view()], productionAsk(root, ledgerPath, [], refresh));
      assert.equal(updateCalls(shim).length, 1, name);
      assert.equal(updated(rows())[0]?.next_in_line, true, name);
    });
  }
});

test("W1-T18019 criterion 3: a pull request that took main in for its task's record takes it in no second time before its review", async (t) => {
  for (const [earlier, updates] of [[{ before_review: true, reason: "task_record_corrected" }, 0], [{ own_files_cause: "overlap" }, 1]] as const) {
    const { root, ledgerPath } = instance(t);
    appendFileSync(ledgerPath, `${JSON.stringify({ ts: new Date(NOW - 600_000).toISOString(), step: "automerge.direct_merge_updated",
      pr_url: PR_URL, prior_head_sha: "4d".repeat(20), ...earlier })}\n`);
    await withGhShim(routes({ mainFiles: ["tsconfig.json"] }), async (shim) => {
      await lightPass(ledgerPath, [view()], productionAsk(root, ledgerPath, [], withMergedHeadCheck));
      assert.equal(updateCalls(shim).length, updates, JSON.stringify(earlier));
    });
  }
});

test("W1-T18476 criterion 4: a head is reviewed as it stands when main changed only its CI workflow and the merge step can check the merge", async (t) => {
  const CI = ".github/workflows/ci.yml";
  const { root, ledgerPath, rows } = instance(t);
  await withGhShim(routes({ mainFiles: [CI, "docs/sweep.md"] }), async (shim) => {
    const rulings: Array<[number, BeforeReviewRefresh]> = [];
    const reviewed: string[] = [];
    const ask = productionAsk(root, ledgerPath, rulings, withMergedHeadCheck);
    // The first pass asks and the second reads the ruling, unless the ask ends within the first.
    await lightPass(ledgerPath, [view()], ask, reviewed);
    await lightPass(ledgerPath, [view()], ask, reviewed);
    assert.deepEqual(rulings.map(([, ruling]) => ruling), [{ outcome: "not-due", why: `the merge step checks main's change to ${CI} on the merged tree after a pass` }]);
    assert.deepEqual([updateCalls(shim).length, updated(rows()).length, reviewed], [0, 0, [`${PR}@${HEAD}`]]);
  });
});
