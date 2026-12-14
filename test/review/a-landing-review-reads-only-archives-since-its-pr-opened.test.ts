/**
 * A feedback-landing review runs `rmd review` in the daemon with no light-pass lane store, so the only source of its pull
 * request's created_at is the REST view reviewCommand reads. Its prior-verdict lookup must take that bound: on 2026-12-13
 * every first landing review gunzipped all of the host's archived rotations on the daemon loop for about an hour.
 *
 * The probe: each fixture plants this pull request's own review.posted row in rotations cut BEFORE it opened, which
 * production cannot hold, and records the archive paths `fs.createReadStream` is asked for while the review runs.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { reviewCommand, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { priorPostedReviewRow, reviewLanePr } from "#src/lib/review.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "9d2bca6769d47cf3def030aed9e133303fc72c3a";
const PR_NUMBER = 22201;
const PR = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const CREATED_AT = "2026-12-13T19:20:41Z";
const BODY = "Lands the feedback entry.";
const DIFF = [
  "diff --git a/docs/notes.md b/docs/notes.md",
  "--- a/docs/notes.md",
  "+++ b/docs/notes.md",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "",
].join("\n");
/** Rotations as the fleet names them: three cut before the pull request opened, one after. */
const BEFORE = ["2026-12-11T04-12-09-118Z", "2026-12-12T11-47-55-301Z", "2026-12-13T18-02-30-664Z"];
const AFTER = "2026-12-13T21-35-37-910Z";
const archiveName = (stamp: string): string => `ledger.${stamp}.ndjson.gz`;

type PostedRow = { run_id: string; task_id: string; step: string } & Record<string, unknown>;

/** A review.posted row as runReview writes one for a landing review of an untasked pull request. */
function postedRow(ts: string, prNumber: number, head: string): PostedRow {
  return {
    ts, host: "ef83c4c0b5a4", actor_pid: 4035097, run_id: `review-PR${prNumber}-1796890326179`, task_id: `PR-${prNumber}`,
    step: "review.posted", lane: "review", context: "remudero-review", state: "success", head_sha: head,
    pr_url: `https://github.com/craigoley/remudero/pull/${prNumber}`,
    decision_verdict: { state: "success", criteria: [], summary: "fixture", testTheater: false },
  };
}

function rotation(dir: string, stamp: string, rows: PostedRow[]): void {
  writeFileSync(join(dir, archiveName(stamp)), gzipSync(rows.map((row) => JSON.stringify(row)).join("\n") + "\n"));
}

/**
 * A state dir as the host holds one: a live ledger with other pull requests' verdicts and none for this one, rotations
 * cut before this pull request opened (each planted with a row for it), and one cut after. `ownAfter` puts this pull
 * request's own verdict in the after-creation rotation.
 */
function stateFixture(t: TestContext, kind: string, ownAfter?: string): { root: string; stateDir: string } {
  const root = ownedFixtureDir(t, kind).dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  BEFORE.forEach((stamp, index) => rotation(stateDir, stamp, [
    postedRow(`${stamp.slice(0, 10)}T00:00:00.000Z`, 21960 + index, "b".repeat(40)),
    postedRow(`${stamp.slice(0, 10)}T00:00:01.000Z`, PR_NUMBER, `planted-before-${index}`),
  ]));
  rotation(stateDir, AFTER, [
    postedRow("2026-12-13T20:00:00.000Z", 22190, "c".repeat(40)),
    ...(ownAfter === undefined ? [] : [postedRow("2026-12-13T21:00:00.000Z", PR_NUMBER, ownAfter)]),
  ]);
  appendLedger(join(stateDir, "ledger.ndjson"), postedRow("2026-12-13T21:40:00.000Z", 22209, "d".repeat(40)));
  return { root, stateDir };
}

/** The archive opens one review made: every rotation `fs.createReadStream` was asked for, and those its prior-verdict
 *  lookup asked for. */
interface ArchiveOpens { all: string[]; byPriorVerdictLookup: string[] }

/** Record archive opens, synced into the ESM bindings the ledger union reads, as test/a-cold-memo-reads-rotation-digests does. */
function spyArchiveOpens(t: TestContext): ArchiveOpens {
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const original = fs.createReadStream;
  const opens: ArchiveOpens = { all: [], byPriorVerdictLookup: [] };
  fs.createReadStream = ((path: Parameters<typeof original>[0], options?: Parameters<typeof original>[1]) => {
    const name = basename(String(path));
    if (name.endsWith(".ndjson.gz")) {
      opens.all.push(name);
      if (/\bpriorPostedReviewRow\b/.test(new Error().stack ?? "")) opens.byPriorVerdictLookup.push(name);
    }
    return original(path, options);
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => {
    fs.createReadStream = original;
    syncBuiltinESMExports();
  });
  return opens;
}

const unexpected = (): never => assert.fail("unexpected review dependency");
const host: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: unexpected,
  ledgeredNonDispatchSpawn: unexpected,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: () => HEAD,
  readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: unexpected } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: unexpected,
  reviewSubjectGit: unexpected,
};

