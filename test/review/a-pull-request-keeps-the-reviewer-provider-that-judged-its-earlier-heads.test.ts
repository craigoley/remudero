// W1-T15447: a pull request keeps the reviewer provider that judged its earlier heads, as an exclusion the router honours
// only while that provider is eligible, so a later head is judged by the same provider and no review waits for it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import type { Plan } from "#src/lib/plan.js";
import type { EffectiveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import { STICKY_REVIEWER_STEP, stickyReviewerExclusion } from "#src/lib/review-sticky-provider.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { selectWorkerProviderWithExclusions } from "#src/lib/worker.js";
import { GhPaceWouldBlockError } from "#src/lib/github-transport.js";
import { buildSweepEffects, postReviewPastPacerGaps, REVIEW_REQUEUED_STEP, reviewWithheldLadder, type BuildSweepEffectsDeps } from "#src/lib/sweep.js";
import { runInWorkerSpawnScope } from "#src/lib/worker.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type ReviewDispatchPr, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;

const NOW = Date.parse("2026-11-30T20:30:00Z");
const PR_URL = "https://github.com/o/r/pull/21342";
const OLD = "fd984520".padEnd(40, "0");
const HEAD = "aa11bb22".padEnd(40, "0");
const tmp = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15447-`));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** The `evaluator_provenance` `rmd review` stamps on every verdict (src/cli/commands/review.ts): it starts with no provider
 *  and no session, and a reviewer that runs fills both. A deterministic post keeps the starting shape. */
const provenanceOf = (provider: string | null, sessionId: string | null): Row =>
  ({ provider, requestedModel: "opus", servedModel: sessionId === null ? null : "served-model", effort: "high", sessionId });

/** One posted review, shaped as production writes it: the run's reviewer row (its provider) and its terminal verdict at
 *  `head`, stamped with the reviewer's provenance. An unread provider stamps a session with no provider. */
function judged(n: number, provider: string | undefined, head = OLD, state = "failure"): Row[] {
  const runId = `review-PR21342-${n}`;
  const at = new Date(NOW - (20 - n) * 60_000).toISOString();
  return [
    { ts: at, run_id: runId, task_id: "W1-T15342", step: "review.reviewer", ...(provider === undefined ? {} : { provider }) },
    { ts: at, run_id: runId, task_id: "W1-T15342", step: "review.posted", pr_url: PR_URL, head_sha: head, state,
      evaluator_provenance: provenanceOf(provider ?? null, `session-${n}`) },
  ];
}

/** A deterministic post (no reviewer started): `rmd review`'s starting provenance, no provider and no session. */
const deterministicAt = (head: string, minutesAgo: number): Row => ({ ts: new Date(NOW - minutesAgo * 60_000).toISOString(),
  run_id: `review-PR21342-det-${minutesAgo}`, task_id: "W1-T15342", step: "review.posted", pr_url: PR_URL, head_sha: head,
  state: "failure", unmet_criteria: ["acceptance block unparseable"], evaluator_provenance: provenanceOf(null, null) });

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
    // A reviewer that starts: the production effect appends the dispatch's sticky row where its reviewer starts (C4).
    postReview: (p: ReviewDispatchPr, mode?: { kind: string }, attemptId?: string) => {
      reviewed.push(p);
      if (p.stickyReviewerRow !== undefined) appendLedger(ledgerPath, { ...p.stickyReviewerRow, review_mode: mode?.kind, review_attempt_id: attemptId } as never);
    }, runId: "SWEEP-1", now: () => NOW,
    // The CLI's own logger (src/cli/commands/sweep.ts) appends every logged step to the ledger.
    ...(productionLog ? { log: (step: string, extra: Record<string, unknown> = {}) =>
      appendLedger(ledgerPath, { run_id: "SWEEP-1", task_id: "SWEEP", step, lane: "sweep", ...extra } as never) } : {}) } as never;
}
const rowsAt = (path: string): Row[] => existsSync(path)
  ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row) : [];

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
  // A deterministic failure (no semantic judge: no review.reviewer row, no evaluator provenance) on a newer head names no
  // judge, so the walk steps back to the head Codex judged and keeps Codex.
  const deterministic: Row = { ts: new Date(NOW - 4 * 60_000).toISOString(), run_id: "review-PR21342-det", task_id: "W1-T15342",
    step: "review.posted", pr_url: PR_URL, head_sha: MID, state: "failure", unmet_criteria: ["acceptance block unparseable"] };
  const throughDeterministic = await dispatched([...judged(1, "codex"), deterministic]);
  assert.deepEqual(throughDeterministic.pr.excludeProviders, ["claude"], "a deterministic failure never hides the earlier judge");
  assert.equal(throughDeterministic.sticky?.judged_head_sha, OLD);
  assert.equal(stickyReviewerExclusion(viewFor(), [deterministic]).reason, "no earlier head of this pull request has a verdict a reviewer judged");
  // The production deterministic row stamps `evaluator_provenance` with no provider and no session: it names no judge, so the
  // walk still steps back to Codex's head rather than stopping at an "unread" provider.
  const stamped = await dispatched([...judged(1, "codex"), deterministicAt(MID, 4)]);
  assert.deepEqual(stamped.pr.excludeProviders, ["claude"], "a stamped deterministic failure never hides the earlier judge");
  assert.equal(stamped.sticky?.judged_head_sha, OLD);
  assert.match(String(stamped.sticky?.reason), /keeps codex/);
  // A deterministic re-post on the judged head itself is no second judge either.
  const sameHead = stickyReviewerExclusion(viewFor(), [...judged(1, "claude"), deterministicAt(OLD, 3)]);
  assert.deepEqual(sameHead.excludeProviders, ["codex"]);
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
  // C3: the sticky row is evidence only. A ladder re-run (W1-T13945) whose exclusion found no alternative is a rung-4 hold,
  // and no sticky receipt, for this PR, this attempt or any other, turns it back into a re-run.
  const ladderRows = (stickyPr: number, stickyAttempt: string, latestAttempt: string | null = "attempt-w2"): Row[] => [
    ...judged(1, "claude"), ...withheldAt(1, "claude"),
    { ts: new Date(NOW - 8.5 * 60_000).toISOString(), run_id: "SWEEP-0", task_id: "W1-T15342", step: STICKY_REVIEWER_STEP, pr_number: stickyPr,
      head_sha: HEAD, exclude_providers: ["codex"], review_attempt_id: stickyAttempt },
    ...withheldAt(2, "claude", { exclusion_unhonoured: "no eligible alternative", review_attempt_id: latestAttempt })];
  const bare = [...judged(1, "claude"), ...withheldAt(1, "claude"),
    ...withheldAt(2, "claude", { exclusion_unhonoured: "no eligible alternative", review_attempt_id: "attempt-w2" })];
  assert.equal(reviewWithheldLadder(viewFor(), bare)?.rung, 4, "positive control: the router's unhonoured exclusion holds at rung 4");
  for (const [pr, attempt, latest] of [[21342, "attempt-w2", "attempt-w2"], [21999, "attempt-w2", "attempt-w2"],
    [21342, "attempt-w2", null], [21342, "attempt-other", "attempt-w2"]] as const) {
    assert.deepEqual(reviewWithheldLadder(viewFor(), ladderRows(pr, attempt, latest)), reviewWithheldLadder(viewFor(), bare),
      `a sticky receipt (PR ${pr}, ${attempt}) leaves the ladder's decision exactly as without it`);
  }
  // C3: earlier Codex is eligible only on credits, so the tier rule keeps Claude on subscription and Claude's reviewer row
  // marks the sticky exclusion unhonoured (src/cli/commands/review.ts). The sweep's dispatch row for that attempt names the
  // exclusion as the sticky reviewer's, so two Claude withholds re-run on another evaluator (rung 2) exactly as on main.
  const unhonoured: Row = { exclusion_unhonoured: "no eligible alternative", exclude_providers: ["claude"] };
  const dispatchOf = (n: number, sticky: boolean): Row => ({ ts: new Date(NOW - (10.5 - n) * 60_000).toISOString(), run_id: "SWEEP-0",
    task_id: "SWEEP", step: "sweep.post_review.attempt", pr_number: 21342, pr_url: PR_URL, head_sha: HEAD, review_attempt_id: `attempt-w${n}`,
    ...(sticky ? { sticky_exclude_providers: ["claude"] } : {}) });
  const mainRows = [...judged(1, "codex"), dispatchOf(1, false), ...withheldAt(1, "claude"), dispatchOf(2, false), ...withheldAt(2, "claude")];
  const onMain = reviewWithheldLadder(viewFor(), mainRows);
  assert.equal(onMain?.rung, 2, "positive control: two Claude withholds with no exclusion re-run on another evaluator");
  const stickyRows = [...judged(1, "codex"), dispatchOf(1, true), ...withheldAt(1, "claude", { ...unhonoured }),
    dispatchOf(2, true), ...withheldAt(2, "claude", { ...unhonoured })];
  assert.deepEqual(reviewWithheldLadder(viewFor(), stickyRows), onMain,
    "an unhonoured sticky exclusion leaves the ladder's decision exactly as on main");
  // The same unhonoured mark on an exclusion the sticky reviewer did not add (the ladder's own reroute, a re-admission) still
  // holds at rung 4, as on main.
  const ownRows = [...judged(1, "codex"), dispatchOf(1, false), ...withheldAt(1, "claude", { ...unhonoured }),
    dispatchOf(2, false), ...withheldAt(2, "claude", { ...unhonoured })];
  assert.equal(reviewWithheldLadder(viewFor(), ownRows)?.rung, 4);
  // The dispatch names the sticky part of its exclusion, and the production review effect writes it on the attempt row.
  assert.deepEqual((await dispatched(judged(1, "codex"))).pr.stickyExcludeProviders, ["claude"]);
  assert.equal(explicit.pr.stickyExcludeProviders, undefined, "a run's own exclusion is never marked sticky");
  const effect = productionPostReview();
  await effect.postReview({ ...viewFor(), excludeProviders: ["claude"], stickyExcludeProviders: ["claude"] } as ReviewDispatchPr,
    { kind: "full-review" }, "attempt-sticky");
  assert.deepEqual(effect.logged.find((r) => r.step === "sweep.post_review.attempt")?.sticky_exclude_providers, ["claude"]);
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
  assert.match(String(logged.stickyRows[0]?.review_attempt_id), /^review-PR21342-/);  // C4: inside the production review effect, a refusal before the reviewer starts writes no row.
  await refusedReviewWritesNoStickyRow();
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
  assert.deepEqual(row?.exclude_providers, []);  // C5: the split is read from the rotated union, not the live file alone.
  await splitAcrossRotationAddsNoExclusion();
  await tornSecondJudgeAddsNoExclusion();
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
  // Two withheld attempts belong to the W1-T13945 ladder: its rung 2 names its own exclusion, and the sticky reader adds none.
  const ladder = await dispatched([...judged(1, "claude"), ...withheldAt(1, "codex"), ...withheldAt(2, "codex")]);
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

