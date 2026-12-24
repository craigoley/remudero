// W1-T18708: a fix round often pushes before the second review of a failed head starts, and that review then judged nothing. It now
// judges the head it was given, and its result stays a comparison: no status, no comment, no merge.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fetchReviewCommit, reviewCommand, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { liveShadowPairPorts, shadowPairRow, shadowReviewArgs, shadowReviewOutcome, type PostedLiveReview } from "#src/lib/review-shadow-pairs.js";
import { CALIBRATION_HEAD_FLAG } from "#src/lib/reviewer-calibration.js";
import { REVIEWER_SHADOW_FLAG } from "#src/lib/reviewer-health.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const PR_URL = "https://github.com/acme/remudero/pull/41";
const HEAD = "a".repeat(40);
const LATER_HEAD = "b".repeat(40);
const BASE = "c".repeat(40);
const CLAIM = "it works";
const MODEL = { provider: "claude", model: "claude-sonnet-5-6" } as const;
const LIVE: PostedLiveReview = { prUrl: PR_URL, headSha: HEAD, provider: "claude", model: "claude-sonnet-5-5", verdict: "FAIL",
  criteria: [{ claim: CLAIM, met: false }], ts: "2026-12-01T05:00:00.000Z" };

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const HOST = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value: unknown) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: (event: unknown) => event, ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected, readHeadShaRest: unexpected,
  readMainPlanTreeSha: unexpected, realDeps: () => ({ reviewWorktree: { fetch: unexpected } }),
  reviewPostedDescription: unexpected, reviewWorkerLockId: (runId: string) => runId, reviewerClockBoundMs: () => 60_000, reviewSubjectGit: unexpected,
} as unknown as ReviewCommandHost;

/** The real comparison ports and the real review command, over a pull request that has moved to {@link LATER_HEAD}. */
async function compare(t: TestContext, over: { worktree?: boolean } = {}) {
  const root = ownedFixtureDir(t, "t18708").dir;
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const shim = ghShim([{ when: `compare/${BASE}...${HEAD}`, stdout: "the paired head's diff" }, { when: "api", stdout: "{}" }]);
  const path = process.env.PATH;
  process.env.PATH = `${shim.dir}:${path ?? ""}`;
  t.after(() => { process.env.PATH = path; });
  const fetched: string[] = [], built: string[] = [];
  let judged: Row | undefined, diff: string | undefined, posts = 0;
  const publish = async () => { posts++; return { posted: true }; };
  const deps = {
    resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }), enforceReviewSubjectCheckout: false,
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    fetchView: () => ({ number: 41, html_url: PR_URL, state: "open", body: `## Acceptance\n- ${CLAIM} | grep: review in src/lib/review.ts\n`,
      head: { sha: LATER_HEAD, ref: "codex/not-a-run-branch" }, base: { ref: "main", sha: BASE } }),
    fetchHead: () => {}, fetchCommit: (_repo: string, sha: string) => { fetched.push(sha); },
    postReviewPending: publish, postStatus: publish, contributorAdmission: publish, arm: unexpected,
    materialize: (_config: unknown, _repo: string, _pr: number, sha: string) => {
      built.push(sha);
      return over.worktree === false ? { worktreePath: undefined, failure: { errorClass: "other", message: "not our ref" } } : { worktreePath: root };
    },
    withMaterialized: async (_path: unknown, _repo: unknown, run: () => unknown) => run(),
    buildBaseProof: () => ({ baseUnreadablePaths: new Set<string>(), baseIsCheckout: false, addedTestFiles: new Set<string>() }),
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
    runReview: async (args: Row & { log: (step: string, fields: Row) => void; diffSource?: { api: (url: string) => Promise<string> } }) => {
      judged = args;
      diff = await args.diffSource?.api(PR_URL);
      args.log("review.reviewer", { provider: MODEL.provider, model: MODEL.model });
      args.log("review.shadow_verdict", { state: "failure", head_sha: args.headSha ?? built.at(-1), reviewer_outcome: "success", criteria: [{ claim: CLAIM, met: false }] });
      return { state: "failure", headSha: HEAD, reviewerOutcome: "success", criteria: [] };
    },
  };
  const ports = liveShadowPairPorts({ config: { root } as Config, ledgerPath, owner: "acme", repo: "acme/remudero", runId: "t18708",
    reviewCommand: (pr, args, opts) => reviewCommand(HOST, pr, args, { ...deps, reviewAttemptId: opts.reviewAttemptId, excludeProviders: opts.excludeProviders } as never) });
  const outcome = await withLiveWritesAllowed(() => ports.runShadow(LIVE, MODEL, "review-PR41-0b6c2a52-3c1e-4c55-8a88-5f8a7c9d1e23"));
  const rows = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row) : [];
  return { outcome, rows, fetched, built, judged, diff, posts, calls: shim.calls() };
}