/** The single-pull REST row GitHub answers; `createdAt` undefined leaves created_at out of it. */
const restRow = (createdAt: string | undefined): Record<string, unknown> => ({
  number: PR_NUMBER, html_url: PR, updated_at: "2026-12-13T19:31:06Z", state: "open", body: BODY,
  head: { ref: "feedback/landing-1797190266369", sha: HEAD }, base: { ref: "main" },
  ...(createdAt === undefined ? {} : { created_at: createdAt }),
});

/**
 * One review run as makeLandingReviewRequest starts it: reviewCommand on the PR number, deterministic, in this process with
 * no lane store. `view` is the REST row reviewCommand reads; `lifecycle` is the row the claim post's lifecycle read gets
 * (the claim post reads it as postReviewPending does). Returns the archives the run opened.
 */
async function landingReview(t: TestContext, kind: string, rows: { view?: string; lifecycle?: string },
  opts: { ownAfter?: string; lane?: { prUrl: string; createdAt: string } } = {}): Promise<ArchiveOpens> {
  const { root } = stateFixture(t, kind, opts.ownAfter);
  const view = restRow(rows.view);
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "api repos/", stdout: JSON.stringify(restRow(rows.lifecycle)) },
    { when: "pr diff", stdout: DIFF },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
  ], { parent: root, kind });
  const opens = spyArchiveOpens(t);
  const priorPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${priorPath ?? ""}`;
  try {
    const review = () => reviewCommand(host, String(PR_NUMBER), ["--repo", "craigoley/remudero"], {
      executionMode: "deterministic",
      fetchView: () => view,
      fetchHead: () => undefined,
      readCoAuthors: async () => [],
      loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
      postReviewPending: async (claim) => {
        await claim.fetchLifecycle();
        return { posted: true };
      },
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
      runReview: (args) => runReview(host, {
        ...args,
        reviewerSpawnWorker: unexpected,
        readReviewReuseFacts: () => undefined,
        arm: unexpected,
        disarm: () => "not-armed",
      }),
    });
    await (opts.lane === undefined ? review() : reviewLanePr.admitted(opts.lane, Date.now(), review));
  } finally {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
  }
  assert.ok(shim.calls().some((call) => call.includes("pr diff")), "the review reached its diff, the step before the lookup");
  return opens;
}

const preCreation = (opens: ArchiveOpens): string[] => opens.all.filter((name) => BEFORE.map(archiveName).includes(name));

test("W1-T16881 criterion 1: a landing review given its PR's created_at opens no rotation cut before the PR opened", async (t) => {
  const fromView = await landingReview(t, "landing-review-view-created-at", { view: CREATED_AT });
  assert.deepEqual(fromView.byPriorVerdictLookup, [archiveName(AFTER)],
    "the prior-verdict lookup still reads the rotation cut after the PR opened");
  assert.deepEqual(preCreation(fromView), [], "no archive cut before the PR opened can hold its verdict, so none is opened");
  const fromLifecycle = await landingReview(t, "landing-review-lifecycle-created-at", { lifecycle: CREATED_AT });
  assert.deepEqual(fromLifecycle.byPriorVerdictLookup, [archiveName(AFTER)]);
  assert.deepEqual(preCreation(fromLifecycle), [], "the claim post's lifecycle read bounds the lookup when the view has none");
});

test("W1-T16881 criterion 2: a light pass's lane store and an unknown created_at keep the rotations they opened before", async (t) => {
  const lane = { prUrl: PR, createdAt: CREATED_AT };
  for (const [kind, rows] of [["lane-and-view", { view: CREATED_AT, lifecycle: CREATED_AT }], ["lane-only", {}]] as const) {
    const inLane = await landingReview(t, `landing-review-${kind}`, rows, { lane });
    assert.deepEqual(inLane.all, [archiveName(AFTER)], `${kind}: the lane's created_at bounds the read exactly as before`);
  }
  const unknown = await landingReview(t, "landing-review-no-created-at", {});
  assert.deepEqual(unknown.byPriorVerdictLookup, [...BEFORE, AFTER].map(archiveName),
    "with no created_at from the view, a lane or the lifecycle read, the lookup keeps the full union read");
});

test("W1-T16881 criterion 3: the PR's own verdict in a rotation cut after it opened is still the prior verdict", async (t) => {
  const OWN = "e".repeat(40);
  const opens = await landingReview(t, "landing-review-own-verdict", { view: CREATED_AT, lifecycle: CREATED_AT }, { ownAfter: OWN });
  assert.ok(opens.byPriorVerdictLookup.includes(archiveName(AFTER)),
    `the prior-verdict lookup reads the rotation holding this PR's own verdict: ${opens.byPriorVerdictLookup.join(", ")}`);
  const { stateDir } = stateFixture(t, "landing-review-own-verdict-lookup", OWN);
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const bounded = await priorPostedReviewRow(ledgerPath, `PR-${PR_NUMBER}`, PR, { prCreatedAt: CREATED_AT });
  const unbounded = await priorPostedReviewRow(ledgerPath, `PR-${PR_NUMBER}`, PR);
  assert.equal(bounded?.head_sha, OWN, "the bounded lookup answers with the PR's own verdict");
  assert.deepEqual(bounded, unbounded, "the same row the full union read answers");
});
