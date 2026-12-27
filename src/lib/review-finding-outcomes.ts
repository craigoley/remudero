import { createHash } from "node:crypto";

/** W1-T17143: the bounded facts a dispute label is judged from. No claim, reason or evidence text is carried. */
export type FindingAnswerFacts =
  | { kind: "finding"; criterionIndex: number }
  /** One semantic review's judgement per criterion, in acceptance order; `met` is null where it judged nothing. */
  | { kind: "review"; decisionDigest: string | null; criteria: { claimDigest: string; met: boolean | null }[] }
  | { kind: "answer"; criterionIndex: number; disposition: "FIXED" | "DISPUTED" | "INTENDED"; evidencePath: string | null;
    /** The fix round's own head, and whether the cited path differs there from the reviewed head. */
    roundHeadSha: string | null; evidencePathTouched: boolean | null };

/** Project one raw ledger row's {@link FindingAnswerFacts}; `{}` for a row that carries none. */
export function findingAnswerFacts(row: Record<string, unknown>): { answerFacts?: FindingAnswerFacts } {
  const index = Number.isSafeInteger(row.criterion_index) && Number(row.criterion_index) >= 1 ? Number(row.criterion_index) : null;
  const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;
  if (row.step === "review.finding") return index === null ? {} : { answerFacts: { kind: "finding", criterionIndex: index } };
  if (row.step === "fix.finding_disposition") {
    const disposition = row.disposition;
    if (index === null || (disposition !== "FIXED" && disposition !== "DISPUTED" && disposition !== "INTENDED")) return {};
    return { answerFacts: { kind: "answer", criterionIndex: index, disposition, evidencePath: text(row.evidence_path),
      roundHeadSha: text(row.round_head_sha),
      evidencePathTouched: typeof row.evidence_path_touched === "boolean" ? row.evidence_path_touched : null } };
  }
  const criteria = (row.decision_verdict as { criteria?: unknown } | null | undefined)?.criteria;
  // A verdict carried from another head, a proof-only re-judge and a review whose reviewer never finished judged nothing anew.
  if (row.step !== "review.posted" || (row.state !== "success" && row.state !== "failure") || !Array.isArray(criteria) ||
      row.review_reused === true || row.review_discriminated === true ||
      (row.reviewer_outcome !== undefined && row.reviewer_outcome !== "success")) return {};
  return { answerFacts: { kind: "review", decisionDigest: text(row.review_decision_digest), criteria: criteria.map((entry) => {
    const item = (entry ?? {}) as { claim?: unknown; met?: unknown; preProofVerdict?: unknown };
    // Where a proof overrode the reviewer, the reviewer neither cleared nor upheld the finding.
    const agreed = item.preProofVerdict === undefined || item.preProofVerdict === (item.met === true ? "met" : "unmet");
    return { claimDigest: createHash("sha256").update(String(item.claim)).digest("hex"),
      met: typeof item.met === "boolean" && agreed ? item.met : null };
  }) } };
}

/** The files that differ between two heads of a pull request; undefined when the caller cannot say. */
export type ChangedFilesBetween = (prUrl: string, fromHead: string, toHead: string) => readonly string[] | undefined;

/** Private, replayable reviewer-finding outcome fold. It never posts a status or infers correctness from workflow activity. */
export interface FindingFlowRow {
  fingerprint: string;
  ts: string | null;
  step: string;
  prRepo: string | null;
  prNumber: number | null;
  headSha: string | null;
  runId: string | null;
  servedModel: string | null;
  reviewModel: string | null;
  findingId: string | null;
  /** Round-independent finding identity; absent on receipts written before it existed. */
  lineageKey?: string | null;
  findingCategory: string | null;
  findingAnchorStatus: "verified" | "unsupported" | null;
  findingCaptureState: "unavailable" | "zero" | "captured" | "partial" | null;
  findingInvalidCount: number | null;
  findingDroppedCount: number | null;
  findingVerifiedCount: number | null;
  findingUnverifiedCount: number | null;
  costUsd: number | null;
  billingMode: "api" | "subscription" | null;
  answerFacts?: FindingAnswerFacts;
}

