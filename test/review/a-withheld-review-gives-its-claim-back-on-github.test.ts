/**
 * W1-T17032 — a review that withholds its verdict gives its claim back on GitHub.
 *
 * OBSERVED 2026-12-15 on #22402: an operator's macOS review claimed the head at 23:32:08Z and withheld its FAIL at
 * 23:37:18Z, because a proof had failed outside the Linux sandbox. Its "review in progress" pending stayed. The fleet runs
 * on another host, cannot read that Mac's ledger, and so waited for the claim to age out before reviewing the head.
 *
 * The first half of each case is the real runReview over a gh shim. The second half is the fleet: the status the run left
 * on GitHub, read by the real view producer and swept by the real runSweep with a ledger that holds none of its rows.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// Namespace imports: the give-back seam does not exist at the merge base, and a named import would fail the file at load.
import * as review from "#src/lib/review.js";
import * as reviewCommand from "#src/cli/commands/review.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type SweepDeps } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync, reviewStateFromRollup } from "#src/lib/tick-read-worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
process.env.RMD_ESCALATION_REPOSITORY ??= "craigoley/remudero";

const PR_NUMBER = 22402;
const PR = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const TASK = "W1-T17010";
const BODY = `Remudero-Task: ${TASK}`;
const RUN = "review-PR22402-1797377516087";
const OTHER_RUN = "review-PR22402-1797380840679";
const CODE = "e".repeat(40);
const DIFF = "diff --git a/changed.ts b/changed.ts\n+++ b/changed.ts\n@@ -0,0 +1 @@\n+export const changed = true;\n";
const HOST_FAILED = { claim: "both copies left the host", proof: "unit test: test/host-copies.test.ts" };

/** One commit status as GitHub's REST lists it. */
interface Status { context: string; id: number; state: string; description: string; created_at: string }
const status = (id: number, state: string, description: string, minutesAgo = 2): Status => ({ context: "remudero-review", id, state,
  description, created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z") });
/** The claim postReviewPending posts for `run`. */
const claimOf = (run: string, id = 10): Status => status(id, "pending", `remudero-review: review in progress (owned by run ${run})`, 7);

function reviewHost(head: string): reviewCommand.ReviewCommandHost {
  const unrelated = (): never => { throw new Error("unexpected unrelated orchestration port"); };
  return {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: value => typeof value === "string" ? value : undefined, attributeWorkerStreamEvent: unrelated,
    ledgeredNonDispatchSpawn: unrelated, lintPlanForReview: unrelated, liveWorkerRunIds: new Set(), materializeReviewWorktree: unrelated,
    readHeadShaRest: () => head, readMainPlanTreeSha: unrelated,
    realDeps: () => ({ reviewWorktree: { fetch: unrelated } }) as unknown as ReturnType<reviewCommand.ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: verdict => verdict.summary, reviewWorkerLockId: runId => runId,
    reviewerClockBoundMs: override => override!, reviewSubjectGit: unrelated,
  };
}

const reviewerSays = (text: string) => ({
  sessionId: "t17032", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  exit: { kind: "exit", code: 0 }, permissionDenials: [], childEnvKeys: [], model: "sonnet", provider: "codex", servedModel: "fixture",
  effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});

interface Scenario {
  platform?: NodeJS.Platform;
  /** The live `remudero-review` once this run's claim is up; undefined answers the read with HTTP 502. Default: the claim. */
  live?: Status | null;
  /** Statuses this head had before the claim, newest first. */
  earlier?: Status[];
  /** How GitHub answers the give-back post. */
  postFails?: string;
  io?: review.ReleaseReviewClaimIo;
}

/** A review of a head whose one proof fails on this host, through runReview, and what it left on GitHub. */
async function withheldReview(t: TestContext, scenario: Scenario = {}) {
  review.setProofSandboxForTests(review.probeProofSandbox("darwin"));
  t.after(() => review.setProofSandboxForTests());
  const fixture = gitRepo({ scope: t, kind: "t17032" });
  const root = fixture.dir;
  writeFileSync(join(root, "changed.ts"), "export const changed = true;\n");
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
  mkdirSync(join(root, "test/setup"), { recursive: true });
  writeFileSync(join(root, "test/setup/tmp-hygiene.ts"), "export {};\n");
  // Fails the way a GNU-only script fails on macOS; it fails on every host here, so the fixture is deterministic.
  writeFileSync(join(root, "test/host-copies.test.ts"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n" +
    "test('both copies left the host', () => assert.fail('stat: illegal option -- c'));\n");
  fixture.git("add", "changed.ts", "package.json", "test");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  fixture.git("commit", "-qm", "changed");
  const head = fixture.git("rev-parse", "HEAD");
  const github = ownedFixtureDir(t, "t17032-github").dir;
  const combined = join(github, "combined.json"), history = join(github, "history.json");
  const claim = claimOf(RUN);
  const live = scenario.live === undefined ? claim : scenario.live;
  const earlier = scenario.earlier ?? [];
  writeFileSync(combined, JSON.stringify({ statuses: earlier.slice(0, 1) }));
  writeFileSync(history, JSON.stringify(earlier));
  const shim = ghShim([
    ...(scenario.postFails === undefined ? [] : [{ when: "state=error", stderr: scenario.postFails, exit: 1 }]),
    // GitHub accepts the claim: from then on its reads answer with it, or with what the scenario put over it.
    { when: "state=pending", stdout: "{}", writes: [
      { path: combined, content: live === null ? "HTTP 502" : JSON.stringify({ statuses: [live] }) },
      { path: history, content: JSON.stringify([...(live === null || live === claim ? [] : [live]), claim, ...earlier]) }] },
    { when: `commits/${head}/statuses?per_page`, stdoutFile: history },
    { when: `commits/${head}/status`, stdoutFile: combined },
    { when: `pulls/${PR_NUMBER}/reviews`, stdout: "[]" },
    { when: "issues?labels=", stdout: "[]" },
    { when: "issue create", stdout: "https://github.com/craigoley/remudero/issues/77\n" },
    { when: `pulls/${PR_NUMBER}`, stdout: JSON.stringify({ number: PR_NUMBER, html_url: PR, state: "open", merged_at: null, body: BODY,
      head: { ref: "b", sha: head } }) },
    { when: "pr diff", stdout: DIFF },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "api ", stdout: "{}" },
  ], { kind: "t17032" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  const ledgerPath = join(root, "ledger.ndjson");
  const arms: string[] = [], disarms: string[] = [], said: string[] = [];
  try {
    const verdict = await withLiveWritesAllowed(() => reviewCommand.runReview(reviewHost(head), {
      owner: "craigoley", repo: "remudero", prUrl: PR, task: { id: TASK, files: ["changed.ts"], acceptance: [HOST_FAILED] },
      report: BODY, settingsFile: join(root, "settings.json"), config: { root, claudeBin: "/unused" },
      log: (step: string, extra: Record<string, unknown> = {}) => appendLedger(ledgerPath, { run_id: RUN, task_id: TASK, step, ...extra }),
      say: (line: string) => { said.push(line); }, account: (worker: unknown) => worker, readReviewReuseFacts: () => undefined,
      reviewerSpawnWorker: async () => reviewerSays("REVIEW_VERDICT 1: FAIL (a) the export is never read by any caller"),
      reviewerMount: { model: "sonnet", effort: "high", maxTurns: 10, contextBudget: 120_000 }, reviewerClockBoundMs: 120_000,
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
      headCheckoutDir: root, ledgerPath, runId: RUN, platform: scenario.platform ?? "darwin", releaseWithheldClaim: scenario.io,
      disarm: (url: string) => { disarms.push(url); return "not-armed"; },
      arm: (url: string) => { arms.push(url); return { armed: false, reason: "fixture" }; },
    } as never));
    const posts = shim.calls().filter(call => call.includes(`statuses/${head}`) && call.includes("context=remudero-review"))
      .map(call => ({ state: /state=(\S+)/.exec(call)![1]!, description: /description=(.*)$/s.exec(call)?.[1] ?? "" }));
    const rows = readLedgerLines(ledgerPath);
    assert.equal(posts[0]?.state, "pending", "fixture: the run claimed the head");
    assert.ok(posts[0]!.description.includes(`(owned by run ${RUN})`), "fixture: the claim names the run");
    return { verdict, posts, rows, arms, disarms, said, head, claim,
      refused: rows.find(row => row.step === "review.post_refused") };
  } finally {
    process.env.PATH = oldPath;
    rmSync(shim.dir, { recursive: true, force: true });
  }
}

type Withheld = Awaited<ReturnType<typeof withheldReview>>;

/** The `remudero-review` the run left on GitHub: its last post. */
const statusLeftBy = (run: Withheld): Status => status(20, run.posts.at(-1)!.state, run.posts.at(-1)!.description);

type Checks = "green" | "running" | "just started";
/** The fleet's ledger: no row of this PR, or a FAIL it delivered on an older head, with that head's unmet criterion. */
type FleetLedger = "no rows" | "older FAIL";

/** One pass of the fleet's sweep over the head: the real view producer and runSweep, with every action recorded. */
async function fleetPass(t: TestContext, live: Status, earlier: Status[], checks: Checks, fleet: FleetLedger) {
  const ledgerPath = join(ownedFixtureDir(t, "t17032-fleet").dir, "ledger.ndjson");
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const sha = "e1c78bcfcaa720e744ecd05513825c2ad9af0786", older = "549aca3975c000b5c292da3fde9db177b0ff3a39";
  if (fleet === "older FAIL") {
    appendLedger(ledgerPath, { run_id: "DAEMON-1797370000000-1", task_id: TASK, step: "review.posted", context: "remudero-review",
      state: "failure", ts: ago(120), pr_url: PR, head_sha: older, review_input_digest: review.reviewInputDigest(older, BODY),
      unmet_criteria: ["the hold lifts"], reasons: ["proof executed and FAILED"], decision_verdict: { state: "failure", summary: "FAIL",
        criteria: [{ claim: "the hold lifts", proof: "unit test: the hold lifts", met: false, reason: "proof executed and FAILED",
          proof_exec: "executed_fail" }] } } as unknown as LedgerLine);
  }
  const pull = { number: PR_NUMBER, html_url: PR, head: { ref: `run-${TASK}-1797369678381`, sha }, updated_at: ago(8), created_at: ago(300),
    body: BODY, auto_merge: null, state: "open" };
  const gate = checks === "green" ? { status: "completed", conclusion: "success" } : { status: "in_progress" };
  const [view] = await buildOpenPrViewsAsync("craigoley", "remudero", ledgerPath, {
    requiredContexts: () => ["ci-gate", "remudero-review"], readCiGateRequired: () => [], readMainPlan: () => ({ tasks: [], byId: new Map() }),
    assessPendingOwner: () => "active",
    fetchAsync: async (args) => {
      const path = args.at(-1)!;
      if (path.includes("state=open")) return [pull];
      if (path.includes(`commits/${sha}/statuses`)) return [live, ...earlier];
      if (path.includes("check-runs")) return { check_runs: [{ name: "ci-gate", ...gate, started_at: ago(checks === "just started" ? 0.5 : 10) }] };
      if (path.includes(`commits/${sha}/status`)) return { statuses: [live] };
      if (path.endsWith(`/pulls/${PR_NUMBER}`)) return { ...pull, mergeable: true, mergeable_state: "blocked" };
      return [];
    },
  });
  assert.equal(view?.headSha, sha, "fixture: the producer read the head");
  const acts: string[] = [];
  const act = (name: string) => () => { acts.push(name); };
  await runSweep([view!], { ledgerPath, runId: "sweep-t17032", now: () => now, rereadPrAtAct: (pr: unknown) => pr,
    arm: act("arm"), close: act("close"), dispatchFix: act("fix"), escalate: act("escalate"), postReview: act("review"),
    reviewerCodeRecovery: { loadedCodeSha: CODE, isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }) },
  } as unknown as SweepDeps, DEFAULT_SWEEP_POLICY);
  const disposed = readLedgerLines(ledgerPath).findLast(row => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER);
  assert.ok(disposed, "fixture: the sweep disposed the head");
  return { view: view!, acts, disposition: disposed.disposition, reason: String(disposed.reason) };
}

/** The FAIL stays withheld, as W1-T16871 withholds it. */
function assertStillWithheld(run: Withheld): void {
  assert.equal(run.verdict.state, "failure", "the computed verdict is a FAIL");
  assert.match(run.verdict.verdictWithheld ?? "", /^FAIL not posted from this darwin host: 1 unmet criterion proof/);
  assert.equal(run.refused?.reason, run.verdict.verdictWithheld, "the refusal row settles the run's claim on its own host");
  assert.ok(run.posts.every(post => post.state !== "success" && post.state !== "failure"), `no verdict is published: ${JSON.stringify(run.posts)}`);
  assert.deepEqual([run.arms, run.disarms], [[], []], "nothing is armed or disarmed");
}

/** The run left the status alone: its start claim is its only accepted post, and the row says why. */
function assertKept(run: Withheld, why: RegExp): void {
  assertStillWithheld(run);
  assert.deepEqual(run.posts.map(post => post.state), ["pending"], "only the start claim was posted");
  assert.equal(run.refused?.claim_released, false);
  assert.match(String(run.refused?.claim_kept), why);
  assert.ok(run.said.some(line => line.includes("claim was kept") && why.test(line)), run.said.join("\n"));
}

test("W1-T17032 criterion 1: a withheld review's claim is no longer live, and the fleet's next pass reviews the head", async t => {
  const run = await withheldReview(t);
  assertStillWithheld(run);
  const left = statusLeftBy(run);
  const pass = await fleetPass(t, left, [run.claim], "green", "no rows");
  assert.deepEqual(pass.acts, ["review"], `${left.state} "${left.description}" was disposed ${String(pass.disposition)}: ${pass.reason}`);
  assert.equal(run.refused?.claim_released, true);
  assert.ok(run.said.some(line => line.includes("claim was given back")), run.said.join("\n"));
  // The admitted review can claim the head: postReviewPending accepts the status the run left.
  const posts: string[] = [];
  const claimed = await review.postReviewPending({ owner: "craigoley", repo: "remudero", sha: run.head, taskId: TASK, runId: OTHER_RUN, prUrl: PR,
    ledgerPath: join(ownedFixtureDir(t, "t17032-claim").dir, "ledger.ndjson"), reviewInputDigest: review.reviewInputDigest(run.head, BODY),
    reviewEngineRevision: review.REVIEW_ENGINE_REVISION, fetchLifecycle: () => ({ merged: false, closed: false }),
    fetchStatus: () => ({ statuses: [left] }), post: (post) => { posts.push(`${post.state} ${post.description}`); } });
  assert.equal(claimed.posted, true, claimed.reason);
  assert.deepEqual(posts, [`pending remudero-review: review in progress (owned by run ${OTHER_RUN})`]);
  // Control: the claim left standing, as on origin/main, holds the same head.
  const held = await fleetPass(t, run.claim, [], "green", "no rows");
  assert.deepEqual([held.disposition, held.acts], ["wait", []], held.reason);
});

test("W1-T17032 criterion 2: the replacement names the host and the reason, is no verdict, and arms and fixes nothing", async t => {
  const run = await withheldReview(t);
  assertStillWithheld(run);
  assert.deepEqual(run.posts.map(post => post.state), ["pending", "error"], "the claim is replaced once, by a status that is no verdict");
  const left = statusLeftBy(run);
  assert.equal(left.description, "remudero-review: no verdict — FAIL not posted from this darwin host: 1 unmet criterion proof(s) failed outside the proof sandbox");
  assert.ok(left.description.length <= 140, "GitHub's description limit does not cut it");
  for (const checks of ["green", "running"] as const) {
    const pass = await fleetPass(t, left, [run.claim], checks, "older FAIL");
    assert.deepEqual(pass.acts, ["review"], `checks ${checks}: ${pass.reason}`);
  }
  // GitHub counts the required context as met only on success; the arm's own read of the head agrees.
  const green = await reviewCommand.readChecksGreenReviewedAtHead("craigoley", "remudero", run.head,
    (args) => args.at(-1)!.includes("check-runs") ? { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success" }] }
      : { statuses: [left] },
    async () => "ci-gate\nremudero-review\n");
  assert.equal(green, false, "the head does not read as reviewed");
});

test("W1-T17032 criterion 3: only this run's own live pending is replaced, and a posted verdict is unchanged", async t => {
  await t.test("another run's claim", async st => {
    assertKept(await withheldReview(st, { live: claimOf(OTHER_RUN, 11) }), new RegExp(`owned by run ${OTHER_RUN}, not this run`));
  });
  await t.test("an unread status", async st => {
    assertKept(await withheldReview(st, { live: null }), /the pending could not be replaced/);
  });
  await t.test("a pending that names no run", async st => {
    assertKept(await withheldReview(st, { live: status(11, "pending", "remudero-review: pending") }), /owned by run unreadable/);
  });
  await t.test("a terminal verdict that lands after the history was read", async st => {
    const read = (args: string[]) => args.at(-1)!.includes("/statuses?") ? [claimOf(RUN)] : { statuses: [status(12, "success", "remudero-review: PASS")] };
    assertKept(await withheldReview(st, { io: { read } }), /the live remudero-review is success, not this run's pending/);
  });
  await t.test("a failed post", async st => {
    const run = await withheldReview(st, { postFails: "gh: Validation Failed (HTTP 422)" });
    assertStillWithheld(run);
    assert.deepEqual(run.posts.map(post => post.state), ["pending", "error"], "one refused attempt, no retry of a permanent error");
    assert.equal(run.refused?.claim_released, false);
    assert.match(String(run.refused?.claim_kept), /could not be replaced: .*HTTP 422/s);
  });
  await t.test("a posted verdict", async st => {
    const run = await withheldReview(st, { platform: "linux" });
    assert.equal(run.verdict.verdictWithheld, undefined, "on Linux the FAIL is not withheld");
    assert.deepEqual(run.posts.map(post => post.state), ["pending", "failure"], "the FAIL replaces the claim, and nothing follows it");
    assert.equal(run.refused, undefined);
  });
});

/** {@link review.releaseWithheldReviewClaim} over an in-memory GitHub. */
async function giveBack(t: TestContext, over: Partial<Parameters<typeof review.releaseWithheldReviewClaim>[0]> & {
  history?: unknown; live?: Status; post?: (lockPath: string) => void } = {}) {
  const ledgerPath = join(ownedFixtureDir(t, "t17032-direct").dir, "ledger.ndjson");
  const lockPath = join(dirname(ledgerPath), "review-status-locks", `${TASK}.lock`);
  const { history, live, post, ...opts } = over;
  const posts: Array<{ state: string; description?: string }> = [];
  const reads: Array<{ path: string; locked: boolean; fresh: boolean }> = [];
  const kept = await review.releaseWithheldReviewClaim({ owner: "craigoley", repo: "remudero", sha: "d".repeat(40), taskId: TASK, runId: RUN,
    ledgerPath, withheld: "FAIL not posted from this darwin host: why; next", claimLost: async () => undefined, renewToken: async () => "renewed",
    io: {
      read: (args, options) => {
        reads.push({ path: args.at(-1)!, locked: existsSync(lockPath), fresh: options.fresh });
        return args.at(-1)!.includes("/statuses?") ? history === undefined ? [claimOf(RUN)] : history : { statuses: [live ?? claimOf(RUN)] };
      },
      post: (o) => { posts.push({ state: o.state, description: o.description }); post?.(lockPath); },
    }, ...opts });
  return { kept, posts, reads, lockPath };
}

test("W1-T17032 criterion 3: the live status is read and replaced under the review-status lock, and a takeover keeps it", async t => {
  let lockedAtPost = false;
  const released = await giveBack(t, { post: (lockPath) => { lockedAtPost = existsSync(lockPath); } });
  assert.equal(released.kept, undefined);
  assert.deepEqual(released.posts, [{ state: "error", description: "remudero-review: no verdict — FAIL not posted from this darwin host: why" }]);
  assert.deepEqual(released.reads.map(({ path, locked, fresh }) => [path.replace(/^.*commits\/d+\//, ""), locked, fresh]),
    [["statuses?per_page=100&page=1", true, true], ["status", true, true]], "the live status is the last read before the post");
  assert.equal(lockedAtPost, true, "the post runs under the lock");
  assert.equal(existsSync(released.lockPath), false, "the lock is released");

  const taken = await giveBack(t, { claimLost: async () => OTHER_RUN });
  assert.deepEqual([taken.kept, taken.posts, taken.reads], [`run ${OTHER_RUN} took this review over`, [], []]);

  const refused = await giveBack(t, { post: () => {
    throw Object.assign(new Error("post failed"), { stderr: "gh: Bad credentials (HTTP 401)" });
  } });
  assert.equal(refused.posts.length, 2, "one renewal, one retry");
  assert.match(refused.kept ?? "", /GitHub refused the renewed token/);

  // Another publisher in this process holds the lock: the claim is kept, and the lock stays its holder's.
  const dir = ownedFixtureDir(t, "t17032-lock").dir;
  const holder = await review.acquireReviewStatusLock(join(dir, "review-status-locks", `${TASK}.lock`));
  const blocked = await giveBack(t, { ledgerPath: join(dir, "ledger.ndjson"), lockOpts: { timeoutMs: 0, retryMs: 1 } });
  assert.match(blocked.kept ?? "", /the claim could not be given back/);
  assert.deepEqual([blocked.posts, blocked.reads], [[], []]);
  assert.ok(existsSync(join(dir, "review-status-locks", `${TASK}.lock`)));
  holder.release();
});

test("W1-T17032 criterion 4: an error status reads as no review yet, so the head is reviewed whether its checks are green or running", async t => {
  const error = status(20, "error", "remudero-review: no verdict — FAIL not posted from this darwin host");
  for (const fleet of ["no rows", "older FAIL"] as const) {
    for (const checks of ["green", "running"] as const) {
      const pass = await fleetPass(t, error, [claimOf(RUN)], checks, fleet);
      assert.equal(pass.view.reviewState, "none", `${fleet}, checks ${checks}`);
      assert.equal(pass.view.checksState, checks === "green" ? "green" : "pending", "the review context is no red check");
      assert.deepEqual([pass.disposition, pass.acts], ["post-review", ["review"]], `${fleet}, checks ${checks}: ${pass.reason}`);
    }
    const young = await fleetPass(t, error, [claimOf(RUN)], "just started", fleet);
    assert.deepEqual([young.disposition, young.acts], ["wait", []], "a head whose CI has only just started waits, as one with no review does");
  }
  // A failure is still a failed review: the sweep does with it exactly what it did.
  const failure = status(20, "failure", "remudero-review: FAIL");
  const fixed = await fleetPass(t, failure, [], "running", "older FAIL");
  assert.equal(fixed.view.reviewState, "failure");
  assert.deepEqual(fixed.acts, ["fix"], fixed.reason);
  assert.deepEqual((["error", "failure", "success", "pending"] as const).map(state => reviewStateFromRollup([{ context: "remudero-review", state: state.toUpperCase() }])),
    ["none", "failure", "success", "pending"]);
});

test("W1-T17032 criterion 5: a head whose history holds a success or a failure, or cannot be read, is not given back", async t => {
  await t.test("an earlier success, through runReview", async st => {
    assertKept(await withheldReview(st, { earlier: [status(3, "success", "remudero-review: PASS", 60)] }),
      /already has a success remudero-review in its history/);
  });
  for (const state of ["success", "failure"]) {
    const run = await giveBack(t, { history: [claimOf(RUN), status(3, state, "remudero-review: a verdict", 60)] });
    assert.deepEqual([run.kept, run.posts], [`this head already has a ${state} remudero-review in its history`, []]);
  }
  const unreadable: Array<[string, unknown]> = [["not a list", { message: "Server Error" }], ["an incomplete row", [claimOf(RUN), { id: 4 }]],
    ["a history that does not show the claim", []]];
  for (const [name, history] of unreadable) {
    const run = await giveBack(t, { history });
    assert.match(run.kept ?? "", /the claim could not be given back/, name);
    assert.deepEqual(run.posts, [], name);
  }
  // Another context's verdict, and an earlier give-back, are not a review verdict of this head.
  const repeated = await giveBack(t, { history: [claimOf(RUN), status(5, "error", "remudero-review: no verdict", 30),
    { ...status(4, "failure", "blocked", 40), context: "security-merge-policy" }] });
  assert.deepEqual([repeated.kept, repeated.posts.map(post => post.state)], [undefined, ["error"]]);
});
