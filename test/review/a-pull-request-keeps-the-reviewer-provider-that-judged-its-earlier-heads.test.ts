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
import { REVIEW_REQUEUED_STEP } from "#src/lib/sweep.js";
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
function sweepDeps(rows: Row[]): SweepDeps & { reviewed: ReviewDispatchPr[]; ledgerPath: string } {
  const dir = join(tmp, `ledger-${ledgerSeq++}`);
  mkdirSync(dir, { recursive: true });
  const ledgerPath = join(dir, "ledger.ndjson");
  for (const row of rows) appendLedger(ledgerPath, row as never);
  const reviewed: ReviewDispatchPr[] = [];
  return { reviewed, ledgerPath, arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: (p: unknown) => { reviewed.push(p as ReviewDispatchPr); }, runId: "SWEEP-1", now: () => NOW } as never;
}
const rowsAt = (path: string): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);

async function dispatched(rows: Row[], view = viewFor()): Promise<{ pr: ReviewDispatchPr; sticky: Row | undefined }> {
  const d = sweepDeps(rows);
  await runSweep([view], d, DEFAULT_SWEEP_POLICY);
  assert.equal(d.reviewed.length, 1, `the review is dispatched: ${JSON.stringify(rowsAt(d.ledgerPath).filter((r) => String(r.step).startsWith("sweep")).map((r) => r.reason))}`);
  return { pr: d.reviewed[0]!, sticky: rowsAt(d.ledgerPath).findLast((r) => r.step === STICKY_REVIEWER_STEP) };
}

test("W1-T15447 a later head is spawned with every provider but the earlier reviewer excluded", async () => {
  const claude = await dispatched(judged(1, "claude"));
  assert.deepEqual(claude.pr.excludeProviders, ["codex", "cash", "openweight"]);
  const codex = await dispatched(judged(1, "codex"));
  assert.deepEqual(codex.pr.excludeProviders, ["claude", "cash", "openweight"]);
  // The newest judged head decides: claude judged the old head, codex a newer one.
  const newer = await dispatched([...judged(1, "claude"), ...judged(2, "codex", "bb".padEnd(40, "1"))]);
  assert.deepEqual(newer.pr.excludeProviders, ["claude", "cash", "openweight"]);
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
});

test("W1-T15447 an explicit exclusion and a first review spawn exactly as on main", async () => {
  const first = await dispatched([]);
  assert.equal(first.pr.excludeProviders, undefined, "a PR with no judged head adds no exclusion");
  assert.equal(first.sticky?.reason, "no head of this pull request has a posted verdict");
  // A head whose own attempt withheld stays with the W1-T13945 ladder: the sticky reader adds nothing.
  const withheld = [...judged(1, "claude"), { ts: new Date(NOW - 60_000).toISOString(), run_id: "review-PR21342-9", step: "review.semantic_incomplete",
    pr_url: PR_URL, head_sha: HEAD, reason: "reviewer output incomplete" }];
  assert.equal(stickyReviewerExclusion(viewFor(), withheld).excludeProviders, undefined);
  const ladder = await dispatched(withheld);
  assert.equal(ladder.pr.excludeProviders, undefined);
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
  assert.equal(explicit.sticky, undefined, "no sticky row when the dispatch already names an exclusion");
  // A pending verdict is not a judged head.
  assert.equal(stickyReviewerExclusion(viewFor(), judged(1, "claude", OLD, "pending")).excludeProviders, undefined);
});

test("W1-T15447 the sticky choice is logged with the earlier provider and head", async () => {
  const { sticky } = await dispatched(judged(1, "claude"));
  assert.equal(sticky?.provider, "claude");
  assert.equal(sticky?.judged_head_sha, OLD);
  assert.equal(sticky?.head_sha, HEAD);
  assert.equal(sticky?.pr_number, 21342);
  assert.deepEqual(sticky?.exclude_providers, ["codex", "cash", "openweight"]);
  assert.match(String(sticky?.reason), /keeps claude, which judged fd98452/);
});

test("W1-T15447 an unread or split history adds no exclusion and names why", () => {
  const unread = stickyReviewerExclusion(viewFor(), judged(1, undefined));
  assert.equal(unread.excludeProviders, undefined);
  assert.equal(unread.reason, "the reviewer provider of the judged head is unread");
  const split = stickyReviewerExclusion(viewFor(), [...judged(1, "claude"), ...judged(2, "codex")]);
  assert.equal(split.excludeProviders, undefined);
  assert.equal(split.reason, "the judged head was reviewed by claude and codex");
});

test("W1-T15447 a verdict posted under a run with no reviewer row keeps the provider its provenance names", async () => {
  // An outbox drain or a reused decision writes review.posted under its own run, which has no review.reviewer row.
  const drained: Row = { ts: new Date(NOW - 5 * 60_000).toISOString(), run_id: "SWEEP-DRAIN-7", task_id: "W1-T15342",
    step: "review.posted", pr_url: PR_URL, head_sha: OLD, state: "failure", evaluator_provenance: { provider: "codex" } };
  const { pr, sticky } = await dispatched([drained]);
  assert.deepEqual(pr.excludeProviders, ["claude", "cash", "openweight"], "every provider but the stamped judge is excluded");
  assert.equal(sticky?.provider, "codex");
  // The stamp wins over a same-run reviewer row that disagrees with it.
  const stamped = judged(1, "claude").map((row) => row.step === "review.posted" ? { ...row, evaluator_provenance: { provider: "codex" } } : row);
  assert.equal(stickyReviewerExclusion({ prUrl: PR_URL, headSha: HEAD }, stamped).provider, "codex");
});
