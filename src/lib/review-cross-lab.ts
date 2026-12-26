/**
 * A review prefers a reviewer from a different lab than the one that wrote the pull request.
 *
 * Operator 2026-12-03: work Claude (Anthropic) wrote should prefer a Codex (OpenAI) reviewer, and work Codex wrote
 * should prefer a Claude reviewer. MEASURED before this change (core, 2026-11-12..12-03): 796 of 955 first reviews of
 * Claude-written pull requests were judged by Claude.
 *
 * The preference is an exclusion, never a pin: the router skips an excluded provider only while an alternative is eligible
 * (`excludeProviders`, src/lib/worker.ts), so no review waits for the other lab. An exclusion the caller already chose
 * (the sticky reviewer W1-T15447, a re-admission, the withheld ladder) is kept as it is: this adds one only when there is
 * none. A pull request whose writers span both labs, or whose writer is unread, gets no preference.
 */
import type { WorkerProviderId } from "./config.js";
import type { ReviewProviderProvenance } from "./review-provider-provenance.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export type ModelLab = "anthropic" | "openai";

export const CROSS_LAB_REVIEWER_STEP = "review.cross_lab_reviewer" as const;

const LAB_OF_PROVIDER: Readonly<Partial<Record<WorkerProviderId, ModelLab>>> = { claude: "anthropic", codex: "openai" };
const PROVIDER_OF_LAB: Readonly<Record<ModelLab, WorkerProviderId>> = { anthropic: "claude", openai: "codex" };

/** The lab of a subscription provider. `cash` serves models of more than one lab, so it names none. */
export function labOfProvider(provider: unknown): ModelLab | undefined {
  return typeof provider === "string" ? LAB_OF_PROVIDER[provider as WorkerProviderId] : undefined;
}

/** The lab a commit's `Co-authored-by` value names by its address, e.g. `Claude Opus 5.5 <noreply@anthropic.com>`. */
export function labOfCoAuthor(value: string): ModelLab | undefined {
  const address = /<([^>]+)>/.exec(value)?.[1]?.toLowerCase();
  if (address === undefined) return undefined;
  if (address.endsWith("@anthropic.com")) return "anthropic";
  if (address.endsWith("@openai.com")) return "openai";
  return undefined;
}

/** The providers each known `pr.head_provider` claim names for this pull request, on any of its heads. A head a worker
 *  produced stays in the pull request's diff after a merge of main, so an earlier head's writer is still a writer. */
export function headProviderClaimsOf(lines: ReadonlyArray<Record<string, unknown>>, prUrl: string): WorkerProviderId[] {
  const providers = new Set<WorkerProviderId>();
  for (const line of lines) {
    if (line.step !== "pr.head_provider" || line.pr_url !== prUrl || line.availability !== "known") continue;
    if (labOfProvider(line.provider) !== undefined) providers.add(line.provider as WorkerProviderId);
  }
  return [...providers].sort();
}

export interface CrossLabInput {
  /** The exact-head provenance `rmd review` already resolved (W1-T2594). */
  exactHead: ReviewProviderProvenance;
  /** {@link headProviderClaimsOf} for this pull request. */
  prClaims: readonly WorkerProviderId[];
  /** The `Co-authored-by` values of the pull request's own commits; undefined when they could not be read. */
  coAuthors: readonly string[] | undefined;
  /** The exclusion the caller passed; a non-empty one is kept as it is. */
  callerExclusion: readonly WorkerProviderId[] | undefined;
  /** The providers this run's own workers ran on, for a change that is not pushed yet. */
  runWriters?: Iterable<WorkerProviderId>;
}

export interface CrossLabPreference {
  authorLabs: ModelLab[];
  /** The evidence each author lab came from: `exact-head`, `head-claim`, `co-author` or `run-worker`. */
  sources: string[];
  /** The providers this preference adds to the reviewer's exclusion; empty when it adds none. */
  excludeProviders: WorkerProviderId[];
  reason: string;
}

