import { createHash } from "node:crypto";
import { baseReproductionFiles } from "./base-reproduction.js";
import { PR_TERMINAL_STEP, prUrlKey } from "./ledger-carry.js";

export const FIX_BUDGET_JUDGE_SITES = [
  { name: "diagnose-retry", file: "src/lib/classify.ts", formerCeiling: 2 },
  { name: "transient-retry", file: "src/lib/classify.ts", formerCeiling: 3 },
  { name: "capped-body", file: "src/lib/classify.ts", formerCeiling: 2 },
  { name: "plan-repair", file: "src/lib/classify.ts", formerCeiling: 2 },
  { name: "fix-retrigger", file: "src/run-task.ts", formerCeiling: 2 },
  { name: "fix-strike", file: "src/run-task.ts", formerCeiling: 2 },
  { name: "rebuild", file: "src/lib/pr-blocker.ts", formerCeiling: 2 },
  { name: "re-arm", file: "src/lib/sweep.ts", formerCeiling: 3 },
  { name: "proof-repair-refusals", file: "src/lib/sweep.ts", formerCeiling: 2 },
  { name: "refused-twice", file: "src/lib/sweep.ts", formerCeiling: 2 },
  { name: "rerun-still-red", file: "src/lib/sweep.ts", formerCeiling: 1 },
  { name: "amendment-closed", file: "src/lib/sweep.ts", formerCeiling: 1 },
] as const;

export interface FixProgressRound {
  id: string;
  contractRevision?: string;
  dispatchedHead?: string;
  pushedHead?: string;
  fixOutcome?: string;
  subtype?: string;
  refusal?: string;
  partialRepairRefusal?: string;
  redBefore: string[];
  /** The class of {@link redBefore} ({@link fixRedClass}): which red this round was dispatched against. */
  redClass?: string;
  redAfter?: string[];
  /** W1-T10067: {@link redAfter} was read off a head whose checks have not all reported, so a red absent
   *  from it may still be running. Present only when true. */
  redAfterPartial?: true;
  diffStat?: unknown;
  diffDigest?: string;
  completed: boolean;
  /** The reviewer-side proof failures this round was dispatched against ({@link reviewerProofFailures}). */
  reviewerFailures?: ReviewerProofFailure[];
  /** The same, read from the first `review.posted` row after this round completed. */
  reviewAfter?: ReviewerProofFailure[];
  workerProofResults?: FixProgressWorkerProofResult[];
  /** The scope amendment this round opened instead of a commit, and where it stands now. */
  scopeAmendment?: ScopeAmendmentState;
}

/** A NEEDS_SCOPE round's amendment PR: `pending` until a `pr.terminal` row names it merged or closed. */
export interface ScopeAmendmentState { number?: number; state: "pending" | "merged" | "closed" | "refused" }

/** One reviewer `executed_fail` proof, identified by its claim and a digest of its recorded output. */
export interface ReviewerProofFailure { claim: string; digest: string; excerpt?: string; proof?: string; reviewLoad?: string }

export interface FixProgressWorkerProofResult {
  proof: string; headSha: string; result: "pass" | "fail"; output: string;
}

export interface FixProgressHostedProofResult {
  headSha: string; testFile: string; check: string; result: "pass" | "fail"; output: string;
}

export interface FixProgressOffHostPassEvidence {
  claim: string; proof: string; reviewerOutput: string; reviewLoad?: string;
  worker: FixProgressWorkerProofResult; ci: FixProgressHostedProofResult[];
}

/** One failing check's evidence, in the `ciFailureLedgerEntry` shape (ci-friction-gardener.ts, which this module
 *  cannot import: it reaches sweep.ts, which imports this module). `unavailable` names why `excerpt` is null. */
export interface FixProgressCheckEvidence {
  check: string; signature: string | null; tests: string[]; excerpt: string | null; tail_source: string | null;
  unavailable?: string;
}

/** W1-T9297: `supplied` when at least one failing check carried readable log or commit-status evidence; else why none did. Absent
 *  evidence is never an empty `checks` list. */
export type FixProgressFailureEvidence =
  | { supplied: true; checks: FixProgressCheckEvidence[] }
  | { supplied: false; reason: string; checks?: FixProgressCheckEvidence[] };

/** One failing check as the sweep reads it: its name and the tail of its log. */
/** Current review findings supplied by the existing exact-head producer, never reconstructed from CI. */
export interface FixProgressReviewFailure {
  claim: string; proof: string; met: boolean; reason: string; proof_exec: string;
  proofFailureOutput?: string; failureTail?: string; loadError?: string; holdout?: boolean;
  reviewLoad?: string;
}

export interface FixProgressReviewEvidence {
  claim: string; proof: string; reason: string; proof_exec: string; digest: string;
  output?: string; loadError?: string;
}

export interface FixProgressCiFailure {
  name: string; logTail: string; statusDescription?: string; tailSource?: string; logUnavailable?: { kind: string; detail?: string };
  conclusion?: string; jobId?: string;
}

/** W1-T11146: a named check with no conclusion, no Actions job and no output has not reported, so it is pending and not
 *  red. A failure whose job log could not be read has a job or a conclusion: it stays red. */
const notConcluded = (f: FixProgressCiFailure): boolean => (f.conclusion ?? "").trim() === "" && !f.jobId && !f.logTail.trim() &&
  !f.statusDescription && (f.logUnavailable === undefined || f.logUnavailable.kind === "no-job-id");

/** BACKSTOP (W1-T9297): the failing titles and log characters the judge's input keeps per failing check. */
export const FIX_PROGRESS_EVIDENCE_TESTS_CAP = 5;
/** BACKSTOP (W1-T9297): the excerpt's own bound, beside {@link FIX_PROGRESS_EVIDENCE_TESTS_CAP}. */
export const FIX_PROGRESS_EVIDENCE_EXCERPT_CAP = 600;

const stripLogTimestamp = (l: string): string => l.replace(/^.*?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "");

