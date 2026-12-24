// W1-T18708: a fix round often pushes before the second review of a failed head starts, and that review then judged nothing. It now
// judges the head it was given, and its result stays a comparison: no status, no comment, no merge.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fetchReviewCommit, reviewCommand, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { mountsPath } from "#src/lib/mounts.js";
import { liveShadowPairPorts, shadowPairRow, shadowReviewArgs, shadowReviewOutcome, type PostedLiveReview } from "#src/lib/review-shadow-pairs.js";
import { CALIBRATION_HEAD_FLAG } from "#src/lib/reviewer-calibration.js";
import { REVIEWER_SHADOW_FLAG } from "#src/lib/reviewer-health.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type RunReviewArgs = Parameters<typeof runReview>[1];
const PR_URL = "https://github.com/acme/remudero/pull/41";
const BASE = "c".repeat(40);
const CLAIM = "it works";
const MODEL = { provider: "claude", model: "claude-sonnet-5-6" } as const;
const FILE = "src/lib/example.ts";
const DIFF = `diff --git a/${FILE} b/${FILE}\n--- a/${FILE}\n+++ b/${FILE}\n@@ -1 +1 @@\n-the base text\n+the paired text\n`;
const liveReview = (headSha: string): PostedLiveReview => ({ prUrl: PR_URL, headSha, provider: "claude", model: "claude-sonnet-5-5", verdict: "FAIL",
  criteria: [{ claim: CLAIM, met: false }], ts: "2026-12-01T05:00:00.000Z" });

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }

/** The real comparison ports, review command and reviewer checkout, over a pull request that GitHub says has moved on. Only GitHub and the model are fakes. */
async function compare(t: TestContext, over: { worktree?: boolean } = {}) {
  const root = ownedFixtureDir(t, "t18708").dir;
  mkdirSync(join(root, ".remudero"));
  copyFileSync(mountsPath(REPO_ROOT), mountsPath(root));
  const subject = gitRepo({ scope: t, kind: "t18708-subject" });
  const commit = (text: string): string => {
    mkdirSync(join(subject.dir, "src", "lib"), { recursive: true });
    writeFileSync(join(subject.dir, FILE), `${text}\n`);
    subject.git("add", FILE);
    subject.git("commit", "-qm", text);
    return subject.git("rev-parse", "HEAD");
  };
  const head = commit("the paired text"), laterHead = commit("the later text");
  const live = liveReview(head);
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const shim = ghShim([{ when: `compare/${BASE}...${head}`, stdout: DIFF }, { when: "api", stdout: "{}" }]);
  const path = process.env.PATH;
  process.env.PATH = `${shim.dir}:${path ?? ""}`;
  t.after(() => { process.env.PATH = path; });
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: (value: unknown) => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: (event: unknown) => event, ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected, readHeadShaRest: () => laterHead,
    readMainPlanTreeSha: unexpected, realDeps: () => ({ reviewWorktree: { fetch: unexpected } }),
    reviewPostedDescription: unexpected, reviewWorkerLockId: (runId: string) => runId, reviewerClockBoundMs: () => 60_000, reviewSubjectGit: unexpected,
  } as unknown as ReviewCommandHost;
  const fetched: string[] = [], built: string[] = [];
  let judged: { head: string; text: string; input: string } | undefined, posts = 0;
  const publish = async () => { posts++; return { posted: true }; };
  const reviewer = async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
    judged = { head: execFileSync("git", ["-C", args.cwd!, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      text: readFileSync(join(args.cwd!, FILE), "utf8").trim(), input: readFileSync(join(args.cwd!, ".git", "rmd-review-input.json"), "utf8") };
    return { sessionId: "reviewer", costUsd: 0, numTurns: 1, text: "REVIEW_VERDICT 1: PASS", blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
      permissionDenials: [], childEnvKeys: [], model: MODEL.model, effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
      compactionEvents: [], qualitySuspect: false, provider: MODEL.provider };
  };
  const deps = {
    resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }), enforceReviewSubjectCheckout: false,
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
    fetchView: () => ({ number: 41, html_url: PR_URL, state: "open", body: `## Acceptance\n- ${CLAIM} | grep: paired in ${FILE}\n`,
      head: { sha: laterHead, ref: "codex/not-a-run-branch" }, base: { ref: "main", sha: BASE } }),
    fetchHead: () => {}, fetchCommit: (_repo: string, sha: string) => { fetched.push(sha); },
    postReviewPending: publish, postStatus: publish, contributorAdmission: publish, arm: unexpected,
    materialize: (_config: unknown, _repo: string, _pr: number, sha: string) => {
      built.push(sha);
      if (over.worktree === false) return { worktreePath: undefined, failure: { errorClass: "other", message: "not our ref" } };
      subject.git("worktree", "add", "--quiet", "--detach", join(root, "head"), sha);
      return { worktreePath: join(root, "head") };
    },
    withMaterialized: async (_path: unknown, _repo: unknown, run: () => unknown) => run(),
    buildBaseProof: () => ({ baseUnreadablePaths: new Set<string>(), baseIsCheckout: false, addedTestFiles: new Set<string>() }),
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: head, originMainSha: head, advance: "none" }),
    runReview: (args: RunReviewArgs) => runReview(host, { ...args, reviewerSpawnWorker: reviewer as RunReviewArgs["reviewerSpawnWorker"] }),
  };
  const ports = liveShadowPairPorts({ config: { root } as Config, ledgerPath, owner: "acme", repo: "acme/remudero", runId: "t18708",
    reviewCommand: (pr, args, opts) => reviewCommand(host, pr, args, { ...deps, ...opts } as never) });
  const outcome = await withLiveWritesAllowed(() => ports.runShadow(live, MODEL, "review-PR41-0b6c2a52-3c1e-4c55-8a88-5f8a7c9d1e23"));
  const rows = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row) : [];
  return { live, head, laterHead, outcome, rows, fetched, built, judged, posts, calls: shim.calls() };
}