test("a comparison review judges the head it was given after the pull request has moved on", async (t) => {
  const run = await compare(t);
  assert.deepEqual(run.outcome, { verdict: "FAIL", criteria: [{ claim: CLAIM, met: false }], costUsd: null, headMoved: true });
  assert.deepEqual([run.fetched, run.built], [[HEAD], [HEAD]], "the paired commit is fetched and checked out, not the newer one");
  assert.equal(run.diff?.trim(), "the paired head's diff");
  const moved = run.rows.find((row) => row.step === "shadow.review.shadow_head_moved")!;
  assert.deepEqual([moved.pinned_head_sha, moved.current_head_sha, moved.judged], [HEAD, LATER_HEAD, true]);
  const row = shadowPairRow(LIVE, { admitted: true, ...MODEL, headroomPercent: 90 }, run.outcome, "attempt", "2026-12-01T05:10:00.000Z");
  assert.equal((row.shadow as Row).head_moved, true, "the pair says that the pull request had moved");
});

test("a comparison review of an old head publishes nothing", async (t) => {
  const run = await compare(t);
  assert.equal(run.judged?.shadow, true, "the review ends at its verdict");
  assert.equal(run.posts, 0);
  assert.ok(run.rows.length > 0 && run.rows.every((row) => String(row.step).startsWith("shadow.")), JSON.stringify(run.rows.map((row) => row.step)));
  assert.deepEqual(run.calls.filter((call) => /(-X|--method) ?(POST|PATCH|PUT|DELETE)|[- ]f (state|body)=|pr (comment|edit|merge)/.test(call)), []);
  assert.deepEqual(shadowReviewArgs("remudero", MODEL, HEAD).slice(2, 5), [REVIEWER_SHADOW_FLAG, CALIBRATION_HEAD_FLAG, HEAD]);
});

test("an old head that cannot be checked out, or whose criteria changed, gives no comparison", async (t) => {
  const run = await compare(t, { worktree: false });
  assert.equal(run.judged, undefined, "no review without the head's own files");
  assert.equal(run.outcome.verdict, null);
  assert.ok(run.rows.some((row) => row.step === "shadow.review.reviewer.skipped" && row.reason === "moved-head-unavailable" && row.detail === "not our ref"));
  const rows = [{ step: "shadow.review.shadow_head_moved", current_head_sha: LATER_HEAD, judged: true }, { step: "shadow.review.reviewer", ...MODEL },
    { step: "shadow.review.shadow_verdict", state: "success", head_sha: HEAD, reviewer_outcome: "success", criteria: [{ claim: "another claim", met: true }] }];
  const changed = shadowReviewOutcome(LIVE, MODEL, rows, { code: 0 });
  assert.deepEqual([changed.verdict, changed.reason], [null, "the pull request's criteria changed after the live review"]);
});

test("a commit that a rewritten branch no longer holds is fetched by its sha", async (t) => {
  const origin = gitRepo({ scope: t, kind: "t18708-origin" });
  origin.git("config", "uploadpack.allowAnySHA1InWant", "true");
  origin.git("commit", "--allow-empty", "-qm", "the paired head");
  const paired = origin.git("rev-parse", "HEAD").trim();
  origin.git("reset", "-q", "--hard", "HEAD~1");
  const clone = gitRepo({ scope: t, kind: "t18708-clone", seedCommit: false });
  clone.git("remote", "add", "origin", `file://${origin.dir}`);
  clone.git("fetch", "-q", "origin");
  assert.throws(() => clone.git("cat-file", "-e", paired), "the control: the branch no longer holds it");
  await withLiveWritesAllowed(() => fetchReviewCommit(clone.dir, paired));
  clone.git("cat-file", "-e", paired);
});