function checkEvidenceOf(f: FixProgressCiFailure): FixProgressCheckEvidence {
  const lines = f.logTail.split("\n").map(l => stripLogTimestamp(l).trimEnd());
  if (lines.every(l => l.trim() === "")) {
    const cause = f.logUnavailable ? [f.logUnavailable.kind, f.logUnavailable.detail].filter(Boolean).join(": ") : "empty log tail";
    return { check: f.name, signature: null, tests: [],
      excerpt: f.statusDescription?.slice(0, FIX_PROGRESS_EVIDENCE_EXCERPT_CAP) ?? null,
      tail_source: f.statusDescription ? "status-description" : f.tailSource ?? null, unavailable: cause };
  }
  const titles = lines.flatMap(l => /^\s*not ok \d+ - (.+?)(?:\s+# .*)?$/.exec(l)?.[1] ?? /^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/.exec(l)?.[1] ?? []);
  const tests = [...new Set(titles)].slice(0, FIX_PROGRESS_EVIDENCE_TESTS_CAP);
  const file = /(test\/[\w./-]+\.test\.[mc]?[jt]s)/.exec(lines.join("\n"))?.[1];
  const at = lines.findIndex(l => /^\s*not ok \d+ - |✖|\bFAIL\b|\bError\b|refused|BLOCKED/.test(l));
  const from = at < 0 ? Math.max(0, lines.length - 12) : Math.max(0, at - 1);
  return { check: f.name, signature: file ?? tests[0] ?? null, tests,
    excerpt: lines.slice(from, from + 14).join("\n").trim().slice(0, FIX_PROGRESS_EVIDENCE_EXCERPT_CAP),
    tail_source: f.tailSource ?? null };
}

/** W1-T9297: the failure evidence a judge input carries. PURE. `undefined` means the caller held none. */
export function failureEvidenceOf(failures: readonly FixProgressCiFailure[] | undefined): FixProgressFailureEvidence {
  if (failures === undefined) return { supplied: false, reason: "the caller supplied no CI failure evidence for this head" };
  if (failures.length === 0) return { supplied: false, reason: "no failing CI check log was read for this head" };
  const checks = failures.map(checkEvidenceOf);
  if (checks.some(c => c.excerpt !== null)) return { supplied: true, checks };
  return { supplied: false, checks,
    reason: `${checks.length} failing check(s) named, none with a readable log: ${checks.map(c => `${c.check} (${c.unavailable})`).join("; ")}` };
}

export interface FixProgressInput {
  taskId?: string;
  prNumber?: number;
  headSha: string;
  /** W1-T11146: the pull request's head now. Present only when it is not {@link headSha}. */
  liveHeadSha?: string;
  strikesSpent: number;
  currentRed: string[];
  /** W1-T10067: the head's required checks that have not concluded. Present only when non-empty. */
  pendingChecks?: string[];
  /** W1-T7762: the class of the red now judged ({@link fixRedClass}); a verdict is ruled on exactly one class. */
  redClass?: string;
  /** W1-T9297: the failing checks' own evidence, or why there is none. The judge's checkout is not the PR head,
   *  so this is the only place it can read the red it rules on. Always set by {@link buildFixProgressInput}. */
  failureEvidence?: FixProgressFailureEvidence;
  /** Current semantic/proof findings, independent of the presence of CI logs. */
  reviewFailureEvidence?: FixProgressReviewEvidence[];
  offHostPassEvidence?: FixProgressOffHostPassEvidence[];
  harnessGuidance?: string;
  rounds: FixProgressRound[];
  remedyHistory?: readonly Record<string, unknown>[];
  operatorAnswer?: string;
  formerCeiling?: number;
  parkedReason?: string;
  signals: { noOpRounds: number; identicalRedSets: number; identicalDiffs: number;
    oscillating: boolean; refusedRounds: number; incompleteRounds: number;
    /** Rounds whose worker reported FIXED, after which the reviewer failed the same proof with the same output.
     *  Another identical fix round cannot help; a fresh-sandbox re-review or an escalation carrying the excerpt can. */
    reviewerOnlyFailurePersists: number;
    offHostPass?: true;
    /** W1-T7762: rounds dispatched against a red of a DIFFERENT class than the current one. They are context,
     *  not failed attempts at this red; the judge rules whether they still apply. Present only when non-zero. */
    otherClassRounds?: number;
    /** Rounds whose scope amendment merged: the paths they lacked are now in scope, so the next round can act. */
    scopeAmendmentsMerged?: number;
    /** Rounds whose scope amendment is still open: a wait on that PR, not a failed attempt. */
    scopeAmendmentsPending?: number;
    /** W1-T17083: how many rounds ran before the task's record was amended and its hold released, while no round has been
     *  dispatched since: every one of them worked on the old record. Present only then, so it ends with the next round.
     *  W1-T20804: also set when the newest round read another revision of the record than the one it has now. */
    recordAmendedAfterRounds?: number;
    /** W1-T9618: rounds whose commit never reached the remote (`fix.done` subtype push_failed). Each is also a
     *  no-op round; a count that keeps growing is a push path that is broken, not a worker that needs another try. */
    pushFailedRounds?: number;
    /** W1-T10067: how many required checks on the head have not reported. Present only when non-zero. */
    pendingChecks?: number;
    /** W1-T15384: rounds whose pushed head's review raised a `review.finding` lineage key absent from every earlier
     *  review of the PR. A semantic finding reaches the red set only as `review:<claim>`, so a new race under the same
     *  claim reads as an identical red set; this is where the two are told apart. Present only when non-zero. */
    newFindingRounds?: number;
    /** W1-T15384: rounds whose pushed head's review re-raised only lineage keys an earlier review already raised.
     *  Present only when non-zero. */
    repeatedFindingRounds?: number };
  /** The excerpts behind {@link signals.reviewerOnlyFailurePersists}, for the escalation to carry. */
  persistentReviewerFailures?: ReviewerProofFailure[];
  /** W1-T12711: a rerun of this head's failed checks reproduced the same red, so a harness claim is refuted here. */
  harnessRefuted?: true;
  /** W1-T12711: why the judge's previous answer in this pass was refused. Present only on the second ask. */
  reaskReason?: string;
}

/** W1-T15384: the design-hold reason a change-approach on new findings each round records; the redesign gardener's
 *  hold matcher reads its "fix needs design at this exact head" opening, and its prompt reads the parenthesis. */
export const NEW_FINDINGS_REDESIGN_REASON = "fix needs design at this exact head (new findings each round)";
export const FIX_PROGRESS_REDESIGN_SITE = "rung.progress_redesign";
/** W1-T17639: rounds that must each raise a new review finding before a change-approach goes to the redesign hold. One
 *  round never tested a repeat: all 22 holds in the 7 days to 2026-12-21 fired after one, and 12 of their approaches were
 *  a scope fix or a re-run, so the first change-approach dispatches a round carrying the judge's approach instead. */
export const REDESIGN_NEW_FINDING_ROUNDS = 2;

/**
 * W1-T15384: the design hold a verdict routes to, or undefined. A change-approach on a PR whose review rounds keep
 * raising lineage keys no earlier round raised says the design is unsound, so another fix round under a constraint is
 * not the remedy: the redesign Architect is. Any other verdict, a history whose findings only repeat, or fewer than
 * {@link REDESIGN_NEW_FINDING_ROUNDS} new-finding rounds returns undefined and the fix lane dispatches as before. PURE.
 * W1-T17185: while no round has run on an amended record, the findings are about the old one, so the approach goes to
 * the next round instead.
 */
export function newFindingsRedesignReason(verdict: { verdict: string; approach?: string; reason?: string },
  signals: Pick<FixProgressInput["signals"], "newFindingRounds" | "recordAmendedAfterRounds">): string | undefined {
  if (verdict.verdict !== "change-approach" || !(signals.newFindingRounds && signals.newFindingRounds >= REDESIGN_NEW_FINDING_ROUNDS)) {
    return undefined;
  }
  if (signals.recordAmendedAfterRounds) return undefined;
  return `${NEW_FINDINGS_REDESIGN_REASON} — ${signals.newFindingRounds} round(s) each raised a review finding no earlier ` +
    `round had; the judge's approach: ${verdict.approach ?? ""} (${verdict.reason ?? ""})`;
}

export type FixProgressVerdict =
  | { verdict: "continue"; reason: string }
  | { verdict: "change-approach"; approach: string; reason: string }
  | { verdict: "escalate"; loop: string; reason: string };
/** W1-T15163: the attempt a re-asked judgment replaced: provider, model and result subtype. */
export interface FixProgressReaskedFrom { provider: string; model: string; subtype: string }
export type FixProgressJudge = (input: FixProgressInput) => Promise<((FixProgressVerdict |
  { verdict: "harness"; reason: string }) & { reasked_from?: FixProgressReaskedFrom }) | undefined>;
export type FixProgressResult = FixProgressVerdict | { verdict: "unavailable"; reason: string };
/** W1-T11146: the head moved after the facts were read, so nothing was asked. The next pass reads the live head's facts. */
export interface FixProgressNotYet { verdict: "not_yet"; reason: string }
/** W1-T12711: the second answer was again an uncorroborated harness: rerun the head's failed checks once. */
export interface FixProgressRerun { verdict: "rerun-checks"; reason: string; reask: 1 }
/** W1-T12711: why a re-asked judgment was decided without the judge's verdict. */
export type FixProgressReaskSkip =
  | "unparseable-twice" | "harness-refuted" | "harness-rerun-spent" | "harness-rerun-unavailable";
/** W1-T12711: what a caller that re-asks a refused answer gets. It is never a hold on a refused answer. */
export type FixProgressReaskResult =
  | (FixProgressResult & { reask?: 1; judge_skipped?: FixProgressReaskSkip }) | FixProgressRerun;

const sorted = (values: string[]) => [...new Set(values)].sort();

/** A shard index in a check name: `ci-shard (3/8)`, `coverage-shard 3/8`, `shard 3 of 8`. */
const SHARD_INDEX = /\s*\(?\b\d+\s*(?:\/|of)\s*\d+\)?/g;

/**
 * W1-T7762: the CLASS of a red set — what a fix-progress verdict is ruled on. The sorted set of failing gate
 * names with shard indices folded (`ci-shard (3/8)` and `ci-shard (7/8)` are one class). A caller that can
 * name the failing sub-gate passes gate names (`census-precheck`, `diff-coverage`) in place of the check
 * that hosts them, which keeps two reds under one check apart. PURE.
 */
export function fixRedClass(red: readonly string[]): string {
  const folded = sorted(red.map(name => name.replace(SHARD_INDEX, "").trim()).filter(name => name !== ""));
  return folded.length > 0 ? folded.join("+") : "none";
}

/** Digest a recorded proof output so two runs of one failure compare equal: timings and counts vary between runs. */
export function reviewerFailureDigest(output: string): string {
  return createHash("sha256").update(output.replace(/\d+(?:\.\d+)?/g, "N")).digest("hex").slice(0, 16);
}

/** The `fix.dispatch` row's record of the reviewer-side failures a round was sent to fix. */
export function reviewerProofFailures(
  criteria: readonly { claim: string; proof?: string; proof_exec?: string; proofFailureOutput?: string }[],
): ReviewerProofFailure[] {
  return criteria.flatMap((c) => c.proof_exec === "executed_fail" && typeof c.proofFailureOutput === "string"
    ? [{ claim: c.claim, digest: reviewerFailureDigest(c.proofFailureOutput),
      ...(c.proof !== undefined ? { proof: c.proof } : {}) }] : []);
}

function failuresOfDispatch(row: Record<string, unknown>): ReviewerProofFailure[] | undefined {
  if (!Array.isArray(row.reviewer_proof_failures)) return undefined;
  return row.reviewer_proof_failures.flatMap((f: unknown) => {
    const r = f && typeof f === "object" ? f as Record<string, unknown> : {};
    return typeof r.claim === "string" && typeof r.digest === "string" ? [{ claim: r.claim, digest: r.digest,
      ...(typeof r.proof === "string" ? { proof: r.proof } : {}) }] : [];
  });
}

/**
 * W1-T11133: the host pressure a review's proofs ran under, from the newest `review.capacity` reading the sweep wrote at
 * or before the review posted. A criterion's own recorded load (W1-T11132) wins; with no reading, none is claimed.
 */
export function reviewLoadFromCapacity(capacity: Record<string, unknown> | undefined, postedAt: unknown): string | undefined {
  if (!capacity || typeof capacity.ts !== "string" || typeof postedAt !== "string") return undefined;
  const ageMs = Date.parse(postedAt) - Date.parse(capacity.ts);
  if (!Number.isFinite(ageMs) || ageMs < 0) return undefined;
  const pct = (key: string) => typeof capacity[key] === "number" ? `${capacity[key]}%` : "unread";
  const mib = typeof capacity.mem_available_mib === "number" ? `${Math.round(capacity.mem_available_mib)} MiB` : "unread";
  return `cpu PSI full ${pct("cpu_psi_full_avg10_pct")}, some ${pct("cpu_psi_some_avg10_pct")} (avg10); memory PSI some ` +
    `${pct("memory_psi_some_avg10_pct")}; ${mib} available; review.capacity at ${capacity.ts}, ${Math.round(ageMs / 1000)} s before the review posted`;
}

function failuresOfReview(row: Record<string, unknown>, capacityLoad?: string): ReviewerProofFailure[] {
  const criteria = (row.decision_verdict as { criteria?: unknown } | null | undefined)?.criteria;
  if (!Array.isArray(criteria)) return [];
  return criteria.flatMap((c: unknown) => {
    const v = c && typeof c === "object" ? c as Record<string, unknown> : {};
    const reviewLoad = typeof v.reviewLoad === "string" ? v.reviewLoad : capacityLoad;
    return typeof v.claim === "string" && v.proof_exec === "executed_fail" && typeof v.proofFailureOutput === "string"
      ? [{ claim: v.claim, digest: reviewerFailureDigest(v.proofFailureOutput), excerpt: v.proofFailureOutput,
        ...(reviewLoad !== undefined ? { reviewLoad } : {}),
        ...(typeof v.proof === "string" ? { proof: v.proof } : {}) }] : [];
  });
}

function workerProofResultsOf(value: unknown): FixProgressWorkerProofResult[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const r = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    return typeof r.proof === "string" && typeof r.headSha === "string" && typeof r.output === "string" &&
      (r.result === "pass" || r.result === "fail")
      ? [{ proof: r.proof, headSha: r.headSha, output: r.output, result: r.result }] : [];
  });
}

function offHostPassEvidenceOf(facts: {
  headSha: string; currentRed: string[]; reviewFailures?: readonly FixProgressReviewFailure[];
  hostedProofResults?: readonly FixProgressHostedProofResult[];
}, rounds: FixProgressRound[], pendingChecks: string[]): FixProgressOffHostPassEvidence[] {
  if (pendingChecks.length > 0 || facts.currentRed.length === 0 ||
      facts.currentRed.some(red => !red.startsWith("review:"))) return [];
  const round = rounds.at(-1);
  if (!round || !round.completed || round.pushedHead !== facts.headSha ||
      round.fixOutcome !== "FIXED" || round.subtype === "push_failed" ||
      round.reviewerFailures === undefined || round.reviewAfter === undefined) return [];
  return (facts.reviewFailures ?? []).flatMap(c => {
    if (c.met || c.holdout || c.proof_exec !== "executed_fail" || typeof c.proofFailureOutput !== "string") return [];
    const digest = reviewerFailureDigest(c.proofFailureOutput);
    const matches = (f: ReviewerProofFailure) => f.claim === c.claim && f.proof === c.proof && f.digest === digest;
    if (!round.reviewerFailures!.some(matches) || !round.reviewAfter!.some(matches)) return [];
    const file = /^unit test:\s*(test\/[\w./-]+\.test\.[mc]?[jt]s)\s*$/.exec(c.proof)?.[1];
    if (!file) return [];
    const workers = (round.workerProofResults ?? []).filter(r => r.headSha === facts.headSha && r.proof === c.proof);
    const ci = (facts.hostedProofResults ?? []).filter(r => r.headSha === facts.headSha && r.testFile === file);
    if (workers.length === 0 || workers.some(r => r.result !== "pass") || ci.length === 0 ||
        ci.some(r => r.result !== "pass" || !r.check.trim())) return [];
    const reviewLoad = c.reviewLoad ?? round.reviewAfter!.find(matches)?.reviewLoad;
    return [{ claim: c.claim, proof: c.proof, reviewerOutput: c.proofFailureOutput, worker: workers.at(-1)!, ci,
      ...(reviewLoad !== undefined ? { reviewLoad } : {}) }];
  });
}
const stringValue = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
/** The red a fix round was dispatched against: its conflicted files, or its failing checks and unmet claims. */
export const redSet = (row: Record<string, unknown>): string[] => row.mode === "merge-conflict" && Array.isArray(row.conflicted_files)
  ? sorted(row.conflicted_files.filter((p): p is string => typeof p === "string").map(p => `conflict:${p}`))
  : sorted([
  ...(Array.isArray(row.ci_failures) ? row.ci_failures.flatMap((f: unknown) => {
    if (typeof f === "string") return [f];
    const name = f && typeof f === "object" ? stringValue((f as Record<string, unknown>).check) : undefined;
    return name ? [name] : [];
  }) : []),
  ...(Array.isArray(row.unmet_claims) ? row.unmet_claims.filter((c): c is string => typeof c === "string").map(c => `review:${c}`) : []),
]);