/** The caller must authenticate these independently. No raw ledger/GitHub resolved-thread row is accepted as a label. */
interface FindingEvidenceBase {
  findingId: string;
  prUrl: string;
  headSha: string;
  observedAt: string;
  provenance: string;
}
interface MechanismFalsifierEvidence extends FindingEvidenceBase {
  kind: "mechanism-falsifier";
  beforeFails: boolean;
  afterPasses: boolean;
  mechanismMatched: boolean;
}
interface HumanVerdictEvidence extends FindingEvidenceBase {
  kind: "human-acceptance" | "human-rejection";
  reason: string;
}
export type VerifiedFindingEvidence = MechanismFalsifierEvidence | HumanVerdictEvidence;

export type FindingOutcome = "confirmed-repair" | "human-accepted" | "human-rejected" | "conflicting" | "unknown" | "persisted" | "not-re-raised" | "legacy-superseded"
  /** W1-T17143: the fix round disputed the finding, and the next review met its criterion with the cited file unchanged. */
  | "disputed-cleared"
  /** W1-T17143: the fix round disputed the finding, and the next review still judged its criterion unmet. */
  | "disputed-upheld";
export interface FindingOutcomeCell {
  model: string;
  category: string;
  reviewedPrs: number;
  capturedFindings: number;
  confirmedUseful: number;
  humanAccepted: number;
  humanRejected: number;
  conflicting: number;
  unknown: number;
  persisted: number;
  notReRaised: number;
  legacySuperseded: number;
  disputedCleared: number;
  disputedUpheld: number;
  captureMissingPrs: number;
  malformedOrDropped: number;
  missingReceiptCount: number;
  unmatchableEvidence: number;
  verifiedUsefulPerReviewedPr: number | null;
  knownIssueRecall: null;
  falsePositiveRateOnLabeled: number | null;
  humanEffortMinutes: null;
  timeToActionMs: number | null;
  cashCostUsd: number | null;
  notionalCostUsd: number | null;
  costMissingReviews: number;
  winnerClaim: "unsupported";
}

export interface FindingOutcomeReport {
  findings: { findingId: string; prUrl: string; headSha: string; model: string; category: string; outcome: FindingOutcome;
    evidenceProvenance: string[] }[];
  cells: FindingOutcomeCell[];
  missingFindingIds: number;
  unmatchableEvidence: number;
  duplicateReceipts: number;
  /** DISPUTED answers whose criterion has no finding receipt at that head, so no model or category can carry them. */
  unmatchedDisputes: number;
  /** An empty evidence source is not a negative label. */
  evidenceSource: "not-connected" | "trusted-input";
}

function prUrl(row: FindingFlowRow): string | null {
  return row.prRepo !== null && row.prNumber !== null ? `https://github.com/${row.prRepo}/pull/${row.prNumber}` : null;
}

function evidencePolarity(evidence: VerifiedFindingEvidence): "positive" | "negative" | "invalid" {
  if (!evidence.provenance || !Number.isFinite(Date.parse(evidence.observedAt))) return "invalid";
  if (evidence.kind === "mechanism-falsifier")
    return evidence.beforeFails && evidence.afterPasses && evidence.mechanismMatched ? "positive" : "invalid";
  if (!evidence.reason.trim() || !evidence.provenance.startsWith("github-verified:")) return "invalid";
  return evidence.kind === "human-acceptance" ? "positive" : "negative";
}

type FactsRow<K extends FindingAnswerFacts["kind"]> = FindingFlowRow & { answerFacts: Extract<FindingAnswerFacts, { kind: K }> };

const hasFacts = <K extends FindingAnswerFacts["kind"]>(row: FindingFlowRow, kind: K): row is FactsRow<K> => row.answerFacts?.kind === kind;

const criterionKey = (row: FactsRow<"finding" | "answer">) => `${prUrl(row)}|${row.headSha}|${row.answerFacts.criterionIndex}`;

function append<T>(groups: Map<string, T[]>, key: string, row: T): void {
  const group = groups.get(key);
  if (group) group.push(row);
  else groups.set(key, [row]);
}