/** The production review effect, with a recording in-process review runner in place of `rmd review`. */
function productionPostReview(withReuseRunner = false, runner?: (attemptId: string | undefined) => Promise<number>): {
  postReview: NonNullable<ReturnType<typeof buildSweepEffects>["postReview"]>; ledgerPath: string; ran: string[]; logged: Row[];
} {
  const root = join(tmp, `effects-${ledgerSeq++}`);
  mkdirSync(root, { recursive: true });
  const ledgerPath = join(root, "ledger.ndjson");
  const ran: string[] = [];
  const logged: Row[] = [];
  const effects = buildSweepEffects({
    owner: "o", repo: "r", config: { root, claudeBin: "/bin/true" } as Config, ledgerPath, runId: "SWEEP-1",
    plan: { tasks: [], byId: new Map() } as unknown as Plan, log: (step: string, extra: Row = {}) => { logged.push({ step, ...extra }); },
    policy: DEFAULT_SWEEP_POLICY,
    contributorAdmissionImpl: async () => {},
    reviewRunner: async (_n: number, _plan: boolean, attemptId?: string) => { ran.push(String(attemptId)); return runner ? runner(attemptId) : 0; },
    // The CLI's reuse runner (src/cli/commands/sweep.ts) falls back to a full review carrying `pr.excludeProviders`.
    ...(withReuseRunner ? { reviewReuseRunner: async (p: ReviewDispatchPr, m: { kind: string }, attemptId?: string) => {
      ran.push(`${m.kind}->full:${String(attemptId)}:${(p.excludeProviders ?? []).join(",")}`); return 0;
    } } : {}),
  } as unknown as BuildSweepEffectsDeps);
  return { postReview: effects.postReview!, ledgerPath, ran, logged };
}