// Fix-round rows name their PR by `repair_pr_url`, not `pr_number`; every run-unfiled PR shares
// task id "unfiled", so a row's PR must be read from either field or one PR inherits all their rounds.
export function rowPrNumber(row: Record<string, unknown>): number | undefined {
  if (typeof row.pr_number === "number") return row.pr_number;
  for (const key of ["repair_pr_url", "pr_url"]) {
    const value = row[key];
    const match = typeof value === "string" ? /\/pull\/(\d+)$/.exec(value) : null;
    if (match) return Number(match[1]);
  }
  return undefined;
}

/** A delivered unfiled-, instrument- or workflow-scope question is an authority wait, not another paid repair attempt.
 * Only this PR/head is held; a new head or a genuine filed identity is re-derived normally, except that an unfiled hold
 * carries to a new head that still lacks every held path and whose red names only test files the question already saw
 * (#14217: two fleet refreshes each re-paid a round to re-ask it). An unfiled PR has no task contract to amend, so its
 * owner grants the held paths by answering `revise-pr` ({@link unfiledScopeGrant}); that answer releases the hold.
 * A workflow need holds a filed task too: the fix lane never edits a workflow (W1-T9851), so each round at the head
 * re-asked it (#13317, five rounds). The sweep releases an instrument or workflow hold through an amended task contract
 * (`contractRevision`, the revision the escalation stood on), since only the operator can grant those paths. */
export interface ScopeEscalationHold { kind: "unfiled" | "instrument" | "workflow"; reason: string; contractRevision?: string }
export interface ScopeHoldPr {
  taskId?: string; prNumber: number; headSha: string;
  /** The PR's observed changed paths at this head; unread leaves an unfiled hold at its own head only. */
  changedFiles?: readonly string[];
  ciFailures?: readonly { name: string; logTail: string }[];
}
/** The option label an unfiled scope escalation offers for widening the PR itself (fix.ts `escalateWithJudge`). */
export const UNFILED_SCOPE_GRANT_ANSWER = "revise-pr";
const wellFormedScopeHold = (row: Record<string, unknown>): boolean =>
  typeof row.issue_url === "string" && row.issue_url.length > 0 &&
  Array.isArray(row.paths) && row.paths.length > 0 && row.paths.every(p => typeof p === "string" && p.length > 0);
const unfiledHoldRow = (row: Record<string, unknown>, prNumber: number): boolean =>
  row.step === "fix.scope_amendment" && rowPrNumber(row) === prNumber && row.outcome === "unfiled-escalated" && wellFormedScopeHold(row);
export interface UnfiledScopeGrant { paths: string[]; issueUrl: string; origin: string; heldHead?: string }
/** The repository owner's grant of an unfiled PR's held scope: an accepted `revise-pr` answer (an owner reply on the
 * escalation issue, which lib/escalation-answers.ts ledgers as `panel.question_answered`, or the console's answer
 * route) for this PR's own `PR-<n>` key, newer than its newest well-formed unfiled hold. It grants exactly that hold's
 * paths. A reply on another issue, an answer older than the hold, or any other answer grants nothing. An issue reply
 * grants only when it was the bare label (`bare_option`): escalation-answers.ts records a qualified reply such as
 * `revise-pr, but only the test` as its label alone, and a qualification is not the grant the question asked for. */
export function unfiledScopeGrant(ledger: readonly Record<string, unknown>[], pr: { prNumber: number }): UnfiledScopeGrant | undefined {
  const at = ledger.findLastIndex(row => unfiledHoldRow(row, pr.prNumber));
  if (at < 0) return undefined;
  const held = ledger[at]!;
  const issueUrl = held.issue_url as string;
  const issue = /\/issues\/(\d+)$/.exec(issueUrl)?.[1];
  const answer = ledger.slice(at + 1).findLast(row => row.step === "panel.question_answered" && row.task_id === `PR-${pr.prNumber}` &&
    typeof row.answer === "string" && row.answer.trim().toLowerCase() === UNFILED_SCOPE_GRANT_ANSWER &&
    typeof row.origin === "string" &&
    (!row.origin.startsWith("issue#") || (issue !== undefined && row.origin.startsWith(`issue#${issue}:`) && row.bare_option === true)));
  if (!answer) return undefined;
  return { paths: [...new Set(held.paths as string[])].sort(), issueUrl, origin: answer.origin as string,
    ...(typeof held.head_sha === "string" ? { heldHead: held.head_sha } : {}) };
}
/** W1-T13865: whether the owner's {@link unfiledScopeGrant} was answered after the PR's newest round at `headSha`
 * (its `fix.done` under `taskId`): a grant answered before that round's ruling was spent on it. */
export function unfiledScopeGrantAfterRound(ledger: readonly Record<string, unknown>[],
  pr: { prNumber: number; taskId: string | undefined; headSha: string }): boolean {
  const grant = unfiledScopeGrant(ledger, pr);
  if (grant === undefined) return false;
  const ruled = ledger.findLastIndex(row => row.step === "fix.done" && row.task_id === pr.taskId && row.head_sha === pr.headSha);
  return ledger.slice(ruled + 1).some(row => row.step === "panel.question_answered" &&
    row.task_id === `PR-${pr.prNumber}` && row.origin === grant.origin);
}
const grantHint = (paths: readonly unknown[]): string =>
  `; the repository owner grants exactly ${paths.join(", ")} to this PR by answering ${UNFILED_SCOPE_GRANT_ANSWER} on that issue`;
/** Checks that only roll other checks up (ci.yml's `ci` over the shard matrix, ci-gate.yml's `ci-gate`, sweep.ts
 * CI_GATE_CHECK_NAME): beside a real failure they ask nothing of their own. */
const AGGREGATE_CHECKS: ReadonlySet<string> = new Set(["ci", "ci-gate"]);
/** An unfiled hold reaches a newer head only on evidence the question is unchanged: every held path is still outside
 * the PR's observed diff, and EVERY failing check names test files, all of which the escalated round already failed on.
 * Each failure is read on its own: a seen test beside a failure naming no test file (a typecheck error in another
 * shard) or an unseen one is a changed question, so the head is re-derived. */
function unfiledHoldCarries(held: Record<string, unknown>, pr: ScopeHoldPr): boolean {
  if (pr.changedFiles === undefined || (held.paths as string[]).some(path => pr.changedFiles!.includes(path))) return false;
  const seen = Array.isArray(held.red_test_files) ? held.red_test_files.filter((f): f is string => typeof f === "string") : [];
  const all = pr.ciFailures ?? [];
  const own = all.filter(failure => !AGGREGATE_CHECKS.has(failure.name));
  const failures = own.length > 0 ? own : all;
  return seen.length > 0 && failures.length > 0 && failures.every(failure => {
    const red = baseReproductionFiles([failure]);
    return red.length > 0 && red.every(file => seen.includes(file));
  });
}
export function scopeEscalationStandDown(ledger: readonly Record<string, unknown>[], pr: ScopeHoldPr): ScopeEscalationHold | undefined {
  const unfiled = !pr.taskId || pr.taskId === "unfiled" || pr.taskId === `PR-${pr.prNumber}`;
  const held = ledger.findLast(row => row.step === "fix.scope_amendment" && rowPrNumber(row) === pr.prNumber &&
    row.head_sha === pr.headSha && (row.outcome === "instrument-escalated" || row.outcome === "workflow-escalated" ||
      (unfiled && row.outcome === "unfiled-escalated")) && wellFormedScopeHold(row));
  if (held) {
    const kind = held.outcome === "instrument-escalated" ? "instrument" : held.outcome === "workflow-escalated" ? "workflow" : "unfiled";
    if (kind === "unfiled" && unfiledScopeGrant(ledger, pr) !== undefined) return undefined;
    return { kind, reason: `${kind} scope decision awaits resolution at this head — ${held.issue_url}; no automatic judge or fix round spent` +
      (kind === "unfiled" ? grantHint(held.paths as unknown[]) : ""),
      ...(typeof held.contract_revision === "string" ? { contractRevision: held.contract_revision } : {}) };
  }
  if (!unfiled) return undefined;
  const carried = ledger.findLast(row => unfiledHoldRow(row, pr.prNumber));
  if (!carried || unfiledScopeGrant(ledger, pr) !== undefined || !unfiledHoldCarries(carried, pr)) return undefined;
  return { kind: "unfiled", reason: `unfiled scope decision still awaits resolution — ${carried.issue_url}; held since head ` +
    `${String(carried.head_sha)}: this head still lacks the held paths and its red is one the question already saw; ` +
    `no automatic judge or fix round spent${grantHint(carried.paths as unknown[])}` };
}

/** W1-T16625: the criterion, path and evidence digest of a `review.finding` row whose anchor was verified, else undefined. */
function findingAnchorIdentity(row: Record<string, unknown>): string | undefined {
  const anchor = row.anchor;
  if (typeof anchor !== "object" || anchor === null) return undefined;
  const { status, path, evidenceDigest } = anchor as Record<string, unknown>;
  if (status !== "verified" || typeof path !== "string" || typeof evidenceDigest !== "string") return undefined;
  const criterion = row.criterion_index;
  if (typeof criterion !== "number" || !Number.isInteger(criterion)) return undefined;
  return JSON.stringify([criterion, path, evidenceDigest]);
}

