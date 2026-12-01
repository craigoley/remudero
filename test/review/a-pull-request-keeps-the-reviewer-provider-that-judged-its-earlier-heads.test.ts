// W1-T15447: a pull request keeps the reviewer provider that judged its earlier heads, as an exclusion the router honours
// only while that provider is eligible, so a later head is judged by the same provider and no review waits for it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import type { EffectiveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import { STICKY_REVIEWER_STEP, stickyReviewerExclusion } from "#src/lib/review-sticky-provider.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { selectWorkerProviderWithExclusions } from "#src/lib/worker.js";
import { REVIEW_REQUEUED_STEP, reviewWithheldLadder } from "#src/lib/sweep.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type ReviewDispatchPr, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;

const NOW = Date.parse("2026-11-30T20:30:00Z");
const PR_URL = "https://github.com/o/r/pull/21342";
const OLD = "fd984520".padEnd(40, "0");
const HEAD = "aa11bb22".padEnd(40, "0");
const tmp = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15447-`));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** One posted review: the run's reviewer row (its provider) and its terminal verdict at `head`. */
function judged(n: number, provider: string | undefined, head = OLD, state = "failure"): Row[] {
  const runId = `review-PR21342-${n}`;
  const at = new Date(NOW - (20 - n) * 60_000).toISOString();
  return [
    { ts: at, run_id: runId, task_id: "W1-T15342", step: "review.reviewer", ...(provider === undefined ? {} : { provider }) },
    { ts: at, run_id: runId, task_id: "W1-T15342", step: "review.posted", pr_url: PR_URL, head_sha: head, state },
  ];
}

function viewFor(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 21342, prUrl: PR_URL, taskId: "W1-T15342", reviewState: "pending", reviewPendingOwnerDead: true,
    reviewPendingSince: new Date(NOW - 20 * 60_000).toISOString(), checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: "2026-11-30T19:00:00Z", headSha: HEAD, autoMergeArmed: false, ...over,
  } as OpenPrView;
}

let ledgerSeq = 0;
function sweepDeps(rows: Row[], productionLog = false): SweepDeps & { reviewed: ReviewDispatchPr[]; ledgerPath: string } {
  const dir = join(tmp, `ledger-${ledgerSeq++}`);
  mkdirSync(dir, { recursive: true });
  const ledgerPath = join(dir, "ledger.ndjson");
  for (const row of rows) appendLedger(ledgerPath, row as never);
  const reviewed: ReviewDispatchPr[] = [];
  return { reviewed, ledgerPath, arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: (p: unknown) => { reviewed.push(p as ReviewDispatchPr); }, runId: "SWEEP-1", now: () => NOW,
    // The CLI's own logger (src/cli/commands/sweep.ts) appends every logged step to the ledger.
    ...(productionLog ? { log: (step: string, extra: Record<string, unknown> = {}) =>
      appendLedger(ledgerPath, { run_id: "SWEEP-1", task_id: "SWEEP", step, lane: "sweep", ...extra } as never) } : {}) } as never;
}
const rowsAt = (path: string): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);

async function dispatched(rows: Row[], view = viewFor(), productionLog = false): Promise<{ pr: ReviewDispatchPr; sticky: Row | undefined; stickyRows: Row[] }> {
  const d = sweepDeps(rows, productionLog);
  await runSweep([view], d, DEFAULT_SWEEP_POLICY);
  assert.equal(d.reviewed.length, 1, `the review is dispatched: ${JSON.stringify(rowsAt(d.ledgerPath).filter((r) => String(r.step).startsWith("sweep")).map((r) => r.reason))}`);
  const stickyRows = rowsAt(d.ledgerPath).filter((r) => r.step === STICKY_REVIEWER_STEP);
  return { pr: d.reviewed[0]!, sticky: stickyRows.at(-1), stickyRows };
}

test("W1-T15447 a later head is spawned with every provider but the earlier reviewer excluded", async () => {
  const claude = await dispatched(judged(1, "claude"));
  assert.deepEqual(claude.pr.excludeProviders, ["codex"]);
  const codex = await dispatched(judged(1, "codex"));
  assert.deepEqual(codex.pr.excludeProviders, ["claude"]);
  // The newest judged head decides: claude judged the old head, codex a newer one.
  const newer = await dispatched([...judged(1, "claude"), ...judged(2, "codex", "bb".padEnd(40, "1"))]);
  assert.deepEqual(newer.pr.excludeProviders, ["claude"]);
  // A verdict REUSED onto a later head (src/cli/commands/sweep.ts) names no judge of its own: the walk reaches the head it
  // was reused from, so claude, which judged that head, is kept.
  const MID = "cc".padEnd(40, "2");
  const reused: Row = { ts: new Date(NOW - 5 * 60_000).toISOString(), run_id: "review-PR21342-reuse", task_id: "W1-T15342",
    step: "review.posted", pr_url: PR_URL, head_sha: MID, state: "failure", review_reused: true, reused_from_head_sha: OLD };
  const throughReuse = await dispatched([...judged(1, "claude"), reused]);
  assert.deepEqual(throughReuse.pr.excludeProviders, ["codex"], "a reused verdict does not hide the provider that judged its source");
  assert.equal(throughReuse.sticky?.judged_head_sha, OLD);
  // A proof-only re-judgement (review_discriminated) names no judge either: the walk reaches its source head.
  const discriminated: Row = { ...reused, run_id: "review-PR21342-disc", review_reused: false, review_discriminated: true,
    discriminated_from_head_sha: OLD };
  delete discriminated.reused_from_head_sha;
  const throughDiscrimination = await dispatched([...judged(1, "claude"), discriminated]);
  assert.deepEqual(throughDiscrimination.pr.excludeProviders, ["codex"], "a proof-only verdict does not hide the earlier judge");
});

test("W1-T15447 an ineligible earlier provider never holds the review", () => {
  const policy: EffectiveProviderRoutingPolicy = {
    provenance: "default",
    committed: { enabledProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5, parks: [], codexModelPreference: null },
    enabledProviders: ["claude", "codex"], routableProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5, parks: [],
  };
  const capacity = (provider: "claude" | "codex", usedPercent: number): ProviderCapacity =>
    ({ provider, readable: true, windows: [{ name: `${provider} weekly`, usedPercent, resetsAt: NOW / 1000 + 3600 }] });
  const sticky = stickyReviewerExclusion(viewFor(), judged(1, "claude"));
  // Claude is below its reserve: the exclusion finds no eligible alternative, so the route Codex holds is kept.
  const routed = selectWorkerProviderWithExclusions([capacity("claude", 99), capacity("codex", 25)], policy, 0.5, sticky.excludeProviders);
  assert.equal(routed.selection.provider, "codex");
  // Both eligible: the exclusion is honoured and the earlier provider takes the review.
  const kept = selectWorkerProviderWithExclusions([capacity("claude", 40), capacity("codex", 10)], policy, 0.5, sticky.excludeProviders);
  assert.equal(kept.selection.provider, "claude");
  assert.equal(kept.exclusion_unhonoured, undefined);
  // The exclusion never names cash, the mount-only last resort, so a fallback onto it keeps its mount (worker.ts).
  for (const p of ["claude", "codex"]) assert.ok(!stickyReviewerExclusion(viewFor(), judged(1, p)).excludeProviders?.includes("cash"));
  const byCash = stickyReviewerExclusion(viewFor(), judged(1, "cash"));
  assert.equal(byCash.excludeProviders, undefined, "a cash-judged head adds no exclusion: cash is never auctioned");
  assert.match(byCash.reason, /not auctioned/);
});

test("W1-T15447 an explicit exclusion and a first review spawn exactly as on main", async () => {
  const first = await dispatched([]);
  assert.equal(first.pr.excludeProviders, undefined, "a PR with no judged head adds no exclusion");
  assert.equal(first.sticky?.reason, "no earlier head of this pull request has a posted verdict");
  // A requeue re-reviews THIS head (reviewer-code or image advance): its own verdict is not earlier history.
  const requeued = await dispatched([...judged(1, "claude", HEAD),
    { ts: new Date(NOW - 30_000).toISOString(), run_id: "SWEEP-0", task_id: "W1-T15342", step: REVIEW_REQUEUED_STEP, reason: "reviewer code advanced",
      pr_number: 21342, head_sha: HEAD, review_key: `W1-T15342@${HEAD}` }]);
  assert.equal(requeued.pr.excludeProviders, undefined, "a re-review of the same head spawns exactly as on main");
  // A re-admission that already excludes the unable reviewer (W1-T11432) keeps exactly that exclusion.
  const unable = [...judged(1, "claude"),
    { ts: new Date(NOW - 120_000).toISOString(), run_id: "review-PR21342-8", task_id: "W1-T15342", step: "review.reviewer", provider: "codex", unable: 1 },
    { ts: new Date(NOW - 60_000).toISOString(), run_id: "review-PR21342-8", task_id: "W1-T15342", step: "review.posted", pr_url: PR_URL, head_sha: HEAD,
      state: "pending", decision_verdict: { state: "pending", cannotEvaluate: true, criteria: [{ reviewerUnavailable: "could not inspect" }] } },
    // Re-admission releases the delivered key; the unable review stays in the ledger.
    { ts: new Date(NOW - 30_000).toISOString(), run_id: "re-admission", task_id: "W1-T15342", step: REVIEW_REQUEUED_STEP, pr_url: PR_URL,
      head_sha: HEAD, review_key: `W1-T15342@${HEAD}` }];
  const explicit = await dispatched(unable, viewFor({ reviewPendingSince: new Date(NOW - 60_000).toISOString() }));
  assert.deepEqual(explicit.pr.excludeProviders, ["codex"]);
  assert.deepEqual(explicit.sticky?.exclude_providers, [], "the sticky reader adds nothing to a run's own exclusion");
  assert.deepEqual(explicit.sticky?.run_exclusion, ["codex"]);
  // A ladder re-run (W1-T13945) whose own exclusion found no alternative is a genuine rung-4 hold. A sticky row written
  // for ANOTHER pull request at the same head SHA never turns it back into a re-run.
  const ladderRows = (stickyPr: number, stickyAttempt: string, latestAttempt: string | null = "attempt-w2"): Row[] => [
    ...judged(1, "claude"), ...withheldAt(1, "codex"),
    { ts: new Date(NOW - 8.5 * 60_000).toISOString(), run_id: "SWEEP-0", task_id: "W1-T15999", step: STICKY_REVIEWER_STEP, pr_number: stickyPr,
      head_sha: HEAD, exclude_providers: ["codex"], review_attempt_id: stickyAttempt },
    ...withheldAt(2, "codex", { exclusion_unhonoured: "no eligible alternative", review_attempt_id: latestAttempt })];
  assert.equal(reviewWithheldLadder(viewFor(), ladderRows(21999, "attempt-w2"))?.rung, 4,
    "another PR's sticky row at this head SHA leaves the genuine exclusion_unhonoured hold standing");
  assert.notEqual(reviewWithheldLadder(viewFor(), ladderRows(21342, "attempt-w2"))?.rung, 4,
    "the sticky row that dispatched this very attempt is what it speaks for");
  // A manual `rmd review --exclude-provider` attempt carries no attempt id, and a sticky receipt for another attempt of
  // this PR is not its dispatch: either way the genuine unhonoured exclusion holds at rung 4.
  assert.equal(reviewWithheldLadder(viewFor(), ladderRows(21342, "attempt-w2", null))?.rung, 4, "a manual attempt is never a sticky dispatch");
  assert.equal(reviewWithheldLadder(viewFor(), ladderRows(21342, "attempt-other"))?.rung, 4, "a receipt for another attempt speaks for none");
  // A pending verdict is not a judged head.
  assert.equal(stickyReviewerExclusion(viewFor(), judged(1, "claude", OLD, "pending")).excludeProviders, undefined);
});

test("W1-T15447 the sticky choice is logged with the earlier provider and head", async () => {
  const { sticky } = await dispatched(judged(1, "claude"));
  assert.equal(sticky?.provider, "claude");
  assert.equal(sticky?.judged_head_sha, OLD);
  assert.equal(sticky?.head_sha, HEAD);
  assert.equal(sticky?.pr_number, 21342);
  assert.deepEqual(sticky?.exclude_providers, ["codex"]);
  assert.match(String(sticky?.reason), /keeps claude, which judged fd98452/);
  // One row per dispatch, under the production logger too, and also for a W1-T13945 ladder re-run that names its own
  // exclusion: that row records the run's exclusion and adds none.
  const logged = await dispatched(judged(1, "claude"), viewFor(), true);
  assert.equal(logged.stickyRows.length, 1, JSON.stringify(logged.stickyRows));
  const ladder = await dispatched([...judged(1, "claude"), ...withheldAt(1, "claude"), ...withheldAt(2, "claude")], viewFor(), true);
  assert.equal(ladder.stickyRows.length, 1, `the ladder re-run writes one row: ${JSON.stringify(ladder.stickyRows)}`);
  assert.ok(Array.isArray(ladder.stickyRows[0]?.run_exclusion) && (ladder.stickyRows[0]!.run_exclusion as unknown[]).length > 0);
  assert.equal(ladder.stickyRows[0]?.provider, "claude", "the row still names the earlier provider and head");
  // A dispatch whose action-time claim is lost is no dispatch, and writes no row.
  const lost = sweepDeps(judged(1, "claude"));
  await runSweep([viewFor({ reviewPendingOwnerRunId: "review-PR21342-live" })], lost, DEFAULT_SWEEP_POLICY);
  assert.equal(lost.reviewed.length, 0, "the claim is lost: the act-time re-reader is unavailable");
  assert.equal(rowsAt(lost.ledgerPath).filter((r) => r.step === STICKY_REVIEWER_STEP).length, 0, "a lost claim writes no sticky row");
  // A claim won, then answered by the GitHub comment recovery (W1-T13720), dispatches no reviewer and writes no row.
  const DIGEST = "v2:recovered-input";
  const recovering = sweepDeps(judged(1, "claude"));
  (recovering as unknown as Record<string, unknown>).readReviewEvidenceRecord = async () => ({ commentId: 77,
    row: { state: "failure", head_sha: HEAD, pr_url: PR_URL, review_input_digest: DIGEST, decision_verdict: { state: "failure", criteria: [] } } });
  await runSweep([viewFor({ reviewState: "failure", reviewInputDigest: DIGEST, priorReviewAttemptsForInput: 0 } as Partial<OpenPrView>)],
    recovering, DEFAULT_SWEEP_POLICY);
  const recoveringRows = rowsAt(recovering.ledgerPath);
  assert.ok(recoveringRows.some((r) => r.step === "review.posted" && r.review_source === "github-comment"),
    `positive control: the recovery path answered the claim (${JSON.stringify(recoveringRows.map((r) => r.step))})`);
  assert.equal(recovering.reviewed.length, 0, "the recovered verdict dispatches no reviewer");
  assert.equal(recoveringRows.filter((r) => r.step === STICKY_REVIEWER_STEP).length, 0, "and writes no sticky row");
  // The dispatched row names the attempt it dispatched.
  assert.match(String(logged.stickyRows[0]?.review_attempt_id), /^review-PR21342-/);
});

test("W1-T15447 an unread or split history adds no exclusion and names why", async () => {
  const unread = stickyReviewerExclusion(viewFor(), judged(1, undefined));
  assert.equal(unread.excludeProviders, undefined);
  assert.equal(unread.reason, "the reviewer provider of the judged head is unread");
  const split = stickyReviewerExclusion(viewFor(), [...judged(1, "claude"), ...judged(2, "codex")]);
  assert.equal(split.excludeProviders, undefined);
  assert.equal(split.reason, "the judged head was reviewed by claude and codex");
  // Two withheld attempts on the new head: the W1-T13945 re-run keeps its own exclusion, and its row still names the split.
  const { stickyRows } = await dispatched([...judged(1, "claude"), ...judged(2, "codex"), ...withheldAt(1, "codex"), ...withheldAt(2, "codex")]);
  const row = stickyRows.at(-1);
  assert.match(String(row?.reason), /the judged head was reviewed by claude and codex/);
  assert.deepEqual(row?.exclude_providers, []);
});

test("W1-T15447 a verdict posted under a run with no reviewer row keeps the provider its provenance names", async () => {
  // An outbox drain or a reused decision writes review.posted under its own run, which has no review.reviewer row.
  const drained: Row = { ts: new Date(NOW - 5 * 60_000).toISOString(), run_id: "SWEEP-DRAIN-7", task_id: "W1-T15342",
    step: "review.posted", pr_url: PR_URL, head_sha: OLD, state: "failure", evaluator_provenance: { provider: "codex" } };
  const { pr, sticky } = await dispatched([drained]);
  assert.deepEqual(pr.excludeProviders, ["claude"], "every provider but the stamped judge is excluded");
  assert.equal(sticky?.provider, "codex");
  // The stamp wins over a same-run reviewer row that disagrees with it.
  const stamped = judged(1, "claude").map((row) => row.step === "review.posted" ? { ...row, evaluator_provenance: { provider: "codex" } } : row);
  assert.equal(stickyReviewerExclusion({ prUrl: PR_URL, headSha: HEAD }, stamped).provider, "codex");
});

const withheldAt = (n: number, provider: string, extra: Row = {}): Row[] => {
  const runId = `review-PR21342-w${n}`;
  const attempt = extra.review_attempt_id === null ? {} : { review_attempt_id: String(extra.review_attempt_id ?? `attempt-w${n}`) };
  delete extra.review_attempt_id;
  const at = new Date(NOW - (10 - n) * 60_000).toISOString();
  return [
    { ts: at, run_id: runId, task_id: "W1-T15342", step: "review.reviewer", provider, ...attempt, ...extra },
    { ts: at, run_id: runId, task_id: "W1-T15342", step: "review.semantic_incomplete", pr_url: PR_URL, head_sha: HEAD, provider, ...attempt,
      reason: "reviewer output incomplete" },
  ];
};

test("W1-T15447 a retry after one withheld attempt on the new head still keeps the earlier reviewer", async () => {
  // C1: one withheld attempt is the ladder's rung 1, which names no exclusion; the retry keeps claude.
  const retry = await dispatched([...judged(1, "claude"), ...withheldAt(1, "codex")]);
  assert.deepEqual(retry.pr.excludeProviders, ["codex"]);
  // The ladder's rung 2 still decides after two withheld attempts, and a sticky exclusion that found claude ineligible
  // (exclusion_unhonoured) is not read as "no evaluator left": the review re-runs, it is not held.
  const rows = [...judged(1, "claude"), ...withheldAt(1, "codex"),
    { ts: new Date(NOW - 8.5 * 60_000).toISOString(), run_id: "SWEEP-0", task_id: "W1-T15342", step: STICKY_REVIEWER_STEP, pr_number: 21342,
      head_sha: HEAD, exclude_providers: ["codex"], review_attempt_id: "attempt-w2" },
    ...withheldAt(2, "codex", { exclusion_unhonoured: "no eligible alternative" })];
  const ladder = await dispatched(rows);
  assert.deepEqual(ladder.pr.excludeProviders, ["codex"], "rung 2 excludes the provider that withheld, and the review is dispatched");
  const own = ladder.stickyRows.filter((r) => r.run_id === "SWEEP-1");
  assert.equal(own.length, 1, "the ladder's re-run writes its one sticky row");
  assert.deepEqual(own[0]?.run_exclusion, ["codex"]);
  assert.deepEqual(own[0]?.exclude_providers, []);
});

test("W1-T15447 one dispatch writes exactly one sticky row under the production logger", async () => {
  const { stickyRows } = await dispatched(judged(1, "claude"), viewFor(), true);
  assert.equal(stickyRows.length, 1, JSON.stringify(stickyRows));
});

test("W1-T15447 a split earlier head says so even when the new head has withheld", async () => {
  // C5: two providers on the newest earlier head, then a withheld attempt on the new head: no exclusion, and the row
  // names the contradiction rather than the withhold.
  const { pr, sticky } = await dispatched([...judged(1, "claude"), ...judged(2, "codex"), ...withheldAt(1, "codex")]);
  assert.equal(pr.excludeProviders, undefined);
  assert.equal(sticky?.reason, "the judged head was reviewed by claude and codex");
});