test("a comparison review judges the head it was given after the pull request has moved on", async (t) => {
  const run = await compare(t);
  assert.deepEqual([run.outcome.verdict, run.outcome.criteria, run.outcome.headMoved], ["PASS", [{ claim: CLAIM, met: true }], true], JSON.stringify([run.outcome, run.rows.slice(-3)]));
  assert.deepEqual([run.fetched, run.built], [[run.head], [run.head]], "the paired commit is fetched and checked out, not the newer one");
  assert.deepEqual([run.judged?.head, run.judged?.text], [run.head, "the paired text"], "the reviewer reads the paired head's own files");
  assert.match(run.judged!.input, /\+the paired text/, "and its diff");
  assert.doesNotMatch(run.judged!.input, new RegExp(run.laterHead));
  const moved = run.rows.find((row) => row.step === "shadow.review.shadow_head_moved")!;
  assert.deepEqual([moved.pinned_head_sha, moved.current_head_sha, moved.judged], [run.head, run.laterHead, true]);
  const row = shadowPairRow(run.live, { admitted: true, ...MODEL, headroomPercent: 90 }, run.outcome, "attempt", "2026-12-01T05:10:00.000Z");
  assert.equal((row.shadow as Row).head_moved, true, "the pair says that the pull request had moved");
});

test("a comparison review of an old head publishes nothing", async (t) => {
  const run = await compare(t);
  assert.equal(run.outcome.verdict, "PASS", "the review reached its verdict");
  assert.equal(run.posts, 0);
  assert.ok(run.rows.length > 0 && run.rows.every((row) => String(row.step).startsWith("shadow.")), JSON.stringify(run.rows.map((row) => row.step)));
  assert.deepEqual(run.calls.filter((call) => /(-X|--method) ?(POST|PATCH|PUT|DELETE)|[- ]f (state|body)=|pr (comment|edit|merge)/.test(call)), []);
  assert.deepEqual(shadowReviewArgs("remudero", MODEL, run.head).slice(2, 5), [REVIEWER_SHADOW_FLAG, CALIBRATION_HEAD_FLAG, run.head]);
});

test("an old head that cannot be checked out, or whose criteria changed, gives no comparison", async (t) => {
  const run = await compare(t, { worktree: false });
  assert.equal(run.judged, undefined, "no review without the head's own files");
  assert.equal(run.outcome.verdict, null);
  assert.ok(run.rows.some((row) => row.step === "shadow.review.reviewer.skipped" && row.reason === "moved-head-unavailable" && row.detail === "not our ref"));
  const rows = [{ step: "shadow.review.shadow_head_moved", current_head_sha: run.laterHead, judged: true }, { step: "shadow.review.reviewer", ...MODEL },
    { step: "shadow.review.shadow_verdict", state: "success", head_sha: run.head, reviewer_outcome: "success", criteria: [{ claim: "another claim", met: true }] }];
  const changed = shadowReviewOutcome(run.live, MODEL, rows, { code: 0 });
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
