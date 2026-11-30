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
import { parseReviewerUnable, parseReviewerVerdictClauses, parseReviewerVerdicts } from "./review.js";
import { recordedReviewVerdictLines } from "./review-outcome-class.js";

/** One criterion's vote in one sample. `unable` is an answered UNABLE; `none` is no verdict at all. */
export type SemanticVote = "pass" | "fail" | "unable" | "none";

/** One reviewer sample's semantic judgment, index-aligned to the criteria. */
export interface SemanticSample {
  semantic: (boolean | undefined)[];
  clauses: (string | undefined)[];
  unable: (string | undefined)[];
  /** `recordedReviewVerdictLines` grouped by criterion index. */
  lines: string[][];
}

/** The ledger step that records each settle, so flips are countable. */
export const REVIEW_VERDICT_SETTLED_STEP = "review.verdict_settled";

/** A sample read from a reviewer transcript; `usable: false` (an errored or thrown sample) votes `none` throughout. */
export function semanticSample(transcript: string, count: number, usable: boolean): SemanticSample {
  if (!usable) {
    return { semantic: new Array(count).fill(undefined), clauses: new Array(count).fill(undefined),
      unable: new Array(count).fill(undefined), lines: Array.from({ length: count }, () => []) };
  }
  const lines: string[][] = Array.from({ length: count }, () => []);
  for (const line of recordedReviewVerdictLines(transcript, count)) {
    lines[Number(/REVIEW_VERDICT[ \t]+(\d+)/i.exec(line)![1]) - 1]!.push(line);
  }
  return { semantic: parseReviewerVerdicts(transcript, count), clauses: parseReviewerVerdictClauses(transcript, count),
    unable: parseReviewerUnable(transcript, count), lines };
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
  /** True when any criterion's votes disagreed. */
  flip: boolean;
}

/** Each criterion's settled verdict: the vote at least two of three samples cast (one or two samples: the first,
 *  which the caller only passes when they agree). With no majority (pass, fail and none) the criterion carries no
 *  verdict, which the required-semantic gate withholds rather than posting a pass or a fail nobody agreed on. Its
 *  clause, UNABLE marker and verdict lines come from the first sample that voted with the majority. */
export function settleSemanticSamples(samples: readonly SemanticSample[]): SettledSemantic {
  const count = samples[0]!.semantic.length;
  const settled: SettledSemantic = { semantic: [], clauses: [], unable: [], lines: [], votes: [], settledVotes: [],
    flip: false };
  for (let i = 0; i < count; i++) {
    const votes = samples.map((sample) => vote(sample, i));
    if (votes.some((v) => v !== votes[0])) settled.flip = true;
    const majority = votes.find((v) => votes.filter((w) => w === v).length * 2 > votes.length);
    const from = majority === undefined ? undefined : samples[votes.indexOf(majority)]!;
    settled.votes.push(votes);
    settled.settledVotes.push(majority ?? "none");
    settled.semantic.push(from?.semantic[i]);
    settled.clauses.push(from?.clauses[i]);
    settled.unable.push(from?.unable[i]);
    settled.lines.push(from?.lines[i] ?? []);
  }
  return settled;
}