/** a review the effect refuses to start writes no sticky row. */
async function refusedReviewWritesNoStickyRow(): Promise<void> {
  // C4: the row lands where the reviewer starts, never before a refusal inside the review effect.
  const stickyReviewerRow = { run_id: "SWEEP-1", task_id: "W1-T15342", step: STICKY_REVIEWER_STEP, pr_number: 21342, head_sha: HEAD,
    provider: "claude", judged_head_sha: OLD, exclude_providers: ["codex"], reason: "keeps claude" };
  const pr = { ...viewFor(), stickyReviewerRow } as unknown as ReviewDispatchPr;
  const retired = productionPostReview();
  await runInWorkerSpawnScope({ retiredBy: "drain lock released" }, () => retired.postReview(pr, { kind: "full-review" }, "attempt-r"));
  assert.deepEqual(retired.ran, [], "a retired daemon starts no reviewer");
  assert.equal(rowsAt(retired.ledgerPath).filter((r) => r.step === STICKY_REVIEWER_STEP).length, 0, "and writes no sticky row");
  const started = productionPostReview();
  await started.postReview(pr, { kind: "full-review" }, "attempt-s");
  assert.deepEqual(started.ran, ["attempt-s"], "positive control: the reviewer starts");
  const rows = rowsAt(started.ledgerPath).filter((r) => r.step === STICKY_REVIEWER_STEP);
  assert.equal(rows.length, 1, "one sticky row where the reviewer starts");
  assert.equal(rows[0]?.review_attempt_id, "attempt-s", "naming the attempt it started");
  // C4: a requested proof-only, reuse or restore review the runner turns into a full review carries the sticky exclusion, so
  // that dispatch writes its one row too, whatever mode was requested.
  for (const mode of [{ kind: "discriminate-only", judgedHeadSha: OLD }, { kind: "reuse", judgedHeadSha: OLD },
    { kind: "restore", regressionKey: `W1-T15342@${HEAD}|x` }] as const) {
    const fallback = productionPostReview(true);
    await fallback.postReview({ ...pr, excludeProviders: ["codex"] } as ReviewDispatchPr, mode as never, `attempt-${mode.kind}`);
    assert.deepEqual(fallback.ran, [`${mode.kind}->full:attempt-${mode.kind}:codex`], `positive control: the ${mode.kind} runner ran`);
    const fallbackRows = rowsAt(fallback.ledgerPath).filter((r) => r.step === STICKY_REVIEWER_STEP);
    assert.equal(fallbackRows.length, 1, `a ${mode.kind} dispatch writes exactly one sticky row`);
    assert.equal(fallbackRows[0]?.review_mode, mode.kind);
    assert.equal(fallbackRows[0]?.review_attempt_id, `attempt-${mode.kind}`);
  }
}

