/**
 * W1-T12053: a verdict whose status post failed waits in the outbox, and the next pass posts it. The review command ignored
 * that answer: it ran a full reviewer again after the kept verdict was posted, and again while its post kept failing.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimProofRecheck, REVIEW_EXIT_CAUSE_FLAG, REVIEW_INFLIGHT_DIR, reviewCommand, runReview, type ReviewCommandDeps,
  type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { postReviewPending, postReviewStatusGuarded, reviewInputDigest, reviewOutboxEntryPath, type PostReviewPendingOpts,
  type ReviewVerdict } from "#src/lib/review.js";
import type { ReviewerCodeFreshness } from "#src/lib/self-sync.js";
import { readLedgerLines } from "#src/lib/status.js";
import { reviewOfHeadRunningHere } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PR_NUMBER = 17494;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const KEY = `PR-${PR_NUMBER}`;
const BODY = "## Acceptance\n- it works | grep: review in src/lib/review.ts\n";
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const INPUT = reviewInputDigest(HEAD, BODY);
const DECISION = `sha256:${"d".repeat(64)}`;
const CODE = "c".repeat(40);
const FRESH: ReviewerCodeFreshness = { status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" };
const EARLIER_RUN = "review-PR17494-1794264570958";
const NO_CREDENTIAL = "gh: no credential in this process";
const refuse = (): never => { throw new Error(NO_CREDENTIAL); };

const verdictOf = (state: "success" | "failure"): ReviewVerdict => ({
  state, criteria: [{ claim: "it works", proof: "grep: review in src/lib/review.ts", met: state === "success", reason: "the proof ran",
    proof_exec: state === "success" ? "executed_pass" : "executed_fail" }],
  testTheater: false, summary: `remudero-review: ${state}`, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
});

/** An earlier review's verdict, kept in the outbox because its status post failed. */
async function keepVerdict(ledgerPath: string, state: "success" | "failure", at: { decision?: string } = { decision: DECISION }): Promise<void> {
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const verdict = verdictOf(state);
  const result = await postReviewStatusGuarded({
    owner: "craigoley", repo: "remudero", sha: HEAD, state, description: verdict.summary, verdict, taskId: KEY, evidence: "executed",
    ledgerPath, runId: EARLIER_RUN, prUrl: PR_URL, reviewInputDigest: INPUT, reviewDecisionDigest: at.decision, reviewerCodeFreshness: FRESH,
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }), semanticJudgement: { reviewerOutcome: "success" },
    fetchLifecycle: () => ({ merged: false, closed: false, reviewInputDigest: INPUT }), post: refuse,
  });
  assert.equal(result.posted, false);
  assert.ok(existsSync(reviewOutboxEntryPath(ledgerPath, PR_URL, INPUT)), "setup: the verdict is in the outbox");
}

/** The real pending step, with GitHub replaced. */
function pendingStep(posts: string[], comments: string[], post: (state: string) => void = () => {}) {
  return (opts: PostReviewPendingOpts) => postReviewPending({ ...opts,
    fetchLifecycle: () => ({ merged: false, closed: false, reviewInputDigest: INPUT }), fetchStatus: () => ({ statuses: [] }),
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }), judgeReviewerCode: async () => FRESH,
    commentDeps: { fetchNewestReview: () => undefined, postReview: (_url, body) => { comments.push(body); } },
    post: (status) => { post(status.state); posts.push(status.state); } });
}

const commandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined, reviewWorktreeAsync: { fetch: () => {} },
  materializeReviewWorktree: refuse, realDeps: refuse, reviewPostedDescription: () => "fixture",
  liveWorkerRunIds: new Set<string>(), reviewWorkerLockId: (id: string) => `fixture-${id}`,
} as unknown as ReviewCommandHost;

