/**
 * W1-T11847 — a material reviewer-code advance queues exactly one fresh review per affected open PR, and old
 * reviewer-code evidence cannot gate a merge. The judge is the production `reviewerCodeJudge` over a real git
 * history; GitHub is a PATH-shim `gh`, so the pending post, the status reads and the lifecycle read are the
 * production paths. Nothing here asserts a cause for the #17209 failure of 2026-11-08: its reviewer-code sha and
 * run identity were never recorded, which is the gap this task closes.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { REVIEW_PASS_SPARED_STEP, reviewerCodeJudge, type ReviewerCodeFreshness } from "#src/lib/self-sync.js";
import {
  drainReviewOutbox, judgeReview, postReviewStatusGuarded, reviewCodeShaFromDescription, reviewDescriptionWithCodeProvenance,
  reviewOutboxEntryPath, REVIEWER_CODE_ADVANCED, type ReviewVerdict,
} from "#src/lib/review.js";
import {
  DEFAULT_SWEEP_POLICY, REVIEW_REQUEUED_STEP, REVIEW_STATUS_RESTORED_STEP, runSweep, type OpenPrView, type ReviewDispatchMode,
  type SweepDeps,
} from "#src/lib/sweep.js";
import {
  buildSweepEffects as commandEffects, reviewerCodeAdvanceFor, withReviewerCodeMergeProbe, type SweepCommandHost,
} from "#src/cli/commands/sweep.js";
// @ts-expect-error — plain .mjs script with no type declarations
import { attest } from "#scripts/merge-queue-review-attest.mjs";
import { ghShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { makeTempDir } from "#src/lib/tmp.js";

const OWNER = "acme";
const REPO = "scratch";
const PR = 17901;
const URL = `https://github.com/${OWNER}/${REPO}/pull/${PR}`;
const TASK = "W1-T90001";
const HEAD = "d".repeat(40);
const DIGEST = "v2:t11847";
const CRITERION = { claim: "W1-T11847 the thing works", proof: "grep: W1-T11847 in src/x.ts" };
const DIFF = "diff --git a/src/x.ts b/src/x.ts\n+W1-T11847\n";

/** A history with the reviewer code, an unrelated (docs) advance, then a review-path advance. */
function codeHistory(): { dir: string; code: string; immaterial: string; material: string } {
  const repo = gitRepo({ kind: "t11847-code" });
  const commit = (path: string, text: string): string => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", path);
    return repo.git("rev-parse", "HEAD");
  };
  commit("docs/a.md", "a\n");
  const code = commit("src/lib/review.ts", "export const v = 1;\n");
  const immaterial = commit("docs/a.md", "b\n");
  const material = commit("src/lib/review.ts", "export const v = 2;\n");
  return { dir: repo.dir, code, immaterial, material };
}
const HISTORY = codeHistory();

function judgeAt(mainSha: string, history: { dir: string } = HISTORY): (sha: unknown) => Promise<ReviewerCodeFreshness> {
  return reviewerCodeJudge(() => ({ status: "fresh", codeSha: mainSha, originMainSha: mainSha, advance: "none" }), history.dir);
}

function verdict(state: "success" | "failure" = "success"): ReviewVerdict {
  const judged = judgeReview([CRITERION], { diff: DIFF, report: "W1-T11847 the thing works.", headCheckoutDir: "/head", execProof: () => "pass" });
  return { ...judged, state };
}