/** a split earlier head across a ledger rotation adds no exclusion. */
async function splitAcrossRotationAddsNoExclusion(): Promise<void> {
  // C5: Claude judged the old head under one input, Codex under another (a PR body edit). Rotation keeps only the task's
  // newest input, so the Claude verdict survives only in the archive; the sticky reader reads the rotated union.
  const dir = join(tmp, `rotated-${ledgerSeq++}`);
  mkdirSync(dir, { recursive: true });
  const ledgerPath = join(dir, "ledger.ndjson");
  // A failure that names its unmet criteria carries them itself, so rotation drops the earlier input's row (W1-T5517).
  const withInput = (rows: Row[], digest: string) => rows.map((r) => r.step === "review.posted"
    ? { ...r, review_input_digest: digest, unmet_criteria: ["C1"] } : r);
  for (const row of [...withInput(judged(1, "claude"), "v2:before-edit"), ...withInput(judged(2, "codex"), "v2:after-edit")]) {
    appendLedger(ledgerPath, row as never, { ceilingBytes: Number.MAX_SAFE_INTEGER });
  }
  for (let n = 0; n < 1500; n++) {
    writeFileSync(ledgerPath, JSON.stringify({ step: "ci.polling", run_id: `noise-${n}`, task_id: "W1-NOISE", detail: "x".repeat(64) }) + "\n", { flag: "a" });
  }
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 100_000 }).rotated, true, "setup sanity: the ledger rotated");
  const live = rowsAt(ledgerPath);
  assert.equal(live.some((r) => r.step === "review.posted" && r.review_input_digest === "v2:before-edit"), false,
    "setup sanity: rotation archived the earlier input's verdict");
  assert.equal(stickyReviewerExclusion(viewFor(), live).provider, "codex", "a live-only read would keep codex alone");
  const reviewed: ReviewDispatchPr[] = [];
  await runSweep([viewFor()], { arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath,
    postReview: (p: ReviewDispatchPr) => { reviewed.push(p); }, runId: "SWEEP-1", now: () => NOW } as never, DEFAULT_SWEEP_POLICY);
  assert.equal(reviewed.length, 1, "the review is dispatched");
  assert.equal(reviewed[0]?.excludeProviders, undefined, "two providers judged the newest earlier head: no exclusion");
  assert.equal(reviewed[0]?.stickyReviewerRow?.reason, "the judged head was reviewed by claude and codex");
}