/** W1-T17143: the builder is an interested party, so its dispute is a label only once the next review judges the same
 *  criterion. Clearing also needs proof that the cited file did not change; anything unread is `unknown`. */
function disputeOutcome(row: FindingFlowRow, mine: readonly FactsRow<"answer">[], reviews: readonly FactsRow<"review">[],
  changedFiles: ChangedFilesBetween | undefined): "disputed-cleared" | "disputed-upheld" | "unknown" | null {
  if (mine.length === 0 || mine.some((answer) => answer.answerFacts.disposition !== "DISPUTED")) return null;
  const answer = mine.reduce((last, item) => (item.ts ?? "") >= (last.ts ?? "") ? item : last);
  const { criterionIndex, evidencePath, roundHeadSha, evidencePathTouched } = answer.answerFacts;
  const samePr = reviews;
  const disputed = samePr.findLast((review) => review.headSha === row.headSha && (review.ts ?? "") <= (answer.ts ?? ""));
  const next = samePr.find((review) => (review.ts ?? "") > (answer.ts ?? "") &&
    // A later copy of the disputed decision (a re-append, a recovery from a comment) is not a second review.
    !(disputed && review.headSha === disputed.headSha && review.answerFacts.decisionDigest !== null &&
      review.answerFacts.decisionDigest === disputed.answerFacts.decisionDigest));
  const before = disputed?.answerFacts.criteria[criterionIndex - 1];
  const after = next?.answerFacts.criteria[criterionIndex - 1];
  // An amended criterion is a different question, so its answer says nothing about the finding.
  if (!next || !before || !after || after.met === null || before.claimDigest !== after.claimDigest) return "unknown";
  if (!after.met) return "disputed-upheld";
  if (evidencePath === null) return "unknown";
  const changed = next.headSha === row.headSha ? [] : changedFiles?.(prUrl(row)!, row.headSha!, next.headSha!);
  const touched = changed?.includes(evidencePath) ?? (next.headSha === roundHeadSha ? evidencePathTouched : null);
  return touched === false ? "disputed-cleared" : "unknown";
}

/** Projected rows only; verified evidence enters through a distinct, authenticated caller seam. `changedFiles` answers a
 *  dispute whose next review ran on a head the fix round did not itself make. */
