import { fixedClock } from "./clock.js";
import { judgeFixProgress, type FixProgressInput, type FixProgressJudge, type FixProgressResult } from "./fix-progress-judge.js";
import {
  BLOCKER_CLEARED_STEP, BLOCKER_OPEN_STEP, blockerClearedRow as ledgerBlockerClearedRow, blockerEpisodeKey,
  blockerEpisodes as ledgerBlockerEpisodes,
  type BlockerEpisode as LedgerBlockerEpisode, type BlockerEpisodes,
} from "./ledger.js";
import { quantile } from "./model-canary-metrics.js";

export const PR_BLOCKERS = [
  "awaiting-ci", "own-red", "base-red", "awaiting-review", "review-failed", "awaiting-arm",
  "armed-idle", "conflict", "strikes-exhausted", "escalated", "stale-reviewer-withheld",
  "plan-proof-unrunnable", "held-draft", "operator-hold", "security-alert-hold", "security-unknown-hold", "other",
] as const;
export type PrBlocker = typeof PR_BLOCKERS[number];

export const PR_BLOCKER_OWNERS = {
  "awaiting-ci": "ci", "own-red": "fix-lane", "base-red": "main-health",
  "awaiting-review": "review-lane", "review-failed": "fix-lane", "awaiting-arm": "arm",
  "armed-idle": "armed-idle-merge", "conflict": "conflict-rebase",
  "strikes-exhausted": "strike-ladder", "escalated": "NONE",
  "stale-reviewer-withheld": "deploy-freshness", "plan-proof-unrunnable": "plan-repair",
  "held-draft": "ready-draft", "operator-hold": "operator",
  "security-alert-hold": "fix-lane", "security-unknown-hold": "security-policy", "other": "NONE",
} as const satisfies Record<PrBlocker, string>;

export type PrBlockerOwner = typeof PR_BLOCKER_OWNERS[PrBlocker];

/** W1-T9597 — the source module that WRITES each owner's blockers into their `sweep.disposed` row, so a flow remedy
 *  is filed against its owner, never against the alphabetical first file that quotes the reason text (W1-T9533's
 *  `base-red` went to fix-lane-gardener.ts). sweep.ts names every blocker and composes its reason; the W1-T4351
 *  base-red rung writes main-health's stand-down there. `security-unknown-hold`'s sentence is
 *  `securityHoldReason` below. `NONE` and `operator` have no module: a remedy for them escalates. */
export const PR_BLOCKER_OWNER_MODULES = {
  "ci": "src/lib/sweep.ts", "fix-lane": "src/lib/sweep.ts", "main-health": "src/lib/sweep.ts",
  "review-lane": "src/lib/sweep.ts", "arm": "src/lib/sweep.ts", "armed-idle-merge": "src/lib/sweep.ts",
  "conflict-rebase": "src/lib/sweep.ts", "strike-ladder": "src/lib/sweep.ts", "deploy-freshness": "src/lib/sweep.ts",
  "plan-repair": "src/lib/sweep.ts", "ready-draft": "src/lib/sweep.ts", "security-policy": "src/lib/pr-blocker.ts",
} as const satisfies Record<Exclude<PrBlockerOwner, "NONE" | "operator">, string>;

/** The declared module for a blocker owner, or undefined when the owner declares none. */
export function blockerOwnerModule(owner: string): string | undefined {
  return Object.hasOwn(PR_BLOCKER_OWNER_MODULES, owner)
    ? PR_BLOCKER_OWNER_MODULES[owner as keyof typeof PR_BLOCKER_OWNER_MODULES] : undefined;
}

/** W1-T17721 — why a fix dispatch is held. `escalated`: the hold told a person, so no lane will move it (#10551).
 *  `live-ci`: a CI run for the head is still going. `retry`: any other cause, with the next retry booked. */
export type DispatchHeld = "escalated" | "live-ci" | "retry";

