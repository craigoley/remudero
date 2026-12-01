/**
 * W1-T15413 — A SAME-INPUT SEMANTIC FLIP IS SETTLED BEFORE A FAILING remudero-review POSTS.
 *
 * OBSERVED: core #21047 at one head, one review input digest and one reviewer code sha posted C1 met, C2 unmet,
 * C3 met, then C1 unmet, C2 met, C3 met, every proof executed_pass. Each failure started a fix round on noise.
 * OWNER RULING (2026-11-30): "Third review on a flip, majority wins."
 *
 * So a FAILING first semantic judgment is asked once more on the same input; two samples that agree on every
 * criterion stand, and any disagreement takes a third sample whose per-criterion majority stands. The sample
 * count (two on a fail, three on a flip) is the ruling itself, not a tunable bound. Only the semantic judgment
 * is sampled: proof results are deterministic, and `judgeCriterion` still fails an executed proof failure.
 *
 * Pure: the caller (`runReview`, src/cli/commands/review.ts) spawns the samples; this module only reads them.
 */
import { parseReviewerHistoryEvidence, parseReviewerUnable, parseReviewerVerdictClauses, parseReviewerVerdicts,
  type ReviewerHistoryEvidence } from "./review.js";

/** One criterion's vote in one sample. `unable` is an answered UNABLE; `none` is no verdict at all. */
export type SemanticVote = "pass" | "fail" | "unable" | "none";

/** One reviewer sample's semantic judgment, index-aligned to the criteria. */
export interface SemanticSample {
  semantic: (boolean | undefined)[];
  clauses: (string | undefined)[];
  unable: (string | undefined)[];
  /** Per criterion, the canonical `REVIEW_VERDICT n: TOKEN` line of this sample's parsed vote (none when it cast none). */
  lines: string[][];
  /** Same-sample pass clauses and acknowledgements, later selected per settled criterion. */
  historyEvidence: ReviewerHistoryEvidence;
}

/** The ledger step that records each settle, so flips are countable. */
export const REVIEW_VERDICT_SETTLED_STEP = "review.verdict_settled";

/** A sample read from a reviewer transcript; `usable: false` (an errored or thrown sample) votes `none` throughout. */
export function semanticSample(transcript: string, count: number, usable: boolean): SemanticSample {
  if (!usable) {
    return { semantic: new Array(count).fill(undefined), clauses: new Array(count).fill(undefined),
      unable: new Array(count).fill(undefined), lines: Array.from({ length: count }, () => []),
      historyEvidence: { passClauses: new Map(), acknowledgements: [] } };
  }
  const semantic = parseReviewerVerdicts(transcript, count);
  const unable = parseReviewerUnable(transcript, count);
  // ONE PARSER for the vote and the gate (review of #21363 at 8e6b091ce): a reviewer may wrap `REVIEW_VERDICT 2:` and
  // its `PASS` onto two lines. `parseReviewerVerdicts` reads that as a vote, but the same-line recorder does not, so a
  // settled PASS reached the required-semantic gate with no line and was withheld. Each criterion's line is therefore
  // written from the parsed vote itself, in the recorder's canonical one-line form, which the gate re-parses alike.
  const lines = semantic.map((value, i) => {
    const token = value === true ? "PASS" : value === false ? "FAIL" : unable[i] !== undefined ? "UNABLE" : undefined;
    return token === undefined ? [] : [`REVIEW_VERDICT ${i + 1}: ${token}`];
  });
  return { semantic, clauses: parseReviewerVerdictClauses(transcript, count), unable, lines,
    historyEvidence: parseReviewerHistoryEvidence(transcript, count) };
}

function vote(sample: SemanticSample, i: number): SemanticVote {
  const value = sample.semantic[i];
  return value === true ? "pass" : value === false ? "fail" : sample.unable[i] !== undefined ? "unable" : "none";
}