export function deriveReviewFindingOutcomes(rows: readonly FindingFlowRow[], evidence: readonly VerifiedFindingEvidence[] = [],
  changedFiles?: ChangedFilesBetween): FindingOutcomeReport {
  const posted = rows.filter((row) => row.step === "review.posted" && prUrl(row) !== null && row.headSha !== null);
  const postedByPr = new Map<string, FindingFlowRow[]>();
  const reviews = new Map<string, FindingFlowRow>();
  for (const row of posted) {
    append(postedByPr, prUrl(row)!, row);
    const key = `${prUrl(row)}|${row.headSha}`;
    if (!reviews.has(key) || (reviews.get(key)!.ts ?? "") < (row.ts ?? "")) reviews.set(key, row);
  }
  const findings = new Map<string, FindingFlowRow>();
  let duplicateReceipts = 0;
  let missingFindingIds = 0;
  for (const row of rows) {
    if (row.step !== "review.finding") continue;
    if (!row.findingId || !prUrl(row) || !row.headSha) { missingFindingIds++; continue; }
    const key = `${row.findingId}|${prUrl(row)}|${row.headSha}`;
    if (findings.has(key)) { duplicateReceipts++; continue; }
    findings.set(key, row);
  }
  const findingsByPr = new Map<string, FindingFlowRow[]>();
  const findingCounts = new Map<string, number>();
  for (const row of findings.values()) {
    append(findingsByPr, prUrl(row)!, row);
    const head = `${prUrl(row)}|${row.headSha}`;
    findingCounts.set(head, (findingCounts.get(head) ?? 0) + 1);
  }
  const evidenceByKey = new Map<string, VerifiedFindingEvidence[]>();
  let unmatchableEvidence = 0;
  for (const item of evidence) {
    const key = `${item.findingId}|${item.prUrl}|${item.headSha}`;
    if (!findings.has(key) || evidencePolarity(item) === "invalid") { unmatchableEvidence++; continue; }
    evidenceByKey.set(key, [...(evidenceByKey.get(key) ?? []), item]);
  }
  const answers = new Map<string, FactsRow<"answer">[]>();
  for (const row of rows) if (hasFacts(row, "answer")) answers.set(criterionKey(row), [...(answers.get(criterionKey(row)) ?? []), row]);
  const matched = new Set<FindingFlowRow>();
  const judged = rows.filter((row) => hasFacts(row, "review")).sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));
  const judgedByPr = new Map<string, FactsRow<"review">[]>();
  for (const row of judged) if (hasFacts(row, "review")) append(judgedByPr, prUrl(row) ?? "", row);
  const labeled = [...findings].map(([key, row]) => {
    const proof = evidenceByKey.get(key) ?? [];
    const positive = proof.some((item) => evidencePolarity(item) === "positive");
    const negative = proof.some((item) => evidencePolarity(item) === "negative");
    const repair = proof.some((item) => item.kind === "mechanism-falsifier" && evidencePolarity(item) === "positive");
    const review = reviews.get(`${prUrl(row)}|${row.headSha}`);
    // Flow telemetry only: a later reviewed head either carries the same lineage key or it does not.
    const laterHeads = new Set((postedByPr.get(prUrl(row)!) ?? []).filter((candidate) => candidate.headSha !== row.headSha &&
      (candidate.ts ?? "") > (row.ts ?? "")).map((candidate) => candidate.headSha));
    const lineage: "persisted" | "not-re-raised" | null = !row.lineageKey || laterHeads.size === 0 ? null
      : (findingsByPr.get(prUrl(row)!) ?? []).some((other) => other.lineageKey === row.lineageKey &&
        other.headSha !== null && laterHeads.has(other.headSha)) ? "persisted" : "not-re-raised";
    // Historical receipts used to be counted as superseded whenever a later head existed.
    // Keep those in a separate compatibility bucket because their identity cannot be recovered.
    const legacySuperseded = !row.lineageKey && laterHeads.size > 0;
    // Verified evidence outranks a dispute. A dispute needs no verified anchor: a wrong finding often cites a wrong line.
    const mine = (hasFacts(row, "finding") ? answers.get(criterionKey(row)) ?? [] : []).filter((answer) =>
      !answer.lineageKey || !row.lineageKey || answer.lineageKey === row.lineageKey);
    for (const answer of mine) matched.add(answer);
    const dispute = proof.length > 0 ? null : disputeOutcome(row, mine, judgedByPr.get(prUrl(row)!) ?? [], changedFiles);
    const outcome: FindingOutcome = dispute ?? (positive && negative ? "conflicting" : row.findingAnchorStatus !== "verified" ? "unknown"
      : repair ? "confirmed-repair" : positive ? "human-accepted" : negative ? "human-rejected"
        : lineage ?? (legacySuperseded ? "legacy-superseded" : "unknown"));
    return { findingId: row.findingId!, prUrl: prUrl(row)!, headSha: row.headSha!, model: row.servedModel ?? row.reviewModel ?? review?.reviewModel ?? "unknown",
      category: row.findingCategory ?? "unknown", outcome, evidenceProvenance: proof.map((item) => item.provenance).sort(),
      observedAt: row.ts, actionAt: proof.map((item) => item.observedAt).sort()[0] ?? null };
  });
  const models = new Set([...posted.map((row) => row.reviewModel ?? "unknown"), ...labeled.map((item) => item.model)]);
  const categories = new Set(labeled.map((item) => item.category));
  if (categories.size === 0) categories.add("all");
  const cells: FindingOutcomeCell[] = [];
  const reviewsByModel = new Map<string, FindingFlowRow[]>();
  for (const row of reviews.values()) append(reviewsByModel, row.reviewModel ?? "unknown", row);
  const unitsByModel = new Map<string, typeof labeled>();
  for (const item of labeled) append(unitsByModel, item.model, item);
  const calls = rows.filter((row) => row.step === "review.reviewer" && row.runId !== null);
  for (const model of [...models].sort()) {
    const modelReviews = reviewsByModel.get(model) ?? [];
    const missingReceipts = modelReviews.map((review) => {
      const declared = review.findingVerifiedCount === null || review.findingUnverifiedCount === null ? null
        : review.findingVerifiedCount + review.findingUnverifiedCount;
      const actual = findingCounts.get(`${prUrl(review)}|${review.headSha}`) ?? 0;
      return declared === null ? 0 : Math.max(0, declared - actual);
    });
    const runIds = new Set(modelReviews.map((review) => review.runId));
    const reviewerCalls = calls.filter((row) => runIds.has(row.runId));
    const knownCost = reviewerCalls.filter((row) => row.costUsd !== null && row.billingMode !== null);
    const captureMissingPrs = modelReviews.filter((row, index) => row.findingCaptureState === null || row.findingCaptureState === "unavailable" || row.findingCaptureState === "partial" || missingReceipts[index]! > 0).length;
    const malformedOrDropped = modelReviews.reduce((sum, row) => sum + (row.findingInvalidCount ?? 0) + (row.findingDroppedCount ?? 0), 0);
    const missingReceiptCount = missingReceipts.reduce((sum, count) => sum + count, 0);
    const cashCostUsd = knownCost.length ? knownCost.filter((row) => row.billingMode === "api").reduce((sum, row) => sum + row.costUsd!, 0) : null;
    const notionalCostUsd = knownCost.length ? knownCost.filter((row) => row.billingMode === "subscription").reduce((sum, row) => sum + row.costUsd!, 0) : null;
    const costMissingReviews = modelReviews.length - new Set(knownCost.map((row) => row.runId)).size;
    const modelUnits = unitsByModel.get(model) ?? [];
    const unitsByCategory = new Map<string, typeof labeled>();
    for (const item of modelUnits) append(unitsByCategory, item.category, item);
    for (const category of [...categories].sort()) {
      const units = category === "all" ? modelUnits : unitsByCategory.get(category) ?? [];
      if (units.length === 0 && category !== "all") continue;
      const count = (outcome: FindingOutcome) => units.filter((item) => item.outcome === outcome).length;
      const actionTimes = units.map((unit) => unit.actionAt && unit.observedAt ? Date.parse(unit.actionAt) - Date.parse(unit.observedAt) : null)
        .filter((ms): ms is number => ms !== null && Number.isFinite(ms) && ms >= 0);
      const labeledCount = count("confirmed-repair") + count("human-accepted") + count("human-rejected");
      cells.push({ model, category, reviewedPrs: modelReviews.length, capturedFindings: units.length,
        confirmedUseful: count("confirmed-repair"), humanAccepted: count("human-accepted"), humanRejected: count("human-rejected"),
        conflicting: count("conflicting"), unknown: count("unknown"), persisted: count("persisted"), notReRaised: count("not-re-raised"),
        legacySuperseded: count("legacy-superseded"),
        disputedCleared: count("disputed-cleared"), disputedUpheld: count("disputed-upheld"),
        captureMissingPrs, malformedOrDropped, missingReceiptCount,
        unmatchableEvidence,
        verifiedUsefulPerReviewedPr: modelReviews.length ? count("confirmed-repair") / modelReviews.length : null,
        knownIssueRecall: null, falsePositiveRateOnLabeled: labeledCount ? count("human-rejected") / labeledCount : null,
        humanEffortMinutes: null, timeToActionMs: actionTimes.length ? actionTimes.reduce((sum, ms) => sum + ms, 0) / actionTimes.length : null,
        cashCostUsd, notionalCostUsd, costMissingReviews,
        winnerClaim: "unsupported" });
    }
  }
  return { findings: labeled.map(({ observedAt: _observedAt, actionAt: _actionAt, ...item }) => item), cells,
    missingFindingIds, unmatchableEvidence, duplicateReceipts,
    unmatchedDisputes: [...answers.values()].flat().filter((answer) => answer.answerFacts.disposition === "DISPUTED" && !matched.has(answer)).length,
    evidenceSource: evidence.length ? "trusted-input" : "not-connected" };
}