test("W1-T15447 a split earlier head says so even when the new head has withheld", async () => {
  // C5: two providers on the newest earlier head, then a withheld attempt on the new head: no exclusion, and the row
  // names the contradiction rather than the withhold.
  const { pr, sticky } = await dispatched([...judged(1, "claude"), ...judged(2, "codex"), ...withheldAt(1, "codex")]);
  assert.equal(pr.excludeProviders, undefined);
  assert.equal(sticky?.reason, "the judged head was reviewed by claude and codex");
});

/** a torn verdict that may be this PR's adds no exclusion. */
async function tornSecondJudgeAddsNoExclusion(): Promise<void> {
  // C5: Claude judged the old head and Codex's verdict on it was torn by a short write (src/lib/ledger.ts appendLedger). The
  // torn line still names its run and task, so the reader knows it may be this PR's second judge: history unread.
  const codexPosted = JSON.stringify(judged(2, "codex")[1]);
  const torn = codexPosted.slice(0, codexPosted.indexOf('"head_sha"') + 14);
  const withTorn = async (line: string): Promise<{ pr: ReviewDispatchPr | undefined; reason: unknown }> => {
    const d = sweepDeps(judged(1, "claude"));
    // A short write leaves no newline (src/lib/ledger.ts appendLedger); the next append terminates it (W1-T15438 C2).
    writeFileSync(d.ledgerPath, line, { flag: "a" });
    await runSweep([viewFor()], d, DEFAULT_SWEEP_POLICY);
    return { pr: d.reviewed[0], reason: d.reviewed[0]?.stickyReviewerRow?.reason };
  };
  assert.throws(() => JSON.parse(torn), "setup sanity: the line is torn");
  const mine = await withTorn(torn);
  assert.ok(mine.pr !== undefined, "the review is dispatched");
  assert.equal(mine.pr.excludeProviders, undefined, "a torn verdict that may be this PR's judge adds no exclusion");
  assert.equal(mine.reason, "a reviewer history row of this pull request is torn");
  // Positive control: a torn line that names another pull request's run leaves this PR's history whole.
  const otherPr = (line: string): string => line.replaceAll("review-PR21342-", "review-PR29999-").replaceAll("W1-T15342", "W1-T29999")
    .replaceAll("/pull/21342", "/pull/29999");
  const other = await withTorn(otherPr(torn));
  assert.deepEqual(other.pr?.excludeProviders, ["codex"], "another PR's torn row keeps claude");
  // Torn before its pr_url, the line still names its run: another PR's run is not this PR's judge, this PR's run is.
  const beforeUrl = torn.slice(0, torn.indexOf('"pr_url"') + 4);
  assert.deepEqual((await withTorn(otherPr(beforeUrl))).pr?.excludeProviders, ["codex"]);
  assert.equal((await withTorn(beforeUrl)).pr?.excludeProviders, undefined);
}

const stickyRowFor = (): Row => ({ run_id: "SWEEP-1", task_id: "W1-T15342", step: STICKY_REVIEWER_STEP, pr_number: 21342, head_sha: HEAD,
  provider: "claude", judged_head_sha: OLD, exclude_providers: ["codex"], reason: "keeps claude" });