export interface BlockerFacts {
  baseRedStandDown?: boolean;
  baseCaused?: boolean;
  reviewerCodeStaleThisPass?: boolean;
  reviewerEvidenceUnreadable?: boolean;
  mergeable?: boolean;
  autoMergeArmed?: boolean;
  planProofUnrunnable?: boolean;
  strikesExhausted?: boolean;
  ownRed?: boolean;
  /** A green, reviewed PR an operator merge hold stands over (W1-T1000002): it is waiting on a person, not on arming. */
  operatorHold?: boolean;
  /** W1-T17135: the risk judge's refusal of this head stands, so it waits for a person's decision, not for its arm. */
  riskRefusalStands?: boolean;
  /** W1-T17721: why this pass held a fix dispatch at this head, when it did. */
  dispatchHeld?: DispatchHeld;
  /** W1-T9633: the security merge policy refused this head's newest arm attempt. */
  securityArmRefusal?: SecurityArmRefusal;
}

/** W1-T9633 — `SecurityMergeRefused`'s verdict, read back off the arm row that carried it. */
export interface SecurityArmRefusal {
  state: "blocked" | "unknown";
  reason: string;
}

const ARM_ATTEMPT_STEPS = new Set(["automerge.armed", "automerge.arm_skipped", "automerge.arm_failed"]);
const SECURITY_REFUSAL = /^security merge (blocked|unknown): ([^\s]+)/;

/** W1-T9633 — #11936 sat 2+ hours as `awaiting-arm` while each arm row said "security merge unknown".
 *  The NEWEST arm row for this PR at THIS head decides: a later arm, or another head's refusal, is no hold. */
export function securityArmRefusalAtHead(
  lines: readonly Record<string, unknown>[], prNumber: number, headSha: string,
): SecurityArmRefusal | undefined {
  const last = lines.findLast(row => ARM_ATTEMPT_STEPS.has(String(row.step)) &&
    row.pr_number === prNumber && row.head_sha === headSha);
  const match = last?.step === "automerge.arm_failed" && typeof last.error === "string"
    ? SECURITY_REFUSAL.exec(last.error) : null;
  return match ? { state: match[1] as SecurityArmRefusal["state"], reason: match[2]! } : undefined;
}

/** W1-T17665 — #23069 (2026-12-21) sat green and reviewed for 30+ minutes while each sweep row said "arming
 *  auto-merge": every direct merge was refused because the older open #23053 held a file it changes. The newest arm
 *  attempt at this head names that hold: the holding PR and the files, or undefined when it was not an own-file hold. */
export function ownFilesHoldAtHead(
  lines: readonly Record<string, unknown>[], prNumber: number, headSha: string,
): string | undefined {
  const last = lines.findLast(row => ARM_ATTEMPT_STEPS.has(String(row.step)) &&
    row.pr_number === prNumber && row.head_sha === headSha);
  if (last?.outcome !== "direct-merge-preflight-refused" || typeof last.own_files_held_by !== "string") return undefined;
  const files = Array.isArray(last.own_files_held_files)
    ? last.own_files_held_files.filter((f): f is string => typeof f === "string") : [];
  return `${last.own_files_held_by} holds ${files.length > 0 ? files.join(", ") : "files this PR changes"}`;
}

/** W1-T9731 — a head whose CodeQL check failed (W1-T5633), or whose newest arm the security policy refused on a
 *  new high alert, has its open alerts read. #12088's CodeQL check was green, so its refused head was never read. */
export function codeqlAlertsReadDue(lines: readonly Record<string, unknown>[], prNumber: number, headSha: string,
  codeqlCheckFailed: boolean): boolean {
  return codeqlCheckFailed || securityArmRefusalAtHead(lines, prNumber, headSha)?.state === "blocked";
}

type NamedAlert = { alertNumber: number; ruleId: string; path: string; line: number; message?: string };
function namedAlerts(alerts?: readonly NamedAlert[]): string {
  const said = (a: { message?: string }) => a.message?.replace(/\s+/g, " ").trim();
  return alerts?.length
    ? ` (${alerts.map(a => `alert #${a.alertNumber} ${a.ruleId} at ${a.path}:${a.line}${said(a) ? `: "${said(a)}"` : ""}`).join(", ")})`
    : " (no high or critical CodeQL alert was read at this head this pass)";
}

