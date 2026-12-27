// W1-T19296 — OBSERVED 2026-12-27 on the core daemon: a container restart gave up after an hour. Every build had stepped aside; the work it
// still waited for was a comparison review, started half an hour into the restart's pause, of a pull request that had since merged.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { comparisonRestartSignal, reviewCommand, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { pauseDetail, pauseFilePath } from "#src/lib/fleet-control.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { ModelTrial } from "#src/lib/model-trial.js";
import { MODEL_TRIAL_REVIEW_STEP, scoreTrialReviews } from "#src/lib/model-trial-reviews.js";
import { mountsPath } from "#src/lib/mounts.js";
import { recycleYieldDetail } from "#src/lib/recycle-yield.js";
import { resetPrecedenceReadings } from "#src/lib/review-precedence.js";
import { REVIEW_RECORD_ONLY_FLAG } from "#src/lib/review-record.js";
import { liveShadowPairPorts, pairLiveReview, pairScores, REVIEW_SHADOW_PAIR_STEP, type ShadowPairPorts } from "#src/lib/review-shadow-pairs.js";
import { pairTrialReviews, trialReviewsHead, type ReviewTrialPorts } from "#src/lib/review-trial-pairs.js";
import { REVIEWER_SHADOW_FLAG } from "#src/lib/reviewer-health.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type RunReviewArgs = Parameters<typeof runReview>[1];
const NOW = Date.parse("2026-12-27T02:29:00.000Z");
const PR_URL = "https://github.com/acme/remudero/pull/41";
const BASE = "c".repeat(40);
const CLAIM = "it works";
const FILE = "src/lib/example.ts";
const DIFF = `diff --git a/${FILE} b/${FILE}\n--- a/${FILE}\n+++ b/${FILE}\n@@ -1 +1 @@\n-the base text\n+the paired text\n`;
const RESTART = "container recycle (deploy/recycle-container.sh)";

/** A pause on disk, as the restart script (or an operator) writes it, and the detail fleet-control reads from it. */
function pause(root: string, reason: string): string {
  mkdirSync(dirname(pauseFilePath(root)), { recursive: true });
  writeFileSync(pauseFilePath(root), JSON.stringify({ reason, requestedAt: "2026-12-27T01:58:41.000Z", pid: 1, host: "host", phase: "waiting" }));
  return pauseDetail(root)!;
}

const posted = (provider: string, model: string, head: string, prUrl = PR_URL): Row => ({ step: "review.posted", ts: "2026-12-27T02:20:00.000Z", pr_url: prUrl, head_sha: head,
  state: "failure", evaluator_provenance: { provider, requestedModel: model }, decision_verdict: { criteria: [{ claim: CLAIM, met: false }] } });

/** The pairing of one live review, over the real restart reader of `root`. `run` is what the comparison does. */
function pairing(t: TestContext, root: string, run: ShadowPairPorts["runShadow"]) {
  resetPrecedenceReadings();
  t.after(resetPrecedenceReadings);
  const head = "a".repeat(40);
  const logged: Row[] = [];
  const live = liveShadowPairPorts({ config: { root } as Config, ledgerPath: join(root, "state", "ledger.ndjson"), owner: "acme", repo: "remudero", runId: "t19296",
    reviewCommand: async () => 0 });
  const runs: string[] = [];
  const ports: ShadowPairPorts = { reservePercent: 5, clock: fixedClock(NOW), restartWaiting: live.restartWaiting, log: (row) => logged.push(row), prState: async () => "open",
    readRows: async () => [posted("claude", "claude-sonnet-5-6", "b".repeat(40)), posted("codex", "gpt-6.2-sol", head), ...logged],
    capacity: async (provider) => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }] }),
    runShadow: async (...args) => { runs.push(args[1].model); return run(...args); } };
  return { pair: () => pairLiveReview({ prUrl: PR_URL, headSha: head }, ports), ports, runs, rows: () => logged.filter((row) => row.step === REVIEW_SHADOW_PAIR_STEP) };
}

const TRIAL: ModelTrial = { id: "new-vs-old", capability: "balanced", reviews: true, startedOn: "2026-12-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2027-01-11" } };
/** A failed head that the trial's draw takes, from pull request `from` on. */
function trialHead(from: number) {
  for (let n = from; ; n++) {
    const target = { prUrl: `https://github.com/acme/remudero/pull/${n}`, headSha: n.toString(16).padStart(40, "0") };
    if (trialReviewsHead(TRIAL.id, { verdict: "FAIL", ...target })) return target;
  }
}
function trialPair(t: TestContext, target: { prUrl: string; headSha: string }, ports: ShadowPairPorts, over: Partial<ReviewTrialPorts>) {
  const logged: Row[] = [];
  const given: ReviewTrialPorts = { ...ports, log: (row) => logged.push(row), trials: () => [TRIAL], postedReviews: async () => [posted("codex", "gpt-6.2-sol", target.headSha, target.prUrl)], ...over };
  return { pair: () => pairTrialReviews(target, given), logged };
}

