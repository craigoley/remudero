/**
 * W1-T15447 — a pull request keeps the reviewer provider that judged its earlier heads.
 *
 * OBSERVED 2026-11-30: reviews fell back from Claude to Codex as Claude crossed its reserve, so one pull request could be
 * passed on one head by one provider and failed on the next by the other: the verdict followed capacity, not the code.
 * This reader names the provider of the PR's newest judged head; the sweep then excludes every other provider at
 * dispatch. An exclusion is not a pin: the router skips an excluded provider only while an alternative is eligible
 * (`excludeProviders`, src/lib/worker.ts), so no review ever waits for the earlier provider.
 */
import { isWorkerProviderId, WORKER_PROVIDER_IDS, type WorkerProviderId } from "./config.js";

export const STICKY_REVIEWER_STEP = "review.sweep.sticky_reviewer" as const;

/** The sweep's sticky choice for one dispatch: an exclusion list, or the reason it adds none. */
export interface StickyReviewer {
  excludeProviders?: WorkerProviderId[];
  provider?: WorkerProviderId;
  judgedHeadSha?: string;
  reason: string;
}

const isTerminalPosted = (row: Record<string, unknown>, prUrl: string): boolean =>
  row.step === "review.posted" && row.pr_url === prUrl && (row.state === "success" || row.state === "failure") &&
  typeof row.head_sha === "string" && typeof row.run_id === "string";

/** The provider that judged the pull request's newest judged head: each terminal `review.posted` row's
 *  `evaluator_provenance.provider`, else the same run's `review.reviewer` row. A head with a withheld attempt of its own keeps W1-T13945's ladder in charge, so
 *  its unhonoured-exclusion reading only ever sees the ladder's own exclusions. */
export function stickyReviewerExclusion(
  pr: { prUrl: string; headSha: string },
  lines: ReadonlyArray<Record<string, unknown>>,
): StickyReviewer {
  if (lines.some((row) => row.step === "review.semantic_incomplete" && row.pr_url === pr.prUrl && row.head_sha === pr.headSha)) {
    return { reason: "this head has a withheld attempt; the withheld-verdict ladder routes it" };
  }
  const judgedHeadSha = lines.findLast((row) => isTerminalPosted(row, pr.prUrl))?.head_sha as string | undefined;
  if (judgedHeadSha === undefined) return { reason: "no head of this pull request has a posted verdict" };
  const providers = new Set<WorkerProviderId | undefined>();
  for (const posted of lines.filter((row) => isTerminalPosted(row, pr.prUrl) && row.head_sha === judgedHeadSha)) {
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
  return {
    provider, judgedHeadSha, excludeProviders: WORKER_PROVIDER_IDS.filter((id) => id !== provider),
    reason: `keeps ${provider}, which judged ${judgedHeadSha.slice(0, 7)}`,
  };
}