export function buildFixProgressInput(facts: {
  /** W1-T11146: the pull request's head now; undefined when it was not read or the read failed. */
  liveHeadSha?: string;
  taskId?: string; prNumber?: number; headSha: string; strikesSpent?: number; currentRed: string[];
  ledger: readonly Record<string, unknown>[]; omitFindingSignals?: true; operatorAnswer?: string; formerCeiling?: number; parkedReason?: string;
  /** W1-T7762: the red's names at gate granularity, when the caller can name the failing sub-gate. */
  redClassNames?: readonly string[];
  /** W1-T10067: the head's required checks that have not concluded, at gate granularity. */
  pendingChecks?: readonly string[];
  /** W1-T9297: the head's failing CI checks with their log tails; recorded as absent, with why, when not given. */
  ciFailures?: readonly FixProgressCiFailure[];
  reviewFailures?: readonly FixProgressReviewFailure[];
  hostedProofResults?: readonly FixProgressHostedProofResult[];
  /** W1-T20804: the task record's revision now, so a record corrected while the newest round ran counts as amended after it. */
  contractRevision?: string | null;
}, readDispatchRed: typeof redSet = redSet): FixProgressInput {
  const rounds: FixProgressRound[] = [];
  const byId = new Map<string, FixProgressRound>();
  // An amendment PR's `pr.terminal` row carries task "SWEEP" and its own number, so it is read before the task filter.
  const terminal = new Map<number, string>();
  for (const row of facts.ledger) {
    if (row.step === PR_TERMINAL_STEP && typeof row.state === "string") terminal.set(Number(row.pr_number), row.state);
  }
  let capacity: Record<string, unknown> | undefined;
  let contractRevision: string | undefined;
  let roundsBeforeAmendment = 0;
  // W1-T20804: the revision the newest round read. Its dispatch row names none, so it is the newest judgment's before the dispatch;
  // `fix.done` and later judgments can name a newer one. Undefined is unknown, and then nothing is concluded.
  let judgedRevision: string | undefined;
  let newestRoundRevision: string | undefined;
  // A finding's lineage_key, and beside it the anchor identity (criterion, path, evidence digest) when its anchor was verified.
  const findingKeys = new Map<string, Map<string, string | undefined>>();
  const headOrder = new Map<string, number>();
  const firstReceipt = new Map<string, number>();
  const declaredFindings = new Map<string, number>();
  const findingReceipts = new Map<string, Set<string>>();
  const noteHead = (head: string | undefined, index: number) => {
    if (head !== undefined && !headOrder.has(head)) headOrder.set(head, index);
  };
  for (const [index, row] of facts.ledger.entries()) {
    if (row.step === "review.capacity") capacity = row;
    const rowPr = rowPrNumber(row);
    if (facts.taskId !== undefined ? row.task_id !== facts.taskId : rowPr !== facts.prNumber) continue;
    if (rowPr !== undefined && facts.prNumber !== undefined && rowPr !== facts.prNumber) continue;
    // W1-T5032: this dispatch-shaped proof-amendment row is only an idempotency identity, not a
    // worker round. Keep it out of the judge's progress history just as the strike tally does.
    if (row.step === "fix.dispatch" && row.kind === "proof_amendment") continue;
    const id = stringValue(row.round_id);
    const head = stringValue(row.head_sha);
    const reviewDigest = stringValue(row.review_decision_digest);
    const reviewKey = head !== undefined && reviewDigest !== undefined ? `${head}:${reviewDigest}` : undefined;
    if (row.step === "fix.progress_judged") judgedRevision = contractRevision = stringValue(row.contract_revision);
    if (row.step === "fix.dispatch" || row.step === "fix.retrigger") {
      noteHead(head, index);
      if (id && byId.has(id)) continue;
      const redBefore = readDispatchRed(row);
      const round: FixProgressRound = { id: id ?? `legacy:${index}`, dispatchedHead: stringValue(row.head_sha),
        ...(contractRevision === undefined ? {} : { contractRevision }),
        redBefore, redClass: fixRedClass(redBefore), diffStat: row.diff_stat ?? row.diffstat, diffDigest: stringValue(row.diff_digest), completed: false,
        reviewerFailures: failuresOfDispatch(row) };
      rounds.push(round);
      newestRoundRevision = judgedRevision;
      if (id) byId.set(id, round);
    } else if (row.step === "fix.scope_amendment" && row.outcome === "amendment_merged") {
      // W1-T19218: an ops amendment gets this row and no pr.terminal row, often after the next round was dispatched.
      const number = Number(row.amendmentNumber ?? row.amendment_number);
      // The round about to be dispatched adopted this amendment after it was judged, so that judgment's revision is not the one it reads.
      judgedRevision = undefined;
      for (const round of rounds) if (round.scopeAmendment?.number === number) round.scopeAmendment = { number, state: "merged" };
    } else if (row.step === "fix.scope_amendment") {
      const round = rounds.at(-1);
      if (!round) continue;
      const n = Number(row.amendmentNumber ?? row.amendment_number);
      const number = Number.isSafeInteger(n) && n > 0 ? n : round.scopeAmendment?.number;
      const refused = row.outcome === "refused" || row.kind === "refused";
      if (refused) round.scopeAmendment = { number, state: "refused" };
      else if (number !== undefined && ["created", "resumed", "branch_update_requested", "scope_amendment"].includes(String(row.outcome ?? row.kind)))
        round.scopeAmendment = { number, state: "pending" };
    } else if (row.step === "sweep.contract_amended.refresh") {
      // Only a release names the revision its hold stood on; an ops scope refresh writes this step without one. Any
      // outcome but "updated" left the branch as it was, "head-moved" included: GitHub refused that update.
      const heldUnder = stringValue(row.escalated_under) ?? stringValue(row.escalated_under_semantic);
      if (heldUnder !== undefined && row.outcome === "updated") roundsBeforeAmendment = rounds.length;
    } else if (row.step === "review.finding" && !facts.omitFindingSignals) {
      const key = stringValue(row.lineage_key);
      if (head === undefined || key === undefined) continue;
      const keys = findingKeys.get(head) ?? new Map<string, string | undefined>();
      keys.set(key, findingAnchorIdentity(row) ?? keys.get(key));
      findingKeys.set(head, keys);
      if (!firstReceipt.has(head)) firstReceipt.set(head, index);
      const findingId = stringValue(row.finding_id);
      if (reviewKey !== undefined && findingId !== undefined) {
        const receipts = findingReceipts.get(reviewKey) ?? new Set<string>();
        receipts.add(findingId);
        findingReceipts.set(reviewKey, receipts);
      }
    } else if (row.step === "review.posted") {
      noteHead(head, index);
      if (reviewKey !== undefined && typeof row.finding_verified_count === "number" && typeof row.finding_unverified_count === "number") {
        declaredFindings.set(reviewKey, row.finding_verified_count + row.finding_unverified_count);
      }
      const failures = failuresOfReview(row, reviewLoadFromCapacity(capacity, row.ts));
      for (const round of rounds) if (round.completed && round.reviewAfter === undefined) round.reviewAfter = failures;
    } else if (row.step === "fix.done" || row.step === "fix.commit_refused" || row.step === "fix.partial_repair_refused") {
      const round = id ? byId.get(id) : rounds.findLast(r => !r.completed &&
        (row.head_sha === undefined || r.dispatchedHead === row.head_sha));
      if (!round) continue;
      if (row.step === "fix.commit_refused") round.refusal = stringValue(row.reason);
      else if (row.step === "fix.partial_repair_refused") round.partialRepairRefusal = stringValue(row.typecheck_output);
      else {
        round.completed = true;
        const doneRevision = stringValue(row.contract_revision);
        if (doneRevision !== undefined) round.contractRevision = doneRevision;
        round.pushedHead = stringValue(row.pushed_head_sha);
        round.fixOutcome = stringValue(row.fix_outcome);
        round.subtype = stringValue(row.subtype);
        if (round.subtype !== "push_failed") noteHead(round.pushedHead, index);
        const workerProofResults = workerProofResultsOf(row.worker_proof_results);
        if (workerProofResults.length > 0) round.workerProofResults = workerProofResults;
        round.diffStat = row.diff_stat ?? row.diffstat ?? round.diffStat;
        round.diffDigest = stringValue(row.diff_digest) ?? round.diffDigest;
        if (Array.isArray(row.red_after)) round.redAfter = sorted(row.red_after.filter((r): r is string => typeof r === "string"));
      }
    }
  }
  for (const round of rounds) {
    const number = round.scopeAmendment?.number;
    const state = number === undefined ? undefined : terminal.get(number);
    if (state === "merged" || state === "closed") round.scopeAmendment = { number, state };
  }
  // A round that opened a scope amendment moved the task forward through the plan, not the branch: while the
  // amendment is open it is a wait, and once merged the next round can do what this one could not.
  const notLanded = (r: FixProgressRound) => r.subtype === "push_failed";
  const awaitedOrLanded = (r: FixProgressRound) => r.scopeAmendment?.state === "pending" || r.scopeAmendment?.state === "merged";
  const reported = facts.ciFailures?.filter(f => !notConcluded(f));
  const unreported = new Set(facts.ciFailures?.filter(f => notConcluded(f) && !reported!.some(r => r.name === f.name)).map(f => f.name));
  const concluded = (names: readonly string[]) => names.filter(name => !unreported.has(name));
  const currentRed = sorted(concluded(facts.currentRed));
  const pendingChecks = sorted([...facts.pendingChecks ?? [], ...unreported]);
  for (const [index, round] of rounds.entries()) {
    if (!round.completed || round.redAfter !== undefined) continue;
    const next = rounds[index + 1];
    round.redAfter = next?.redBefore ?? currentRed;
    if (!next && pendingChecks.length > 0) round.redAfterPartial = true;
  }
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const signals: FixProgressInput["signals"] = {
    noOpRounds: rounds.filter(r => r.completed && !awaitedOrLanded(r) &&
      (notLanded(r) || !r.pushedHead || r.pushedHead === r.dispatchedHead)).length,
    identicalRedSets: rounds.filter(r => r.redAfter !== undefined && same(r.redBefore, r.redAfter)).length,
    identicalDiffs: rounds.filter((r, i) => i > 0 && r.diffDigest !== undefined && r.diffDigest === rounds[i - 1].diffDigest).length,
    oscillating: rounds.length >= 2 && same(currentRed, rounds.at(-2)!.redBefore) && !same(currentRed, rounds.at(-1)!.redBefore),
    refusedRounds: rounds.filter(r => r.refusal !== undefined || r.partialRepairRefusal !== undefined || r.subtype === "commit_refused").length,
    incompleteRounds: rounds.filter(r => !r.completed).length,
    reviewerOnlyFailurePersists: 0,
  };
  // Present only when non-zero, so a PR with no amendment keeps the input key an earlier escalation was filed under.
  const merged = rounds.filter(r => r.scopeAmendment?.state === "merged").length;
  const pending = rounds.filter(r => r.scopeAmendment?.state === "pending").length;
  if (merged > 0) signals.scopeAmendmentsMerged = merged;
  if (pending > 0) signals.scopeAmendmentsPending = pending;
  if (newestRoundRevision !== undefined && typeof facts.contractRevision === "string" && newestRoundRevision !== facts.contractRevision) {
    roundsBeforeAmendment = rounds.length;
  }
  if (roundsBeforeAmendment > 0 && roundsBeforeAmendment === rounds.length) signals.recordAmendedAfterRounds = roundsBeforeAmendment;
  const pushFailed = rounds.filter(r => r.completed && notLanded(r)).length;
  if (pushFailed > 0) signals.pushFailedRounds = pushFailed;
  if (pendingChecks.length > 0) signals.pendingChecks = pendingChecks.length;
  const persistentReviewerFailures: ReviewerProofFailure[] = [];
  for (const round of rounds) {
    if (round.fixOutcome !== "FIXED" || notLanded(round) || !round.reviewerFailures || !round.reviewAfter) continue;
    const repeated = round.reviewAfter.filter(after =>
      round.reviewerFailures!.some(before => before.claim === after.claim && before.digest === after.digest));
    if (repeated.length === 0) continue;
    signals.reviewerOnlyFailurePersists += 1;
    persistentReviewerFailures.push(...repeated);
  }
  // W1-T15384: a round's review is the one at the head it pushed; its keys are compared with every head reviewed before.
  const seenFindingKeys = new Set<string>();
  const newFindingHeads = new Set<string>();
  // Review and round receipts establish chronology. A finding can arrive after a newer head's review.
  // Legacy heads without either anchor retain receipt order. While a modern verdict's receipts
  // are incomplete, there is no evidence that a key was absent from the earlier reviews.
  const findingHistoryComplete = [...declaredFindings].every(([key, count]) => (findingReceipts.get(key)?.size ?? 0) >= count);
  const orderedHeads = findingHistoryComplete
    ? [...findingKeys].sort(([a], [b]) => (headOrder.get(a) ?? firstReceipt.get(a)!) - (headOrder.get(b) ?? firstReceipt.get(b)!))
    : [];
  // W1-T16625: a reviewer can file the same anchor under another category, which changes the lineage_key
  // but not the criterion, path and evidence digest; a key is new only when neither was seen at an earlier head.
  const seenAnchors = new Set<string>();
  for (const [head, keys] of orderedHeads) {
    for (const [key, anchor] of keys) {
      if (!seenFindingKeys.has(key) && (anchor === undefined || !seenAnchors.has(anchor))) newFindingHeads.add(head);
      seenFindingKeys.add(key);
      if (anchor !== undefined) seenAnchors.add(anchor);
    }
  }
  let newFindingRounds = 0, repeatedFindingRounds = 0;
  for (const round of rounds) {
    const head = round.pushedHead;
    if (!findingHistoryComplete || head === undefined || head === round.dispatchedHead || !findingKeys.has(head) || notLanded(round)) continue;
    if (newFindingHeads.has(head)) newFindingRounds += 1;
    else repeatedFindingRounds += 1;
  }
  if (newFindingRounds > 0) signals.newFindingRounds = newFindingRounds;
  if (repeatedFindingRounds > 0) signals.repeatedFindingRounds = repeatedFindingRounds;
  // Rounds carry their class at check granularity, so they are compared with the current red at that granularity.
  const checkClass = fixRedClass(currentRed);
  const otherClassRounds = rounds.filter(r => r.redClass !== undefined && r.redClass !== checkClass).length;
  if (otherClassRounds > 0) signals.otherClassRounds = otherClassRounds;
  const reviewFailureEvidence = facts.reviewFailures?.filter(c => !c.met && c.holdout !== true).map(c => {
    const identity = { claim: c.claim, proof: c.proof, reason: c.reason, proof_exec: c.proof_exec,
      proofFailureOutput: c.proofFailureOutput, failureTail: c.failureTail, loadError: c.loadError };
    const output = c.proofFailureOutput ?? c.failureTail;
    return { claim: c.claim, proof: c.proof, reason: c.reason.slice(0, FIX_PROGRESS_EVIDENCE_EXCERPT_CAP),
      proof_exec: c.proof_exec, digest: createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
      ...(output ? { output: output.slice(-FIX_PROGRESS_EVIDENCE_EXCERPT_CAP) } : {}),
      ...(c.loadError ? { loadError: c.loadError.slice(0, FIX_PROGRESS_EVIDENCE_EXCERPT_CAP) } : {}) };
  });
  const offHostPassEvidence = signals.reviewerOnlyFailurePersists > 0
    ? offHostPassEvidenceOf({ ...facts, currentRed }, rounds, pendingChecks) : [];
  if (offHostPassEvidence.length > 0) signals.offHostPass = true;
  const rerun = facts.prNumber === undefined ? undefined : facts.ledger.findLast(row => row.step === "fix.progress_rerun" &&
    rowPrNumber(row) === facts.prNumber && row.head_sha === facts.headSha && row.outcome === "rerun");
  const harnessRefuted = rerun !== undefined && pendingChecks.length === 0 && Array.isArray(rerun.red) &&
    same(sorted(rerun.red.filter((r): r is string => typeof r === "string")), currentRed);
  return { ...(reviewFailureEvidence?.length ? { reviewFailureEvidence } : {}),
    ...(harnessRefuted ? { harnessRefuted: true as const } : {}),
    ...(offHostPassEvidence.length > 0 ? { offHostPassEvidence,
      harnessGuidance: "A harness verdict escalates this review-only failure with both off-host passes and the recorded review load; it never dispatches a fix round." } : {}),
    taskId: facts.taskId, prNumber: facts.prNumber, headSha: facts.headSha,
    ...(facts.liveHeadSha !== undefined && facts.liveHeadSha !== facts.headSha ? { liveHeadSha: facts.liveHeadSha } : {}),
    strikesSpent: facts.strikesSpent ?? 0, currentRed, ...(pendingChecks.length > 0 ? { pendingChecks } : {}), redClass: fixRedClass(concluded(facts.redClassNames ?? currentRed)), failureEvidence: failureEvidenceOf(reported), rounds,
    operatorAnswer: facts.operatorAnswer, formerCeiling: facts.formerCeiling, parkedReason: facts.parkedReason, signals,
    ...(persistentReviewerFailures.length > 0 ? { persistentReviewerFailures } : {}) };
}

