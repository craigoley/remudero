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
import type { RefusedReviewerModel } from "./reviewer-model-incidents.js";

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

/** Who judged one terminal `review.posted` row, keyed on the record that a reviewer RAN, never on the row's shape:
 *  a provider id, `null` when a reviewer ran but its provider is unread, `undefined` when no reviewer ran (no judge).
 *  `rmd review` starts every verdict with `evaluator_provenance.provider: null` (src/cli/commands/review.ts) and fills it,
 *  with the session, only once a reviewer runs, logging that run's `review.reviewer` row beside it. So a deterministic post
 *  (no reviewer started) carries `provider: null` and no session: that names no judge, and is not "unread". The fields
 *  are read in order: the stamped provider (an outbox drain or a reused decision carries the original judge's stamp under a
 *  run with no reviewer row), then the same run's reviewer row, then a stamped session or served model with no provider. */
export function reviewJudgeOf(
  posted: Record<string, unknown>,
  reviewerOf: ReadonlyMap<unknown, Record<string, unknown>>,
): WorkerProviderId | null | undefined {
  const provenance = (posted.evaluator_provenance ?? undefined) as { provider?: unknown; sessionId?: unknown; servedModel?: unknown } | undefined;
  if (isWorkerProviderId(provenance?.provider)) return provenance.provider;
  const reviewer = reviewerOf.get(posted.run_id);
  if (reviewer !== undefined) return isWorkerProviderId(reviewer.provider) ? reviewer.provider : null;
  const ran = (value: unknown): boolean => typeof value === "string" && value !== "";
  if (provenance !== undefined && (ran(provenance.sessionId) || ran(provenance.servedModel))) return null;
  return undefined;
}

/** W1-T16314: the model that judged one `review.posted` row: the stamped routed model, else the served one, else the
 *  same run's `review.reviewer` routed model. */
function reviewModelOf(posted: Record<string, unknown>, reviewerOf: ReadonlyMap<unknown, Record<string, unknown>>): string | undefined {
  const provenance = (posted.evaluator_provenance ?? undefined) as { routedModel?: unknown; servedModel?: unknown } | undefined;
  return [provenance?.routedModel, provenance?.servedModel, reviewerOf.get(posted.run_id)?.routed_model]
    .find((model): model is string => typeof model === "string" && model !== "");
}

/** W1-T15447 C5 — whether a torn history line may be this pull request's. A torn line keeps its prefix, and every ledger row
 *  writes `run_id`, `task_id` and `step` before the body (src/lib/ledger.ts appendLedger), so a line the reader matched on its
 *  step still names its task and run. It is another pull request's only when a complete field says so; otherwise it may hold
 *  this PR's judge, and the history is unread for this PR. */
export function tornLineMayBeThisPr(line: string, pr: { prUrl: string; taskId?: string }): boolean {
  // C5: a short write leaves no newline, so the next append joins the torn prefix on one line. Every appended row opens
  // `{"ts":"` (appendLedger writes `ts` first), so each such opening starts one row: each is judged on its own fields, never
  // the joined row's, and one whose complete step is no review history holds no judge.
  return tornRowsOf(line).some((row) => mayHoldReviewHistory(row) && tornRowMayBeThisPr(row, pr));
}

/** C5: the rows a ledger line holds, split where a row opens. A line holds more than one only when a torn write was joined. */
export function tornRowsOf(line: string): string[] {
  return line.split(/(?=\{"ts":")/).filter((row) => row !== "");
}

const mayHoldReviewHistory = (row: string): boolean =>
  /"step":"review\.(?:posted|reviewer)"/.test(row) || !/"step":"[^"]*"/.test(row);

function tornRowMayBeThisPr(line: string, pr: { prUrl: string; taskId?: string }): boolean {
  // A field's complete JSON string literal, compared as written: no parse, so a torn escape attributes nothing.
  const field = (name: string): string | undefined => new RegExp(`"${name}":("(?:[^"\\\\]|\\\\.)*")`).exec(line)?.[1];
  const prUrl = field("pr_url");
  if (prUrl !== undefined) return prUrl === JSON.stringify(pr.prUrl);
  const prNumber = /\/pull\/(\d+)$/.exec(pr.prUrl)?.[1];
  const runPr = /^"review-PR(\d+)-/.exec(field("run_id") ?? "")?.[1];
  if (runPr !== undefined) return runPr === prNumber;
  const taskId = field("task_id");
  if (taskId !== undefined && pr.taskId !== undefined) return taskId === JSON.stringify(pr.taskId) || taskId === JSON.stringify(`PR-${prNumber}`);
  return true;
}

/** The provider that judged the pull request's newest JUDGED earlier head: each terminal `review.posted` row's
 *  `evaluator_provenance.provider`, else the same run's `review.reviewer` row. A verdict with neither names no judge at all
 *  (a deterministic post, e.g. an unparseable acceptance block, posts a terminal failure with no semantic reviewer), so it
 *  is no history: the walk steps back to the next older head until a verdict names a judge, and a deterministic failure
 *  never hides the provider that judged before it. `lines` should be the rotated union (rotation archives an earlier
 *  input's verdict on the same head), deduplicated here by row text so a live row and its archived copy count once. A
 *  withheld attempt on this head does not stop it: the ladder (W1-T13945) owns this head's exclusions. `tornLines` are the
 *  union read's unparsed history lines; one that may be this PR's makes its history unread. W1-T16314: a head judged by a
 *  model in `refused` keeps no provider, so that model's verdict never pulls the next head back to its provider. */
export function stickyReviewerExclusion(
  pr: { prUrl: string; headSha: string; taskId?: string },
  lines: ReadonlyArray<Record<string, unknown>>,
  tornLines: readonly string[] = [],
  refused: readonly RefusedReviewerModel[] = [],
): StickyReviewer {
  // C5: a torn row that may be this PR's could be the judge that splits its newest judged head: partial history is unread.
  if (tornLines.some((line) => tornLineMayBeThisPr(line, pr))) return { reason: "a reviewer history row of this pull request is torn" };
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
  const judgeOf = (posted: Record<string, unknown>): WorkerProviderId | null | undefined => reviewJudgeOf(posted, reviewerOf);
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
    const models = verdicts.filter((row) => row.head_sha === judgedHeadSha && judgeOf(row) !== undefined)
      .map((row) => reviewModelOf(row, reviewerOf));
    const refusal = refused.find((entry) => (entry.provider ?? provider) === provider && models.includes(entry.model));
    if (refusal) {
      return { provider, judgedHeadSha, reason: `${refusal.model}, which judged ${judgedHeadSha.slice(0, 7)}, has an open divergence ` +
        `incident (${refusal.incidentId}); no exclusion keeps ${provider}` };
    }
    return {
      provider, judgedHeadSha, excludeProviders: AUCTION_PROVIDERS.filter((id) => id !== provider),
      reason: `keeps ${provider}, which judged ${judgedHeadSha.slice(0, 7)}`,
    };
  }
  return { reason: "no earlier head of this pull request has a verdict a reviewer judged" };
}