const PASSED = async () => ({ verdict: "PASS" as const, criteria: [{ claim: CLAIM, met: true }], costUsd: 0.4 });
const ENDED = async () => ({ verdict: null, criteria: null, costUsd: 0.3, reason: "the review exited 1 with no shadow verdict" });

test("W1-T19296 criterion 1: no comparison review starts while a container restart waits", async (t) => {
  const root = ownedFixtureDir(t, "t19296").dir;
  const detail = pause(root, RESTART);
  const single = pairing(t, root, PASSED);
  assert.equal(await single.pair(), "skipped");
  assert.deepEqual(single.runs, []);
  assert.deepEqual(single.rows().map((row) => [row.outcome, row.short_resource, row.reason]), [["skipped", "restart", detail]]);

  // A trial's pair waits for the restart to pass, as it does for a waiting review. Here the restart ends at the third look.
  let looks = 0;
  const events: string[] = [];
  const trial = trialPair(t, trialHead(5000), single.ports, { restartWaiting: () => (looks++ < 2 ? detail : undefined),
    pause: async () => { events.push("waits"); }, runShadow: async (_live, model) => { events.push(model.model); return PASSED(); } });
  assert.equal(await trial.pair(), 1);
  assert.deepEqual(events.slice(0, 2), ["waits", "waits"]);
  assert.equal(events.length, 4, "then both models review the head");
  assert.deepEqual(trial.logged.map((row) => row.outcome), ["waiting", "paired"]);
});

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }

/** The real comparison ports, review command and reviewer checkout, in `root`. Only GitHub and the model are fakes; `reviewer` is the model. */
function reviewIn(t: TestContext, root: string, reviewer: (args: SpawnWorkerArgs) => Promise<WorkerResult>, onRun: (args: RunReviewArgs) => void = () => {}) {
  mkdirSync(join(root, ".remudero"));
  copyFileSync(mountsPath(REPO_ROOT), mountsPath(root));
  const subject = gitRepo({ scope: t, kind: "t19296-subject" });
  const commit = (text: string): string => {
    mkdirSync(join(subject.dir, "src", "lib"), { recursive: true });
    writeFileSync(join(subject.dir, FILE), `${text}\n`);
    subject.git("add", FILE);
    subject.git("commit", "-qm", text);
    return subject.git("rev-parse", "HEAD");
  };
  const head = commit("the paired text");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const shim = ghShim([{ when: `compare/${BASE}...${head}`, stdout: DIFF }, { when: "api", stdout: "{}" }]);
  const path = process.env.PATH;
  process.env.PATH = `${shim.dir}:${path ?? ""}`;
  t.after(() => { process.env.PATH = path; });
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: (value: unknown) => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: (event: unknown) => event, ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected, readHeadShaRest: () => head,
    readMainPlanTreeSha: unexpected, realDeps: () => ({ reviewWorktree: { fetch: unexpected } }),
    reviewPostedDescription: unexpected, reviewWorkerLockId: (runId: string) => runId, reviewerClockBoundMs: () => 60_000, reviewSubjectGit: unexpected,
  } as unknown as ReviewCommandHost;
  let posts = 0;
  const publish = async () => { posts++; return { posted: true }; };
  const deps = {
    resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }), enforceReviewSubjectCheckout: false,
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
    fetchView: () => ({ number: 41, html_url: PR_URL, state: "open", body: `## Acceptance\n- ${CLAIM} | grep: paired in ${FILE}\n`,
      head: { sha: head, ref: "codex/not-a-run-branch" }, base: { ref: "main", sha: BASE } }),
    fetchHead: () => {}, fetchCommit: () => {},
    postReviewPending: publish, postStatus: publish, contributorAdmission: publish, arm: unexpected,
    materialize: (_config: unknown, _repo: string, _pr: number, sha: string) => {
      subject.git("worktree", "add", "--quiet", "--detach", join(root, "head"), sha);
      return { worktreePath: join(root, "head") };
    },
    withMaterialized: async (_path: unknown, _repo: unknown, run: () => unknown) => run(),
    buildBaseProof: () => ({ baseUnreadablePaths: new Set<string>(), baseIsCheckout: false, addedTestFiles: new Set<string>() }),
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: head, originMainSha: head, advance: "none" }),
    runReview: (args: RunReviewArgs) => { onRun(args); return runReview(host, { ...args, reviewerSpawnWorker: reviewer as RunReviewArgs["reviewerSpawnWorker"] }); },
  };
  const run = (args: string[]) => withLiveWritesAllowed(() => reviewCommand(host, "41", ["--repo", "acme/remudero", ...args], { ...deps, executionMode: "semantic" } as never));
  const rows = (): Row[] => existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row) : [];
  return { run, rows, posts: () => posts };
}