export function parseFixProgressVerdict(text: string): FixProgressVerdict | undefined {
  const raw = text.trim().replace(/^FIX_PROGRESS:\s*/, "").replace(/^```(?:json)?\s*|\s*```$/g, "");
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch (error) { return undefined; /* A malformed response leaves the next pass responsible for retrying. */ }
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.reason !== "string" || !v.reason.trim()) return undefined;
  if (v.verdict === "continue") return { verdict: "continue", reason: v.reason };
  if (v.verdict === "harness") return { verdict: "escalate", loop: "harness", reason: v.reason };
  if (v.verdict === "change-approach" && typeof v.approach === "string" && v.approach.trim())
    return { verdict: "change-approach", approach: v.approach, reason: v.reason };
  if (v.verdict === "escalate" && typeof v.loop === "string" && v.loop.trim())
    return { verdict: "escalate", loop: v.loop, reason: v.reason };
  return undefined;
}

/** W1-T10039: why a PR's first fix round was dispatched without the progress judge. */
export const FIRST_FIX_ROUND_UNJUDGED_REASON =
  "first fix round: no round, strike or parked wait yet, so there is no progress to judge";

/**
 * W1-T10039: an empty history carries no evidence about progress, so a verdict on it is noise. `continue` with
 * {@link FIRST_FIX_ROUND_UNJUDGED_REASON} when the input has no round, no spent strike and no parked reason;
 * otherwise undefined, and the caller asks the judge. PURE.
 */
export function firstFixRoundVerdict(input: FixProgressInput):
  { verdict: "continue"; reason: string; judge_skipped: "first-round" } | undefined {
  if (input.rounds.length > 0 || input.strikesSpent > 0 || input.parkedReason) return undefined;
  return { verdict: "continue", reason: FIRST_FIX_ROUND_UNJUDGED_REASON, judge_skipped: "first-round" };
}

/** The refusals `gateLooseningRefusal` writes for a protected file, and the words each one stops a conflict round with. A read
 *  that failed (`gate-diff-unreadable`, `pr-conversation-unreadable`) is not one of them: the next read can succeed. */
const PROTECTED_FILE_REFUSALS: ReadonlyMap<string, (files: string) => string> = new Map([
  ["gate-loosening", files => `a fix round may not edit ${files} without the operator's yes`],
  ["census-map-key-added", files => `a fix round may not add a census map key in ${files} without the operator's yes`],
  ["owner-refusal", files => `a person's instruction on the pull request forbids a fix round to edit ${files}`],
]);

/** W1-T18600: the still conflicting files this refusal keeps from the next round too. The push gate reads the owner's
 *  instruction before any grant, so a grant never releases that one. */
function filesHeldFromRounds(row: Readonly<Record<string, unknown>>, input: ConflictRoundFacts, granted: ReadonlySet<string>): string[] {
  // A row with an error was refused because the grant could not be read, not because it was missing.
  if (!PROTECTED_FILE_REFUSALS.has(String(row.reason)) || row.error !== undefined || !Array.isArray(row.files)) return [];
  const keys = Array.isArray(row.keys) ? row.keys.map(String) : [];
  const released = (file: string) => row.reason === "gate-loosening" ? granted.has(file)
    : row.reason === "census-map-key-added" && keys.every(key => !key.startsWith(`${file}#`) || granted.has(key));
  return row.files.map(String).filter(file => input.conflictedFiles.includes(file) && !released(file)).sort();
}

/** W1-T12541: why a merge-conflict round was not shown to the progress judge. */
export const CONFLICT_ROUND_UNJUDGED_REASON =
  "merge-conflict round: decided on the conflict's head, base and files, not on a CI progress verdict";

/** BACKSTOP (W1-T19465): conflict rounds at one head that may end without a push before the pull request waits for an answer.
 *  Main moves many times an hour, so the two-round rule at one base alone would let a repair that keeps failing start again. */
export const CONFLICT_ROUNDS_WITHOUT_PUSH_BACKSTOP = 3;

/** The conflict facts one merge-conflict round is decided on. */
export interface ConflictRoundFacts {
  taskId?: string; prNumber?: number; headSha: string; baseSha?: string; conflictedFiles: readonly string[];
  /** W1-T18600: the protected paths, and census keys as `file#key`, that a round may edit now: the task's declared grants and
   *  the operator's yes. */
  grantedFiles?: readonly string[];
}

/**
 * W1-T12541: a merge-conflict round's progress, from conflict facts only. PURE. `escalate` with loop `conflict` when
 * two earlier merge-conflict rounds at this head, this base and this sorted conflicted file set each ended with no
 * pushed head on the PR; else `continue`. A round sent at the PR's current head that has ended left the PR at that
 * head, so whatever it pushed did not reach the PR. An unknown base matches only another unknown base.
 *
 * W1-T18600: a round at this head whose finished work was refused for editing a file that still conflicts escalates at
 * once, whatever the base: the next round has to edit the same file. A grant from the operator or a
 * changed task record releases it; an instruction of the pull request's owner holds until the head moves.
 *
 * W1-T19465: {@link CONFLICT_ROUNDS_WITHOUT_PUSH_BACKSTOP} rounds at this head escalate whatever the base and the files.
 * A round whose worker never ran, or that asked for a design answer or more files, is not one of them.
 */