/** True when the first sample fails a criterion, so the ruling asks for a second sample. */
export function sampleFails(sample: SemanticSample): boolean {
  return sample.semantic.some((value) => value === false);
}

/** True when two samples vote alike on every criterion. */
export function samplesAgree(a: SemanticSample, b: SemanticSample): boolean {
  return a.semantic.every((_, i) => vote(a, i) === vote(b, i));
}

export interface SettledSemantic extends SemanticSample {
  /** Per criterion, each sample's vote in sample order. */
  votes: SemanticVote[][];
  /** Per criterion, the vote that stands (`none` when no vote had a majority). */
  settledVotes: SemanticVote[];
  /** History evidence selected from the first sample that supplied each criterion's majority. */
  historyEvidence: ReviewerHistoryEvidence;
  /** True when no vote has a majority on at least one criterion. */
  hasUnresolvedSplit: boolean;
  /** True when a criterion the samples disagreed on settles with no verdict: no majority, or a `none` majority
   *  beside a cast vote (fail, none, none after an errored sample and an omission). */
  disputedWithoutVerdict: boolean;
  /** True when any criterion's votes disagreed. */
  flip: boolean;
}

/** Each criterion's settled verdict: the vote at least two of three samples cast (one or two samples: the first,
 *  which the caller only passes when they agree). With no majority (pass, fail and none) the criterion carries no
 *  verdict, which the required-semantic gate withholds rather than posting a pass or a fail nobody agreed on. Its
 *  clause, UNABLE marker and verdict lines come from the first sample that voted with the majority. */
export function settleSemanticSamples(samples: readonly SemanticSample[]): SettledSemantic {
  const count = samples[0]!.semantic.length;
  const historyPassClauses = new Map<number, string>();
  const historyAcknowledgements: { criterion: number; id: string }[] = [];
  const settled: SettledSemantic = { semantic: [], clauses: [], unable: [], lines: [], votes: [], settledVotes: [],
    historyEvidence: { passClauses: historyPassClauses, acknowledgements: historyAcknowledgements }, hasUnresolvedSplit: false, disputedWithoutVerdict: false, flip: false };
  for (let i = 0; i < count; i++) {
    const votes = samples.map((sample) => vote(sample, i));
    if (votes.some((v) => v !== votes[0])) settled.flip = true;
    const majority = votes.find((v) => votes.filter((w) => w === v).length * 2 > votes.length);
    if (majority === undefined) settled.hasUnresolvedSplit = true;
    if ((majority ?? "none") === "none" && votes.some((v) => v !== "none")) settled.disputedWithoutVerdict = true;
    const from = majority === undefined ? undefined : samples[votes.indexOf(majority)]!;
    settled.votes.push(votes);
    settled.settledVotes.push(majority ?? "none");
    settled.semantic.push(from?.semantic[i]);
    settled.clauses.push(from?.clauses[i]);
    settled.unable.push(from?.unable[i]);
    settled.lines.push(from?.lines[i] ?? []);
    const criterion = i + 1;
    const passClause = from?.historyEvidence.passClauses.get(criterion);
    if (passClause !== undefined) historyPassClauses.set(criterion, passClause);
    historyAcknowledgements.push(...(from?.historyEvidence.acknowledgements.filter((item) => item.criterion === criterion) ?? []));
  }
  return settled;
}

/** Design item 3 on EVERY path, advisory included: a criterion the samples disputed and no majority judged must not
 *  reach `judgeCriterion`, where the proof floor would mark it met. So the settle asks the required-semantic gate to
 *  withhold it, even beside a peer criterion's settled FAIL (review of #21363 at 0577afb88). Agreeing omissions are
 *  not a dispute: they post beside a settled FAIL, and are withheld only when nothing failed. */
export function settledRequiresCompleteVerdicts(settled: SettledSemantic): boolean {
  return settled.hasUnresolvedSplit || settled.disputedWithoutVerdict ||
    (settled.settledVotes.includes("none") && !settled.semantic.includes(false));
}