/** W1-T9633 — the disposed row's sentence for a security hold: the verdict, its owner, and each alert read at this head.
 *  W1-T9731: each alert carries its message (bounded at hydration); with none read, or a pass that stood down, it says so. */
export function securityHoldReason(refusal: SecurityArmRefusal, alerts?: readonly NamedAlert[], standDown?: string): string {
  const named = namedAlerts(alerts);
  return refusal.state === "blocked"
    ? `security hold: the code-scanning merge policy refused the arm at this head on a new high or critical alert` +
      `${named} (security merge blocked: ${refusal.reason}) — owner fix-lane${standDown ? `; this pass: ${standDown}` : ""}`
    : `security hold: the code-scanning merge policy could not classify this head's CodeQL result ` +
      `(security merge unknown: ${refusal.reason}) — owner security-policy; restore complete trusted exact-head evidence and re-evaluate the policy; the hold remains until qualified`;
}

/** #14202 — the cause a PR names while its `security-merge-policy` status is blocked at this head and its blocker
 *  is another stage (a red, a base-red wait, a review): the published verdict and each alert read at this head. */
export function securityPolicyCause(refusal: SecurityArmRefusal, alerts?: readonly NamedAlert[]): string {
  return `security-merge-policy ${refusal.state} at this head: ${refusal.reason}${namedAlerts(alerts)} — ` +
    "this PR's own new alert, owner fix-lane; it stays after this blocker clears";
}

export function finalBlocker(ruleBlocker: PrBlocker, facts: BlockerFacts): PrBlocker {
  if (facts.baseRedStandDown || facts.baseCaused) return "base-red";
  if (facts.reviewerCodeStaleThisPass) return "stale-reviewer-withheld";
  if (facts.reviewerEvidenceUnreadable) return "other";
  if (facts.planProofUnrunnable) return "plan-proof-unrunnable";
  if (facts.strikesExhausted) return "strikes-exhausted";
  if (facts.dispatchHeld === "escalated") return "escalated";
  if (facts.dispatchHeld === "live-ci") return "awaiting-ci";
  // The lane that retries owns the wait, and that blocker's backstop still reports a hold that lasts too long.
  if (facts.dispatchHeld === "retry") return ruleBlocker === "conflict" ? "conflict" : "own-red";
  if (facts.ownRed) return "own-red";
  if (facts.mergeable && facts.operatorHold) return "operator-hold";
  const securityRefusal = facts.mergeable && !facts.autoMergeArmed ? facts.securityArmRefusal?.state : undefined;
  if (securityRefusal === "blocked") return "security-alert-hold";
  if (facts.mergeable && facts.riskRefusalStands) return "escalated";
  if (securityRefusal === "unknown") return "security-unknown-hold";
  if (facts.mergeable) return facts.autoMergeArmed ? "armed-idle" : "awaiting-arm";
  return ruleBlocker;
}

export interface PriorBlocker {
  blocker: PrBlocker;
  since?: string;
  sinceSource?: "first-seen";
  /** The head the latest observation was made at, when its row recorded one. */
  headSha?: string;
}

/** #14910 — the stages a new head restarts: its review and its merge both wait on that head's own checks,
 *  so a head the clock has not seen begins a new stage. The fleet's own main refresh at 18:50 kept
 *  `awaiting-arm` aging from 18:17, and the stall escalated the minute the refreshed head turned green.
 *  A refresh loop stays bounded by its own refresh caps; `armed-idle` and every repair stage keep their clock. */
export const HEAD_SCOPED_BLOCKERS: ReadonlySet<PrBlocker> = new Set<PrBlocker>(["awaiting-review", "awaiting-arm"]);