export function conflictRoundProgressVerdict(input: ConflictRoundFacts, ledger: readonly Record<string, unknown>[]):
  | { verdict: "continue"; reason: string; judge_skipped: "conflict-round" }
  | { verdict: "escalate"; loop: "conflict"; reason: string; judge_skipped: "conflict-round" } {
  const files = JSON.stringify(sorted([...input.conflictedFiles]));
  const base = input.baseSha ?? null;
  const granted = new Set(input.grantedFiles);
  const dispatched = new Map<string, string | undefined>();
  const stuck: { id: string; reason?: string }[] = [];
  const conflictRounds = new Set<string>(), unpushed = new Set<string>();
  let ownerHeld: { id: string; why: string } | undefined;
  for (const row of ledger) {
    const rowPr = rowPrNumber(row);
    if (input.taskId !== undefined ? row.task_id !== input.taskId : rowPr !== input.prNumber) continue;
    if (rowPr !== undefined && input.prNumber !== undefined && rowPr !== input.prNumber) continue;
    const id = stringValue(row.round_id);
    if (id === undefined || row.head_sha !== input.headSha) continue;
    if (row.step === "fix.dispatch" && row.mode === "merge-conflict") {
      conflictRounds.add(id);
      const rowFiles = Array.isArray(row.conflicted_files) ? row.conflicted_files.filter((p): p is string => typeof p === "string") : [];
      if ((stringValue(row.base_sha) ?? null) === base && JSON.stringify(sorted(rowFiles)) === files)
        dispatched.set(id, dispatched.get(id) ?? stringValue(row.reason));
    }
    if (row.step === "fix.done" && conflictRounds.has(id) && !NON_MODEL_FIX_ENDS.has(String(row.subtype)) &&
        row.fix_outcome !== "NEEDS_DESIGN" && row.fix_outcome !== "NEEDS_SCOPE") unpushed.add(id);
    if (row.step === "fix.commit_refused") {
      const held = filesHeldFromRounds(row, input, granted);
      if (held.length > 0) ownerHeld = { id, why: PROTECTED_FILE_REFUSALS.get(String(row.reason))!(held.join(", ")) };
    }
    if (row.step === "fix.commit_refused" && dispatched.has(id)) {
      dispatched.set(id, dispatched.get(id) ?? stringValue(row.reason));
    } else if (row.step === "fix.done" && dispatched.has(id) && !stuck.some(r => r.id === id)) {
      stuck.push({ id, reason: dispatched.get(id) });
    }
  }
  if (ownerHeld !== undefined) {
    return { verdict: "escalate", loop: "conflict", judge_skipped: "conflict-round",
      reason: `merge-conflict round ${ownerHeld.id} finished at head ${input.headSha} and was not pushed: ${ownerHeld.why}, ` +
        "and the conflict is in that file. Resolve it by hand" };
  }
  if (stuck.length < 2 && unpushed.size >= CONFLICT_ROUNDS_WITHOUT_PUSH_BACKSTOP) {
    return { verdict: "escalate", loop: "conflict", judge_skipped: "conflict-round",
      reason: `${unpushed.size} merge-conflict rounds (${[...unpushed].join(", ")}) each ended with the PR still at head ${input.headSha}, ` +
        "against a main that moved between them, so another round is not expected to end differently" };
  }
  if (stuck.length < 2) return { verdict: "continue", reason: CONFLICT_ROUND_UNJUDGED_REASON, judge_skipped: "conflict-round" };
  const [a, b] = stuck.slice(-2);
  const named = (r: { id: string; reason?: string }) => r.reason ? `${r.id} (${r.reason})` : r.id;
  return { verdict: "escalate", loop: "conflict", judge_skipped: "conflict-round",
    reason: `merge-conflict rounds ${named(a)} and ${named(b)} each ended with the PR still at head ${input.headSha}, ` +
      `base ${input.baseSha ?? "unknown"} and conflicted files ${sorted([...input.conflictedFiles]).join(", ")}` };
}

const UNCORROBORATED_HARNESS_REASON = "harness judgment lacks corroborating off-host proof results";
const UNPARSEABLE_REASON = "absent or unparseable fix progress verdict; re-ask next pass";

type FixProgressAnswer = { result: FixProgressResult } | { refused: "harness" | "unparseable"; reason: string };

async function askFixProgress(input: FixProgressInput, judge?: FixProgressJudge): Promise<FixProgressAnswer> {
  const verdict = judge ? await judge(input) : { verdict: "harness", reason: "the persisted proof passes off-host" };
  const parsed = verdict && parseFixProgressVerdict(JSON.stringify(verdict));
  // Preserve the failed attempt for both ordinary and corroborated harness answers.
  const reaskedFrom = verdict && "reasked_from" in verdict ? verdict.reasked_from : undefined;
  if (parsed?.verdict === "escalate" && parsed.loop === "harness") {
    if (!input.signals.offHostPass || input.offHostPassEvidence === undefined || input.offHostPassEvidence.length === 0)
      return { refused: "harness", reason: UNCORROBORATED_HARNESS_REASON };
    const evidence = input.offHostPassEvidence.map(e => [
      `Proof: ${e.proof} (${e.claim})`, `Reviewer failure: ${e.reviewerOutput}`,
      `Review load: ${e.reviewLoad ?? "not recorded"}`,
      `Worker ${e.worker.result} at ${e.worker.headSha}: ${e.worker.output}`,
      ...e.ci.map(c => `CI ${c.check} ${c.result} at ${c.headSha} (${c.testFile}): ${c.output}`),
    ].join("\n")).join("\n\n");
    return { result: { ...parsed, reason: `${parsed.reason}\n${evidence}`,
      ...(reaskedFrom === undefined ? {} : { reasked_from: reaskedFrom }) } };
  }
  // W1-T15163: a judgment the judge re-asked on another provider names the attempt it replaced on the judged row.
  return parsed ? { result: reaskedFrom ? Object.assign({}, parsed, { reasked_from: reaskedFrom }) : parsed }
    : { refused: "unparseable", reason: UNPARSEABLE_REASON };
}

/**
 * W1-T12711: with `reask`, a refused answer (an uncorroborated harness, or no parseable verdict) is asked again once
 * with the reason. A second unparseable answer is `continue` (unparseable-twice); a second harness is `rerun-checks`,
 * or `continue` (harness-refuted) when a rerun at this head already reproduced the red. Without `reask`, a refused
 * answer is `unavailable` as before.
 */
export function judgeFixProgress(input: FixProgressInput, judge: FixProgressJudge | undefined,
  opts: { reask: true }): Promise<FixProgressReaskResult>;
export function judgeFixProgress(input: FixProgressInput, judge?: FixProgressJudge,
  opts?: { reaskThenHold?: boolean }): Promise<FixProgressResult & { reask?: 1 }>;
export async function judgeFixProgress(input: FixProgressInput, judge?: FixProgressJudge,
  opts: { reask?: boolean; reaskThenHold?: boolean } = {}): Promise<FixProgressReaskResult> {
  if (!judge && !input.signals.offHostPass) return { verdict: "unavailable", reason: "fix progress judge is not wired" };
  try {
    const first = await askFixProgress(input, judge);
    if ("result" in first) return first.result;
    if (!opts.reask && !opts.reaskThenHold) return { verdict: "unavailable", reason: first.reason };
    const second = await askFixProgress({ ...input, reaskReason: `the previous answer was refused: ${first.reason}` }, judge)
      .catch((error: unknown): FixProgressAnswer => ({ refused: "unparseable", reason: `fix progress judgment failed: ${String(error)}` }));
    if ("result" in second) return { ...second.result, reask: 1 };
    const asked = `asked twice in this pass: ${first.reason}; then ${second.reason}`;
    // W1-T15386: a caller that re-asks only to avoid deferring a refused answer to the next pass keeps its hold when the
    // second answer is refused too: the round neither runs unjudged nor re-runs checks.
    if (opts.reaskThenHold) return { verdict: "unavailable", reask: 1, reason: asked };
    if (second.refused === "unparseable")
      return { verdict: "continue", reask: 1, judge_skipped: "unparseable-twice", reason: `${asked}; the round runs` };
    if (input.harnessRefuted)
      return { verdict: "continue", reask: 1, judge_skipped: "harness-refuted",
        reason: `${asked}; a rerun at this head already reproduced the same red, so the round runs` };
    return { verdict: "rerun-checks", reask: 1, reason: `rerun-checks at ${input.headSha}: ${asked}` };
  } catch (error) {
    return { verdict: "unavailable", reason: `fix progress judgment failed: ${String(error)}` };
  }
}

/** Exact-input witnesses already held by the caller. `null` means an unfiled PR has no task contract;
 * undefined means unreadable/unwired, never evidence that a body or contract stayed unchanged. */
export interface FixProgressWitness {
  reviewInputDigest?: string;
  contractRevision?: string | null;
  /** W1-T11146: the pull request's head now, read only when the judge is about to be asked. Undefined, or a failed read, asks as before. */
  readLiveHead?: () => Promise<string | undefined>;
}

/** W1-T11146: `not_yet` when the facts were read at a head the pull request has left, else undefined. PURE. */
export function progressNotYet(input: FixProgressInput): FixProgressNotYet | undefined {
  return input.liveHeadSha === undefined ? undefined
    : { verdict: "not_yet", reason: `facts read at ${input.headSha}, head is ${input.liveHeadSha}` };
}

/** W1-T11146: {@link progressNotYet} against a head read now, for a caller about to ask the judge. A read that fails or is not wired
 *  moves nothing, so the judge is asked as before. */
export async function progressHeadMoved(input: FixProgressInput, readLiveHead: FixProgressWitness["readLiveHead"]):
  Promise<{ notYet: FixProgressNotYet; liveHeadSha: string } | undefined> {
  const liveHeadSha = await Promise.resolve().then(() => readLiveHead?.()).catch((): undefined => undefined);
  const notYet = liveHeadSha === undefined || liveHeadSha === input.headSha ? undefined : progressNotYet({ ...input, liveHeadSha });
  return notYet && { notYet, liveHeadSha: liveHeadSha! };
}

/** W1-T9502: one lookup for automated repair callers, over their existing ledger snapshot. No TTL or store.
 * Keep this key separate from the escalation latch: that latch still owns its contract-refresh handshake.
 * Old rows lacking these witnesses are conservatively judged once before becoming reusable. */
type FixProgressResolveOptions = FixProgressWitness & { judge?: FixProgressJudge; firstRound?: boolean;
  /** W1-T15386: re-ask a refused answer once in this pass; a second refusal is `unavailable`, as without a re-ask. */
  reaskThenHold?: boolean };
type FixProgressReceipt = { step: "fix.progress_judged" | "fix.progress_reused" | "fix.progress_deferred"; input_key: string;
  judged_at?: string; contract_revision?: string; live_head_sha?: string; verdict?: FixProgressNotYet["verdict"] };
export function resolveFixProgress(input: FixProgressInput, ledger: readonly Record<string, unknown>[],
  opts: FixProgressResolveOptions & { reask: true }): Promise<{ decision: FixProgressReaskResult; receipt: FixProgressReceipt }>;
export function resolveFixProgress(input: FixProgressInput, ledger: readonly Record<string, unknown>[],
  opts: FixProgressResolveOptions & { mayDefer: true }): Promise<{ decision: FixProgressResult | FixProgressNotYet; receipt: FixProgressReceipt }>;