/** One `rmd review` of the head. `kept` is the verdict that waits; `post` is GitHub's answer to a status. */
async function command(t: TestContext, given: { kept?: "success" | "failure"; decision?: string; root?: string; post?: (state: string) => void }) {
  const root = given.root ?? ownedFixtureDir(t, "w12053-command").dir;
  const ledgerPath = join(root, "state", "ledger.ndjson");
  if (given.kept !== undefined) await keepVerdict(ledgerPath, given.kept, "decision" in given ? { decision: given.decision } : undefined);
  mkdirSync(join(root, "state"), { recursive: true });
  const posts: string[] = [], comments: string[] = [], phases: string[] = [], armed: string[] = [], said: string[] = [];
  let reviewers = 0;
  const exitDir = mkdtempSync(join(tmpdir(), "rmd-review-exit-"));
  t.after(() => rmSync(exitDir, { recursive: true, force: true }));
  const causeFile = join(exitDir, "cause");
  const before = existsSync(ledgerPath) ? readLedgerLines(ledgerPath).length : 0;
  t.mock.method(console, "log", (line: string) => { said.push(line); });
  const code = await reviewCommand(commandHost, "codex/w12053", ["--repo", "craigoley/remudero", REVIEW_EXIT_CAUSE_FLAG, causeFile], {
    fetchView: async () => ({ headRefOid: HEAD, headRefName: "codex/w12053", number: PR_NUMBER, url: PR_URL, body: BODY }),
    fetchHead: () => {}, onPhase: (phase) => { phases.push(phase); },
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    postReviewPending: pendingStep(posts, comments, given.post),
    arm: ((prUrl: string) => { armed.push(prUrl); return "armed"; }) as ReviewCommandDeps["arm"],
    materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
    runReview: (async () => { reviewers++; return { ...verdictOf("success"), headSha: HEAD, reviewerOutcome: "success" }; }) as never,
    postStatus: (async () => ({ posted: true })) as never,
  });
  t.mock.restoreAll();
  const locks = join(root, "state", "inflight", REVIEW_INFLIGHT_DIR);
  return { root, ledgerPath, code, posts, comments, phases, armed, reviewers, said: said.join("\n"),
    cause: existsSync(causeFile) ? readFileSync(causeFile, "utf8") : "", rows: readLedgerLines(ledgerPath).slice(before),
    locks: existsSync(locks) ? readdirSync(locks).filter((name) => name.endsWith(".lock")) : [],
    headHeld: reviewOfHeadRunningHere({ prNumber: PR_NUMBER, headSha: HEAD, prUrl: PR_URL, taskId: undefined, reviewInputDigest: INPUT }) };
}

test("W1-T12053 criterion 1: a posted kept verdict ends the review command as that verdict, and no reviewer starts", async (t) => {
  const pass = await command(t, { kept: "success" });
  assert.equal(pass.reviewers, 0, "no reviewer starts after the kept verdict is posted");
  assert.deepEqual([pass.posts, pass.comments.length], [["success"], 1], "the kept verdict and its comment are all that is posted");
  assert.equal(pass.code, 0, "the caller is told what the verdict says");
  assert.deepEqual(pass.armed, [PR_URL], "a kept pass is armed as a fresh one is");
  assert.deepEqual(pass.phases.filter((phase) => phase === "posted"), ["posted"], "its review slot is freed at the post");
  assert.match(pass.said, /not reviewed again — posted the success verdict run review-PR17494-1794264570958 computed/);
  assert.deepEqual([pass.locks, pass.headHeld], [[], false], "the review lock and the head are released");
  assert.equal(pass.rows.filter((row) => row.step === "review.posted").length, 1);

  const fail = await command(t, { kept: "failure" });
  assert.deepEqual([fail.reviewers, fail.posts, fail.code, fail.armed], [0, ["failure"], 1, []]);
  assert.match(fail.cause, /verdict-failure/, "the parent reads a posted failure, not a lost review");

  // An entry with no decision digest leaves no review.posted row to read the verdict from.
  const unread = await command(t, { kept: "success", decision: undefined });
  assert.deepEqual([unread.reviewers, unread.posts, unread.code, unread.armed], [0, ["success"], 2, []]);
  assert.match(unread.cause, /review-claim-held/);

  const none = await command(t, {});
  assert.deepEqual([none.reviewers, none.posts, none.code], [1, ["pending"], 0], "control: with no kept verdict the reviewer runs");
});