export function priorBlockersFromLedger(lines: readonly Record<string, unknown>[]): Map<number, PriorBlocker> {
  const byPr = new Map<number, PriorBlocker & { atMs: number }>();
  // W1-T15382: a PR's terminal row ends its blocker clock, so a PR reopened at the same head starts a new episode
  // rather than inheriting the closed one's blocker_since (which would make both episodes one dwell sample).
  const endedAt = new Map<number, number>();
  for (const row of lines) {
    if (typeof row.pr_number !== "number") continue;
    const atMs = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    if (row.step === "pr.terminal") {
      if (Number.isFinite(atMs) && !(atMs <= (endedAt.get(row.pr_number) ?? -Infinity))) endedAt.set(row.pr_number, atMs);
      continue;
    }
    if (row.step !== "sweep.disposed" || !PR_BLOCKERS.includes(row.blocker as PrBlocker)) continue;
    const since = typeof row.blocker_since === "string" && Number.isFinite(Date.parse(row.blocker_since))
      ? row.blocker_since : undefined;
    byPr.set(row.pr_number, {
      blocker: row.blocker as PrBlocker, since, atMs,
      ...(row.blocker_since_source === "first-seen" ? { sinceSource: "first-seen" } : {}),
      ...(typeof row.head_sha === "string" ? { headSha: row.head_sha } : {}),
    });
  }
  const prior = new Map<number, PriorBlocker>();
  for (const [pr, { atMs, ...row }] of byPr) {
    if (!(atMs <= (endedAt.get(pr) ?? -Infinity))) prior.set(pr, row);
  }
  return prior;
}

/** W1-T10266 — a plan-only PR red on a plan violation with no plan-repair lane able to act had owner NONE, so nothing
 *  cleared it (#13008, 3.14 PR-hours). With a lane it is `plan-repair`; without one, the person who must repair the
 *  plan is named (`operator`) rather than no one. Every other blocker keeps its table owner. */
export function blockerOwner(blocker: PrBlocker, planRepairCapable: boolean): string {
  return blocker === "plan-proof-unrunnable" && !planRepairCapable ? "operator" : PR_BLOCKER_OWNERS[blocker];
}

export function blockerFields(blocker: PrBlocker, prior: PriorBlocker | undefined, now: number,
  planRepairCapable = false, cause?: string, headSha?: string) {
  const newHead = HEAD_SCOPED_BLOCKERS.has(blocker) && headSha !== undefined && prior?.headSha !== undefined &&
    prior.headSha !== headSha;
  const continues = prior?.blocker === blocker && prior.since !== undefined && !newHead;
  const since = continues ? prior.since! : fixedClock(now).iso();
  const source = continues ? prior.sinceSource : prior?.since === undefined ? "first-seen" : undefined;
  return {
    blocker,
    blocker_owner: blockerOwner(blocker, planRepairCapable),
    blocker_since: since,
    blocker_age_ms: Math.max(0, now - Date.parse(since)),
    ...(source ? { blocker_since_source: source } : {}),
    ...(cause ? { blocker_cause: cause } : {}),
  };
}

/** W1-T15382 — a blocker's deadline is the nearest-rank quantile of its own class's cleared dwell. One fixed clock
 *  (W1-T5690) climbed awaiting-ci, which clears in minutes, too late and a conflict, which clears in hours, too early. */
export const BLOCKER_DEADLINE_QUANTILE = 0.95;
/** The fewest cleared episodes whose nearest-rank quantile is not simply their maximum: derived, never chosen. */
export const BLOCKER_DEADLINE_MIN_EPISODES = Math.ceil(1 / (1 - BLOCKER_DEADLINE_QUANTILE));

/** Each blocker class's cleared dwell episodes (ms), read off the `sweep.disposed` rows already in hand. */
export type BlockerDwell = ReadonlyMap<PrBlocker, readonly number[]>;

/** W1-T15382 — the episode reader lives in ledger.ts so rotation can summarize episodes without importing this module's
 *  judges into the baked supervisor's closure; here it is narrowed to {@link PR_BLOCKERS}. */
export { BLOCKER_CLEARED_STEP, BLOCKER_OPEN_STEP, blockerEpisodeKey };
export type BlockerEpisode = LedgerBlockerEpisode<PrBlocker>;
const isPrBlocker = (value: unknown): value is PrBlocker => PR_BLOCKERS.includes(value as PrBlocker);
export function blockerEpisodes(lines: readonly Record<string, unknown>[]): BlockerEpisodes<PrBlocker> {
  return ledgerBlockerEpisodes(lines, isPrBlocker);
}
export const blockerClearedRow = (episode: BlockerEpisode & { endMs: number }): { step: string } & Record<string, unknown> =>
  ledgerBlockerClearedRow(episode);