export function resolveFixProgress(input: FixProgressInput, ledger: readonly Record<string, unknown>[],
  opts?: FixProgressResolveOptions): Promise<{ decision: FixProgressResult; receipt: FixProgressReceipt }>;
export async function resolveFixProgress(input: FixProgressInput, ledger: readonly Record<string, unknown>[],
  opts: FixProgressResolveOptions & { reask?: boolean; mayDefer?: boolean } = {},
): Promise<{ decision: FixProgressReaskResult | FixProgressNotYet; receipt: FixProgressReceipt }> {
  const inputKey = createHash("sha256").update(JSON.stringify({ input,
    reviewInputDigest: opts.reviewInputDigest, contractRevision: opts.contractRevision })).digest("hex");
  const witness = typeof opts.contractRevision === "string" ? { contract_revision: opts.contractRevision } : {};
  // A caller that does not handle `not_yet` holds the round, as on any judgment it could not get. Its row says `not_yet` all the same.
  const deferred = (notYet: FixProgressNotYet, liveHeadSha: string | undefined) => ({
    decision: opts.mayDefer ? notYet : { verdict: "unavailable" as const, reason: notYet.reason },
    receipt: { step: "fix.progress_deferred" as const, input_key: inputKey, live_head_sha: liveHeadSha, verdict: notYet.verdict, ...witness } });
  const notYet = progressNotYet(input);
  if (notYet) return deferred(notYet, input.liveHeadSha);
  const readable = Boolean(opts.reviewInputDigest?.trim()) && opts.contractRevision !== undefined &&
    (opts.contractRevision === null || opts.contractRevision.trim().length > 0);
  const newest = ledger.findLast(row => row.step === "fix.progress_judged" && row.pr_number === input.prNumber &&
    row.head_sha === input.headSha && row.input_key === inputKey);
  // Inspect the newest matching row FIRST: an unavailable/malformed answer must not resurrect an older continue.
  if (readable && input.prNumber !== undefined && newest && newest.judge_skipped === undefined &&
      typeof newest.ts === "string" && Number.isFinite(Date.parse(newest.ts))) {
    const decision = parseFixProgressVerdict(JSON.stringify(newest));
    if (decision?.verdict === "continue" || decision?.verdict === "change-approach") {
      return { decision, receipt: { step: "fix.progress_reused", input_key: inputKey, judged_at: newest.ts, ...witness } };
    }
  }
  const first = opts.firstRound ? firstFixRoundVerdict(input) : undefined;
  const moved = first === undefined && opts.judge !== undefined ? await progressHeadMoved(input, opts.readLiveHead) : undefined;
  if (moved) return deferred(moved.notYet, moved.liveHeadSha);
  const decision = first ??
    (opts.reask ? await judgeFixProgress(input, opts.judge, { reask: true })
      : opts.reaskThenHold ? await judgeFixProgress(input, opts.judge, { reaskThenHold: true }) as FixProgressResult
      : await judgeFixProgress(input, opts.judge));
  return { decision, receipt: { step: "fix.progress_judged", input_key: inputKey, ...witness } };
}

/** W1-T13865: a NEEDS_SCOPE or FLAKE round waits on an input; the next round at the same head waits for it too.
 *  W1-T14201: a FLAKE round whose flake_claim is refuted or repeated waits on nothing, so it holds nothing. */
export interface PriorRoundHold { hold: "NEEDS_SCOPE" | "FLAKE"; since: string; roundId?: string; contractRevision?: string; reason: string;
  /** A merged-amendment receipt newer than the ruling that no merge time dates: it releases nothing (fail closed). */
  undatedAmendmentReceipt?: true }
export const PRIOR_ROUND_HOLD_FIELD = "prior_round_hold";
export interface PriorRoundFacts {
  taskId: string | undefined; headSha: string; contractRevision?: string;
  checkCompletions?: readonly { name: string; completedAt?: string }[];
  /** Live merge times of the task's amendment PRs, keyed by lowercase {@link prUrlKey}; null is read and unmerged. */
  amendmentMergedAt?: ReadonlyMap<string, string | null>;
  /** The head is read as conflicting with main, so no check can finish on it. An unread merge state is not a conflict. */
  conflicted?: boolean;
}
const validTs = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const scopeAmendmentKey = (row: Record<string, unknown>) => prUrlKey(row.amendment_url ?? row.amendmentUrl)?.toLowerCase();
/** The task's amendment PRs whose merge time no pr.terminal row records: the sweep reads these live. A receipt's
 *  own ts is written after the fact, and reconciliation never discovers an amendment no pr_url row names. */
export function scopeAmendmentsWithoutMergeTime(ledger: readonly Record<string, unknown>[], taskId: string | undefined): string[] {
  if (taskId === undefined) return [];
  const timed = new Set(ledger.flatMap(row => row.step === PR_TERMINAL_STEP && row.state === "merged" && validTs(row.merged_at)
    ? [prUrlKey(row.pr_url)?.toLowerCase()] : []));
  const urls = new Map<string, string>();
  for (const row of ledger) {
    if (row.step !== "fix.scope_amendment" || row.task_id !== taskId) continue;
    const key = scopeAmendmentKey(row);
    if (key !== undefined && !timed.has(key)) urls.set(key, String(row.amendment_url ?? row.amendmentUrl));
  }
  return [...urls.values()];
}
const newestRoundIndex = (ledger: readonly Record<string, unknown>[], taskId: string | undefined, headSha: string) =>
  taskId === undefined ? -1 : ledger.findLastIndex(row => row.step === "fix.done" && row.task_id === taskId && row.head_sha === headSha);
/** The ruling of the task's newest fix.done at this head, whatever it is; the sweep reads live inputs only for a ruling
 *  that waits on them, before it asks {@link priorRoundHold} whether one changed. */
export function priorRoundRuling(ledger: readonly Record<string, unknown>[], taskId: string | undefined, headSha: string): string | undefined {
  return roundRuling(ledger[newestRoundIndex(ledger, taskId, headSha)]);
}
/** W1-T19603: what a finished round waits for. A scope request that the harness reran as a flake (W1-T9561) keeps
 *  `fix_outcome: NEEDS_SCOPE` on its row, but no amendment was asked for, so none can answer it: it waits as the flake it
 *  was treated as.
 *  W1-T20486: and a round whose request for files was granted waits for that amendment, also when its worker called the red
 *  a flake: nothing reran the check, so no check ever completes at that head (core #25881, 2026-12-31, held for 27 minutes). */
function roundRuling(done: Record<string, unknown> | undefined): string | undefined {
  if (done?.flake_claim_source === "scope-rerouted") return "FLAKE";
  const outcome = stringValue(done?.fix_outcome);
  return outcome === "FLAKE" && done?.subtype === "scope_amendment_pending" ? "NEEDS_SCOPE" : outcome;
}
/** W1-T15900: true when the NEEDS_SCOPE round ending at `doneIndex` found every path it asked for already in the task's
 *  files: fix.ts's own `already-declared` answer, or the amendment writer refusing the ask as `already-declared`. Any
 *  other path a scope row of that round names keeps the ruling standing. A changed contract releases a hold anyway, so
 *  the round's own reading of the files stands for the current one. */
function rulingAsksOnlyDeclaredPaths(ledger: readonly Record<string, unknown>[], doneIndex: number): boolean {
  const done = ledger[doneIndex]!;
  const roundId = stringValue(done.round_id), runId = stringValue(done.run_id);
  const declared = new Set<string>(), asked = new Set<string>();
  for (let index = doneIndex - 1; index >= 0; index--) {
    const row = ledger[index]!;
    // The previous round of this run ends this one's rows.
    if (row.step === "fix.done" && row.task_id === done.task_id && row.run_id === runId) break;
    if (row.step !== "fix.scope_amendment" && row.step !== "fix.scope_needed") continue;
    const inRound = row.round_id === undefined ? runId !== undefined && row.run_id === runId &&
      row.task_id === done.task_id && row.head_sha === done.head_sha : row.round_id === roundId;
    if (!inRound || !Array.isArray(row.paths)) continue;
    const certifies = row.outcome === "already-declared" || (row.outcome === "refused" && row.reason === "already-declared");
    for (const path of row.paths) (certifies ? declared : asked).add(String(path));
    // Paths the writer was never asked for (untouched by the worker) were never shown declared.
    if (Array.isArray(row.dropped_paths)) for (const path of row.dropped_paths) asked.add(String(path));
  }
  return declared.size > 0 && [...asked].every(path => declared.has(path));
}
export function priorRoundHold(ledger: readonly Record<string, unknown>[], facts: PriorRoundFacts): PriorRoundHold | undefined {
  if (facts.taskId === undefined) return undefined;
  const doneIndex = newestRoundIndex(ledger, facts.taskId, facts.headSha);
  const done = ledger[doneIndex];
  const outcome = roundRuling(done);
  if ((outcome !== "NEEDS_SCOPE" && outcome !== "FLAKE") || typeof done?.ts !== "string") return undefined;
  const since = done.ts, sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return undefined;
  const after = (ts: unknown) => typeof ts === "string" && Date.parse(ts) > sinceMs;
  const roundId = stringValue(done.round_id);
  const head = facts.headSha.slice(0, 7);
  if (outcome === "FLAKE") {
    // W1-T19490: a conflicted head registers no checks, so waiting for one would also hold the repair that lets them run.
    if (facts.conflicted) return undefined;
    if (done.flake_claim === "refuted" || done.flake_claim === "repeated") return undefined;
    if (facts.checkCompletions?.some(check => after(check.completedAt))) return undefined;
    return { hold: "FLAKE", since, roundId, reason: `the last fix round at ${head} ruled FLAKE at ${since} and no required ` +
      "check has completed on this head since — no fix round until one does" };
  }
  // W1-T15900: no amendment can grant scope the task already declares, so that ruling waits on nothing.
  if (rulingAsksOnlyDeclaredPaths(ledger, doneIndex)) return undefined;
  const amendments = ledger.filter(row => row.step === "fix.scope_amendment" && row.task_id === facts.taskId);
  const amendmentKey = scopeAmendmentKey;
  const amendmentKeys = new Set(amendments.map(amendmentKey).filter(key => key !== undefined));
  const mergeTimes = new Map<string, string>();
  for (const row of ledger) {
    if (row.step !== PR_TERMINAL_STEP || row.state !== "merged") continue;
    const key = prUrlKey(row.pr_url)?.toLowerCase();
    // A receipt's ts is written after the merge, at any later time, so only merged_at dates the merge.
    if (key !== undefined && amendmentKeys.has(key) && validTs(row.merged_at)) {
      if (after(row.merged_at)) return undefined;
      mergeTimes.set(key, row.merged_at);
    }
  }
  for (const [key, mergedAt] of facts.amendmentMergedAt ?? []) {
    if (!amendmentKeys.has(key) || mergeTimes.has(key)) continue;
    if (mergedAt === null || !validTs(mergedAt)) {
      // Read live and not merged: no receipt for it can date a merge.
      mergeTimes.set(key, "");
      continue;
    }
    if (after(mergedAt)) return undefined;
    mergeTimes.set(key, mergedAt);
  }
  let undated = false;
  if (amendments.some(row => {
    const outcome = row.outcome ?? row.kind ?? row.state;
    if (outcome !== "merged" && outcome !== "amendment_merged") return false;
    let key = amendmentKey(row);
    if (key === undefined) {
      // A local merge receipt can omit its URL. Only a unique amendment recorded for this task supplies it.
      const number = Number(row.amendmentNumber ?? row.amendment_number);
      const candidates = [...amendmentKeys].filter(candidate => candidate.endsWith(`#${number}`));
      if (candidates.length === 1) key = candidates[0];
    }
    const known = key === undefined ? undefined : mergeTimes.get(key);
    if (known === "") return false;
    // Only a merge time dates a merge: a receipt's own ts is when it was adopted, at any time after the merge.
    const mergedAt = known ?? (validTs(row.merged_at) ? row.merged_at : undefined);
    if (mergedAt === undefined) {
      if (after(row.ts)) undated = true;
      return false;
    }
    return after(mergedAt);
  })) return undefined;
  const latched = ledger.findLast(row => row.step === "sweep.disposed" &&
    row.task_id === facts.taskId && row.head_sha === facts.headSha &&
    row[PRIOR_ROUND_HOLD_FIELD] === "NEEDS_SCOPE" && row.prior_round_hold_since === since);
  // A run-task round can leave its contract in the rung's own progress receipt before its fix.done.
  const roundRevision = stringValue(done.contract_revision) ?? (typeof done.run_id === "string" ?
    stringValue(ledger.findLast((row, index) => index < doneIndex && row.run_id === done.run_id &&
      row.task_id === facts.taskId && row.head_sha === facts.headSha &&
      (row.step === "fix.progress_judged" || row.step === "fix.progress_reused") &&
      (row.site === "fix-strike" || row.site === "fix-retrigger" || row.site === "rung.parked"))?.contract_revision) : undefined);
  const currentRevision = facts.contractRevision;
  const standingOn = roundRevision ?? stringValue(latched?.prior_round_hold_contract_revision) ?? currentRevision;
  if (standingOn !== undefined && currentRevision !== undefined && standingOn !== currentRevision) return undefined;
  return { hold: "NEEDS_SCOPE", since, roundId, ...(standingOn !== undefined ? { contractRevision: standingOn } : {}),
    reason: `the last fix round at ${head} ruled NEEDS_SCOPE at ${since}; no scope amendment has merged and the task ` +
      "contract is unchanged since — no fix round until one changes" + (undated ? "; a merged-amendment receipt newer than the " +
      "ruling carries no merge time and none was read live, so it releases nothing" : ""),
    ...(undated ? { undatedAmendmentReceipt: true as const } : {}) };
}