test("W1-T12053 criterion 2: a kept verdict that is still held ends the review command with its reason, and no reviewer starts", async (t) => {
  const held = await command(t, { kept: "success", post: refuse });
  assert.equal(held.reviewers, 0, "no reviewer starts while the verdict is held");
  assert.deepEqual([held.posts, held.armed], [[], []]);
  assert.equal(held.code, 2, "the caller is told that no verdict was posted");
  assert.match(held.cause, /review-claim-held/, "the parent reads a review with nothing to post, not a defect");
  const [row] = held.rows.filter((line) => line.step === "review.stood_down");
  assert.match(String(row?.reason), /^a kept verdict is still held: the outbox verdict's post failed again: .*no credential/);
  assert.deepEqual([row?.head_sha, row?.pr_url, row?.review_input_digest], [HEAD, PR_URL, INPUT]);
  assert.match(held.said, /not reviewed — a kept verdict is still held: the outbox verdict's post failed again/);
  assert.deepEqual([held.locks, held.headHeld], [[], false], "the review lock and the head are released");
  assert.ok(existsSync(reviewOutboxEntryPath(held.ledgerPath, PR_URL, INPUT)), "the verdict still waits");

  const repaired = await command(t, { root: held.root });
  assert.deepEqual([repaired.reviewers, repaired.posts, repaired.code], [0, ["success"], 0], "the next pass posts it once the host is repaired");
});

// ── runReview, which the run lane and the fix lane call directly ─────────────────────────────────────────────────

const lane = { attributeWorkerStreamEvent: (event: unknown) => event, ledgeredNonDispatchSpawn: (_lane: string, raw: unknown) => raw,
  lintPlanForReview: refuse, reviewPostedDescription: (verdict: ReviewVerdict) => verdict.summary, reviewerClockBoundMs: () => 60_000 };

type Direct = { kept: "success" | "failure"; decision?: string; post?: (state: string) => void };
async function direct(t: TestContext, given: Direct) {
  const root = ownedFixtureDir(t, "w12053-direct").dir;
  const ledgerPath = join(root, "state", "ledger.ndjson");
  await keepVerdict(ledgerPath, given.kept, "decision" in given ? { decision: given.decision } : undefined);
  const posts: string[] = [];
  let reviewers = 0;
  const { result: verdict, calls } = await shimmed([{ when: "api ", stdout: "{}" }], () => runReview(
    { ...lane, readHeadShaRest: () => HEAD } as unknown as ReviewCommandHost, {
      owner: "craigoley", repo: "remudero", prUrl: PR_URL, task: { id: KEY, acceptance: [] }, report: BODY, reviewInputBody: BODY,
      settingsFile: join(root, "settings.json"), config: { claudeBin: "/bin/true", root } as Config, say: () => {},
      log: (step, extra = {}) => void appendLedger(ledgerPath, { run_id: "run-1", task_id: KEY, step, ...extra }),
      account: (r: WorkerResult) => r, reviewerSpawnWorker: async () => { reviewers++; return refuse(); },
      postReviewPendingFn: pendingStep(posts, [], given.post), ledgerPath, runId: "run-1",
    }));
  return { verdict, posts, reviewers, calls, rows: readLedgerLines(ledgerPath).filter((row) => row.run_id === "run-1") };
}

/** Runs `work` with `gh` answered from `routes`, and returns the calls it made. */
async function shimmed<T>(routes: Parameters<typeof withGhShim>[0], work: () => Promise<T>): Promise<{ result: T; calls: string[] }> {
  let done: { result: T; calls: string[] } | undefined;
  await withGhShim(routes, async (shim) => { done = { result: await withLiveWritesAllowed(work), calls: shim.calls() }; });
  return done!;
}

test("W1-T12053 criterion 1: a review started by another lane returns the kept verdict it posted", async (t) => {
  for (const kept of ["success", "failure"] as const) {
    const run = await direct(t, { kept });
    assert.deepEqual([run.verdict.state, run.verdict.verdictWithheld, run.verdict.headSha, run.verdict.reviewerOutcome,
      run.verdict.reviewDecisionDigest, run.verdict.decisionDisposition], [kept, undefined, HEAD, "success", DECISION, "replayed"]);
    assert.deepEqual([run.posts, run.reviewers, run.calls], [[kept], 0, []], "nothing is read or run after the kept verdict");
  }
});

test("W1-T12053 criterion 2: a review started by another lane withholds its verdict while a kept one is held", async (t) => {
  const run = await direct(t, { kept: "failure", post: refuse });
  assert.deepEqual([run.verdict.state, run.verdict.reviewerOutcome], ["pending", "not_attempted_verdict_kept"]);
  assert.match(String(run.verdict.verdictWithheld), /^a kept verdict is still held: the outbox verdict's post failed again/);
  assert.deepEqual([run.reviewers, run.calls], [0, []]);
  assert.equal(run.rows.find((row) => row.step === "review.stood_down")?.reason, run.verdict.verdictWithheld);
  const unread = await direct(t, { kept: "success", decision: undefined });
  assert.match(String(unread.verdict.verdictWithheld), /^a kept verdict was posted, but its row could not be read back: posted the success/);
});

test("W1-T12053 criterion 1: a proof re-check stands down when its pending step settled a kept verdict", async (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "w12053-recheck").dir, "state", "ledger.ndjson");
  await keepVerdict(ledgerPath, "success");
  // The post reached GitHub before its process ended, so the pending step settles it without another status.
  const path = reviewOutboxEntryPath(ledgerPath, PR_URL, INPUT);
  const entry = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...entry, posting: true }));
  const live = { context: "remudero-review", state: "success", description: entry.description, created_at: new Date().toISOString() };
  const { result: claim, calls } = await shimmed([
    { when: `commits/${HEAD}/status`, stdout: JSON.stringify({ statuses: [live] }) },
    { when: `pulls/${PR_NUMBER}/reviews`, stdout: "[]" },
    { when: `pulls/${PR_NUMBER}`, stdout: JSON.stringify({ state: "open", merged: false, head: { sha: HEAD }, body: BODY }) },
  ], () => claimProofRecheck({ owner: "craigoley", repo: "remudero", prNumber: PR_NUMBER, prUrl: PR_URL, headSha: HEAD, taskId: KEY,
    runId: `review-PR${PR_NUMBER}-2`, ledgerPath, reviewInputDigest: INPUT }));
  assert.match(String(claim.standDown), /^settled the success verdict run review-PR17494-1794264570958 computed/);
  assert.equal(calls.filter((call) => call.includes("state=")).length, 0, "no status replaces the kept one");
});

