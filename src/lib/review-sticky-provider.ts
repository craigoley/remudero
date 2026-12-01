/**
 * W1-T15447 — a pull request keeps the reviewer provider that judged its earlier heads.
 *
 * OBSERVED 2026-11-30: reviews fell back from Claude to Codex as Claude crossed its reserve, so one pull request could be
 * passed on one head by one provider and failed on the next by the other: the verdict followed capacity, not the code.
 * This reader names the provider of the PR's newest judged earlier head; the sweep then excludes the other auctioned provider at
 * dispatch. An exclusion is not a pin: the router skips an excluded provider only while an alternative is eligible
 * (`excludeProviders`, src/lib/worker.ts), so no review ever waits for the earlier provider.
 */
import { canonicalWorkerProviderId, isWorkerProviderId, WORKER_PROVIDER_IDS, type WorkerProviderId } from "./config.js";

/** The providers the review router auctions between. `cash` is mount-affinity only and the overflow fallback's last
 *  resort (src/lib/worker.ts), so an exclusion never names it: excluding it would drop that fallback. */
const AUCTION_PROVIDERS: readonly WorkerProviderId[] = WORKER_PROVIDER_IDS.filter((id) => canonicalWorkerProviderId(id) !== "cash");

export const STICKY_REVIEWER_STEP = "review.sweep.sticky_reviewer" as const;

/** The sweep's sticky choice for one dispatch: an exclusion list, or the reason it adds none. */
export interface StickyReviewer {
  excludeProviders?: WorkerProviderId[];
  provider?: WorkerProviderId;
  judgedHeadSha?: string;
  reason: string;
}

/** A terminal, judged verdict on an EARLIER head of this PR. This head's own verdict is never history: a reviewer-code or image
 *  requeue re-reviews the same head, and it spawns exactly as on origin/main. */
const isEarlierVerdict = (row: Record<string, unknown>, pr: { prUrl: string; headSha: string }): boolean =>
  row.step === "review.posted" && row.pr_url === pr.prUrl && (row.state === "success" || row.state === "failure") &&
  typeof row.head_sha === "string" && row.head_sha !== pr.headSha && typeof row.run_id === "string" &&
  // A reused verdict (`review_reused`) or a proof-only re-judgement (`review_discriminated`, both src/cli/commands/sweep.ts)
  // names no judge of its own: its judge sat on the head it was reused or discriminated from, an older head this walk
  // reaches next.
  row.review_reused !== true && row.review_discriminated !== true;

/** The provider that judged the pull request's newest JUDGED earlier head: each terminal `review.posted` row's
 *  `evaluator_provenance.provider`, else the same run's `review.reviewer` row. A verdict with neither names no judge at all
 *  (a deterministic post, e.g. an unparseable acceptance block, posts a terminal failure with no semantic reviewer), so it
 *  is no history: the walk steps back to the next older head until a verdict names a judge, and a deterministic failure
 *  never hides the provider that judged before it. `lines` should be the rotated union (rotation archives an earlier
 *  input's verdict on the same head), deduplicated here by row text so a live row and its archived copy count once. A
 *  withheld attempt on this head does not stop it: the ladder (W1-T13945) owns this head's exclusions. */
export function stickyReviewerExclusion(
  pr: { prUrl: string; headSha: string },
  lines: ReadonlyArray<Record<string, unknown>>,
): StickyReviewer {
  const seen = new Set<string>();
  const unique = lines.filter((row) => {
    const text = JSON.stringify(row);
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
  // A union read is not in file order: order by each row's own `ts` (a row with none keeps its place among its peers).
  const atMs = (row: Record<string, unknown>): number => (typeof row.ts === "string" ? Date.parse(row.ts) : NaN);
  const rows = unique.map((row, i) => ({ row, i, ms: atMs(row) }))
    .sort((a, b) => (Number.isFinite(a.ms) && Number.isFinite(b.ms) && a.ms !== b.ms ? a.ms - b.ms : a.i - b.i)).map((e) => e.row);
  const reviewerOf = new Map<unknown, Record<string, unknown>>();
  for (const row of rows) if (row.step === "review.reviewer") reviewerOf.set(row.run_id, row);
  // Undefined: no judge (skip the row); null: a judge whose provider is unreadable.
  const judgeOf = (posted: Record<string, unknown>): WorkerProviderId | null | undefined => {
    // The posted row's own evaluator provenance names its judge, also when an outbox drain or a reused decision wrote it
    // under a run with no `review.reviewer` row; rows written before provenance rode on them join that run's row.
    const provenance = posted.evaluator_provenance as { provider?: unknown } | undefined;
    if (provenance !== undefined && provenance !== null) return isWorkerProviderId(provenance.provider) ? provenance.provider : null;
    const reviewer = reviewerOf.get(posted.run_id);
    if (reviewer === undefined) return undefined;
    return isWorkerProviderId(reviewer.provider) ? reviewer.provider : null;
  };
  const verdicts = rows.filter((row) => isEarlierVerdict(row, pr));
  const heads: string[] = [];
  for (const row of verdicts) {
    const head = row.head_sha as string;
    const at = heads.indexOf(head);
    if (at >= 0) heads.splice(at, 1);
    heads.push(head); // newest last: a head's place is its newest verdict's
  }
  if (heads.length === 0) return { reason: "no earlier head of this pull request has a posted verdict" };
  for (const judgedHeadSha of heads.reverse()) {
    const judges = verdicts.filter((row) => row.head_sha === judgedHeadSha).map(judgeOf).filter((j) => j !== undefined);
    if (judges.length === 0) continue; // every verdict on this head was deterministic: step back to an older head
    if (judges.includes(null)) return { judgedHeadSha, reason: "the reviewer provider of the judged head is unread" };
    const providers = [...new Set(judges as WorkerProviderId[])].sort();
    if (providers.length > 1) return { judgedHeadSha, reason: `the judged head was reviewed by ${providers.join(" and ")}` };
    const provider = providers[0]!;
    if (!AUCTION_PROVIDERS.includes(provider)) {
      return { provider, judgedHeadSha, reason: `${provider} judged ${judgedHeadSha.slice(0, 7)} but is not auctioned; no exclusion keeps it` };
    }
    return {
      provider, judgedHeadSha, excludeProviders: AUCTION_PROVIDERS.filter((id) => id !== provider),
      reason: `keeps ${provider}, which judged ${judgedHeadSha.slice(0, 7)}`,
    };
  }
  return { reason: "no earlier head of this pull request has a verdict a reviewer judged" };
}