/** Which reviewer provider to steer away from, and why. Pure: the caller reads the ledger and the commits. */
export function crossLabReviewerPreference(input: CrossLabInput): CrossLabPreference {
  const labs = new Map<ModelLab, Set<string>>();
  const add = (lab: ModelLab | undefined, source: string): void => {
    if (lab !== undefined) labs.set(lab, (labs.get(lab) ?? new Set()).add(source));
  };
  if (input.exactHead.state === "known") add(labOfProvider(input.exactHead.provider), "exact-head");
  if (input.exactHead.state === "ambiguous") for (const provider of input.exactHead.providers) add(labOfProvider(provider), "exact-head");
  for (const provider of input.prClaims) add(labOfProvider(provider), "head-claim");
  for (const value of input.coAuthors ?? []) add(labOfCoAuthor(value), "co-author");
  for (const provider of input.runWriters ?? []) add(labOfProvider(provider), "run-worker");
  const authorLabs = [...labs.keys()].sort();
  const sources = [...new Set([...labs.values()].flatMap((set) => [...set]))].sort();
  const none = (reason: string): CrossLabPreference => ({ authorLabs, sources, excludeProviders: [], reason });
  if (input.callerExclusion?.length) {
    return none(`keeps the caller's exclusion (${[...input.callerExclusion].sort().join(", ")})`);
  }
  if (authorLabs.length === 0) {
    return none(input.coAuthors === undefined
      ? "no writer of this pull request is known and its commits are unread"
      : "no writer of this pull request is known");
  }
  if (authorLabs.length > 1) return none(`writers from ${authorLabs.join(" and ")} both wrote this pull request`);
  const lab = authorLabs[0]!;
  const provider = PROVIDER_OF_LAB[lab];
  return { authorLabs, sources, excludeProviders: [provider],
    reason: `${lab} wrote this pull request (${sources.join(", ")}); prefers a reviewer that is not ${provider}` };
}

/** Add the provider `worker` ran on. A worker that never started, or that names no provider, wrote nothing we can place. */
export function noteWriter(writers: Set<WorkerProviderId>, worker: { provider?: WorkerProviderId; notStarted?: unknown }): void {
  if (worker.provider !== undefined && worker.notStarted === undefined) writers.add(worker.provider);
}

/** The same preference for the check a run asks for before it pushes. It never asks for the Codex credits lane, which
 *  W1-T16623 opened for the posted review alone. A mount that pins its reviewer keeps it: without the pin the spawn would
 *  enter the capacity auction, which can refuse a check that runs today. */
export function selfCheckReviewerPreference(input: {
  runWriters: Iterable<WorkerProviderId>;
  prClaims?: readonly WorkerProviderId[];
  pinnedReviewer: WorkerProviderId | undefined;
}): CrossLabPreference {
  const preference = crossLabReviewerPreference({ exactHead: { state: "unknown", reason: "no-exact-claim" },
    prClaims: input.prClaims ?? [], coAuthors: [], callerExclusion: undefined, runWriters: input.runWriters });
  return input.pinnedReviewer === undefined ? preference
    : { ...preference, excludeProviders: [], reason: `the reviewer mount pins ${input.pinnedReviewer}` };
}

/** Who wrote and who judged, as a `*.self_check` row carries it. `reviewer_provider` is null when no worker reported one. */
export function selfCheckReviewerFields(
  preference: CrossLabPreference, judge?: { provider?: WorkerProviderId },
): Record<string, unknown> {
  return { author_labs: preference.authorLabs, exclude_providers: preference.excludeProviders,
    reviewer_provider: judge?.provider ?? null };
}

/** The `Co-authored-by` values of the commits `headSha` holds that `origin/main` does not, merges left out: the pull
 *  request's own commits, never main's. Rejects when git cannot read them; the caller then names them unread. */
export async function readPrCoAuthors(repoDir: string, headSha: string): Promise<string[]> {
  // Through the hardened leaf (W1-T6106): the checkout's own config and hooks never run.
  const stdout = await hostWorktreeGitAsync(repoDir, ["log", "--no-merges",
    "--format=%(trailers:key=Co-authored-by,valueonly,separator=%x0a)", headSha, "--not", "origin/main", "--"]);
  return stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
}

/** The co-author read as a value the caller ledgers: the values, or why they are unread. Unread names no lab, so the
 *  preference adds no exclusion and the row says why. */
export async function coAuthorsOrUnread(
  read: (repoDir: string, headSha: string) => Promise<string[]>, repoDir: string, headSha: string,
): Promise<{ coAuthors: string[] } | { coAuthors: undefined; reason: string }> {
  try {
    return { coAuthors: await read(repoDir, headSha) };
  } catch (e) {
    const reason = String((e as Error)?.message ?? e).slice(0, 300);
    return { coAuthors: undefined, reason };
  }
}