test("W1-T15447 a failed sticky row write never blocks the review start and the attempt names it", async () => {
  // C3: an ENOSPC (here EISDIR: the ledger path is a directory) on the sticky receipt's append must not throw through the
  // review effect before its runner starts. The swallowed failure is named on the attempt's done row, never dropped.
  const effect = productionPostReview();
  mkdirSync(effect.ledgerPath, { recursive: true });
  const pr = { ...viewFor(), excludeProviders: ["codex"], stickyReviewerRow: stickyRowFor() } as unknown as ReviewDispatchPr;
  await effect.postReview(pr, { kind: "full-review" }, "attempt-enospc");
  assert.deepEqual(effect.ran, ["attempt-enospc"], "the reviewer starts although its sticky receipt could not be written");
  const done = effect.logged.find((r) => r.step === "sweep.post_review.done");
  assert.ok(done !== undefined, `the attempt settles: ${JSON.stringify(effect.logged.map((r) => r.step))}`);
  assert.match(String(done.sticky_row_unwritten), /EISDIR|illegal operation on a directory/, "the done row names the lost receipt");
  // Positive control: a written receipt leaves the done row without the field.
  const ok = productionPostReview();
  await ok.postReview(pr, { kind: "full-review" }, "attempt-ok");
  assert.equal(ok.logged.find((r) => r.step === "sweep.post_review.done")?.sticky_row_unwritten, undefined);
});

test("W1-T15447 a pacer gap retry of one attempt writes its sticky row once", async () => {
  // C4: a GhPaceWouldBlockError before any review phase makes the sweep re-run the same attempt (postReviewPastPacerGaps). The
  // sticky receipt is keyed by that attempt id, so the retried dispatch writes exactly one row.
  let calls = 0;
  const effect = productionPostReview(false, async () => {
    calls += 1;
    if (calls === 1) throw new GhPaceWouldBlockError(25);
    return 0;
  });
  const pr = { ...viewFor(), excludeProviders: ["codex"], stickyReviewerRow: stickyRowFor() } as unknown as ReviewDispatchPr;
  await postReviewPastPacerGaps((phase) => effect.postReview(pr, { kind: "full-review" }, "attempt-gap", phase), { sleep: async () => {} });
  assert.deepEqual(effect.ran, ["attempt-gap", "attempt-gap"], "positive control: the same attempt ran twice across the gap");
  const rows = rowsAt(effect.ledgerPath).filter((r) => r.step === STICKY_REVIEWER_STEP);
  assert.equal(rows.length, 1, `one sticky row per attempt: ${JSON.stringify(rows)}`);
  assert.equal(rows[0]?.review_attempt_id, "attempt-gap");
  // A different attempt of the same dispatch is its own receipt.
  await effect.postReview(pr, { kind: "full-review" }, "attempt-next");
  assert.equal(rowsAt(effect.ledgerPath).filter((r) => r.step === STICKY_REVIEWER_STEP).length, 2);
});

