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

/** The provider that judged the pull request's newest judged EARLIER head: each terminal `review.posted` row's
 *  `evaluator_provenance.provider`, else the same run's `review.reviewer` row. A withheld attempt on this head does not
 *  stop it: the ladder (W1-T13945) ignores an unhonoured sticky exclusion when it judges whether evaluators are left
 *  (`stickyDispatchedLatest`, sweep.ts). */
export function stickyReviewerExclusion(
  pr: { prUrl: string; headSha: string },
  lines: ReadonlyArray<Record<string, unknown>>,
): StickyReviewer {
  const judgedHeadSha = lines.findLast((row) => isEarlierVerdict(row, pr))?.head_sha as string | undefined;
  if (judgedHeadSha === undefined) return { reason: "no earlier head of this pull request has a posted verdict" };
  const providers = new Set<WorkerProviderId | undefined>();
  for (const posted of lines.filter((row) => isEarlierVerdict(row, pr) && row.head_sha === judgedHeadSha)) {
    // The posted row's own evaluator provenance names its judge, also when an outbox drain or a reused decision wrote
    // it under a run with no `review.reviewer` row; rows written before provenance rode on them join that run's row.
    const stamped = (posted.evaluator_provenance as { provider?: unknown } | undefined)?.provider;
    if (isWorkerProviderId(stamped)) { providers.add(stamped); continue; }
    const reviewer = lines.findLast((row) => row.step === "review.reviewer" && row.run_id === posted.run_id);
    providers.add(isWorkerProviderId(reviewer?.provider) ? reviewer.provider : undefined);
  }
  if (providers.has(undefined)) return { judgedHeadSha, reason: "the reviewer provider of the judged head is unread" };
  if (providers.size > 1) return { judgedHeadSha, reason: `the judged head was reviewed by ${[...providers].join(" and ")}` };
  const provider = [...providers][0]!;
  if (!AUCTION_PROVIDERS.includes(provider)) {
    return { provider, judgedHeadSha, reason: `${provider} judged ${judgedHeadSha.slice(0, 7)} but is not auctioned; no exclusion keeps it` };
  }
  return {
    provider, judgedHeadSha, excludeProviders: AUCTION_PROVIDERS.filter((id) => id !== provider),
    reason: `keeps ${provider}, which judged ${judgedHeadSha.slice(0, 7)}`,
  };
}