/** W1-T12710: the remedies a stalled criterion gets, in this order. */
export const STALL_REMEDIES = ["stronger-worker", "amend-criterion", "operator-input"] as const;
export type StallRemedy = (typeof STALL_REMEDIES)[number];

/** W1-T12710: one `fix.stall_remedy` row of a pull request and criterion, as read back. */
export interface StallRemedyRow { remedy: StallRemedy; outcome: "taken" | "skipped"; rounds: number; mount?: string }

const fixRoundLanded = (round: FixProgressRound): boolean =>
  round.subtype !== "push_failed" && round.pushedHead !== undefined && round.pushedHead !== round.dispatchedHead;

function criterionAfterRound(round: FixProgressRound, criterion: string): "moved" | "unmet" | "unknown" {
  const unmet = round.redAfter?.includes(criterion) ?? false;
  if (!unmet && round.redAfterPartial) return "unknown";
  if (!fixRoundLanded(round)) return "unmet";
  if (!unmet) return "moved";
  if (!criterion.startsWith("review:")) return "unmet";
  const claim = criterion.slice("review:".length);
  const before = round.reviewerFailures?.find(f => f.claim === claim)?.digest;
  const after = round.reviewAfter?.find(f => f.claim === claim)?.digest;
  return before !== undefined && after !== undefined && before !== after ? "moved" : "unmet";
}

const awaitingScopeAmendment = (round: FixProgressRound): boolean =>
  round.scopeAmendment?.state === "pending" || round.scopeAmendment?.state === "merged";

/**
 * W1-T12710: the completed rounds dispatched against `criterionKey` (`review:<claim>`, or a check name for a CI red)
 * since the last round that moved it. A round moved it when it landed and, after it, the criterion was met or failed
 * with a new digest. A round that did not land, or left the same failure, adds one. A round that waits on a scope
 * amendment, or that a pending check leaves unknown, neither adds nor resets. PURE.
 */
export function sameCriterionStall(rounds: readonly FixProgressRound[], criterionKey: string): number {
  let stall = 0;
  for (const round of rounds) {
    if (!round.completed || !round.redBefore.includes(criterionKey) || awaitingScopeAmendment(round)) continue;
    const after = criterionAfterRound(round, criterionKey);
    if (after !== "unknown") stall = after === "moved" ? 0 : stall + 1;
  }
  return stall;
}

type FixEconomyFailure = { kind: "not-landed"; subtype: string } | { kind: "unmet"; criterion: string };
type FixRoundCapabilityDecision = { start: "economy-first" } | {
  start: "mount-tier";
  escalation?: { failedRoundId: string; fromModel: string; cause: FixEconomyFailure };
};

const NON_MODEL_FIX_ENDS = new Set(["round_yielded", "admission_abandoned", "spawn_withheld", "scope_amendment_pending", "push_failed"]);

/** Follow this PR's head through its completed rounds, keeping routing metadata out of the judge's input. */
export function fixRoundCapabilityFor({ rounds, ledger, currentHead }: {
  rounds: readonly FixProgressRound[]; ledger: readonly Record<string, unknown>[]; currentHead: string;
}): FixRoundCapabilityDecision {
  const dispatches = new Map<string, Record<string, unknown>>();
  const completions = new Map<string, Record<string, unknown>>();
  for (const row of ledger) {
    if (typeof row.round_id !== "string") continue;
    if (row.step === "fix.dispatch" || row.step === "fix.retrigger") dispatches.set(row.round_id, row);
    if (row.step === "fix.done") completions.set(row.round_id, row);
  }
  const economyStart = { start: "economy-first" } as const;
  let decision: FixRoundCapabilityDecision = economyStart;
  let previous: FixProgressRound | undefined;
  const staysOnHead = (head: string | undefined) => previous === undefined ||
    head === previous.dispatchedHead || head === previous.pushedHead;
  for (const recorded of rounds) {
    if (!recorded.completed) continue;
    const dispatch = dispatches.get(recorded.id);
    const routedHead = stringValue(dispatch?.start_head_sha);
    const round = routedHead === undefined ? recorded : { ...recorded, dispatchedHead: routedHead };
    if (!staysOnHead(round.dispatchedHead)) decision = economyStart;
    previous = round;
    const done = completions.get(round.id);
    const subtype = round.subtype ?? "unknown";
    const signal = done?.worker_exit === "signal" || subtype === "error_exit_null" || done?.worker_subtype === "error_exit_null";
    if (NON_MODEL_FIX_ENDS.has(subtype) || (signal && !round.pushedHead) ||
        awaitingScopeAmendment(round) || round.redAfterPartial) continue;
    const unmet = round.redBefore.find(criterion => criterionAfterRound(round, criterion) === "unmet");
    const cause: FixEconomyFailure | undefined = !fixRoundLanded(round) ? { kind: "not-landed", subtype }
      : unmet !== undefined ? { kind: "unmet", criterion: unmet } : undefined;
    if (cause === undefined) {
      decision = economyStart;
    } else if (decision.start === "economy-first") {
      const model = done?.provider === "codex" ? stringValue(done.selected_model) : undefined;
      const economy = dispatch?.start_reason === "economy-first" || dispatch?.start_capability === "economy";
      decision = model && economy
        ? { start: "mount-tier", escalation: { failedRoundId: round.id, fromModel: model, cause } }
        : { start: "mount-tier" };
    }
  }
  return staysOnHead(currentHead) ? decision : economyStart;
}

/**
 * W1-T12710: the first remedy not tried yet for one pull request and criterion. stronger-worker takes the next mount
 * in `fixModelOrder` that no earlier stronger-worker row used (the first entry is the ordinary fix mount); when the
 * order has none, it is returned in `skipped` and the next remedy is taken. undefined when every remedy was tried. PURE.
 */
export function nextStallRemedy(tried: readonly StallRemedyRow[], policy: { fixModelOrder: readonly string[] }):
  { remedy: StallRemedy; mount?: string; skipped: StallRemedy[] } | undefined {
  const skipped: StallRemedy[] = [];
  for (const remedy of STALL_REMEDIES) {
    const rows = tried.filter(r => r.remedy === remedy);
    if (remedy === "stronger-worker") {
      if (rows.some(r => r.outcome === "skipped")) continue;
      const used = new Set(rows.map(r => r.mount));
      const mount = policy.fixModelOrder.slice(1).find(m => !used.has(m));
      if (mount !== undefined) return { remedy, mount, skipped };
      if (rows.length === 0) skipped.push(remedy);
    } else if (rows.length === 0) return { remedy, skipped };
  }
  return undefined;
}

/** W1-T12709: true when every stall remedy before operator-input was tried on the criterion. PURE. */
export function stallLadderSpent(tried: readonly StallRemedyRow[], policy: { fixModelOrder: readonly string[] }): boolean {
  const next = nextStallRemedy(tried, policy);
  return next === undefined || next.remedy === "operator-input";
}

/** W1-T12710: the `fix.stall_remedy` rows of one pull request and criterion, oldest first. PURE. */
export function stallRemedyRows(ledger: readonly Record<string, unknown>[], prNumber: number, criterion: string): StallRemedyRow[] {
  return ledger.flatMap(row => row.step === "fix.stall_remedy" && row.pr_number === prNumber && row.criterion === criterion &&
    STALL_REMEDIES.includes(row.remedy as StallRemedy) && (row.outcome === "taken" || row.outcome === "skipped")
    ? [{ remedy: row.remedy as StallRemedy, outcome: row.outcome as StallRemedyRow["outcome"], rounds: typeof row.rounds === "number" ? row.rounds : 0,
      ...(typeof row.mount === "string" ? { mount: row.mount } : {}) }] : []);
}

/** W1-T12710: each earlier round on `criterionKey` as an approach that did not work: its diff summary and outcome. PURE. */
export function failedApproaches(rounds: readonly FixProgressRound[], criterionKey: string): string[] {
  return rounds.filter(r => r.completed && r.redBefore.includes(criterionKey)).map(r => {
    const diff = r.diffStat === undefined ? "no diff recorded" : JSON.stringify(r.diffStat).slice(0, 300);
    const outcome = r.subtype === "push_failed" ? "not landed" : r.fixOutcome ?? r.subtype ?? "no outcome recorded";
    return `round ${r.id} at ${r.dispatchedHead ?? "an unknown head"}: diff ${diff}; outcome ${outcome}`;
  });
}