// ── the comment that travels with a kept verdict ─────────────────────────────────────────────────────────────────

const REASON = "the retry reuses the refused token";

/** The real runReview of one failing change. `refused` makes GitHub refuse its terminal status. */
async function failingReview(t: TestContext, catalog: "ops" | "public", refused: boolean) {
  const root = ownedFixtureDir(t, "w12053-comment").dir;
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(join(root, "settings.json"), "{}");
  const head = gitRepo({ scope: t, kind: "w12053-head" });
  writeFileSync(join(head.dir, "x.ts"), "export const x = 1;\n");
  head.git("add", "x.ts");
  head.git("commit", "-qm", "x");
  const headSha = head.git("rev-parse", "HEAD");
  const pull = { number: PR_NUMBER, html_url: PR_URL, updated_at: "t", body: BODY, state: "open", merged: false, head: { ref: "b", sha: headSha } };
  const path = reviewOutboxEntryPath(ledgerPath, PR_URL, reviewInputDigest(headSha, BODY));
  const readEntry = () => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> : undefined;
  // What the outbox holds while the status post runs: a process that ends there leaves exactly that behind.
  const seen: Array<Record<string, unknown>> = [];
  const watch = setInterval(() => { const now = readEntry(); if (now?.posting === true) seen.push(now); }, 10);
  t.after(() => clearInterval(watch));
  const { calls } = await shimmed([
    ...(refused ? [{ when: "context=remudero-review -f state=failure", stderr: "HTTP 422 invalid status", exit: 1, delaySeconds: 1 }] : []),
    { when: "/statuses?", stdout: "[[]]" }, { when: "/reviews?", stdout: "[]" }, { when: "/commits/", stdout: '{"statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify(pull) }, { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "pr diff", stdout: "diff --git a/x.ts b/x.ts\n+++ b/x.ts\n@@\n+export const x = 1;\n" }, { when: "api ", stdout: "{}" },
  ], () => runReview({ ...lane, readHeadShaRest: () => headSha } as unknown as ReviewCommandHost, {
    owner: "craigoley", repo: "remudero", prUrl: PR_URL, platform: "linux",
    task: { id: KEY, catalog, acceptance: [{ claim: "the change ships", proof: "grep: export const y in x.ts" }] },
    report: BODY, reviewInputBody: BODY, settingsFile: join(root, "settings.json"), config: { claudeBin: "/bin/true", root } as Config,
    log: (step, extra = {}) => void appendLedger(ledgerPath, { run_id: "run-1", task_id: KEY, step, ...extra }),
    say: () => {}, account: (r: WorkerResult) => r, reviewerMount: { model: "m", effort: "medium", maxTurns: 400, contextBudget: 120000 },
    reviewerSpawnWorker: async () => ({ sessionId: "s", text: `REVIEW_VERDICT 1: FAIL — ${REASON}`, blocks: [], stderr: "",
      exit: { kind: "exit", code: 0 }, costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [], model: "m", effort: "medium",
      provider: "claude", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
      qualitySuspect: false, subtype: "success", isError: false, apiError: false }) as WorkerResult,
    headCheckoutDir: head.dir, ledgerPath, runId: "run-1", arm: () => "armed" as const, disarm: () => "not-armed" as const,
    reviewerCodeFreshness: () => FRESH, landReviewFindings: async () => ({ landed: false, files: [], refused: [] }) as never,
  }));
  clearInterval(watch);
  const log = calls.join("\n"); // a comment holds newlines, so its call spans several recorded lines
  return { ledgerPath, headSha, seen, entry: readEntry(), comment: /\/reviews -f body=(.*?) -f event=COMMENT/s.exec(log)?.[1],
    status: /state=failure -f description=(.*)/.exec(log)?.[1] };
}

/** The two reviews judge two commits, and the shim's log drops blank lines. */
const sameHead = (text: unknown, headSha: string): string =>
  String(text).replaceAll(headSha, "HEAD").replace(/input=\S+/, "input=INPUT").replace(/\n+/g, "\n");

test("W1-T12053 criterion 3: a verdict whose post failed keeps the comment and status its review would have posted", async (t) => {
  for (const catalog of ["public", "ops"] as const) {
    const posted = await failingReview(t, catalog, false);
    const kept = await failingReview(t, catalog, true);
    assert.ok(posted.comment !== undefined && posted.status !== undefined, `${catalog}: setup: a status that is accepted is followed by the comment`);
    assert.equal(posted.entry, undefined, `${catalog}: a posted verdict leaves no entry`);
    assert.equal(kept.comment, undefined, `${catalog}: setup: the refused status posts no comment`);
    assert.equal(sameHead(kept.entry?.comment_body, kept.headSha), sameHead(posted.comment, posted.headSha), `${catalog}: the same comment waits`);
    assert.equal(kept.entry?.description, posted.status, `${catalog}: the same status waits`);

    assert.ok(kept.seen.length > 0, `${catalog}: setup: the entry was read while the status post ran`);
    assert.deepEqual(kept.seen.filter((entry) => entry.comment_body !== kept.entry?.comment_body || entry.description !== posted.status), [],
      `${catalog}: a review cut at its post leaves the same`);

    const comments: string[] = [], statuses: Array<string | undefined> = [];
    const later = (runId: string, post: (status: { description?: string }) => void): ReturnType<typeof postReviewPending> => postReviewPending({
      owner: "craigoley", repo: "remudero", sha: kept.headSha, taskId: KEY, runId, ledgerPath: kept.ledgerPath, prUrl: PR_URL, reviewInputDigest: reviewInputDigest(kept.headSha, BODY),
      fetchLifecycle: () => ({ merged: false, closed: false }), readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      judgeReviewerCode: async () => FRESH, post,
      commentDeps: { fetchNewestReview: () => undefined, postReview: (_url, body) => { comments.push(body); } } });
    assert.equal((await later("run-2", () => { throw new Error("HTTP 422 invalid status"); })).outbox, "held", `${catalog}: setup: the later post fails too`);
    assert.equal((await later("run-3", (status) => { statuses.push(status.description); })).outbox, "posted");
    assert.deepEqual([statuses, comments], [[posted.status], [kept.entry?.comment_body]], `${catalog}: the later post carries both`);
    assert.equal([...statuses, ...comments].some((text) => text?.includes(REASON) || text?.includes("export const y")), catalog === "public",
      `${catalog}: only a public task's reasons are public`);
  }
});

test("W1-T12053 criterion 3: a verdict whose comment can't be built is not kept, so its full reasons never wait to be posted", async (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "w12053-drop").dir, "state", "ledger.ndjson");
  const keep = (commentBody: () => string) => postReviewStatusGuarded({ owner: "craigoley", repo: "remudero", sha: HEAD, state: "failure",
    description: REASON, taskId: KEY, evidence: "executed", ledgerPath, runId: "run-1", prUrl: PR_URL, reviewInputDigest: INPUT,
    reviewDecisionDigest: DECISION, reviewerCodeFreshness: FRESH, outboxBeforePost: true, commentBody, verdict: verdictOf("failure"),
    fetchLifecycle: () => ({ merged: false, closed: false }), readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
    post: () => { throw new Error("HTTP 422 invalid status"); } });
  await keep(() => { throw new Error("no comment"); });
  assert.equal(existsSync(reviewOutboxEntryPath(ledgerPath, PR_URL, INPUT)), false);
  await keep(() => "the public comment");
  assert.match(readFileSync(reviewOutboxEntryPath(ledgerPath, PR_URL, INPUT), "utf8"), /"comment_body":"the public comment"/, "control: the same verdict is kept");
});