test("W1-T19296 criterion 2: a restart request ends the running comparison review and leaves one row that says why", async (t) => {
  // The real review command and its real five-second look at the pause: the restart is requested while the reviewer works.
  const root = ownedFixtureDir(t, "t19296").dir;
  let detail = "", workerEnded = false;
  const review = reviewIn(t, root, (args) => new Promise((_resolve, reject) => {
    detail = pause(root, RESTART);
    const guard = setTimeout(() => reject(new Error("the reviewer was never told to stop")), 30_000);
    args.signal!.addEventListener("abort", () => { clearTimeout(guard); workerEnded = true; reject(new Error("the worker was stopped")); }, { once: true });
  }));
  await review.run([REVIEWER_SHADOW_FLAG]);
  assert.equal(workerEnded, true, "the reviewer's worker is told to stop");
  assert.deepEqual(review.rows().filter((row) => row.step === "shadow.review.lane_aborted").map((row) => [row.phase, row.reason]), [["reviewer", detail]]);
  assert.equal(review.rows().some((row) => row.step === "shadow.review.verdict"), false);
  assert.equal(review.posts(), 0);

  // The pairing that ran it writes a skipped row, with what was spent.
  const other = ownedFixtureDir(t, "t19296-pair").dir;
  const cut = pairing(t, other, async () => { pause(other, RESTART); return ENDED(); });
  assert.equal(await cut.pair(), "skipped");
  assert.deepEqual(cut.rows().map((row) => [row.outcome, row.short_resource, row.cost_usd]), [["skipped", "restart", 0.3]]);
});

test("W1-T19296 criterion 3: a comparison that gave way changes no score", async (t) => {
  const root = ownedFixtureDir(t, "t19296").dir;
  const cut = pairing(t, root, async () => { pause(root, RESTART); return ENDED(); });
  await cut.pair();
  const outcome = { ts: "2026-12-27T05:00:00.000Z", step: "verdict_calibration.outcome", head_sha: "a".repeat(40), outcome: "reverted" };
  assert.deepEqual(pairScores([...cut.rows(), outcome]), pairScores([outcome]));

  const target = trialHead(6000);
  let waiting: string | undefined;
  const asked: string[] = [];
  const trial = trialPair(t, target, cut.ports, { restartWaiting: () => waiting, pause: async () => { throw new Error("the pair waited instead of ending"); },
    runShadow: async (_live, model) => { asked.push(model.model); waiting = "the restart waits"; return ENDED(); } });
  assert.equal(await trial.pair(), 0, "the head counts for neither model");
  assert.equal(asked.length, 1, "the second model is not asked");
  assert.deepEqual(trial.logged.map((row) => [row.step, row.outcome, row.kind, row.reason]), [[MODEL_TRIAL_REVIEW_STEP, "skipped", "restart", "the restart waits"]]);
  const later = [posted("codex", "gpt-6.2-sol", target.headSha, target.prUrl), { ...outcome, head_sha: target.headSha }];
  const scored = (rows: Row[]) => scoreTrialReviews(rows, TRIAL.id, 48, NOW + 20 * 86_400_000);
  assert.deepEqual(scored([...trial.logged.map((row) => ({ ts: "2026-12-27T02:30:00.000Z", ...row })), ...later]), scored(later));

  // With no restart waiting, a comparison that gave no verdict is still recorded as one that ran.
  const failed = pairing(t, ownedFixtureDir(t, "t19296-failed").dir, ENDED);
  assert.equal(await failed.pair(), "paired");
});

test("W1-T19296 invariant: a published review is waited for", async (t) => {
  const root = ownedFixtureDir(t, "t19296").dir;
  pause(root, RESTART);
  const release = AbortSignal.timeout(60_000);
  assert.ok(recycleYieldDetail(comparisonRestartSignal([REVIEWER_SHADOW_FLAG], () => root, release)), "positive control: a comparison reads the restart");
  assert.equal(comparisonRestartSignal(["--repo", "acme/remudero"], () => root, release), undefined);
  assert.equal(comparisonRestartSignal([REVIEWER_SHADOW_FLAG, REVIEW_RECORD_ONLY_FLAG, "record.json"], () => root, release), undefined, "another host posts this verdict");
  const signals: unknown[] = [];
  const review = reviewIn(t, root, unexpected, (args) => { signals.push(args.signal); throw new Error("far enough"); });
  await review.run([]).catch(() => {});
  assert.deepEqual(signals, [undefined], "the review that posts runs with no restart signal");
});

test("W1-T19296 invariant: an operator's own pause ends no comparison review", async (t) => {
  const root = ownedFixtureDir(t, "t19296").dir;
  pause(root, "the operator looks at something");
  const release = AbortSignal.timeout(60_000);
  assert.equal(recycleYieldDetail(comparisonRestartSignal([REVIEWER_SHADOW_FLAG], () => root, release)), undefined);
  const single = pairing(t, root, PASSED);
  assert.equal(await single.pair(), "paired");
  assert.equal(single.runs.length, 1);
});