function shim(t: TestContext, over: { lifecycle?: "open" | "closed"; liveState?: string } = {}) {
  const routes: GhShimRoute[] = [
    { when: "/statuses?", stdout: "[[]]\n" },
    { when: `commits/${HEAD}/status`, stdout: JSON.stringify({ sha: HEAD, statuses: [{ context: "remudero-review",
      state: over.liveState ?? "success", description: "remudero-review: PASS" }] }) + "\n" },
    { when: "statuses/", stdout: "{}\n" },
    { when: `pulls/${PR}`, stdout: JSON.stringify({ state: over.lifecycle ?? "open", merged: false, head: { sha: HEAD } }) + "\n" },
  ];
  const gh = ghShim(routes, { kind: "t11847-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const posts = (): string[] => gh.calls().filter((call) => call.includes(`statuses/${HEAD}`));
  return { posts };
}

function sweepFixture(t: TestContext, mainSha: string, over: Partial<OpenPrView> = {},
  at: { history?: { dir: string; code: string }; ledgerPath?: string } = {}) {
  const history = at.history ?? HISTORY;
  const ledgerPath = at.ledgerPath ?? join(makeTempDir("t11847-sweep"), "ledger.ndjson");
  // W1-T14577: the sweep's clock and the last activity both come from the test clock, 90 minutes apart, so the
  // activity never ages toward sweep.staleDays as real time passes.
  const now = Date.now();
  const pr: OpenPrView = {
    prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "success",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now - 90 * 60_000).toISOString(), ...over,
  };
  const reviews: ReviewDispatchMode[] = [];
  const armed: number[] = [];
  let onReview: () => void = () => undefined;
  const advance = reviewerCodeAdvanceFor({ owner: OWNER, repo: REPO, ledgerPath, runId: "sweep-t11847" }, judgeAt(mainSha, history));
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-t11847", now: () => now, reviewerCodeAdvance: advance,
    arm: (view) => { armed.push(view.prNumber); }, close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: (_pr, mode = { kind: "full-review" }) => { reviews.push(mode); onReview(); },
  };
  const deliver = (row: Record<string, unknown> = {}) => appendLedger(ledgerPath, {
    run_id: "review-original", task_id: TASK, step: "review.posted", state: "success", pr_url: URL, head_sha: HEAD,
    review_input_digest: DIGEST, decision_verdict: verdict(), reviewer_code_sha: history.code, reviewer_outcome: "success", ...row,
  });
  const run = async (view: OpenPrView = pr) => {
    await withLiveWritesAllowed(() => runSweep([view], deps, DEFAULT_SWEEP_POLICY));
    return readLedgerLines(ledgerPath).findLast((row) => row.step === "sweep.disposed");
  };
  const requeues = () => readLedgerLines(ledgerPath).filter((row) => row.step === REVIEW_REQUEUED_STEP && row.reason === REVIEWER_CODE_ADVANCED);
  return { pr, reviews, armed, deliver, run, requeues, ledgerPath, setOnReview: (fn: () => void) => { onReview = fn; } };
}

test("W1-T11847: terminal review provenance is full in the ledger and visible status", async (t) => {
  const code = HISTORY.code;
  const long = "remudero-review: PASS — ".repeat(12);
  const described = reviewDescriptionWithCodeProvenance(long, code);
  assert.ok(described.length <= 140, described);
  assert.ok(described.endsWith(`[review code ${code}]`), described);
  assert.equal(reviewCodeShaFromDescription(described), code);
  assert.equal(reviewDescriptionWithCodeProvenance(described, code), described, "re-applying the provenance never doubles it");
  assert.equal(reviewCodeShaFromDescription(`remudero-review: PASS [review code ${code.slice(0, 12)}]`), undefined, "a 12-character sha is incomplete");
  assert.equal(reviewCodeShaFromDescription("remudero-review: PASS"), undefined, "a legacy status names no sha");

  const dir = makeTempDir("t11847-post");
  const posted: Array<{ state: string; description?: string; sha: string }> = [];
  const result = await postReviewStatusGuarded({
    owner: OWNER, repo: REPO, sha: HEAD, state: "success", description: "remudero-review: PASS", taskId: TASK,
    evidence: "executed", ledgerPath: join(dir, "ledger.ndjson"), runId: "review-t11847", prUrl: URL,
    reviewerCodeFreshness: { status: "fresh", codeSha: code, originMainSha: code, advance: "none" },
    readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
    fetchLifecycle: () => ({ merged: false, closed: false }),
    post: (status) => { posted.push(status); },
  });
  assert.equal(result.posted, true, result.reason);
  assert.equal(posted[0]?.sha, HEAD, "the status binds the exact PR head");
  assert.equal(reviewCodeShaFromDescription(posted[0]?.description), code);

  // The sweep's verdict reuse writes a review.posted row of its own; it keeps the full sha of the code that judged it.
  const reuse = adapterFixture(t, { reviewer_code_sha: code }, code);
  await withLiveWritesAllowed(() => reuse.effects.postReview!(reuse.pr, { kind: "reuse", judgedHeadSha: "e".repeat(40) }));
  const row = readLedgerLines(reuse.ledgerPath).findLast((r) => r.step === "review.posted" && r.review_reused === true);
  assert.ok(row, JSON.stringify(reuse.calls));
  assert.equal(row.head_sha, HEAD);
  assert.equal(row.reviewer_code_sha, code);
  assert.match(reuse.posts().join("\n"), new RegExp(`review code ${code}`));
});