/** W1-T15382 — each blocker class's cleared dwell durations (ms): {@link blockerEpisodes}' cleared episodes. */
export function blockerDwellFromLedger(lines: readonly Record<string, unknown>[],
  episodes: ReturnType<typeof blockerEpisodes> = blockerEpisodes(lines)): Map<PrBlocker, number[]> {
  const dwell = new Map<PrBlocker, number[]>();
  for (const episode of episodes.cleared.values()) {
    if (episode.endInferred) continue; // a receipt time is not when the PR merged
    const list = dwell.get(episode.blocker) ?? [];
    list.push(episode.endMs! - episode.startMs);
    dwell.set(episode.blocker, list);
  }
  return dwell;
}

/** W1-T15382 — the class's own p95 once it has {@link BLOCKER_DEADLINE_MIN_EPISODES} cleared episodes, else the p95
 *  pooled across every class; undefined (unmeasured) when no episode has cleared at all. */
export function blockerDeadlineMs(dwell: BlockerDwell, blocker: PrBlocker): number | undefined {
  const own = dwell.get(blocker) ?? [];
  const sample = own.length >= BLOCKER_DEADLINE_MIN_EPISODES ? own : [...dwell.values()].flat();
  return quantile(sample, BLOCKER_DEADLINE_QUANTILE) ?? undefined;
}

/** A per-pass memo of {@link blockerDeadlineMs}: one sort per class, however many PRs ask. */
export function blockerDeadlines(dwell: BlockerDwell): (blocker: PrBlocker) => number | undefined {
  const memo = new Map<PrBlocker, number | undefined>();
  return (blocker) => {
    if (!memo.has(blocker)) memo.set(blocker, blockerDeadlineMs(dwell, blocker));
    return memo.get(blocker);
  };
}

/** W1-T15382 — the one SLO clock the sweep judged a PR by in a pass: its class, that class's start and the deadline it
 *  read. The sweep writes it on the PR's `sweep.disposed` row ({@link sloClockFields}); the WIP governor reads it back
 *  ({@link recordedSloClock}) instead of re-deriving a class, age or deadline from polls, so the two cannot disagree. */
export interface RecordedSloClock { blocker: PrBlocker; sinceMs: number; deadlineMs: number | undefined }
/** The row fields of {@link RecordedSloClock}. An unmeasured deadline is written as `null`, never left out, so a row that
 *  recorded "unmeasured" is told apart from an older row that recorded no clock at all. */
export function sloClockFields(blocker: PrBlocker, sinceIso: string, deadlineMs: number | undefined): Record<string, unknown> {
  return { slo_blocker: blocker, slo_blocker_since: sinceIso, slo_deadline_ms: deadlineMs ?? null };
}
/** The clock a row recorded, or undefined for a row written before the sweep recorded one (or a malformed one). */
export function recordedSloClock(row: Record<string, unknown>): RecordedSloClock | undefined {
  const sinceMs = typeof row.slo_blocker_since === "string" ? Date.parse(row.slo_blocker_since) : NaN;
  const deadline = row.slo_deadline_ms;
  if (!isPrBlocker(row.slo_blocker) || !Number.isFinite(sinceMs)) return undefined;
  if (deadline !== null && !(typeof deadline === "number" && Number.isFinite(deadline))) return undefined;
  return { blocker: row.slo_blocker, sinceMs, deadlineMs: deadline === null ? undefined : deadline };
}

const minutes = (ms: number): number => Math.round(ms / 60_000);
export const SLO_RUNGS = ["refresh", "rebuild", "digest"] as const;
export type SloRung = typeof SLO_RUNGS[number];
/** BACKSTOP: the ladder's lifetime rebuild cap (strike-ladder.ts `rebuildsSoFar < 2`), restated for
 *  the SLO. It fires only after two rebuilds have already failed; the per-UTC-day cap is the gate. */