test("W1-T12053 criterion 3: an ops verdict whose replay failed to post keeps no private reason either", async (t) => {
  const root = ownedFixtureDir(t, "w12053-replay").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: "fixture/ops", kinds: [] }));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const body = "Remudero-Task: W1-T900053", digest = reviewInputDigest(HEAD, body);
  const criteria = [{ claim: "it works", proof: "grep: review in src/lib/review.ts" }];
  const task = { id: "W1-T900053", title: "t", repo: "remudero", files: ["x.ts"], acceptance: criteria, sourcePath: "ops:plan/tasks.d/a.yaml" };
  const failed = verdictOf("failure");
  const replayed = { ...failed, criteria: [{ ...failed.criteria[0]!, reason: REASON }], summary: REASON, headSha: HEAD,
    reviewerOutcome: "success", reviewDecisionDigest: DECISION, decisionDisposition: "replayed" };
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  await shimmed([{ when: "state=failure", stderr: "HTTP 422 invalid status", exit: 1 }, { when: "api ", stdout: "{}" }], () => reviewCommand(
    { ...commandHost, reviewPostedDescription: () => REASON } as ReviewCommandHost, "run-W1-T900053-1", ["--repo", "craigoley/remudero"], {
      fetchView: async () => ({ headRefOid: HEAD, headRefName: "run-W1-T900053-1", number: PR_NUMBER, url: PR_URL, body }),
      fetchHead: () => {}, loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
      taskLookup: { opsSnapshot: { outcome: "ok", counts: {}, plan: { tasks: [task], byId: new Map([[task.id, task]]) } } as never },
      postReviewPending: (async () => ({ posted: true })) as never, reviewerCodeFreshness: () => FRESH,
      materialize: (() => ({ worktreePath: undefined, failure: { errorClass: "test", message: "fixture" } })) as never,
      runReview: (async () => replayed) as never,
      postStatus: (opts) => postReviewStatusGuarded({ ...opts, fetchLifecycle: () => ({ merged: false, closed: false }),
        fetchCurrentStatus: undefined, fetchCurrentStatusEntry: undefined, readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }) }),
    }));
  const entry = JSON.parse(readFileSync(reviewOutboxEntryPath(ledgerPath, PR_URL, digest), "utf8")) as Record<string, unknown>;
  assert.equal(entry.state, "failure", "setup: the refused replay is in the outbox");
  assert.equal(`${entry.description} ${entry.comment_body}`.includes(REASON), false, "its public text names no private reason");
  assert.match(String(entry.comment_body), /detailed evidence retained on host/);
});