test("W1-T11847: one reviewer-code advance posts pending and admits one review", async (t) => {
  const gh = shim(t);
  const f = sweepFixture(t, HISTORY.material);
  f.deliver();
  f.setOnReview(() => {
    assert.equal(gh.posts().filter((call) => call.includes("state=pending")).length, 1, "pending is posted before the review is admitted");
    // The admitted review is still judging: its own pending row is the newest review row for this head.
    appendLedger(f.ledgerPath, { run_id: "review-fresh", task_id: TASK, step: "review.posted", state: "pending", pr_url: URL,
      head_sha: HEAD, review_input_digest: DIGEST, decision_verdict: { ...verdict(), state: "pending" } });
  });
  const first = await f.run();
  assert.equal(first?.disposition, "post-review", JSON.stringify(first));
  assert.deepEqual(f.reviews.map((mode) => mode.kind), ["full-review"]);
  const [requeue] = f.requeues();
  assert.equal(f.requeues().length, 1);
  assert.equal(requeue?.pr_url, URL);
  assert.equal(requeue?.head_sha, HEAD);
  assert.equal(requeue?.judged_reviewer_code_sha, HISTORY.code);
  assert.equal(requeue?.origin_main_sha, HISTORY.material);
  assert.equal(requeue?.requeue_key, `${URL}|${HEAD}|${HISTORY.code}`);

  for (let pass = 0; pass < 2; pass++) await f.run({ ...f.pr, reviewState: "pending" });
  assert.equal(f.requeues().length, 1, "repeated sweeps of the same URL, head and code sha add no requeue");
  assert.equal(f.reviews.length, 1, "repeated sweeps enqueue no duplicate review");
  assert.equal(gh.posts().length, 1, "repeated sweeps post no second status");
});

test("W1-T11847: failure becomes pending before the only fresh terminal review", async (t) => {
  const gh = shim(t, { liveState: "failure" });
  const f = sweepFixture(t, HISTORY.material, { reviewState: "failure", unmetCriteria: verdict("failure").criteria });
  f.deliver({ state: "failure", decision_verdict: verdict("failure") });
  f.setOnReview(() => appendLedger(f.ledgerPath, { run_id: "review-fresh", task_id: TASK, step: "review.posted", state: "success",
    pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST, decision_verdict: verdict(), reviewer_code_sha: HISTORY.material }));
  await f.run();
  assert.deepEqual(f.reviews.map((mode) => mode.kind), ["full-review"]);
  assert.deepEqual(gh.posts().map((call) => /state=(\w+)/.exec(call)?.[1]), ["pending"], "the old failure is never re-posted");
  const after = await f.run({ ...f.pr, reviewState: "success", unmetCriteria: [] });
  assert.equal(after?.disposition, "mergeable", "the fresh verdict of current reviewer code stands");
  assert.equal(f.requeues().length, 1);
  assert.equal(f.reviews.length, 1);

  // A moved head has no delivered verdict: nothing is requeued and nothing is posted on the old head.
  const movedGh = shim(t);
  const moved = sweepFixture(t, HISTORY.material, { headSha: "f".repeat(40), reviewState: "none" });
  moved.deliver();
  await moved.run();
  assert.equal(moved.requeues().length, 0);
  assert.equal(movedGh.posts().length, 0);

  // A closed PR refuses the pending post, so no review is admitted and no status is written.
  const closedGh = shim(t, { lifecycle: "closed" });
  const closed = sweepFixture(t, HISTORY.material);
  closed.deliver();
  const row = await closed.run();
  assert.equal(row?.disposition, "wait", JSON.stringify(row));
  assert.equal(closed.reviews.length, 0);
  assert.equal(closedGh.posts().length, 0);
});