export const MAX_SLO_REBUILDS = 2;
const MS_PER_UTC_DAY = 86_400_000;

/** The blockers a blocked-ambiguous source can carry. Each has its class's measured dwell as its deadline. */
export const SLO_CLIMBING_BLOCKERS: readonly PrBlocker[] = [
  "awaiting-ci", "strikes-exhausted", "escalated", "conflict", "plan-proof-unrunnable", "other",
];

/** W1-T12840 — the blockers that deliberately have no `stageBackstops` bound in sweep.ts, each with what reports it instead.
 *  A blocker outside both lists can hold a pull request for ever with nobody told. */
export const BLOCKERS_REPORTED_ELSEWHERE: Partial<Record<PrBlocker, string>> = {
  "awaiting-ci": "the SLO ladder climbs it at its class's own measured deadline",
  "strikes-exhausted": "the strike ladder and the SLO ladder climb it",
  "plan-proof-unrunnable": "the SLO ladder climbs it, and with no repair lane its disposition asks the operator",
  "armed-idle": "a later full pass completes the merge itself, or the head falls back to awaiting-arm",
  "escalated": "it has no owner, so the stuck report names it on its first pass",
  "other": "it has no owner, so the stuck report names it on its first pass",
};

/** `no-op-hold` is `strikes-exhausted` with the repeated-refusal reason: another fix round adds no
 *  information, so the climb starts at `rebuild`. `ladder-hold` is a `decideStrikeLadderRung` hold. */
export type SloReasonClass = "no-op-hold" | "ladder-hold" | "other";

export interface SloRungTaken {
  rung: SloRung;
  atMs: number;
  /** True when the rung was already taken at the head (refresh: main tip) this decision is about. */
  atThisHead: boolean;
}

export interface SloRungInput {
  blocker: PrBlocker;
  owner: string;
  reasonClass: SloReasonClass;
  blockerAgeMs: number;
  /** W1-T15382 — {@link blockerDeadlineMs} for this blocker. Undefined is unmeasured: no rung is taken by age. */
  deadlineMs?: number;
  /** Every rung row for the task/PR, across heads; the rebuild caps read all of it. */
  rungHistory: readonly SloRungTaken[];
  nowMs: number;
  /** Rungs the caller cannot take right now (e.g. refresh with main unreadable). Never digest. */
  unavailable?: readonly SloRung[];
}

export interface SloRungDecision {
  rung: SloRung | "none";
  reason: string;
  deadlineMs: number | undefined;
}

export function isPastBlockerDeadline(ageMs: number, deadlineMs: number | undefined): boolean {
  return deadlineMs !== undefined && Number.isFinite(ageMs) && ageMs > deadlineMs;
}

export const utcDayOf = (ms: number): number => Math.floor(ms / MS_PER_UTC_DAY);

export async function judgeSloRebuild(input: SloRungInput & { repairAlreadySelected?: true }, progressInput: FixProgressInput,
  judge: FixProgressJudge, log?: (step: string, fields: Record<string, unknown>) => void, held?: string,
): Promise<SloRungDecision & { progress?: FixProgressResult }> {
  const prior = decideSloRung(input);
  if ((!input.repairAlreadySelected && !isPastBlockerDeadline(input.blockerAgeMs, input.deadlineMs)) ||
      input.unavailable?.includes("rebuild") ||
      (!SLO_CLIMBING_BLOCKERS.includes(input.blocker) && input.owner !== "NONE") || prior.rung === "refresh") return prior;
  const rebuilds = input.rungHistory.filter(row => row.rung === "rebuild");
  const facts = { ...progressInput, strikesSpent: rebuilds.length, formerCeiling: MAX_SLO_REBUILDS,
    remedyHistory: input.rungHistory.map(row => ({ ...row })),
    parkedReason: `rebuild: ${rebuilds.length} previous rebuilds; ${JSON.stringify(input.rungHistory)}` +
      (held === undefined ? "" : `; held on an unanswered escalation: ${held}`) };
  const progress = await judgeFixProgress(facts, judge);
  log?.("fix.progress_judged", { site: "rebuild", pr_number: facts.prNumber, head_sha: facts.headSha,
    former_ceiling: facts.formerCeiling, parked_reason: facts.parkedReason,
    round_count: facts.rounds.length, signals: facts.signals, ...progress });
  return { rung: progress.verdict === "unavailable" ? "none" : progress.verdict === "escalate" ? "digest" : "rebuild",
    deadlineMs: input.deadlineMs, progress,
    reason: progress.verdict === "escalate" ? `fix progress loop: ${progress.loop} — ${progress.reason}`
      : `${progress.reason}${progress.verdict === "change-approach" ? `; approach: ${progress.approach}` : ""}` };
}