test("W1-T15447 a verdict torn before its step is unreadable history", async () => {
  // C5: a short write can tear a review.posted row before its step is complete. The step pattern must not drop it unparsed:
  // the torn row may be this PR's second judge, so the history is unread, no exclusion is added, and the row says so.
  const codexPosted = JSON.stringify({ ts: new Date(NOW - 10 * 60_000).toISOString(), host: "h", actor_pid: 1, ...judged(2, "codex")[1] });
  const torn = codexPosted.slice(0, codexPosted.indexOf('"step"') + 5);
  assert.throws(() => JSON.parse(torn), "setup sanity: the line is torn");
  assert.ok(!/"step":"[^"]*"/.test(torn), "setup sanity: the torn line names no complete step");
  const withTorn = async (line: string): Promise<{ pr: ReviewDispatchPr | undefined; reason: unknown }> => {
    const d = sweepDeps(judged(1, "claude"));
    // A short write leaves no newline (src/lib/ledger.ts appendLedger); the next append terminates it (W1-T15438 C2).
    writeFileSync(d.ledgerPath, line, { flag: "a" });
    await runSweep([viewFor()], d, DEFAULT_SWEEP_POLICY);
    return { pr: d.reviewed[0], reason: d.reviewed[0]?.stickyReviewerRow?.reason };
  };
  const mine = await withTorn(torn);
  assert.ok(mine.pr !== undefined, "the review is dispatched");
  assert.equal(mine.pr.excludeProviders, undefined, "a verdict torn before its step adds no exclusion");
  assert.equal(mine.reason, "a reviewer history row of this pull request is torn");
  // Positive control: the same tear on another pull request's run keeps claude.
  const other = await withTorn(torn.replaceAll("review-PR21342-", "review-PR29999-").replaceAll("W1-T15342", "W1-T29999"));
  assert.deepEqual(other.pr?.excludeProviders, ["codex"], "another PR's torn row keeps claude");
  // A torn row whose complete step is not review history is no judge, and keeps claude.
  const polling = JSON.stringify({ ts: new Date(NOW - 60_000).toISOString(), run_id: "review-PR21342-9", task_id: "W1-T15342",
    step: "ci.polling", detail: "xxxxxxxx" });
  assert.deepEqual((await withTorn(polling.slice(0, -6))).pr?.excludeProviders, ["codex"]);
  // The tear stands alone: since W1-T15438 C2 the sweep's own next append opens with the missing newline.
  const d = sweepDeps(judged(1, "claude"));
  writeFileSync(d.ledgerPath, torn, { flag: "a" });
  await runSweep([viewFor()], d, DEFAULT_SWEEP_POLICY);
  const alone = readFileSync(d.ledgerPath, "utf8").split("\n").find((l) => l.startsWith(torn));
  assert.equal(alone, torn, "setup sanity: the torn row is its own line");
});

test("W1-T15447 a complete row appended onto a torn verdict leaves the history unread", async () => {
  // C5: a short write tore this PR's Codex verdict before its step and, before W1-T15438 C2, the next append joined a complete
  // review row of ANOTHER pull request. The joined line has that row's complete step and pr_url, so neither may hide the tear:
  // the torn prefix is this PR's possible second judge, so no exclusion is added and the row says the history is unread.
  const codexPosted = JSON.stringify({ ts: new Date(NOW - 10 * 60_000).toISOString(), host: "h", actor_pid: 1, ...judged(2, "codex")[1] });
  const torn = codexPosted.slice(0, codexPosted.indexOf('"step"') + 5);
  const otherVerdict: Row = { ...judged(3, "claude")[1], run_id: "review-PR29999-3", task_id: "W1-T29999",
    pr_url: "https://github.com/o/r/pull/29999" };
  const withJoined = async (prefix: string): Promise<{ pr: ReviewDispatchPr | undefined; reason: unknown; line: string | undefined }> => {
    const d = sweepDeps(judged(1, "claude"));
    // A join written before W1-T15438 C2 (appendLedger now terminates a torn tail first) stays in the ledger's history.
    const complete = JSON.stringify({ ts: new Date(NOW - 5 * 60_000).toISOString(), host: "h", actor_pid: 1, ...otherVerdict });
    writeFileSync(d.ledgerPath, `${prefix}${complete}\n`, { flag: "a" });
    const line = readFileSync(d.ledgerPath, "utf8").split("\n").find((l) => l.startsWith(prefix));
    await runSweep([viewFor()], d, DEFAULT_SWEEP_POLICY);
    return { pr: d.reviewed[0], reason: d.reviewed[0]?.stickyReviewerRow?.reason, line };
  };
  const mine = await withJoined(torn);
  assert.ok(mine.line !== undefined && /"step":"review\.posted"/.test(mine.line.slice(torn.length)), `setup sanity: one joined line: ${mine.line}`);
  assert.throws(() => JSON.parse(mine.line!), "setup sanity: the joined line is no single row");
  assert.ok(mine.pr !== undefined, "the review is dispatched");
  assert.equal(mine.pr.excludeProviders, undefined, "a torn verdict joined to a complete row adds no exclusion");
  assert.equal(mine.reason, "a reviewer history row of this pull request is torn");
  // Positive control: the same join under another pull request's torn prefix leaves this PR's history whole.
  const other = await withJoined(torn.replaceAll("review-PR21342-", "review-PR29998-").replaceAll("W1-T15342", "W1-T29998"));
  assert.deepEqual(other.pr?.excludeProviders, ["codex"], "another PR's torn row keeps claude");
});