function attestApi(state: string | undefined, description: string | undefined, statusSha: string = HEAD) {
  return async (url: string) => {
    const path = url.replace("https://api.github.com", "");
    const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (path.startsWith("/repos/o/r/compare/")) return reply({ commits: [{ sha: "s0", commit: { message: "a change (#12)" } }] });
    if (path === "/repos/o/r/pulls/12") return reply({ head: { sha: HEAD } });
    if (path.startsWith(`/repos/o/r/commits/${HEAD}/status`)) {
      return reply({ sha: statusSha, statuses: state === undefined ? [] : [{ context: "remudero-review", state, description }] });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

async function attestAt(mainSha: string | undefined, state: string | undefined, description: string | undefined, statusSha?: string) {
  const repo = gitRepo({ kind: "t11847-attest", cloneFrom: HISTORY.dir });
  if (mainSha === undefined) repo.git("update-ref", "-d", "refs/remotes/origin/main");
  else repo.git("update-ref", "refs/remotes/origin/main", mainSha);
  const event = { merge_group: { head_sha: "c".repeat(40), base_sha: "b".repeat(40), head_ref: `refs/heads/gh-readonly-queue/main/pr-12-${"a".repeat(40)}` } };
  return attest({ event, repo: "o/r", token: "t", fetchImpl: attestApi(state, description, statusSha), repoDir: repo.dir }) as Promise<{ ok: boolean; lines: string[] }>;
}

test("W1-T11847: stale or incomplete reviewer-code provenance cannot attest merge", async () => {
  const full = `remudero-review: PASS [review code ${HISTORY.code}]`;
  const current = await attestAt(HISTORY.immaterial, "success", full);
  assert.equal(current.ok, true, current.lines.join("\n"));
  const refusals: Array<[string, Awaited<ReturnType<typeof attestAt>>]> = [
    ["stale", await attestAt(HISTORY.material, "success", full)],
    ["short", await attestAt(HISTORY.immaterial, "success", `remudero-review: PASS [review code ${HISTORY.code.slice(0, 12)}]`)],
    ["legacy", await attestAt(HISTORY.immaterial, "success", "remudero-review: PASS")],
    ["missing", await attestAt(HISTORY.immaterial, undefined, undefined)],
    ["pending", await attestAt(HISTORY.immaterial, "pending", full)],
    ["unknown code", await attestAt(HISTORY.immaterial, "success", `remudero-review: PASS [review code ${"9".repeat(40)}]`)],
    ["unreadable main", await attestAt(undefined, "success", full)],
    ["another head", await attestAt(HISTORY.immaterial, "success", full, "e".repeat(40))],
  ];
  for (const [name, result] of refusals) assert.equal(result.ok, false, `${name}: ${result.lines.join("\n")}`);
  assert.match(refusals[0]![1].lines.join("\n"), /stale/);
});

test("W1-T11847: unrelated main churn leaves the reviewer-code result current", async (t) => {
  const gh = shim(t);
  const f = sweepFixture(t, HISTORY.immaterial);
  // W1-T14317: the delivered verdict carries its capped facts; with no readable verdict history the sweep never arms.
  f.deliver({ capped: false, plan_only: false });
  const row = await f.run();
  assert.equal(row?.disposition, "mergeable", JSON.stringify(row));
  assert.deepEqual(f.armed, [PR]);
  assert.equal(f.requeues().length, 0, "an advance that cannot change the verdict requeues nothing");
  assert.equal(f.reviews.length, 0);
  assert.equal(gh.posts().length, 0, "the current verdict is left as it is on GitHub");
  const attested = await attestAt(HISTORY.immaterial, "success", `remudero-review: PASS [review code ${HISTORY.code}]`);
  assert.equal(attested.ok, true, attested.lines.join("\n"));
});

function adapterFixture(t: TestContext, row: Record<string, unknown>, mainSha: string) {
  const root = makeTempDir("t11847-adapter");
  const ledgerPath = join(root, "ledger.ndjson");
  const gh = shim(t);
  appendLedger(ledgerPath, { run_id: "review-original", task_id: TASK, step: "review.posted", state: "success", pr_url: URL,
    head_sha: HEAD, review_input_digest: DIGEST, decision_verdict: verdict(), reviewer_outcome: "success", ...row });
  const calls: string[] = [];
  const logged: Array<Record<string, unknown>> = [];
  const unexpected = (): never => { throw new Error("the adapter made an unexpected host call"); };
  const host = {
    freshTreeGit: unexpected,
    realDeps: () => ({ reviewWorktree: { addWorktree: unexpected } }),
    buildFreshTreeReviewRunner: () => unexpected,
    buildReviewerCodeFreshnessGate: () => ({ call: unexpected, staleThisPass: () => undefined }),
    buildBaseReproductionProbe: () => unexpected, buildImportClosureRead: () => unexpected,
    buildRequiredFixReviewRunner: () => unexpected, readyDraftViaGh: () => unexpected,
    reviewPostedDescription: (posted: { summary: string }) => posted.summary,
  } as unknown as SweepCommandHost & Required<Pick<SweepCommandHost, "freshTreeGit">>;
  const effects = commandEffects(host, {
    owner: OWNER, repo: REPO, localRepoName: "not-scratch", config: { root } as never, ledgerPath, runId: "adapter-t11847",
    plan: { tasks: [], byId: new Map() } as never, log: (step, fields) => { calls.push(step); logged.push({ step, ...fields }); },
    reviewRunner: async () => { calls.push("full-review"); return 0; },
    reviewerCodeFreshnessImpl: () => ({ status: "fresh", codeSha: mainSha, originMainSha: mainSha, advance: "none" }),
  });
  const pr = { prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "pending",
    reviewPendingSince: "2026-11-11T12:43:17.000Z", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    // expiring-fixture: exempt -- the adapter is called directly, so no stale-days disposition is derived.
    lastActivityAt: "2026-11-11T12:00:00Z", currentOwnDiffDigest: "own", currentMergeBaseSha: "b".repeat(40) } as OpenPrView;
  return { effects, pr, calls, logged, ledgerPath, posts: gh.posts };
}

function outboxEntry(ledgerPath: string, codeSha: string | undefined): void {
  const path = reviewOutboxEntryPath(ledgerPath, URL, DIGEST);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify({
    version: 1, input_key: DIGEST, head_sha: HEAD, state: "success", owner: OWNER, repo: REPO, task_id: TASK, pr_url: URL,
    run_id: "review-outboxed", evidence: "executed", review_decision_digest: "decision", decision_verdict: verdict(),
    description: codeSha === undefined ? "remudero-review: PASS" : reviewDescriptionWithCodeProvenance("remudero-review: PASS", codeSha),
    ...(codeSha === undefined ? {} : { reviewer_code_sha: codeSha }), written_at: "2026-11-11T12:00:00.000Z",
    reviewer_outcome: "success", // W1-T14235: a settled code pass records the semantic judgement it came from
  })}\n`);
}

test("W1-T11847: a reused, restored or outboxed verdict carries current reviewer code", async (t) => {
  // Verdict reuse whose prior verdict names no reviewer-code sha runs one fresh review instead of re-posting it.
  const reuse = adapterFixture(t, {}, HISTORY.code);
  await withLiveWritesAllowed(() => reuse.effects.postReview!(reuse.pr, { kind: "reuse", judgedHeadSha: "e".repeat(40) }));
  assert.deepEqual(reuse.calls.filter((step) => step === "full-review"), ["full-review"]);
  assert.equal(reuse.posts().length, 0);
  assert.equal(readLedgerLines(reuse.ledgerPath).some((r) => r.review_reused === true), false);

  // A restore of a delivered verdict whose reviewer code is missing, or cannot be shown current against origin/main
  // in the reviewer's own checkout, posts nothing and writes no restore row.
  const regression = `input:${JSON.stringify([TASK, URL, HEAD, DIGEST])}|2026-11-11T12:43:17.000Z`;
  for (const row of [{}, { reviewer_code_sha: HISTORY.code }]) {
    const withheld = adapterFixture(t, row, HISTORY.material);
    await withLiveWritesAllowed(() => withheld.effects.postReview!(withheld.pr, { kind: "restore", judgedHeadSha: HEAD, regressionKey: regression }));
    assert.equal(withheld.posts().length, 0, JSON.stringify(row));
    assert.equal(readLedgerLines(withheld.ledgerPath).some((r) => r.step === REVIEW_STATUS_RESTORED_STEP), false);
  }
  // The same restore from the code origin/main names posts the delivered state with the full sha.
  const fresh = adapterFixture(t, { reviewer_code_sha: HISTORY.code }, HISTORY.code);
  await withLiveWritesAllowed(() => fresh.effects.postReview!(fresh.pr, { kind: "restore", judgedHeadSha: HEAD, regressionKey: regression }));
  assert.match(fresh.posts().join("\n"), new RegExp(`state=success[\\s\\S]*review code ${HISTORY.code}`));
  assert.equal(readLedgerLines(fresh.ledgerPath).findLast((r) => r.step === REVIEW_STATUS_RESTORED_STEP)?.reviewer_code_sha, HISTORY.code);

  // The outbox drain discards a stored verdict whose reviewer code is missing or stale, and posts a current one.
  const drained: Record<string, { outcome: string; posts: number; row?: Record<string, unknown> }> = {};
  for (const [name, codeSha, mainSha] of [["missing", undefined, HISTORY.code], ["stale", HISTORY.code, HISTORY.material],
    ["current", HISTORY.code, HISTORY.immaterial]] as const) {
    const ledgerPath = join(makeTempDir("t11847-outbox"), "ledger.ndjson");
    outboxEntry(ledgerPath, codeSha);
    const posted: Array<{ description?: string }> = [];
    const result = await drainReviewOutbox({
      owner: OWNER, repo: REPO, sha: HEAD, taskId: TASK, runId: "drain-t11847", ledgerPath, prUrl: URL, reviewInputDigest: DIGEST,
      fetchLifecycle: () => ({ merged: false, closed: false }), readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      post: (status) => { posted.push(status); }, judgeReviewerCode: judgeAt(mainSha),
    });
    drained[name] = { outcome: result.outcome, posts: posted.length,
      row: readLedgerLines(ledgerPath).findLast((r) => r.step === "review.posted") };
    if (name === "current") assert.equal(reviewCodeShaFromDescription(posted[0]?.description), HISTORY.code);
  }
  assert.deepEqual([drained.missing?.outcome, drained.missing?.posts], ["discarded", 0]);
  assert.deepEqual([drained.stale?.outcome, drained.stale?.posts], ["discarded", 0]);
  assert.deepEqual([drained.current?.outcome, drained.current?.posts], ["posted", 1]);
  assert.equal(drained.current?.row?.reviewer_code_sha, HISTORY.code);
});

/** W1-T14152: reviewer code, then a #19940-shaped advance (only tree-placement units of src/run-task.ts and the lease
 *  file), then a src/lib/review.ts change. The judge is the production reviewerCodeJudge over this real history. */
function placementHistory(): { dir: string; code: string; placement: string; material: string } {
  const repo = gitRepo({ kind: "t14152-code" });
  const write = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const commit = (message: string): string => {
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", message);
    return repo.git("rev-parse", "HEAD");
  };
  // The fixture's own specifiers are location-relative, but this file's text must not carry one (W1-T9864).
  const here = ".";
  const runTask = [
    `import { judge } from "${here}/lib/review.js";`,
    `import { withReviewerWorktreeLease } from "${here}/lib/reviewer-worktree-lease.js";`,
    "",
    "async function runReview(pr: string): Promise<string> {",
    "  return judge(pr);",
    "}",
    "",
    "async function reviewCommand(pr: string): Promise<number> {",
    "  return (await runReview(pr)).length + (await buildFreshTreeReviewRunner(pr)());",
    "}",
    "",
    "function prepareFreshOriginMainTree(sha: string): string {",
    "  return `/wt/reviewer-${sha}`;",
    "}",
    "",
    "export function buildFreshTreeReviewRunner(pr: string) {",
    "  return async () => withReviewerWorktreeLease(prepareFreshOriginMainTree(pr), () => spawnRmdReviewForFreshTree([pr]));",
    "}",
    "",
    "export function spawnRmdReviewForFreshTree(args: string[]): number {",
    "  return args.length;",
    "}",
    "",
  ].join("\n");
  const lease = "export function withReviewerWorktreeLease<T>(path: string, action: () => T): T {\n  return action();\n}\n";
  write("src/run-task.ts", runTask);
  write("src/lib/review.ts", "export const judge = (pr: string) => pr;\n");
  write("src/lib/reviewer-worktree-lease.ts", lease);
  const code = commit("reviewer code");
  write("src/run-task.ts", runTask
    .replace("import { withReviewerWorktreeLease }", "import { ReviewerWorktreeLeasedError, withReviewerWorktreeLease }")
    .replace("`/wt/reviewer-${sha}`", "`/wt/reviewer-${sha}-${process.pid}`")
    .replace("spawnRmdReviewForFreshTree([pr]));", "spawnRmdReviewForFreshTree([pr])).catch((err) => {\n" +
      "    if (err instanceof ReviewerWorktreeLeasedError) return 0;\n    throw err;\n  });"));
  write("src/lib/reviewer-worktree-lease.ts", `${lease}export class ReviewerWorktreeLeasedError extends Error {}\n`);
  const placement = commit("tree placement only");
  write("src/lib/review.ts", "export const judge = (pr: string) => pr.trim();\n");
  const material = commit("verdict logic");
  return { dir: repo.dir, code, placement, material };
}

test("W1-T14152 criterion 6: the sweep requeues for a verdict-logic advance, never for a tree-placement advance", async (t) => {
  const history = placementHistory();
  const gh = shim(t);
  const placed = sweepFixture(t, history.placement, {}, { history });
  placed.deliver();
  const first = await placed.run();
  assert.equal(first?.disposition, "mergeable", JSON.stringify(first));
  assert.equal(placed.requeues().length, 0, "a placement-only advance requeues nothing");
  assert.equal(readLedgerLines(placed.ledgerPath).some((row) => row.step === REVIEW_REQUEUED_STEP), false);
  assert.equal(placed.reviews.length, 0);
  assert.equal(gh.posts().length, 0, "no pending status is posted for a placement-only advance");

  const advanced = sweepFixture(t, history.material, {}, { history, ledgerPath: placed.ledgerPath });
  advanced.setOnReview(() => appendLedger(advanced.ledgerPath, { run_id: "review-fresh", task_id: TASK, step: "review.posted",
    state: "pending", pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST, decision_verdict: { ...verdict(), state: "pending" } }));
  await advanced.run();
  const rows = advanced.requeues();
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0]?.judged_reviewer_code_sha, history.code);
  assert.equal(rows[0]?.origin_main_sha, history.material);
  assert.ok((rows[0]?.changed_paths as string[] | undefined)?.includes("src/lib/review.ts"), JSON.stringify(rows[0]));
  assert.deepEqual(advanced.reviews.map((mode) => mode.kind), ["full-review"]);
  await advanced.run({ ...advanced.pr, reviewState: "pending" });
  assert.equal(advanced.requeues().length, 1, "a second pass at the same main writes no second row");
});

test("W1-T14577: the reviewer advance fixture stays fresh at any clock", async (t) => {
  // A test clock well past 2026-11-25, still advancing, so the fixture is dated from it.
  const realNow = Date.now;
  const shift = Date.parse("2027-06-01T13:30:00Z") - realNow.call(Date);
  t.mock.method(Date, "now", () => realNow.call(Date) + shift);
  const gh = shim(t);
  const f = sweepFixture(t, HISTORY.code);
  // The fixture's activity is inside sweep.staleDays of the test clock, the clock every ledger row is stamped by.
  const ageMs = Date.now() - Date.parse(f.pr.lastActivityAt!);
  assert.ok(ageMs >= 0 && ageMs < DEFAULT_SWEEP_POLICY.staleDays * 86_400_000, `activity ${f.pr.lastActivityAt} at ${Date.now()}`);
  f.deliver();
  const disposed = await f.run();
  assert.equal(disposed?.disposition, "mergeable", JSON.stringify(disposed));
  assert.equal(f.requeues().length, 0, "no reviewer-code advance, so nothing is requeued");
  assert.equal(f.reviews.length, 0);
  assert.equal(gh.posts().length, 0);
});

test("W1-T15713 criterion 2: the sweep's requeue merge read test-merges the fetched pull head with fetched origin/main", async (t) => {
  const origin = gitRepo({ scope: t, kind: "t15713-origin" });
  const commit = (path: string, text: string): string => {
    writeFileSync(join(origin.dir, path), text);
    origin.git("add", "-A");
    origin.git("commit", "--quiet", "-m", path);
    return origin.git("rev-parse", "HEAD");
  };
  const base = commit("a.txt", "base\n");
  origin.git("checkout", "--quiet", "-b", "conflicting");
  const conflicting = commit("a.txt", "head\n");
  origin.git("checkout", "--quiet", "-b", "clean", base);
  const clean = commit("b.txt", "beside\n");
  origin.git("checkout", "--quiet", "main");
  const main = commit("a.txt", "main\n");
  origin.git("update-ref", "refs/pull/7/head", conflicting);
  origin.git("update-ref", "refs/pull/8/head", clean);
  const checkout = gitRepo({ scope: t, kind: "t15713-checkout", cloneFrom: origin.dir });

  const advance = reviewerCodeAdvanceFor({ owner: OWNER, repo: REPO, ledgerPath: join(makeTempDir("t15713"), "ledger.ndjson"),
    runId: "sweep-t15713" }, judgeAt(HISTORY.code));
  const probe = withReviewerCodeMergeProbe(advance, checkout.dir)?.mergeProbe;
  assert.ok(probe, "the entrypoint's reviewer-code effects carry the merge read");
  const view = (prNumber: number, headSha: string) => ({ prNumber, headSha }) as OpenPrView;
  assert.deepEqual(await probe(view(7, conflicting)), { verdict: "conflict", paths: ["a.txt"], mainSha: main });
  const merged = await probe(view(8, clean));
  assert.equal(merged.verdict, "clean", JSON.stringify(merged));
  assert.equal(merged.mainSha, main);
  const missing = await probe(view(9, clean));
  assert.equal(missing.verdict, "unreadable", JSON.stringify(missing));
  assert.match(String((missing as { reason?: string }).reason), /pull head could not be fetched/);
  assert.equal(missing.mainSha, main);
  const gone = await withReviewerCodeMergeProbe(advance, join(checkout.dir, "absent"))!.mergeProbe!(view(7, conflicting));
  assert.equal(gone.verdict, "unreadable", JSON.stringify(gone));
  assert.match(String((gone as { reason?: string }).reason), /origin\/main could not be fetched/);
  assert.equal(withReviewerCodeMergeProbe(undefined, checkout.dir), undefined, "no reviewer-code effects, no merge read");
});

/** W1-T17880: reviewer code, then an advance that changes only the plan linter, then one that also changes the plan loader. */
function planLinterHistory(): { dir: string; code: string; linter: string; loader: string } {
  const repo = gitRepo({ kind: "t17880-code" });
  const commit = (files: Record<string, string>): string => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo.dir, path, ".."), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", Object.keys(files).join(" "));
    return repo.git("rev-parse", "HEAD");
  };
  const code = commit({ "src/lib/task-linter.ts": "export const lint = 1;\n", "src/lib/plan.ts": "export const load = 1;\n" });
  const linter = commit({ "src/lib/task-linter.ts": "export const lint = 2;\n", "docs/a.md": "a\n" });
  const loader = commit({ "src/lib/plan.ts": "export const load = 2;\n" });
  return { dir: repo.dir, code, linter, loader };
}
const PLAN_LINTER = planLinterHistory();
const spared = (ledgerPath: string) => readLedgerLines(ledgerPath).filter((row) => row.step === REVIEW_PASS_SPARED_STEP);
const markedPlanOnly = (planOnly: unknown, state: "success" | "failure" = "success") => ({ state, decision_verdict: { ...verdict(state), planOnly } });

test("W1-T17880 criterion 1: a code pass outlives a change to the plan linter and is counted once", async (t) => {
  const gh = shim(t);
  const f = sweepFixture(t, PLAN_LINTER.linter, {}, { history: PLAN_LINTER });
  f.deliver(markedPlanOnly(false));
  for (let pass = 0; pass < 2; pass++) {
    const disposed = await f.run();
    assert.equal(disposed?.disposition, "mergeable", JSON.stringify(disposed));
  }
  assert.equal(f.requeues().length, 0);
  assert.equal(f.reviews.length, 0);
  assert.equal(gh.posts().length, 0, "the pass keeps showing on GitHub");
  assert.deepEqual(spared(f.ledgerPath).map((row) => [row.pr_url, row.head_sha, row.judged_reviewer_code_sha, row.origin_main_sha, row.delivered_run_id]),
    [[URL, HEAD, PLAN_LINTER.code, PLAN_LINTER.linter, "review-original"]]);
});

test("W1-T17880 criterion 2: a failure, a plan-only pass and a pass without a readable mark still expire", async (t) => {
  shim(t);
  const { planOnly: _planOnly, ...unmarked } = verdict();
  for (const [name, row] of Object.entries({
    failure: markedPlanOnly(false, "failure"), planOnly: markedPlanOnly(true), unreadable: markedPlanOnly("false"),
    missing: { decision_verdict: unmarked }, noVerdict: { decision_verdict: null },
  })) {
    const f = sweepFixture(t, PLAN_LINTER.linter, name === "failure"
      ? { reviewState: "failure", unmetCriteria: verdict("failure").criteria } : {}, { history: PLAN_LINTER });
    f.deliver(row);
    await f.run();
    assert.equal(f.requeues().length, 1, name);
    assert.equal(spared(f.ledgerPath).length, 0, name);
  }
});

test("W1-T17880 criterion 3: a code pass still expires when other reviewer code changed beside the plan linter", async (t) => {
  shim(t);
  const f = sweepFixture(t, PLAN_LINTER.loader, {}, { history: PLAN_LINTER });
  f.deliver(markedPlanOnly(false));
  await f.run();
  assert.equal(f.requeues().length, 1);
  assert.equal(spared(f.ledgerPath).length, 0);
});

test("W1-T17880 criterion 4: a spared pass is restored, reused and re-checked instead of reviewed again", async (t) => {
  // The adapter judges in this suite's own checkout, so the fixture history is lent to it as an alternate object store.
  const before = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = join(PLAN_LINTER.dir, ".git", "objects");
  t.after(() => {
    if (before === undefined) delete process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    else process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = before;
  });
  const regressionKey = `input:${JSON.stringify([TASK, URL, HEAD, DIGEST])}|2026-11-11T12:43:17.000Z`;
  const post = async (mark: boolean | undefined, mode: ReviewDispatchMode) => {
    const adapter = adapterFixture(t, { reviewer_code_sha: PLAN_LINTER.code, decision_verdict: { ...verdict(), planOnly: mark } }, PLAN_LINTER.linter);
    await withLiveWritesAllowed(() => adapter.effects.postReview!(adapter.pr, mode));
    return { ...adapter, rows: readLedgerLines(adapter.ledgerPath), said: JSON.stringify(adapter.logged) };
  };
  const restore = { kind: "restore", judgedHeadSha: HEAD, regressionKey } as const;
  const reuse = { kind: "reuse", judgedHeadSha: "e".repeat(40) } as const;
  const recheck = { kind: "discriminate-only", judgedHeadSha: "e".repeat(40) } as const;

  assert.equal((await post(false, restore)).rows.filter((row) => row.step === REVIEW_STATUS_RESTORED_STEP).length, 1);
  assert.equal((await post(false, reuse)).rows.filter((row) => row.review_reused === true).length, 1);
  assert.doesNotMatch((await post(false, recheck)).said, /prior-reviewer-code/);

  // The same three with no plan-only mark on the pass: each still asks for current reviewer code.
  assert.equal((await post(undefined, restore)).rows.filter((row) => row.step === REVIEW_STATUS_RESTORED_STEP).length, 0);
  for (const mode of [reuse, recheck]) assert.match((await post(undefined, mode)).said, /prior-reviewer-code-stale/, mode.kind);
});