/** Pure: does this blocker, at this age, take a rung? Under the SLO nothing; over it, the next of
 *  refresh -> rebuild -> digest not already taken at this head. Rebuild is skipped past the lifetime
 *  cap and when one already ran for the task this UTC day. */
export function decideSloRung(input: SloRungInput): SloRungDecision {
  const deadlineMs = input.deadlineMs;
  const none = (reason: string): SloRungDecision => ({ rung: "none", reason, deadlineMs });
  if (deadlineMs === undefined) {
    return none(`blocker ${input.blocker}'s deadline is unmeasured: no cleared dwell episode in the ledger, so no rung by age`);
  }
  if (!SLO_CLIMBING_BLOCKERS.includes(input.blocker) && input.owner !== "NONE") {
    return none(`blocker ${input.blocker} is owned by ${input.owner}; the owner's lane acts`);
  }
  if (!isPastBlockerDeadline(input.blockerAgeMs, deadlineMs)) {
    return none(`blocker ${input.blocker} is inside its ${minutes(deadlineMs)} minute SLO (measured dwell p95)`);
  }
  const noOp = input.reasonClass === "no-op-hold";
  const age = Math.floor(input.blockerAgeMs / 60_000);
  const reason = `${input.blocker} for ${age} minutes (SLO ${minutes(deadlineMs)})` +
    (noOp ? "; a no-op hold enters at rebuild" : "");
  return { ...chooseRepairRung(input, noOp ? "rebuild" : "refresh", reason), deadlineMs };
}

type RepairRungHistory = Pick<SloRungInput, "rungHistory" | "unavailable" | "nowMs">;

/** The operator response window has expired. Start at rebuild under the same repair limits. */
export function decideUnansweredEscalationRung(input: RepairRungHistory): Pick<SloRungDecision, "rung" | "reason"> {
  return chooseRepairRung(input, "rebuild", "the operator response window expired without an answer");
}

function chooseRepairRung(input: RepairRungHistory, first: SloRung, reason: string): Pick<SloRungDecision, "rung" | "reason"> {
  const taken = new Set(input.rungHistory.filter(h => h.atThisHead).map(h => h.rung));
  const unavailable = new Set(input.unavailable ?? []);
  const rebuilds = input.rungHistory.filter(h => h.rung === "rebuild");
  const rebuildRefusal = rebuilds.length >= MAX_SLO_REBUILDS
    ? `lifetime cap of ${MAX_SLO_REBUILDS} rebuilds reached`
    : rebuilds.some(h => utcDayOf(h.atMs) === utcDayOf(input.nowMs))
      ? "a rebuild already ran for this task today (UTC); one per task per day" : undefined;
  const start = SLO_RUNGS.indexOf(first);
  const skipped: string[] = [];
  for (const rung of SLO_RUNGS.slice(start)) {
    if (taken.has(rung)) { skipped.push(`${rung} already taken at this head`); continue; }
    if (unavailable.has(rung)) { skipped.push(`${rung} unavailable`); continue; }
    if (rung === "rebuild" && rebuildRefusal) { skipped.push(`rebuild refused: ${rebuildRefusal}`); continue; }
    return { rung, reason: reason + (skipped.length ? `; ${skipped.join("; ")}` : "") };
  }
  return { rung: "none", reason: `every rung already taken or refused: ${skipped.join("; ")}` };
}
