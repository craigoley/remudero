import { legacyOperatorReleasePin, operatorReleaseContractChanged, operatorReleasePin, qualifyReleaseEvidence, releaseContractPins, releasePinMatches, type ReleaseEvidence } from "./operator-release.js";
import { stampVerificationAsk } from "./inbox-retirement.js";
/**
 * lib/machine-filing-judge.ts — the LLM judge in the middle of machine-filed work (operator ruling
 * 2026-09-29, DECISIONS.md).
 *
 * Every machine filer writes the shared header in machine-filing.ts, so a new record arrives
 * UNJUDGED at `verify: human`. This pass asks the risk judge about each one and pins the answer ON
 * THE RECORD as W1-T2977's `risk_ruling`, which `machineAuthorVerifyViolation` already reads:
 *   proceed    -> `verify: auto` with the pinned ruling: dispatchable, no person asked.
 *   escalate   -> stays `verify: human` with the pinned ruling, and the reasons reach the inbox.
 *   no verdict -> nothing is written; the record stays parked and is asked again next pass.
 *
 * WHY ON THE RECORD AND NOT A LEDGER ROW. The verify-human release writes `ratify.approved`, and
 * the daemon reads releases from the LIVE ledger, which compaction prunes. Measured 2026-09-29: 151
 * task ids carry a release row across the rotations, 76 in the live ledger, so 75 releases had
 * silently lapsed. A pinned ruling rides git; it cannot age out, and an edit to the record changes
 * its pin, which re-opens the question.
 *
 * A PARKED ESCALATION IS ASKED AGAIN (W1-T8830). On 2026-10-12, 18 escalations sat in the inbox,
 * some since 2026-10-03, because only an edit re-opened them. The pin stays on the record. Beside it,
 * the judge's state keeps the inputs each parked escalation was judged on and a re-ask schedule
 * ({@link reaskIntervalMs}). The judge asks again when an input moves or the schedule falls due.
 * An unchanged answer writes nothing; a changed one lands through the one judge PR and is re-pinned.
 *
 * EARNED AUTONOMY, NO FIXED BAR. Each filer family's record (its approvals, merges and declines,
 * and its gardener's Beta credit where it keeps one) is shown to the judge and sets how confident
 * a `low` verdict must be: {@link earnedConfidenceBar}. A family that keeps helping is trusted
 * more, one that keeps failing less, and either recovers as its outcomes move.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { fixedClock, type Clock } from "./clock.js";
import { RISK_STOP_DROP_STEP } from "./ledger-carry.js";
import { rotationStampIso, type readLedgerUnionRecordsSync } from "./ledger-union.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { fetchOriginRetryingRefLock } from "./git-fetch-retry.js";
import { ghExec } from "./github-transport.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { loadMounts, mountsPath } from "./mounts.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import { WorkerNotStartedError } from "./worker.js";
import { composeSecondaryPlan, readVerifyHumanCadencePlan, type TaskLookupOptions, type VerifyHumanCadencePlan } from "./task-lookup.js";
import { readOpsCatalogSnapshotAsync, type OpsCatalogSnapshot } from "./ops-catalog-source.js";
import { planDestinationRepository } from "./plan-destination.js";
import { isGardenLandRefused, isGardenLandWaiting, type GardenWorkspacePort, type PrState } from "./gardener.js";
import { stagedTaskFiles } from "./feedback-landing.js";
import type { Proposal } from "./inbox.js";
import { machineFilingAdmissionViolations, parseTasksFromYaml, type MachineFilingAdmissionContext, type Plan, type Task } from "./plan.js";
import {
  buildFilingRiskJudgeInput,
  DEFAULT_RISK_POLICY,
  planRiskJudgeAction,
  recordFilingRiskRuling,
  resolveRiskJudgeMount,
  type FilingRiskRuling,
  type RiskJudgeInput,
  type RiskJudgeVerdict,
  type RiskPolicy,
} from "./risk-judge.js";
import { backstopConcern, deterministicEscalation, UNPRICED_PRIORITY, withoutRulingBlock } from "./machine-filing.js";
import {
  FLAKE_INCIDENT_MAIN_INHERITED_STEP, flakeIncidentMainInherited, type FlakeIncidentRecordEvidence, type FlakeJudgeEvidencePort, type MainRedAtBase,
} from "./flake-incident-gardener.js";
import {
  isMechanicalDecision, mechanicalEscalation, mechanicalReleaseProvenance, mechanicalRetirementReason, mechanicalRuleName, mechanicalRuling, mechanicalRulingRow,
  corpusCoversWindow, queuedStoppedCauseRuling, RULE_3_LOW_PRIVILEGE, taskActivity, type MechanicalDecision, type MechanicalReleaseProvenance, type SymptomReading,
} from "./mechanical-rulings.js";
import { readTaskActivityRows } from "./scout-ledger-rows.js";
import { lintTask, promoteIntroducedPlanOnlyDiagnostics, rulingVerifyViolation, taskRulingPin, type LintViolation } from "./task-linter.js";

/** The operator's escalation rule, handed to the judge verbatim in its gates state. */
export const MACHINE_JUDGE_ESCALATE_ONLY_IF =
  "Classify HIGH only when this task is really risky or broken: what it will DO touches secrets, " +
  "credentials, auth or permissions; deletes data, branches or history (even when the deletion is " +
  "the fix); changes merge, deploy, infrastructure or review policy; or takes an irreversible " +
  "action; or it asks for a decision only the operator can make (his priorities, budget, preference " +
  "or policy); or its finding cannot be verified from what is shown. Everything else is LOW and flows " +
  "— its PR still passes CI and review.";

export const MACHINE_JUDGE_STATE_FILE = "machine-filing-judge.json";

/** The family a machine record belongs to: its `origin:` up to the first colon. */
export function machineFamily(task: Pick<Task, "origin">): string {
  const origin = task.origin?.trim() ?? "";
  return origin ? origin.split(":")[0]! : "unknown";
}

/** The family whose record sets a record's bar: a machine filer's, or one shared by operator records. */
export function judgementFamily(task: Pick<Task, "origin" | "author_class">): string {
  return task.author_class === "machine" ? machineFamily(task) : "operator";
}

/** A record the linter treats as a ruling (it declares DECISIONS.md): it stays with the operator. */
export function isRulingShaped(task: Task): boolean {
  return rulingVerifyViolation({ ...task, verify: "auto" }) !== undefined;
}

/** Exact operator receipts awaiting their pinned ruling. Legacy receipts are evidence of a human
 *  decision, but require explicit reapproval before they can authorize the current contract. */
export const OPERATOR_RELEASES_FILE = "operator-releases.json";

function readOperatorReleaseFileRecords(stateDir: string): Map<string, unknown> {
  const raw = readFileIfExists(join(stateDir, OPERATOR_RELEASES_FILE));
  if (raw === undefined) return new Map();
  const parsed = JSON.parse(raw) as { releases?: unknown };
  if (parsed === null || typeof parsed !== "object" || parsed.releases === null ||
      typeof parsed.releases !== "object" || Array.isArray(parsed.releases)) throw new Error("operator release state is malformed");
  return new Map(Object.entries(parsed.releases));
}

export function readOperatorReleaseRecords(stateDir: string): Map<string, unknown> {
  const records = readOperatorReleaseFileRecords(stateDir);
  const raw = readFileIfExists(join(stateDir, MACHINE_JUDGE_STATE_FILE));
  if (raw !== undefined) {
    const state = JSON.parse(raw) as { operatorReapprovalRequired?: unknown };
    if (state === null || typeof state !== "object" || Array.isArray(state)) throw new Error("operator reapproval state is malformed");
    const holds = state.operatorReapprovalRequired;
    if (holds !== undefined && (!Array.isArray(holds) || !holds.every(id => typeof id === "string"))) {
      throw new Error("operator reapproval state is malformed");
    }
    for (const id of holds as string[] | undefined ?? []) if (!records.has(id)) records.set(id, { requires_reapproval: true });
  }
  return records;
}

export function readOperatorReleases(stateDir: string, tasks: readonly Task[] = []): Set<string> {
  return new Set(qualifyReleaseEvidence([], readOperatorReleaseRecords(stateDir), releaseContractPins(tasks)).authors.keys());
}

export function recordOperatorRelease(stateDir: string, task: Task, atIso: string): void {
  if (!Number.isFinite(Date.parse(atIso))) throw new Error("operator release timestamp is invalid");
  const path = join(stateDir, OPERATOR_RELEASES_FILE);
  const records = readOperatorReleaseFileRecords(stateDir);
  const previous = records.get(task.id);
  if (previous !== undefined && typeof previous !== "string" &&
      (previous === null || typeof previous !== "object" || Array.isArray(previous))) throw new Error("operator release record is malformed");
  const pin = operatorReleasePin(task);
  const before = typeof previous === "object" ? previous as Record<string, unknown> : undefined;
  if (before?.pin === pin) return;
  const legacy = typeof previous === "string" ? previous : before?.legacy;
  records.set(task.id, { ...before,
    at: atIso, pin, ...(legacy === undefined ? {} : { legacy }) });
  writeAtomic(path, JSON.stringify({ releases: Object.fromEntries(records) }) + "\n");
}

/** W1-T14721: re-records, under the current formula, each durable release whose pin matches only the legacy one
 *  (priority and expedite inside it), keeping its original `at` and its old pin as `legacy`. Such a pin matches only
 *  while the task's priority is unchanged, so the first re-rank after W1-T14661 voided it. A record already current, one
 *  matching neither formula, a string entry and a reapproval hold (not in this file) are left as they are, so the
 *  operator authors qualifyReleaseEvidence returns are the same after it. One atomic write, none when nothing moved. */
export function reRecordLegacyOperatorReleasePins(stateDir: string, tasks: ReadonlyMap<string, Task>): string[] {
  const records = readOperatorReleaseFileRecords(stateDir);
  const moved: string[] = [];
  for (const [id, record] of records) {
    const task = tasks.get(id);
    if (task === undefined || record === null || typeof record !== "object" || Array.isArray(record)) continue;
    const pin = (record as Record<string, unknown>).pin;
    const current = operatorReleasePin(task);
    if (pin === current || pin !== legacyOperatorReleasePin(task)) continue;
    records.set(id, { ...record, pin: current, legacy: pin });
    moved.push(id);
  }
  if (moved.length > 0) writeAtomic(join(stateDir, OPERATOR_RELEASES_FILE), JSON.stringify({ releases: Object.fromEntries(records) }) + "\n");
  return moved;
}

/** W1-T17918: approvals the fleet's own scope amendment voided, by task id. */
export const SCOPE_VOIDED_APPROVALS_FILE = "scope-voided-approvals.json";
export interface ScopeVoidedApproval {
  /** The pin of the contract the operator approved. */
  voided_pin: string;
  /** The pin of the record the amendment left: any later edit no longer matches it, and the hold returns. */
  amended_pin: string;
  amendment_url: string;
}

export function readScopeVoidedApprovals(stateDir: string): Map<string, ScopeVoidedApproval> {
  const raw = readFileIfExists(join(stateDir, SCOPE_VOIDED_APPROVALS_FILE));
  if (raw === undefined) return new Map();
  const parsed = JSON.parse(raw) as { approvals?: unknown };
  const approvals = parsed?.approvals;
  if (approvals === null || typeof approvals !== "object" || Array.isArray(approvals) || !Object.values(approvals).every((a) =>
    a !== null && typeof a === "object" && typeof a.voided_pin === "string" && typeof a.amended_pin === "string")) {
    throw new Error("scope-voided approval state is malformed");
  }
  return new Map(Object.entries(approvals as Record<string, ScopeVoidedApproval>));
}

/**
 * W1-T17918: records that a scope amendment, and nothing else, voided an operator approval. OBSERVED 2026-12-22: the
 * amendment says the record "returns to the judge", but the changed contract no longer matched its approval, so the judge
 * left W1-T10143 and W1-T9941 for an operator re-approval from 11-17 on. `before` must still carry the operator's own
 * ruling at its approved contract, or be the exact record an earlier amendment left. Returns whether one was recorded.
 */
export function recordScopeVoidedApproval(stateDir: string, before: Task, after: Task, amendmentUrl: string): boolean {
  if (after.id !== before.id || after.author_class !== "machine" || after.verify !== "human" || isRulingShaped(after)) return false;
  const approvals = readScopeVoidedApprovals(stateDir);
  const earlier = approvals.get(before.id);
  const ruling = before.risk_ruling;
  const approved = ruling?.verdict === "operator" && ruling.action === "proceed" && releasePinMatches(before, ruling.operator_release_pin);
  const voided = approved ? operatorReleasePin(before) : releasePinMatches(before, earlier?.amended_pin) ? earlier!.voided_pin : undefined;
  if (voided === undefined) return false;
  approvals.set(after.id, { voided_pin: voided, amended_pin: operatorReleasePin(after), amendment_url: amendmentUrl });
  writeAtomic(join(stateDir, SCOPE_VOIDED_APPROVALS_FILE), JSON.stringify({ approvals: Object.fromEntries(approvals) }) + "\n");
  return true;
}

export interface FamilyTrackRecord {
  family: string;
  merged: number;
  approved?: number;
  declined: number;
  alpha: number;
  beta: number;
  mean: number;
}

/**
 * Approvals and merged builds are separate credits, each counted once per task. Declines and
 * silence-policy withdrawals debit once; duplicate withdrawals say nothing about the family's quality.
 */
export function familyTrackRecord(
  plan: Plan,
  family: string,
  isMerged: (id: string) => boolean,
  garden?: { alpha: number; beta: number },
  outcomes: { released?: ReadonlySet<string>; declined?: ReadonlySet<string>; withdrawn?: ReadonlySet<string> } = {},
): FamilyTrackRecord {
  let merged = 0;
  let approved = 0;
  let declined = 0;
  for (const t of plan.tasks) {
    // Only records a judge or filer is answerable for: every machine record, and operator records a ruling released.
    if (judgementFamily(t) !== family || (t.author_class !== "machine" && t.risk_ruling === undefined && outcomes.released?.has(t.id) !== true)) continue;
    if (outcomes.released?.has(t.id) || (t.risk_ruling?.verdict === "operator" && t.risk_ruling.action === "proceed")) approved += 1;
    if (isMerged(t.id)) merged += 1;
    else if (t.retirement === "closed" || t.retirement === "retired" || outcomes.declined?.has(t.id) ||
      (t.retirement === "withdrawn" && outcomes.withdrawn?.has(t.id))) declined += 1;
  }
  const alpha = 1 + approved + merged + Math.max(0, (garden?.alpha ?? 3) - 3);
  const beta = 1 + declined + Math.max(0, (garden?.beta ?? 1) - 1);
  return { family, merged, approved, declined, alpha, beta, mean: alpha / (alpha + beta) };
}

/** How confident a `low` verdict must be: the policy's bar at an even record, lower as the family
 *  earns trust and approaching certainty as it loses it. Continuous, never a cliff. */
export function earnedConfidenceBar(base: number, mean: number): number {
  return 1 - (1 - base) * 2 * mean;
}

/**
 * A record this pass should rule on: an unjudged or stale machine record; an operator `verify: human`
 * record that is not ruling-shaped (operator ruling 2026-09-29); or one the operator released with
 * `rmd approve`, whose release becomes a pinned ruling.
 */
export function needsMachineJudgement(task: Task, operatorReleases: ReadonlySet<string> = new Set()): boolean {
  if (task.status !== "queued" || task.retirement !== undefined || shardRelPath(task) === undefined) return false;
  if (operatorReleases.has(task.id)) return task.verify === "human";
  const unjudged = task.risk_ruling === undefined || task.risk_ruling.pin !== taskRulingPin(task);
  if (task.author_class === "machine") return unjudged;
  return task.verify === "human" && !isRulingShaped(task) && unjudged;
}

/** W1-T12838: a machine record already released into the queue (`verify: auto`), not released by the operator, which
 *  rule 2 re-measures: a remedy for a symptom that has stopped is retired before it is built. */
export function releasedQueuedMachineTask(task: Task, operatorReleases: ReadonlySet<string> = new Set()): boolean {
  return task.status === "queued" && task.retirement === undefined && task.author_class === "machine" && task.verify === "auto" &&
    shardRelPath(task) !== undefined && !operatorReleases.has(task.id);
}

/** A record this judge parked under an escalate pin that still matches it: the records a re-ask reads (W1-T8830). */
export function parkedEscalation(task: Task, operatorReleases: ReadonlySet<string> = new Set()): boolean {
  if (task.status !== "queued" || task.retirement !== undefined || shardRelPath(task) === undefined) return false;
  if (operatorReleases.has(task.id) || task.verify !== "human" || task.risk_ruling?.action !== "escalate") return false;
  if (task.risk_ruling.pin !== taskRulingPin(task)) return false;
  return task.author_class === "machine" || !isRulingShaped(task);
}

/** The bar can remap a pinned verdict locally. Cost, merged dependencies and the backstop's
 *  answer can reopen the question while the record stays unchanged. */
export interface MachineJudgeEvidence {
  bar: number;
  cost: number | null;
  merged_deps: string[];
  backstop?: string | null;
}

export function machineJudgeEvidence(task: Task, bar: number, cost: number | undefined, isMerged: (id: string) => boolean): MachineJudgeEvidence {
  return { bar, cost: cost ?? null, merged_deps: task.depends_on.filter(isMerged).sort(), backstop: deterministicEscalation(task) ?? null };
}

/** Which inputs differ between the snapshot a record was judged on and the current one. */
export function movedEvidence(then: MachineJudgeEvidence, now: MachineJudgeEvidence): string[] {
  return [
    then.cost !== now.cost ? "cost" : undefined,
    then.merged_deps.join(",") !== now.merged_deps.join(",") ? "depends_on" : undefined,
    (then.backstop ?? null) !== (now.backstop ?? null) ? "backstop" : undefined,
  ].filter((m): m is string => m !== undefined);
}

/** The time scale for a re-ask interval: one day for a family with an even flip record and a record
 *  on its first ask. It is a unit, not a limit; the interval scales from it with no cap and no floor. */
export const MACHINE_JUDGE_REASK_SCALE_MS = 24 * 60 * 60 * 1000;

/** A family's re-ask history: how many re-asks ran and how many changed the verdict. */
export interface ReaskRecord {
  asked: number;
  flipped: number;
}

/**
 * How long a parked escalation waits before the judge asks again when nothing has moved. The family's
 * flip rate is read as Beta(1 + flipped, 1 + held). Its odds against a flip set the starting interval,
 * so a family whose re-asks often flip is asked sooner. Each unchanged cadence model answer doubles
 * the interval. A flip anywhere in the family raises the rate, which shortens the wait for every
 * parked record in that family.
 */
export function reaskIntervalMs(family: ReaskRecord | undefined, repeats: number): number {
  // The odds against a flip, (1 + held) / (1 + flipped), taken over whole counts so an interval is exact.
  const flipped = family?.flipped ?? 0;
  return MACHINE_JUDGE_REASK_SCALE_MS * ((1 + (family?.asked ?? 0) - flipped) / (1 + flipped)) * 2 ** repeats;
}

/** W1-T9043, operator ruling 2026-10-13: a machine escalation no person rules on for this many days is withdrawn
 *  by the judge, so its gardener re-files the cause from fresh evidence if it still costs. Silence never releases. */
export const MACHINE_JUDGE_UNANSWERED_WITHDRAW_DAYS = 30;

/** W1-T9043: the age bands a parked escalation is ledgered under, the verify-human cadence's own 14/30/60 days. */
export const MACHINE_ESCALATION_AGE_BANDS = [14, 30, 60] as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days since the record's pinned ruling was judged. Under an escalate pin that is its first escalation:
 *  an unchanged re-ask writes nothing, and an edit re-pins. `null` when `judged_at` does not parse, never 0. */
export function escalationAgeDays(task: Pick<Task, "risk_ruling">, nowMs: number): number | null {
  const at = Date.parse(task.risk_ruling?.judged_at ?? "");
  return Number.isFinite(at) ? Math.max(0, Math.floor((nowMs - at) / DAY_MS)) : null;
}

/** The highest {@link MACHINE_ESCALATION_AGE_BANDS} band an age has reached, or `null` below the first. */
export function escalationAgeBand(ageDays: number | null): number | null {
  let band: number | null = null;
  for (const b of MACHINE_ESCALATION_AGE_BANDS) if (ageDays !== null && ageDays >= b) band = b;
  return band;
}

/** Ledger steps that are a ruling on one task the record itself does not carry: a release
 *  (`ratify.approved`) and `rmd release`'s breaker reset. An edit re-pins the record, and `rmd approve`
 *  also lands in {@link OPERATOR_RELEASES_FILE}; both already end {@link parkedEscalation}. */
export const OPERATOR_RULING_STEPS: ReadonlySet<string> = new Set(["ratify.approved", "dispatch.breaker_released"]);

/** The newest {@link OPERATOR_RULING_STEPS} row's `ts` for each task id. */
export function operatorRulingTimes(rows: Iterable<Record<string, unknown>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.step !== "string" || !OPERATOR_RULING_STEPS.has(row.step)) continue;
    if (typeof row.task_id !== "string" || typeof row.ts !== "string" || !Number.isFinite(Date.parse(row.ts))) continue;
    const prior = out.get(row.task_id);
    if (prior === undefined || Date.parse(row.ts) > Date.parse(prior)) out.set(row.task_id, row.ts);
  }
  return out;
}

/** `<planDir>/tasks.d/<file>` for a record that lives in a shard, taken from the record's own
 *  `sourcePath` tail rather than re-spelled here (a house-layout literal in a new file trips the
 *  W1-T3701 ratchet); the monolith is never rewritten here. */
export function shardRelPath(task: Pick<Task, "sourcePath">): string | undefined {
  const p = task.sourcePath?.replaceAll("\\", "/");
  const m = p === undefined ? null : /(?:^|\/)([^/]+\/tasks\.d\/[^/]+\.ya?ml)$/.exec(p);
  return m?.[1];
}

/** How much of a record's `note:` and `rationale:` the judge is shown, in characters (W1-T9042).
 *  PRIMARY CONTROL: it fires on a healthy long rationale by design and states its cut; the evidence line counts all. */
export const MACHINE_JUDGE_EVIDENCE_CAP = 4000;

/** `text` cut to `cap` characters at a line boundary, with the cut stated; a lone longer line is cut mid-line. */
function boundedAtLine(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const lines = text.split("\n");
  let shown = "";
  for (const line of lines) {
    const next = shown === "" ? line : `${shown}\n${line}`;
    if (next.length > cap) break;
    shown = next;
  }
  const how = shown === "" ? ((shown = text.slice(0, cap)), "mid-line") : "at a line boundary";
  return `${shown}\n[cut ${how}: ${shown.length} of ${text.length} characters shown; the rest is in the record]`;
}

/** The record's own repo root, from its shard's `sourcePath` (`<root>/<plan>/tasks.d/<file>`), or undefined. */
function shardRepoRoot(task: Pick<Task, "sourcePath">): string | undefined {
  return task.sourcePath === undefined || shardRelPath(task) === undefined ? undefined : dirname(dirname(dirname(task.sourcePath)));
}

/** One line of facts the harness computes from the record, so the judge need not take the filer's word:
 *  the PRs and round/PR counts its `note:`/`rationale:` cite (counted over the whole text, not only the
 *  bounded part shown), whether each declared file exists at the base the plan was read from, and each
 *  proof's dialect. */
function machineEvidenceLine(task: Task, pathExists: ((path: string) => boolean) | undefined): string {
  const narrative = [task.note ?? "", task.rationale ?? ""].join("\n");
  const prs = [...new Set([...narrative.matchAll(/(?:(?<![\w&])#|\/pull\/)(\d+)\b/g)].map((m) => `#${m[1]}`))];
  const counts = [...new Set([...narrative.matchAll(/\b\d[\d,]*\s+(?:PRs?|pull requests?|rounds?)\b/gi)].map((m) => `"${m[0]}"`))];
  const files = task.files ?? [];
  const absent = pathExists === undefined ? [] : files.filter((f) => !pathExists(f));
  const dialects = [...new Set((task.acceptance ?? []).map((c) => /^\s*(unit test|grep|demonstration):/i.exec(c.proof ?? "")?.[1]?.toLowerCase() ?? "prose"))];
  return [
    "EVIDENCE (computed by the harness from the record, not written by the filer):",
    `note/rationale cites ${prs.length} distinct PR reference(s)${prs.length > 0 ? ` (${prs.slice(0, 12).join(", ")}${prs.length > 12 ? ", …" : ""})` : ""}`,
    counts.length > 0 ? `and states ${counts.slice(0, 12).join(", ")};` : "and states no round or PR count;",
    pathExists === undefined
      ? "declared files: not checked (no base checkout in hand);"
      : `${files.length - absent.length} of ${files.length} declared file(s) exist at the base${absent.length > 0 ? `; absent: ${absent.join(", ")}` : ""};`,
    `proof dialects: ${dialects.length > 0 ? dialects.join(", ") : "(no proof declared)"}.`,
  ].join(" ");
}

/** The record's `note:` and `rationale:`, as filed and bounded, then the {@link machineEvidenceLine}. */
function machineEvidence(task: Task, pathExists: ((path: string) => boolean) | undefined): string {
  const filed = [
    task.note?.trim() ? `note (as filed): ${task.note.trim()}` : undefined,
    task.rationale?.trim() ? `rationale (as filed):\n${task.rationale.trim()}` : undefined,
  ].filter((s): s is string => s !== undefined);
  const shown = filed.length > 0 ? `${boundedAtLine(filed.join("\n"), MACHINE_JUDGE_EVIDENCE_CAP)}\n` : "";
  return `${shown}${machineEvidenceLine(task, pathExists)}`;
}

/** The judge's input: the record as {@link buildFilingRiskJudgeInput} renders it, plus the operator's
 *  escalation rule, the family's record, and the evidence the record carries (W1-T9042, 2026-10-13: 14 of
 *  15 model verdicts escalated for missing evidence the record's `rationale:` already held). `pathExists`
 *  defaults to the record's own checkout, read from its shard's path. */
export function machineJudgeInput(task: Task, record: FamilyTrackRecord, pathExists?: (path: string) => boolean, extraEvidence?: string): RiskJudgeInput {
  const root = shardRepoRoot(task);
  const exists = pathExists ?? (root === undefined ? undefined : (p: string) => existsSync(join(root, p)));
  // Judged AS IT WOULD DISPATCH: shown `verify: human`, the judge counted on a person who, on
  // proceed, is never asked (measured 2026-09-29: "verify: human is set, giving a human checkpoint").
  const base = buildFilingRiskJudgeInput({ ...task, verify: "auto" });
  // A deletion or merge-policy word in a record that declares only tests or prose is not escalated by the
  // backstop (W1-T10350); it reaches the judge here as a named concern, and the judge applies the rule.
  const concern = backstopConcern(task);
  const description = `${base.change.description}\n${machineEvidence(task, exists)}${extraEvidence === undefined ? "" : `\n${extraEvidence}`}${concern === undefined ? "" : `\n${concern}`}`;
  return {
    ...base,
    // Stated first, in the operator's words: the judge's generic framing leans LOW on a defect title.
    change: { ...base.change, description: `OPERATOR ESCALATION RULE: ${MACHINE_JUDGE_ESCALATE_ONLY_IF}\n\n${description}` },
    gatesState: { ...base.gatesState, author_class: task.author_class ?? "operator", escalate_only_if: MACHINE_JUDGE_ESCALATE_ONLY_IF },
    planContext: {
      ...base.planContext,
      author_family: record.family,
      family_track_record:
        `${record.merged} merged, ${record.approved ?? 0} operator-approved and ${record.declined} declined machine task(s) from this family ` +
        `(Beta mean ${record.mean.toFixed(2)}); a family that keeps failing is judged more strictly.`,
    },
  };
}

export type MachineJudgement =
  | { kind: "ruled"; task: Task; ruling: FilingRiskRuling; bar: number; record: FamilyTrackRecord; byOperator?: true;
      /** W1-T10371: a rule-3 release, decided with no model call; its landing also writes `ratify.approved`. */
      byRule?: MechanicalDecision }
  | { kind: "unavailable"; task: Task; reason: string };

/** Ask the judge about ONE record. Never throws: an error or a verdict-less answer is `unavailable`. */
export async function judgeMachineShard(
  task: Task,
  record: FamilyTrackRecord,
  ports: { riskJudge: (input: RiskJudgeInput) => Promise<RiskJudgeVerdict>; policy: RiskPolicy; clock: Clock; evidence?: string;
    log?: MachineJudgePorts["log"];
    /** W1-T14656: the code checkout an ops record's `files:` and the judge mount are read from; its own checkout holds only plan records. */
    codeRoot?: string },
): Promise<MachineJudgement> {
  const bar = earnedConfidenceBar(ports.policy.confidenceThreshold, record.mean);
  const backstop = deterministicEscalation(task);
  if (backstop) {
    const reasons = [`deterministic backstop: ${backstop} — irreversible or privileged work goes to a person`];
    return { kind: "ruled", task, bar, record, ruling: { verdict: "high", action: "escalate", confidence: 1, reasons, judgedAt: ports.clock.iso() } };
  }
  let verdict: RiskJudgeVerdict;
  try {
    const codeRoot = ports.codeRoot;
    verdict = await ports.riskJudge(machineJudgeInput(task, record, codeRoot === undefined ? undefined : (p) => existsSync(join(codeRoot, p)), ports.evidence));
  } catch (e) {
    // W1-T15068: a judge whose worker never started ruled nothing; the record stays unjudged and is asked again next pass.
    if (e instanceof WorkerNotStartedError) return { kind: "unavailable", task, reason: `the risk judge's worker never started (${e.notStarted})` };
    return { kind: "unavailable", task, reason: `the risk judge threw: ${String((e as Error)?.message ?? e)}` };
  }
  if (ports.log) {
    const root = ports.codeRoot ?? shardRepoRoot(task);
    let model: string | undefined;
    let modelReason = "the judged record has no checkout with a mounts file";
    try {
      if (root !== undefined && existsSync(mountsPath(root))) {
        const mounts = loadMounts(mountsPath(root));
        model = (mounts.machine_filing_judge ?? resolveRiskJudgeMount(mounts)).model;
      }
    } catch (error) {
      modelReason = `judge mount is unreadable: ${String(error)}`;
    }
    ports.log("risk_judge.decision", {
      task_id: task.id, run_id: `machine-judge:${task.id}:${taskRulingPin(task)}:${ports.clock.iso()}`,
      verdict: verdict.verdict, confidence: verdict.confidence, reasons: verdict.reasons,
      action: planRiskJudgeAction(verdict, { confidenceThreshold: bar }).kind,
      ...(verdict.availability === undefined ? {} : { availability: verdict.availability }),
      ...(model === undefined ? { model_reason: modelReason } : { model }),
      evidence_tier: "filing", family: record.family,
    });
  }
  if (verdict.availability === "unavailable") {
    return { kind: "unavailable", task, reason: verdict.reasons.join("; ") || "the risk judge reached no decision" };
  }
  const action = planRiskJudgeAction(verdict, { confidenceThreshold: bar });
  return {
    kind: "ruled",
    task,
    bar,
    record,
    ruling: {
      verdict: verdict.verdict,
      action: action.kind,
      confidence: verdict.confidence,
      reasons: action.kind === "escalate" ? [action.reason] : [...verdict.reasons],
      judgedAt: ports.clock.iso(),
    },
  };
}

/** What the judge knows about one flake-incident record beyond its own text. */
export interface FlakeJudgeFacts {
  retries?: FlakeIncidentRecordEvidence;
  mainRed: MainRedAtBase;
  mainRedBaseSha?: string;
  repair?: { offendingSha: string; fixPrUrl?: string };
}

const isFlakeIncident = (task: Pick<Task, "origin">): boolean => task.origin?.startsWith("flake-incident:") === true;

async function flakeFacts(task: Task, retries: ReadonlyMap<string, FlakeIncidentRecordEvidence>, port: FlakeJudgeEvidencePort): Promise<FlakeJudgeFacts> {
  const r = retries.get(task.id);
  if (r === undefined) return { mainRed: "unread" };
  const main = port.mainRedAt === undefined ? { mainRed: "unread" as const } : await port.mainRedAt(r.file, r.baseShas);
  const repair = port.repairFor?.(r.file, r.title);
  return { retries: r, mainRed: main.mainRed, ...(main.redSha ? { mainRedBaseSha: main.redSha } : {}), ...(repair ? { repair } : {}) };
}

/** The flake-incident facts as one line of the judge's evidence: unread evidence is said to be unread, never false. */
export function flakeEvidenceLine(facts: FlakeJudgeFacts): string {
  const r = facts.retries;
  return [
    "FLAKE-INCIDENT EVIDENCE (from the harness's ledger and main's own CI, not written by the filer):",
    r === undefined
      ? "retry outcomes: unread (no flake_incident.filed row for this record in the ledger window);"
      : `retry outcomes: ${r.recovered} recovered on retry, ${r.alsoFailed} also failed, over ${r.prs.length} filed PR(s), ${r.alsoFailedPrs} of them with a retry that also failed;`,
    facts.mainRed === "unread"
      ? "main's own CI failed the test at the PRs' bases: unread;"
      : `main's own CI failed the test at the PRs' bases: ${facts.mainRed}${facts.mainRedBaseSha ? ` (at ${facts.mainRedBaseSha})` : ""};`,
    facts.repair
      ? `a main-health repair names the test: offending ${facts.repair.offendingSha}${facts.repair.fixPrUrl ? `, fix ${facts.repair.fixPrUrl}` : ""}.`
      : "no main-health repair naming the test was read.",
    "A test that never passes on retry across PRs that do not touch it is the signature of a red inherited from main, not a flake.",
  ].join(" ");
}

/** Why a main-inherited record is retired, on one line: the evidence and the route. */
function flakeRetirementReason(facts: FlakeJudgeFacts & { retries: FlakeIncidentRecordEvidence }, atIso: string): string {
  const r = facts.retries;
  const main = facts.mainRed === true ? `main's own CI failed it at ${facts.mainRedBaseSha ?? "a base"}` : `main's own CI at the bases: ${facts.mainRed}`;
  return `not a flake: a red inherited from main. ${r.recovered} recovered and ${r.alsoFailed} also failed on retry over ${r.prs.length} PR(s) ` +
    `that do not touch the test, ${r.alsoFailedPrs} with a failed retry; ${main}. Routed to main-health as ${FLAKE_INCIDENT_MAIN_INHERITED_STEP} ` +
    `by the machine-filing judge (W1-T9694), ${atIso}`;
}

/** W1-T9694: ONE shard's text with the record retired, as the operator retired W1-T9532: `status: blocked`,
 *  `retirement: <kind>` with the reason, and `verify: human`. Undefined, with the reason, when it cannot be.
 *  W1-T9043 withdraws an unanswered escalation as `withdrawn`; the judge keeps that outcome separately from duplicates. */
export function renderRetiredShard(
  text: string, relPath: string, reason: string, kind: "retired" | "withdrawn" = "retired", supersededBy?: string,
): { contents: string } | { refused: string } {
  if ((text.match(/^- id:/gm) ?? []).length !== 1) return { refused: `${relPath} does not hold exactly one record` };
  const lines = text.replace(/\n+$/, "").split("\n").filter((l) => !/^ {2}retirement:/.test(l));
  const verifyAt = lines.findIndex((l) => /^ {2}verify:/.test(l));
  const statusAt = lines.findIndex((l) => /^ {2}status:/.test(l));
  if (verifyAt < 0 || statusAt < 0) return { refused: `${relPath} has no verify: or status: line` };
  lines[verifyAt] = "  verify: human  # parked with the retirement: any risk ruling judged the record before this edit";
  lines[statusAt] = "  status: blocked";
  lines.splice(statusAt + 1, 0, `  retirement: ${kind}  # ${reason.replace(/\s+/g, " ").trim()}`,
    ...(supersededBy === undefined ? [] : [`  superseded_by: ${supersededBy}`]));
  const contents = lines.join("\n") + "\n";
  const before = shardRecord(text, relPath);
  const after = shardRecord(contents, relPath);
  if (after.id !== before.id || after.status !== "blocked" || after.retirement !== kind || after.superseded_by !== (supersededBy ?? before.superseded_by)) return { refused: `${relPath}: the retirement did not parse back` };
  const checks = (vs: readonly LintViolation[]) => new Set(vs.filter((v) => v.severity === "block").map((v) => v.check));
  const had = checks(lintTask(before).violations);
  const added = [...checks(promoteIntroducedPlanOnlyDiagnostics(lintTask(after).violations, lintTask(before).violations, false))].filter((c) => !had.has(c));
  return added.length > 0 ? { refused: `${after.id}: the retirement fails lint (${added.join(", ")})` } : { contents };
}

const q = (v: string): string => JSON.stringify(v);

/** A shard's text without its `risk_ruling` block's `judged_at:` line: an operator release is stamped
 *  afresh every pass, so only this line may differ from the ruling main carries (W1-T5406). */
function withoutJudgedAt(text: string): string {
  let inBlock = false;
  return text
    .split("\n")
    .filter((line) => {
      if (/^ {2}risk_ruling:\s*$/.test(line)) return (inBlock = true);
      if (line.trim() !== "" && !/^ {4}/.test(line)) inBlock = false;
      return !(inBlock && /^ {4}judged_at:/.test(line));
    })
    .join("\n");
}

/** ONE shard's record. A lone shard cannot resolve its `depends_on`, so the caller checks them against
 *  the whole plan (2026-09-30: validating in isolation threw on every dependency and killed each pass). */
const shardRecord = (text: string, relPath: string): Task => parseTasksFromYaml(text, relPath)[0]!;

/** Serialize a judgment already made for this record's exact contract. */
export function renderFilingRulingBlock(task: Task, ruling: FilingRiskRuling, releaseSource = task): string {
  const ruled = recordFilingRiskRuling(task, ruling, taskRulingPin);
  const block = [
    "  risk_ruling:",
    `    verdict: ${q(ruling.verdict)}`,
    `    action: ${ruling.action}`,
    `    confidence: ${ruling.confidence}`,
    "    reasons:",
    ...(ruling.reasons.length > 0 ? ruling.reasons.map((r) => `      - ${q(r)}`) : ["      - \"(the judge recorded no reason)\""]),
    `    judged_at: ${q(ruling.judgedAt)}`,
    `    pin: ${q(ruled.risk_ruling!.pin)}`,
    ...(ruling.verdict === "operator" ? [`    operator_release_pin: ${q(operatorReleasePin(releaseSource))}`] : []),
  ];
  return block.join("\n") + "\n";
}

/**
 * Rewrite ONE shard's text with a ruling: `verify:` set by the action and the ruling appended,
 * pinned to the record AS REWRITTEN. Returns undefined, with the reason, when the text is not a
 * single record, names a different id, depends on a task `known` (the whole plan) lacks, or the
 * rewrite would not clear the linter it exists for.
 */
export function renderRuledShard(
  text: string,
  relPath: string,
  judgedPin: string,
  ruling: FilingRiskRuling,
  known: { has: (id: string) => boolean } = new Set<string>(),
  /** lint-plan --base's machine-filing admission (W1-T3843), as the landing PR will meet it. Absent: not checked. */
  admission?: Omit<MachineFilingAdmissionContext, "releasedIds"> & { releasesByRule?: boolean },
): { contents: string } | { refused: string; lint?: true } {
  if ((text.match(/^- id:/gm) ?? []).length !== 1) return { refused: `${relPath} does not hold exactly one record` };
  const unknownDep = shardRecord(text, relPath).depends_on.find((d) => !known.has(d));
  if (unknownDep !== undefined) return { refused: `${relPath}: depends_on unknown task '${unknownDep}'` };
  const verify = ruling.action === "proceed" ? "auto" : "human";
  const lines = withoutRulingBlock(text.replace(/\n+$/, "").split("\n"));
  // 2026-10-10: `verify: human  # <why>` is valid YAML the plan loads, and W1-T7736 was refused as having no
  // verify: line. The comment is kept on its own line above, so the rewrite never drops the filer's words.
  let verifyAt = lines.findIndex((l) => /^ {2}verify:\s*[^\s#]+\s*(#.*)?$/.test(l));
  if (verifyAt < 0) return { refused: `${relPath} has no verify: line` };
  const comment = /^ {2}verify:\s*[^\s#]+\s*#\s*(.*?)\s*$/.exec(lines[verifyAt]!)?.[1];
  if (comment) lines.splice(verifyAt++, 0, `  # ${comment}`);
  lines[verifyAt] = `  verify: ${verify}`;
  // Released machine work with no measured cost dispatches mid-queue, never last (2026-09-29).
  const released = shardRecord(text, relPath);
  if (ruling.action === "proceed" && ruling.verdict !== "operator" && released.author_class === "machine" && released.priority === undefined) {
    lines.splice(verifyAt + 1, 0, `  priority: ${UNPRICED_PRIORITY}`);
  }
  const flipped = lines.join("\n") + "\n";
  const before = shardRecord(text, relPath);
  const after = shardRecord(flipped, relPath);
  // The judge ruled on the record it read. If this checkout's copy differs, the ruling is not about it.
  if (taskRulingPin({ ...before, verify: "auto" }) !== judgedPin) return { refused: `${after.id} changed since it was judged` };
  const contents = flipped + renderFilingRulingBlock(after, ruling, before);
  const reparsed = shardRecord(contents, relPath);
  // The pin is taken from `after`, whose pinned fields the block above does not touch, and a
  // `proceed` is written at `verify: auto` while an `escalate` stays `verify: human`: the written
  // pin matches and machine-author-verify clears by construction, so neither is re-checked here.
  // Judged as lint-plan --base judges the landing PR: a warning the flip introduces is promoted to block
  // on a plan-only diff (W1-T3814). 2026-10-10: proof-test-only-discrimination, a warn at verify: auto
  // and silent at human, refused every landing the live ledger kept (29) while this read only `severity: block`.
  const checks = (vs: readonly LintViolation[]) => new Set(vs.filter((v) => v.severity === "block").map((v) => v.check));
  const base = lintTask(before).violations;
  const had = checks(base);
  const added = [...checks(promoteIntroducedPlanOnlyDiagnostics(lintTask(reparsed).violations, base, false))].filter((c) => !had.has(c));
  if (added.length > 0) return { refused: `${reparsed.id}: at verify: auto it fails lint (${added.join(", ")})`, lint: true };
  // lint-plan --base also runs the machine-filing admission on every changed machine record, and a plain lintTask
  // skips it: at verify: auto it refuses unmerged depends_on, which verify: human parks past. Only what the
  // Rewrite-introduced admission failures count, as above. Existing failures normally stay with the
  // record; the landing preflight has enough checkout context to refuse missing declared paths too.
  // A named new-path approval carries verified facts for lint-plan, so leave that case to the preflight.
  if (admission !== undefined) {
    const admit = (t: Task) => machineFilingAdmissionViolations(t, { ...admission, releasedIds: new Set() });
    const held = new Set(admit(before).filter((r) => !(admission.releasesByRule && r.includes("declares file path(s) that exist in neither"))));
    const answers = reparsed.new_path_approval_ref === undefined && admission.pathExists?.("package.json") === true;
    const refusedBy = admit(reparsed).filter((r) => !held.has(r) || (answers && r.includes("exist in neither the checkout nor the base tree")));
    if (refusedBy.length > 0) return { refused: `${reparsed.id}: at verify: auto lint-plan's machine-filing admission refuses it (${refusedBy.join("; ")})`, lint: true };
  }
  return { contents };
}

export interface RulingPins {
  id: string;
  relPath: string;
  pin: string;
  sourcePin: string;
  operatorReleasePin?: string;
  action?: string;
}

function mainRecords(root: string, paths: string[]): Map<string, string> {
  // In-place callers have no merge target; Git-backed workspaces always refresh origin/main.
  if (!existsSync(join(root, ".git"))) {
    return new Map(paths.flatMap((path) => {
      const text = readFileIfExists(join(root, path));
      return text === undefined ? [] : [[path, text] as const];
    }));
  }
  const git = (args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" });
  fetchOriginRetryingRefLock(git);
  const target = git(["rev-parse", "origin/main"]).trim();
  const present = new Set(git(["ls-tree", "-r", "--name-only", target, "--", ...paths]).trim().split("\n"));
  return new Map(paths.filter((path) => present.has(path)).map((path) => [path, git(["show", `${target}:${path}`])]));
}

/** The ruled records whose pin no longer matches origin/main's text for them; pure, shared by the judge's pass and the sweep. */
export function staleRulingPins(records: RulingPins[], main: Map<string, string>): { id: string; pin: string; main_pin: string | null }[] {
  return records.flatMap((record) => {
    const text = main.get(record.relPath);
    const task = text === undefined ? undefined : parseTasksFromYaml(text, record.relPath).find((t) => t.id === record.id);
    const pin = task === undefined ? null : taskRulingPin(task);
    // The source pin covers the unruled record; the rendered pin covers verify/priority after release,
    // and a retirement (W1-T9694) is current while the tree reads the record as it was written.
    const current = (task?.status === "queued" && task.retirement === undefined && (pin === record.sourcePin || pin === record.pin)) ||
      ((record.action === "retire" || record.action === "withdraw" || record.action === "rule-retire" || record.action === "risk-stop-drop") && pin === record.pin);
    const operatorCurrent = record.operatorReleasePin === undefined || (task !== undefined && releasePinMatches(task, record.operatorReleasePin));
    return current && operatorCurrent ? [] : [{ id: record.id, pin: record.pin, main_pin: pin }];
  });
}

interface MachineJudgeState {
  landingDue?: Record<string, { pin: string; since: string }>;
  unansweredWithdrawn?: Record<string, string>;
  /** W1-T19179: when each asked-for drop was rendered. A record a person opens again after it is left alone. */
  riskStopDropped?: Record<string, string>;
  operatorDeclined?: Record<string, string>;
  operatorReapprovalRequired?: string[];
  /** W1-T17918: per re-judged record, the amended pin its voided approval was ledgered at, so it is ledgered once. */
  approvalVoided?: Record<string, string>;
  pending?: { prUrl: string; ids: string[]; records?: RulingPins[]; repoRoot?: string };
  /** W1-T12221: rulings whose records wait for the shared landing PR of task files. The judge rules on
   *  nothing while they wait; the landing PR that later carries them becomes `pending`. */
  waitingLanding?: { paths: string[]; stateRoot: string; ids: string[]; records?: RulingPins[]; repoRoot?: string; since: string };
  /** A record whose judge PR a person closed, by the pin it had: not re-asked until it changes. */
  declined?: Record<string, string>;
  /** The judge's answer for a record not yet landed, by the pin it judged: reused with no model call
   *  while the record is unchanged (2026-09-30: 1,152 calls re-ruled the same 19 records). */
  rulings?: Record<string, { pin: string; ruling: FilingRiskRuling; bar: number }>;
  /** A record whose rendered ruling main already carries byte for byte, by the pin it was judged at:
   *  not re-rendered while the daemon's lagging checkout still reads it as due (W1-T5359, 2026-10-02:
   *  W1-T5309's merged ruling was re-landed 38 times, each an empty commit that stalled the loop). */
  settled?: Record<string, string>;
  /** W1-T10348: the subset of `settled` that was settled as an OPERATOR release, by the same pin. Only
   *  this masks a release: an escalate ruling settled earlier keeps the same pin when the operator
   *  releases the record, so `settled` alone hid W1-T6372, W1-T7271 and W1-T7736 for 8 days. */
  settledReleases?: Record<string, string>;
  /** An operator release whose `verify: auto` rewrite the linter refuses (a ruling-shaped record, which
   *  ruling-verify keeps at `verify: human`), by the pin it was refused at. A release skips `declined`, so
   *  without this an unchanged record was re-rendered every pass: W1-T5717, 515 identical refusals
   *  2026-10-13 12:03Z to 10-14 12:00Z, each opening and disposing a landing worktree. Kept while the pin holds. */
  refusedReleases?: Record<string, string>;
  /** W1-T8830: for each parked escalation, keyed by the pin it is parked at, the inputs it was last asked
   *  on, when that was, and its unchanged cadence answers. Only a schedule: the ruling
   *  itself lives on the record. */
  reask?: Record<string, ReaskEntry>;
  /** W1-T8830: each family's re-asks and how many flipped, which set its cadence ({@link reaskIntervalMs}). */
  reaskRecord?: Record<string, ReaskRecord>;
  /** W1-T9694: for each released flake-incident record, the pin and evidence it was last reconsidered on. */
  flakeReleased?: Record<string, string>;
  /** W1-T10371: the symptom count a rule-4 hold was last ledgered at, so a hold is re-recorded only when the count moves. */
  mechanicalHeld?: Record<string, number>;
  /** W1-T19023: when each of those holds began, ISO-8601, kept until the hold ends ({@link runningHolds}). Beside the
   *  counts, not in them, so an older daemon still reads the counts and writes these times back untouched. */
  mechanicalHeldSince?: Record<string, string>;
}

interface ReaskEntry {
  pin: string;
  inputs: MachineJudgeEvidence;
  askedAt: string;
  repeats: number;
}

function readState(path: string): MachineJudgeState {
  const raw = readFileIfExists(path);
  if (raw === undefined) return {};
  const parsed = JSON.parse(raw) as MachineJudgeState;
  if (parsed === null || typeof parsed !== "object") throw new Error(`machine judge: invalid state in ${path}`);
  return parsed;
}

/** W1-T10371: what the operator's four mechanical rulings read and write. Absent: the judges run as they did. */
export interface MechanicalPort {
  /** Read once per pass: a record's symptom reading (undefined when its family has no reader) and whether the
   *  operator declined its ask. A reader that throws leaves the whole pass with no rule applied. */
  read: (tasks: readonly Task[]) => {
    symptom: (task: Task) => SymptomReading | undefined;
    declined: (task: Task) => boolean;
    /** W1-T12838: why a queued task is busy (a live claim, a run in flight, a pull request that may be open), or
     *  undefined when it is idle. Absent or throwing: no released queued task is retired. */
    activity?: (task: Task) => string | undefined;
  };
  /** Writes rule 3's `ratify.approved` row through `approveParkedTask`, whose every guard stands: a non-zero code means no row. */
  release: (task: Task, provenance: MechanicalReleaseProvenance) => { code: number; message: string; released?: boolean };
}

/**
 * W1-T12838: the span of history a ledger union in `stateDir` provably holds, from the OLDEST rotation's stamp (a
 * rotation holds rows up to its stamp, so every later row is in a newer rotation or the live file) through `nowMs`.
 * No rotation proves no span: undefined. An unlistable directory throws, so the reading built on it is unreadable.
 */
export function ledgerCorpusSpan(stateDir: string, nowMs: number, list: (dir: string) => string[] = readdirSync): SymptomReading["corpus"] {
  const from = list(stateDir).flatMap((name) => rotationStampIso(name) ?? []).sort()[0];
  return from === undefined ? undefined : { from, through: fixedClock(nowMs).iso() };
}

/**
 * W1-T12838: {@link MechanicalPort}'s `activity`, read from the claim, run and pull-request rows of `ids` across the
 * whole union: once, and only when a released record first asks. An incomplete union throws, so nothing is retired.
 */
export function unionTaskActivity(reader: typeof readLedgerUnionRecordsSync, stateDir: string, ids: ReadonlySet<string>): (task: Task) => string | undefined {
  let rows: readonly Record<string, unknown>[] | undefined;
  return (task) => {
    if (rows === undefined) {
      const read = readTaskActivityRows(reader, stateDir, ids);
      if (!read.ok) throw new Error(`incomplete ledger union: ${read.unread.join(", ")}`);
      rows = read.rows;
    }
    return taskActivity(rows, task.id);
  };
}

export interface MachineJudgePorts {
  stateDir: string;
  /** W1-T10371: the operator's four mechanical rulings, applied before any model is asked. */
  mechanical?: MechanicalPort;
  plan: () => Plan | Promise<Plan>;
  riskJudge: (input: RiskJudgeInput) => Promise<RiskJudgeVerdict>;
  riskPolicy?: () => RiskPolicy;
  isMerged?: (id: string) => boolean;
  /** Override the family-to-gardener Beta record lookup. */
  gardenRecord?: (family: string) => { alpha: number; beta: number } | undefined;
  /** Land the rewrites as one plan-only PR (the daemon). Absent, `writeRoot` is written in place. */
  openWorkspace?: GardenWorkspacePort;
  writeRoot?: string;
  /** Task ids the operator released with `rmd approve` ({@link readOperatorReleases}). */
  operatorReleases?: () => ReleaseEvidence;
  releaseLedgerLines?: () => readonly string[];
  /** W1-T19179: the tasks the sweep asked to drop after their last rebuild. Omitted: none. */
  riskStopDrops?: () => Promise<readonly RiskStopDrop[]>;
  prState?: (prUrl: string) => PrState;
  stageProposal: (proposal: Proposal) => void;
  log: (step: string, extra?: Record<string, unknown>) => void;
  clock: Clock;
  limit?: number;
  excludeFamilies?: readonly string[];
  /** The cost a record's origin names, as its family's gardener prices it now (W1-T8830). When this is
   *  absent or returns undefined, no cost is compared; dependencies, backstop and cadence decide re-asks. */
  costEvidence?: (task: Task) => number | undefined;
  /** W1-T9694: the retry and main-health facts for flake-incident records. Absent: judged on their text alone. */
  flakeEvidence?: FlakeJudgeEvidencePort;
  /** W1-T9043: read once per pass, the newest operator ruling on a task that its record does not carry
   *  (a ledgered release, `rmd release`, an `rmd note`). A ruling at or after the escalation stops its withdrawal.
   *  Absent or throwing: nothing is withdrawn this pass. */
  operatorRulings?: () => (taskId: string) => string | undefined;
  /** W1-T14656: the ops records in the plan `plan` answers, and why the ops catalog is not judged when it is not.
   *  Absent: every record is public. */
  ops?: () => { ids: ReadonlySet<string>; refusal?: string };
  /** W1-T15246: the ops-only records in the plan `plan` answers. The pass rules on none of them: they never become a
   *  candidate, reach the risk judge, settle, escalate or land, and the report counts them in `opsHeld`.
   *  Absent: no record is held. */
  opsHeld?: () => ReadonlySet<string>;
  /** W1-T14656: a workspace over the ops checkout, where a rewrite of an ops record lands as a remudero-ops plan PR.
   *  Absent: ops records are judged but never rewritten. */
  openOpsWorkspace?: GardenWorkspacePort;
  /** W1-T14656: the code checkout an ops record's declared files and the judge mount are read from. */
  codeRoot?: string;
}

/** Judge each new split record under the normal filing policy and deterministic backstop. */
export function machineSplitChildJudge(
  ports: Pick<MachineJudgePorts, "riskJudge" | "riskPolicy" | "clock" | "codeRoot" | "log">,
): (task: Task, catalog: Plan) => Promise<MachineJudgement> {
  return async (task, catalog) => {
    // A draft has no build credit. Do not grant the parent family's earned confidence to its children.
    const record = familyTrackRecord(catalog, judgementFamily(task), () => false);
    return judgeMachineShard(task, record, {
      riskJudge: ports.riskJudge, policy: ports.riskPolicy?.() ?? DEFAULT_RISK_POLICY,
      clock: ports.clock, codeRoot: ports.codeRoot, log: ports.log,
    });
  };
}

/** W1-T14656: the code checkout to judge `task` against: the public one for an ops record, else its own. */
function codeRootFor(ports: Pick<MachineJudgePorts, "ops" | "codeRoot">, task: Task): { codeRoot: string } | Record<string, never> {
  return ports.codeRoot !== undefined && ports.ops?.().ids.has(task.id) === true ? { codeRoot: ports.codeRoot } : {};
}

/** W1-T14656: the plan the machine-filing judge and `rmd verify-human-sweep` read: the public plan composed with the
 *  ops catalog by {@link readVerifyHumanCadencePlan}, so a queued ops record is judged and released like a public one.
 *  Each ops record's `sourcePath` is anchored in the ops checkout (`<checkout>/<plan>/tasks.d/<file>`), the shape the
 *  judge addresses a record's landing file by; a public record is untouched. INVARIANT unreadable-ops-judges-public-only:
 *  an ops catalog that is off, unreadable or refused leaves the public plan, with the refusal named. */
export async function machineJudgePlanSource(publicPlan: Plan, sources: TaskLookupOptions = {}): Promise<VerifyHumanCadencePlan> {
  const source = await readVerifyHumanCadencePlan(publicPlan, sources);
  if (source.opsCheckoutDir === undefined || source.opsIds.size === 0) return source;
  const planDir = resolveRepoLayout(source.opsCheckoutDir).planDir;
  const tasks = source.plan.tasks.map((task) =>
    source.opsIds.has(task.id) && task.sourcePath !== undefined ? { ...task, sourcePath: join(planDir, task.sourcePath) } : task);
  return { ...source, plan: { tasks, byId: new Map(tasks.map((task) => [task.id, task])) } };
}

/** W1-T15246: the plan the machine judge reads, and what it holds out. */
export interface MachineJudgeComposedPlan {
  plan: Plan;
  /** The ops-only records in `plan`, none carrying a `sourcePath`; empty whenever the public plan answers alone. */
  opsIds: ReadonlySet<string>;
  /** Why the public plan answers alone: a closed outcome code, never a title, path or id. Absent when no ops catalog is named. */
  refusal?: string;
  /** Public records the composition holds (a duplicate id, or a public record naming an ops id), as the dispatch tick holds them. */
  heldPublic: number;
  /** W1-T17635: the ops checkout each ops-only record's `sourcePath` is anchored in. Absent: no checkout is known, so each
   *  ops-only record carries no `sourcePath` and the caller holds it out of judgement (W1-T15246). */
  opsCheckoutDir?: string;
}

/**
 * W1-T15246: the plan the machine judge reads. With an ok ops snapshot it is the dispatch composition's plan
 * ({@link composeSecondaryPlan}), so the judge and the tick hold the same task ids; each ops-only record loses its
 * `sourcePath`, so no landing root is derived from a checkout the judge does not land in.
 * INVARIANT public-plan-unchanged: an absent, not-ok or unreadable snapshot, or a composition that is not ok, answers the
 * public plan itself with a refusal code. `opsSnapshot` is the producer: absent, the named destination's snapshot is read.
 */
export async function machineJudgeComposedPlan(
  publicPlan: Plan, sources: {
    stateDir?: string;
    opsSnapshot?: () => Promise<OpsCatalogSnapshot | undefined> | OpsCatalogSnapshot | undefined;
    /** W1-T17635: the ops checkout to anchor ops-only records in when `opsSnapshot` is given; a named destination's own
     *  checkout is used when the snapshot is read from it. */
    opsCheckoutDir?: string;
  } = {},
): Promise<MachineJudgeComposedPlan> {
  const publicOnly = (refusal?: string): MachineJudgeComposedPlan =>
    ({ plan: publicPlan, opsIds: new Set(), heldPublic: 0, ...(refusal === undefined ? {} : { refusal }) });
  let snapshot: OpsCatalogSnapshot | undefined;
  let opsCheckoutDir = sources.opsCheckoutDir;
  if (sources.opsSnapshot !== undefined) snapshot = await sources.opsSnapshot();
  else {
    const destination = planDestinationRepository(sources.stateDir);
    if (destination.outcome === "off") return publicOnly();
    if (destination.outcome === "unreadable") return publicOnly("destination-unreadable");
    snapshot = await readOpsCatalogSnapshotAsync({ repository: `${destination.owner}/${destination.repo}` });
    opsCheckoutDir = destination.checkoutDir;
  }
  if (snapshot === undefined) return publicOnly("absent");
  if (snapshot.outcome !== "ok" || snapshot.plan === undefined) return publicOnly(snapshot.outcome === "ok" ? "unreadable" : snapshot.outcome);
  const composition = composeSecondaryPlan(publicPlan, snapshot.plan);
  if (composition.outcome !== "ok") return publicOnly(`compose-${composition.outcome}`);
  // W1-T17635: with a known ops checkout an ops-only record is anchored there (`<checkout>/<plan>/tasks.d/<file>`), the
  // shape W1-T14656's ops landing addresses a record by, so the judge rules on it and lands its rewrite in the ops repo.
  const opsPlanDir = opsCheckoutDir === undefined ? undefined : resolveRepoLayout(opsCheckoutDir).planDir;
  const tasks = composition.plan.tasks.map((task) => {
    if (!composition.secondaryIds.has(task.id)) return task;
    const { sourcePath, ...rest } = task;
    return (opsPlanDir !== undefined && sourcePath !== undefined ? { ...rest, sourcePath: join(opsPlanDir, sourcePath) } : rest) as Task;
  });
  const publicKept = tasks.length - composition.secondaryIds.size;
  return { plan: { tasks, byId: new Map(tasks.map((task) => [task.id, task])) }, opsIds: composition.secondaryIds,
    heldPublic: publicPlan.tasks.length - publicKept, ...(opsPlanDir === undefined ? {} : { opsCheckoutDir: opsCheckoutDir! }) };
}

type MachineJudgeOpsGetter = () => { outcome: string; opsCommit?: string; identityDigest?: string } | undefined;

function machineJudgeOpsStamp(ops?: MachineJudgeOpsGetter): string {
  if (ops === undefined) return "";
  const snapshot = ops();
  return snapshot === undefined ? ":ops=pending"
    : `:ops=${snapshot.outcome}:${snapshot.opsCommit ?? "-"}:${snapshot.identityDigest ?? "-"}`;
}

/** What the machine judge reads that a pass can change: the plan tree it judges (and its risk policy, which
 *  lives in it) and the operator's releases. A plan that cannot be resolved stamps as unreadable, so it
 *  differs from any recorded tree and the pass runs and reports the failure. An optional ops getter
 *  supplies the cached catalog identity synchronously, without another process or network read. */
export function machineJudgeInputs(repoRoot: string, stateDir: string, ref = "HEAD", ops?: MachineJudgeOpsGetter): string {
  const opsStamp = machineJudgeOpsStamp(ops);
  let plan: string;
  try {
    plan = hostWorktreeGit(repoRoot, ["rev-parse", `${ref}:${relative(repoRoot, resolveRepoLayout(repoRoot).planDir)}`], { stdio: "pipe" }).trim();
  } catch {
    // deliberate: an unresolvable plan tree is its own stamp; it never matches a tree a pass recorded.
    plan = "unreadable";
  }
  const releases = statSync(join(stateDir, OPERATOR_RELEASES_FILE), { throwIfNoEntry: false });
  return `${plan}:${releases ? `${releases.size}:${releases.mtimeMs}` : "absent"}${opsStamp}`;
}

export async function machineJudgeInputsAsync(repoRoot: string, stateDir: string, ref = "HEAD", ops?: MachineJudgeOpsGetter): Promise<string> {
  const opsStamp = machineJudgeOpsStamp(ops);
  let plan: string;
  try {
    plan = (await hostWorktreeGitAsync(repoRoot, ["rev-parse", `${ref}:${relative(repoRoot, resolveRepoLayout(repoRoot).planDir)}`], { stdio: "pipe" })).trim();
  } catch {
    // An unreadable tree retains the existing input stamp instead of claiming no change.
    plan = "unreadable";
  }
  const releases = statSync(join(stateDir, OPERATOR_RELEASES_FILE), { throwIfNoEntry: false });
  return `${plan}:${releases ? `${releases.size}:${releases.mtimeMs}` : "absent"}${opsStamp}`;
}

/** Whether a pass moved anything: a ruling proceeded, escalated, refused or settled, or a PR opened. Waiting
 *  on a PR, an unavailable judge and a failed landing (one whose PR did not open) are not new; pacing backs off. */
export function machineJudgeFoundWork(report: MachineJudgeReport): boolean {
  const unlanded = new Set(report.unlanded);
  const moved = (ids: readonly string[]) => ids.some((id) => !unlanded.has(id));
  return report.prUrl !== undefined || moved(report.proceeded) || moved(report.escalated) || moved(report.retired ?? []) ||
    moved(report.withdrawn ?? []) ||
    report.refused.length > 0 || report.settled.length > 0;
}

export interface MachineJudgeReport {
  proceeded: string[];
  escalated: string[];
  unavailable: string[];
  refused: string[];
  /** W1-T14656: why the ops catalog's records were not judged this pass, when a destination is named and its catalog was not read. */
  opsRefusal?: string;
  /** W1-T15246: how many ops-only records the plan held and the pass left alone (never their ids). */
  opsHeld?: number;
  /** Records whose landing threw: ledgered and skipped, never aborting the rest of the pass. */
  failed: string[];
  /** Records whose ruling the landing tree already carries: nothing to land, and not a failure. */
  settled: string[];
  prUrl?: string;
  unlanded?: string[];
  /** W1-T12221: records whose rulings wait for the shared landing PR of task files. */
  waiting?: string[];
  /** W1-T8830: the parked escalations asked again this pass, whatever they answered. */
  reasked?: string[];
  /** W1-T14721: durable operator releases this pass re-recorded from the legacy pin formula to the current one. */
  rerecorded?: string[];
  /** W1-T9694: flake-incident records retired as main-inherited, routed to main-health. */
  retired?: string[];
  /** W1-T9043: machine escalations withdrawn after {@link MACHINE_JUDGE_UNANSWERED_WITHDRAW_DAYS} days with no ruling. */
  withdrawn?: string[];
  /** W1-T10371: records rule 4 holds queued, with no model call, no re-ask and no inbox ask. */
  held?: string[];
}

const FAMILY_GARDENER_STATE: Readonly<Record<string, string>> = {
  "flow-blocker": "flow-remedy", "admission-flow": "flow-remedy", "fix-lane": "fix-lane", "ci-friction": "ci-friction",
  "expiring-fixture": "gate", "selector-shadow-miss": "selector-shadow", "selector-shadow-structural": "selector-shadow",
};

/** The family's gardener record, summed over classes; unaliased families retain their own state name. */
export function gardenFamilyRecord(stateDir: string, family: string): { alpha: number; beta: number } | undefined {
  if (!/^[a-z][a-z0-9-]*$/.test(family)) return undefined;
  const gardener = Object.hasOwn(FAMILY_GARDENER_STATE, family) ? FAMILY_GARDENER_STATE[family] : family;
  const path = join(stateDir, `${gardener}-gardener.json`);
  if (!existsSync(path)) return undefined;
  const state = JSON.parse(readFileSync(path, "utf8")) as { classes?: Record<string, { alpha: number; beta: number }> };
  const classes = Object.values(state.classes ?? {});
  if (classes.length === 0) return undefined;
  // Each class starts at Beta(3, 1); only what it learned beyond that prior is evidence.
  return {
    alpha: 3 + classes.reduce((s, c) => s + Math.max(0, c.alpha - 3), 0),
    beta: 1 + classes.reduce((s, c) => s + Math.max(0, c.beta - 1), 0),
  };
}

function familyRecordForPass(plan: Plan, family: string, isMerged: (id: string) => boolean,
  ports: MachineJudgePorts, state: MachineJudgeState, released: ReadonlySet<string>): FamilyTrackRecord {
  return familyTrackRecord(plan, family, isMerged, (ports.gardenRecord ?? (f => gardenFamilyRecord(ports.stateDir, f)))(family), {
    released, declined: new Set(Object.keys(state.operatorDeclined ?? {})),
    withdrawn: new Set(Object.keys(state.unansweredWithdrawn ?? {})),
  });
}

async function mergedTasksForPass(plan: Plan, log: MachineJudgePorts["log"]): Promise<Set<string> | undefined> {
  const merged = new Set<string>();
  const roots = new Set(plan.tasks.map(shardRepoRoot).filter((root): root is string => root !== undefined));
  for (const root of roots) {
    if (!existsSync(join(root, ".git"))) continue;
    try {
      const bodies = await hostWorktreeGitAsync(root, ["log", "origin/main", "--format=%B", "--grep=^Remudero-Task:"], {
        stdio: "pipe", maxBuffer: 64 * 1024 * 1024,
      });
      for (const match of bodies.matchAll(/^Remudero-Task: ([A-Za-z0-9]+(?:-[A-Za-z0-9]+)+)$/gm)) merged.add(match[1]!);
    } catch (error) {
      log("machine_judge.merge_history_unavailable", { reason: String(error), repo_root: root });
      return undefined;
    }
  }
  return merged;
}

export function machineJudgeProposal(ruled: Extract<MachineJudgement, { kind: "ruled" }>): Proposal {
  const { task, ruling, record } = ruled;
  return stampVerificationAsk({
    id: `machine-judge:${task.id}`,
    summary:
      `${task.id} ${task.author_class === "machine" ? `was filed by the ${record.family} gardener` : "is your verify: human record"} and the risk judge escalated it, so it ` +
      `stays parked for you:\n  ${ruling.reasons.join("\n  ")}\n\n${task.title}\n\n` +
      `Family record: ${record.merged} merged, ${record.approved ?? 0} operator-approved, ${record.declined} declined. Release it with ` +
      `\`rmd approve ${task.id}\`, or edit the record and the judge will rule again.`,
    evidenceAnchors: [],
  }, task.id, "machine-filing-judge-v1");
}

/** A parked escalation the judge answered with a proceed this pass, held until landing decides whether it flipped. */
interface PendingReask {
  judged: Extract<MachineJudgement, { kind: "ruled" }>;
  family: string;
  pin: string;
  inputs: MachineJudgeEvidence;
  repeats: number;
  modelAsked: boolean;
  cadenceTriggered: boolean;
}

/** Book one answered re-ask. A flip resets the record's backoff and raises its family's flip rate.
 *  Only an unchanged cadence model answer doubles the record's next interval. */
function noteReask(state: MachineJudgeState, r: PendingReask, changed: boolean): void {
  if (r.modelAsked) {
    const family = ((state.reaskRecord ??= {})[r.family] ??= { asked: 0, flipped: 0 });
    family.asked += 1;
    if (changed) family.flipped += 1;
  }
  (state.reask ??= {})[r.judged.task.id] = {
    pin: r.pin, inputs: r.inputs, askedAt: r.judged.ruling.judgedAt,
    repeats: changed ? 0 : r.repeats + Number(r.modelAsked && r.cadenceTriggered),
  };
}

/**
 * W1-T8830: ask the judge again about each parked escalation whose inputs moved since it was last asked,
 * or whose cadence ({@link reaskIntervalMs}) has fallen due. An unchanged answer is booked here and
 * writes nothing. A proceed is returned so it lands through the one judge PR, re-pinned.
 */
async function reaskParkedEscalations(c: {
  ports: MachineJudgePorts;
  plan: Plan;
  state: MachineJudgeState;
  report: MachineJudgeReport;
  records: Map<string, FamilyTrackRecord>;
  released: ReadonlySet<string>;
  reapproval: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  isMerged: (id: string) => boolean;
  policy: RiskPolicy;
  room: number;
  /** W1-T9043: records this pass withdraws as unanswered, which are not asked again. */
  withdrawing: ReadonlySet<string>;
  /** W1-T10371: records a mechanical rule decided this pass, which are neither asked nor re-asked. */
  decided: ReadonlySet<string>;
}): Promise<Map<string, PendingReask>> {
  const { ports, plan, state } = c;
  // A schedule is kept while its record is open. A pin that no longer matches is re-seeded below.
  state.reask = Object.fromEntries(
    Object.entries(state.reask ?? {}).filter(([id]) => plan.byId.get(id)?.status === "queued" && plan.byId.get(id)?.retirement === undefined),
  );
  // Every record's cadence reads the family's history as it stood when the pass began, so a re-ask
  // answered earlier in this pass never shifts a sibling's wait, and plan order cannot change who is asked.
  const cadence: Record<string, ReaskRecord> = structuredClone(state.reaskRecord ?? {});
  const pending = new Map<string, PendingReask>();
  let room = c.room;
  for (const task of plan.tasks) {
    if (room <= 0) break;
    if (!parkedEscalation(task, c.released) || c.reapproval.has(task.id) || c.withdrawing.has(task.id) || c.decided.has(task.id)) continue;
    const family = judgementFamily(task);
    const pin = task.risk_ruling!.pin; // parkedEscalation proved it is the record's own pin
    if (c.excluded.has(family) || state.declined?.[task.id] === pin) continue;
    if (!c.records.has(family)) c.records.set(family, familyRecordForPass(plan, family, c.isMerged, ports, state, c.released));
    const record = c.records.get(family)!;
    const inputs = machineJudgeEvidence(task, earnedConfidenceBar(c.policy.confidenceThreshold, record.mean), ports.costEvidence?.(task), c.isMerged);
    const prior = state.reask[task.id];
    // First sight of this pin (parked before W1-T8830, or the state was lost): the inputs are taken as
    // they stand now, and the cadence counts from the ruling's own judged_at.
    const entry = prior?.pin === pin ? prior : { pin, inputs, askedAt: task.risk_ruling!.judged_at, repeats: 0 };
    // Old snapshots lack the backstop. Recover its answer from the pinned ruling, not today's
    // implementation, so removing a backstop reopens even a record parked before this upgrade.
    const pinned = task.risk_ruling!;
    const pinnedBackstop = pinned.reasons.map((reason) =>
      /^deterministic backstop: (.*) — irreversible or privileged work goes to a person$/.exec(reason)?.[1],
    ).find((reason) => reason !== undefined) ?? null;
    if (prior?.pin !== pin || entry.inputs.backstop === undefined) {
      entry.inputs = { ...entry.inputs, backstop: pinnedBackstop };
    }
    state.reask[task.id] = entry;
    if (inputs.backstop !== null && inputs.backstop === entry.inputs.backstop) continue;
    const moved = movedEvidence(entry.inputs, inputs);
    const intervalMs = reaskIntervalMs(cadence[family], entry.repeats);
    // Written as "not yet due" negated, so an unparseable judged_at (NaN) reads as due and is asked.
    const cadenceDue = !(Date.parse(entry.askedAt) + intervalMs > ports.clock.now());
    const barCrossed = moved.length === 0 && entry.inputs.bar !== inputs.bar && pinned.verdict === "low" &&
      planRiskJudgeAction({ ...pinned, verdict: "low" }, { confidenceThreshold: inputs.bar }).kind === "proceed";
    if (moved.length === 0 && !cadenceDue && !barCrossed) continue;
    room -= 1;
    const judged: MachineJudgement = barCrossed
      ? {
          kind: "ruled", task, record, bar: inputs.bar,
          ruling: { ...pinned, action: "proceed", judgedAt: ports.clock.iso(),
            reasons: [...pinned.reasons, `confidence bar crossing: ${entry.inputs.bar} -> ${inputs.bar}; recorded confidence ${pinned.confidence} now clears the bar`] },
        }
      : await judgeMachineShard(task, record, { riskJudge: ports.riskJudge, policy: c.policy, clock: ports.clock, log: ports.log, ...codeRootFor(ports, task) });
    if (judged.kind === "unavailable") {
      c.report.unavailable.push(task.id);
      ports.log("machine_judge.unavailable", { task_id: task.id, reason: judged.reason, reask: true });
      continue;
    }
    (c.report.reasked ??= []).push(task.id);
    const changed = judged.ruling.action !== "escalate";
    const reask: PendingReask = {
      judged, family, pin, inputs, repeats: entry.repeats,
      modelAsked: !barCrossed && inputs.backstop === null,
      cadenceTriggered: moved.length === 0 && cadenceDue,
    };
    if (changed) pending.set(task.id, reask);
    else noteReask(state, reask, false);
    const history = state.reaskRecord?.[family];
    const nextHistory = changed && reask.modelAsked
      ? { asked: (history?.asked ?? 0) + 1, flipped: (history?.flipped ?? 0) + 1 } : history;
    const nextInterval = reaskIntervalMs(nextHistory, changed ? 0 : state.reask[task.id]!.repeats);
    const nextDue = fixedClock(ports.clock.now() + nextInterval).date();
    // W1-T9043: a re-ask that keeps `escalate` is a resurfacing, ledgered with the escalation's age and band.
    const ageDays = escalationAgeDays(task, ports.clock.now());
    ports.log("machine_judge.reasked", {
      task_id: task.id,
      family,
      age_days: ageDays,
      age_band: escalationAgeBand(ageDays),
      moved,
      cadence_due: cadenceDue,
      interval_ms: intervalMs,
      // Legacy runaway backoffs can exceed ISO's representable range; they must not abort a pass.
      next_due_at: Number.isFinite(nextDue.getTime()) ? nextDue.toISOString() : null,
      previous_action: "escalate",
      action: judged.ruling.action,
      verdict: judged.ruling.verdict,
      confidence: judged.ruling.confidence,
      confidence_bar: judged.bar,
      changed,
    });
  }
  return pending;
}

/** W1-T9043: a parked machine escalation no person ruled on within {@link MACHINE_JUDGE_UNANSWERED_WITHDRAW_DAYS}. */
interface Withdrawal {
  task: Task;
  ageDays: number;
  band: number | null;
  escalatedAt: string;
}

/** W1-T19179: a task whose last allowed rebuild two judges of different companies found at fault again, as the sweep asked. */
export interface RiskStopDrop {
  taskId: string;
  prUrl: string;
  faults: string[];
  /** The origin of the smaller task that must be on main first, for a task the operator filed. */
  successorOrigin?: string;
}

/** The newest ask of each task among the ledger's rows. */
export function riskStopDropsOf(rows: Iterable<Readonly<Record<string, unknown>>>): RiskStopDrop[] {
  const drops = new Map<string, RiskStopDrop>();
  for (const row of rows) {
    if (row.step !== RISK_STOP_DROP_STEP || typeof row.task_id !== "string") continue;
    drops.set(row.task_id, { taskId: row.task_id, prUrl: String(row.pr_url ?? ""), faults: Array.isArray(row.faults) ? row.faults.map(String) : [],
      ...(typeof row.successor_origin === "string" ? { successorOrigin: row.successor_origin } : {}) });
  }
  return [...drops.values()];
}

/** The records to withdraw for those asks. The operator's own task waits until its smaller successor is in the plan. */
function riskStopWithdrawals(asked: readonly RiskStopDrop[], plan: Plan, state: Pick<MachineJudgeState, "declined" | "riskStopDropped">): { task: Task; drop: RiskStopDrop; successor?: Task }[] {
  return asked.flatMap((drop) => {
    const task = plan.byId.get(drop.taskId);
    if (task === undefined || task.retirement !== undefined || shardRelPath(task) === undefined ||
        state.riskStopDropped?.[task.id] !== undefined || state.declined?.[task.id] === taskRulingPin(task)) return [];
    if (drop.successorOrigin === undefined) return task.author_class === "machine" ? [{ task, drop }] : [];
    const successor = plan.tasks.find((t) => t.origin === drop.successorOrigin && t.id !== task.id && t.retirement === undefined);
    return successor === undefined ? [] : [{ task, drop, successor }];
  });
}

function riskStopWithdrawalReason(w: { drop: RiskStopDrop; successor?: Task }, atIso: string): string {
  return `withdrawn after two rebuilds: each build had a fault that two judges of different companies confirmed, the last in ${w.drop.prUrl}: ` +
    `${w.drop.faults.join(" | ")}.${w.successor === undefined ? "" : ` ${w.successor.id} carries the goal on.`} Operator ruling 2026-12-26 (W1-T19179), ${atIso}`;
}

/**
 * W1-T9043, operator ruling 2026-10-13: the machine escalations parked for a person longer than
 * {@link MACHINE_JUDGE_UNANSWERED_WITHDRAW_DAYS} days with no ruling. A ruling is an edit to the record (it re-pins),
 * `rmd approve` (an operator release), a judge PR the operator closed (declined), or any
 * {@link MachineJudgePorts.operatorRulings} entry at or after the escalation. Each of those keeps the record parked.
 */
function unansweredEscalations(c: {
  ports: MachineJudgePorts;
  plan: Plan;
  state: MachineJudgeState;
  released: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
}): Withdrawal[] {
  if (c.ports.operatorRulings === undefined) return [];
  const nowMs = c.ports.clock.now();
  const aged = c.plan.tasks.filter((t) =>
    t.author_class === "machine" && parkedEscalation(t, c.released) && !c.excluded.has(judgementFamily(t)) &&
    c.state.declined?.[t.id] !== t.risk_ruling!.pin && (escalationAgeDays(t, nowMs) ?? -1) >= MACHINE_JUDGE_UNANSWERED_WITHDRAW_DAYS);
  if (aged.length === 0) return [];
  let ruledAt: (taskId: string) => string | undefined;
  try {
    ruledAt = c.ports.operatorRulings();
  } catch (e) {
    // Withdrawing a record the operator may have ruled on would answer for him; this pass withdraws none.
    c.ports.log("machine_judge.withdraw_skipped", { task_ids: aged.map((t) => t.id), reason: `operator rulings are unreadable: ${String((e as Error)?.message ?? e)}` });
    return [];
  }
  return aged.flatMap((task) => {
    const escalatedAt = task.risk_ruling!.judged_at;
    const ruling = Date.parse(ruledAt(task.id) ?? "");
    if (Number.isFinite(ruling) && ruling >= Date.parse(escalatedAt)) return [];
    const ageDays = escalationAgeDays(task, nowMs)!;
    return [{ task, ageDays, band: escalationAgeBand(ageDays), escalatedAt }];
  });
}

/** The `retirement:` note an unanswered withdrawal carries: the age, and the ruling that withdrew it. */
function unansweredWithdrawalReason(w: Withdrawal, atIso: string): string {
  return `withdrawn unanswered: escalated to a person ${w.escalatedAt} and held ${w.ageDays} days with no operator ruling ` +
    `(operator ruling 2026-10-13: silence re-judges, then retires; it never approves or releases). Its gardener ` +
    `re-files the cause from fresh evidence if it still costs. Withdrawn by the machine-filing judge (W1-T9043), ${atIso}`;
}

/** An operator release the judge cannot pin on the record: the operator is told why once, rather than the
 *  judge re-rendering it every pass. The ledger's release row is untouched; only the durable pin is refused. */
export function refusedReleaseProposal(task: Task, reason: string): Proposal {
  return {
    id: `machine-judge-release:${task.id}`,
    summary:
      `Your release of ${task.id} (\`rmd approve ${task.id}\`) cannot be pinned on the record, which keeps verify: human:\n  ${reason}\n\n` +
      `${task.title}\n\nOnly the ledger's release row carries it now. Edit the record so it clears that check and the ` +
      "judge will pin the release; an unchanged record is not retried.",
    evidenceAnchors: [],
  };
}

/** A flake-incident record the judge read as main-inherited; `key` is set for one it had already released. */
interface Retirement {
  task: Task;
  facts: FlakeJudgeFacts & { retries: FlakeIncidentRecordEvidence };
  key?: string;
}

const mainInherited = (facts: FlakeJudgeFacts): facts is FlakeJudgeFacts & { retries: FlakeIncidentRecordEvidence } =>
  facts.retries !== undefined && flakeIncidentMainInherited({ ...facts.retries, mainRed: facts.mainRed });

/** A flake-incident record this judge released: queued at `verify: auto` under its own proceed pin. */
function releasedFlake(task: Task, operatorReleases: ReadonlySet<string>): boolean {
  return isFlakeIncident(task) && task.status === "queued" && task.retirement === undefined && task.verify === "auto" &&
    !operatorReleases.has(task.id) && shardRelPath(task) !== undefined &&
    task.risk_ruling?.action === "proceed" && task.risk_ruling.pin === taskRulingPin(task);
}

/**
 * W1-T9694: a released flake-incident record is reconsidered once, on the first pass whose computed evidence
 * differs from what it was released on (W1-T8830's moved-input rule). Main-inherited, it is retired; else the
 * judge is asked again with the evidence, and only an escalation is landed. A record with no evidence read moved nothing.
 */
async function reconsiderReleasedFlakes(c: {
  ports: MachineJudgePorts;
  port: FlakeJudgeEvidencePort;
  plan: Plan;
  state: MachineJudgeState;
  report: MachineJudgeReport;
  records: Map<string, FamilyTrackRecord>;
  isMerged: (id: string) => boolean;
  policy: RiskPolicy;
  releasedFlakes: readonly Task[];
  released: ReadonlySet<string>;
  retries: ReadonlyMap<string, FlakeIncidentRecordEvidence>;
  retire: Retirement[];
}): Promise<Extract<MachineJudgement, { kind: "ruled" }>[]> {
  const ids = new Set(c.releasedFlakes.map((t) => t.id));
  c.state.flakeReleased = Object.fromEntries(Object.entries(c.state.flakeReleased ?? {}).filter(([id]) => ids.has(id)));
  const out: Extract<MachineJudgement, { kind: "ruled" }>[] = [];
  for (const task of c.releasedFlakes) {
    const r = c.retries.get(task.id);
    if (r === undefined) continue;
    const key = `${task.risk_ruling!.pin}:${JSON.stringify([r.recovered, r.alsoFailed, r.alsoFailedPrs, r.prs, r.baseShas])}`;
    if (c.state.flakeReleased[task.id] === key) continue;
    const facts = await flakeFacts(task, c.retries, c.port);
    if (mainInherited(facts)) {
      c.retire.push({ task, facts, key });
      continue;
    }
    const family = judgementFamily(task);
    if (!c.records.has(family)) c.records.set(family, familyRecordForPass(c.plan, family, c.isMerged, c.ports, c.state, c.released));
    const judged = await judgeMachineShard(task, c.records.get(family)!, { riskJudge: c.ports.riskJudge, policy: c.policy, clock: c.ports.clock, log: c.ports.log, evidence: flakeEvidenceLine(facts), ...codeRootFor(c.ports, task) });
    if (judged.kind === "unavailable") {
      c.report.unavailable.push(task.id);
      c.ports.log("machine_judge.unavailable", { task_id: task.id, reason: judged.reason, flake_reconsidered: true });
      continue;
    }
    c.ports.log("machine_judge.flake_reconsidered", { task_id: task.id, action: judged.ruling.action, verdict: judged.ruling.verdict, main_red: facts.mainRed });
    if (judged.ruling.action === "escalate") out.push(judged);
    else c.state.flakeReleased[task.id] = key;
  }
  return out;
}

/**
 * W1-T10371: the decision each of `candidates` gets from the operator's four mechanical rulings, read through the
 * port. Only a record a rule DECIDES (retire, release or hold) is returned: an escalation, an undecidable record
 * and a record whose family has no symptom reader keep today's judge path. A release applies only to a parked
 * (`verify: human`) record, which is what `approveParkedTask` releases. Nothing is written; the caller records.
 * A port that cannot be read decides nothing, since a rule applied on unread evidence would answer for the operator.
 */
export function mechanicalDecisions(c: {
  port: MechanicalPort;
  plan: Plan;
  candidates: readonly Task[];
  /** W1-T12838: released queued machine records, for which only rule 2's retirement is read ({@link queuedStoppedCauseRuling}). */
  queued?: readonly Task[];
  released: ReadonlySet<string>;
  isMerged: (id: string) => boolean;
  log: MachineJudgePorts["log"];
  /** W1-T19023: when each running rule-4 hold began, ISO-8601, and now. Absent: no hold ends by its age. */
  holds?: { since: Readonly<Record<string, string>>; nowMs: number };
}): Map<string, MechanicalDecision> {
  const decisions = new Map<string, MechanicalDecision>();
  const live = c.plan.tasks.filter((t) => t.status === "queued" && t.verify === "human" && t.retirement === undefined);
  let read: ReturnType<MechanicalPort["read"]>;
  try {
    read = c.port.read([...new Set([...live, ...c.candidates, ...(c.queued ?? [])])]);
  } catch (e) {
    c.log("machine_judge.mechanical_unavailable", { reason: `the rules' evidence is unreadable: ${String((e as Error)?.message ?? e)}` });
    return decisions;
  }
  const readings = new Map<string, SymptomReading | undefined>();
  const reading = (t: Task): SymptomReading | undefined => {
    if (!readings.has(t.id)) {
      try {
        readings.set(t.id, read.symptom(t));
      } catch (e) {
        c.log("machine_judge.mechanical_unavailable", { task_id: t.id, reason: `its symptom is unreadable: ${String((e as Error)?.message ?? e)}` });
        readings.set(t.id, undefined);
      }
    }
    return readings.get(t.id);
  };
  const familyCounts = new Map<string, number[]>();
  const countsOf = (family: string): number[] => {
    if (!familyCounts.has(family)) familyCounts.set(family, live.filter((t) => machineFamily(t) === family).flatMap((t) => reading(t)?.count ?? []));
    return familyCounts.get(family)!;
  };
  // W1-T12838: a released (`verify: auto`) record can be dispatched at any moment, so a rule retires it only while no
  // claim, run or pull request is live for it, and a rule-2 zero only across a window its reader's corpus covers.
  const retirable = (task: Task, ruling: MechanicalDecision): boolean => {
    if (task.verify === "human" || ruling.verdict !== "retire") return true;
    let busy: string | undefined;
    if (ruling.rule === 2 && !corpusCoversWindow(reading(task) ?? { windowMs: 0 })) busy = "its symptom reading does not cover the rule's whole window";
    else {
      try {
        busy = read.activity === undefined ? "no reader says whether it is claimed, in flight or has an open pull request" : read.activity(task);
      } catch (e) {
        busy = `its claims, runs and pull requests are unreadable: ${String((e as Error)?.message ?? e)}`;
      }
    }
    if (busy !== undefined) c.log("machine_judge.mechanical_skipped", { task_id: task.id, rule: ruling.rule, reason: busy });
    return busy === undefined;
  };
  for (const task of c.candidates) {
    const since = c.holds?.since[task.id];
    const ruling = mechanicalRuling(task, {
      operatorReleased: c.released.has(task.id), shipped: c.isMerged(task.id), declined: read.declined(task), symptom: reading(task),
      familyCounts: countsOf(machineFamily(task)), ...(since === undefined ? {} : { hold: { sinceMs: Date.parse(since), nowMs: c.holds!.nowMs } }),
    });
    if (!isMechanicalDecision(ruling)) continue;
    if (ruling.verdict === "release" && task.verify !== "human") continue;
    if (!retirable(task, ruling)) continue;
    decisions.set(task.id, ruling);
  }
  for (const task of c.queued ?? []) {
    if (decisions.has(task.id)) continue;
    const ruling = queuedStoppedCauseRuling(task, {
      operatorReleased: c.released.has(task.id), shipped: c.isMerged(task.id), declined: read.declined(task), symptom: reading(task), familyCounts: [],
    });
    if (ruling !== undefined && retirable(task, ruling)) decisions.set(task.id, ruling);
  }
  return decisions;
}

/**
 * W1-T19023: the starts of the holds still running. A hold ends when its record is released, retired, gone, escalated
 * after the hold began, or edited into what rule 4 may not hold; a pass that could not read the record ends nothing.
 * A start that is unreadable or in the future is dropped, so the hold begins again and is ledgered again.
 */
function runningHolds(c: {
  state: MachineJudgeState;
  plan: Plan;
  released: ReadonlySet<string>;
  /** True for a record this pass's plan may lack because it was not read or is held out. */
  unread: (id: string) => boolean;
  nowMs: number;
}): Record<string, string> {
  return Object.fromEntries(Object.entries(c.state.mechanicalHeldSince ?? {}).filter(([id, since]) => {
    if (!(Date.parse(since) <= c.nowMs)) return false;
    const task = c.plan.byId.get(id);
    if (task === undefined) return c.unread(id);
    if (c.released.has(id) || !(needsMachineJudgement(task) || parkedEscalation(task)) || mechanicalEscalation(task) !== undefined) return false;
    return !(task.risk_ruling?.action === "escalate" && Date.parse(task.risk_ruling.judged_at) > Date.parse(since));
  }));
}

/**
 * W1-T10371: apply the rules to every record this pass would judge or re-ask (a due record or a parked
 * escalation), BEFORE any model is asked. Each decision is ledgered as `machine_judge.mechanical_ruling`; a
 * hold only when it begins or its symptom count moved, so a quiet record is not re-recorded every pass.
 * W1-T12838: rule 2 also re-measures every released machine record still waiting in the queue, unless the operator
 * declined the judge PR that retired it at its current pin.
 */
function decideMechanically(c: {
  ports: MachineJudgePorts;
  plan: Plan;
  state: MachineJudgeState;
  released: ReadonlySet<string>;
  reapproval: ReadonlySet<string>;
  excluded: ReadonlySet<string>;
  due: readonly Task[];
  isMerged: (id: string) => boolean;
  unread: (id: string) => boolean;
}): Map<string, MechanicalDecision> {
  if (c.ports.mechanical === undefined) return new Map();
  const since = runningHolds({ ...c, nowMs: c.ports.clock.now() });
  const dueIds = new Set(c.due.map((t) => t.id));
  const candidates = c.plan.tasks.filter((t) =>
    !c.reapproval.has(t.id) && (dueIds.has(t.id) || parkedEscalation(t, c.released)) &&
    !c.excluded.has(judgementFamily(t)) && shardRelPath(t) !== undefined &&
    !(t.risk_ruling !== undefined && c.state.declined?.[t.id] === t.risk_ruling.pin));
  const candidateIds = new Set(candidates.map((t) => t.id));
  const queued = c.plan.tasks.filter((t) =>
    !candidateIds.has(t.id) && !c.reapproval.has(t.id) && releasedQueuedMachineTask(t, c.released) &&
    !c.excluded.has(judgementFamily(t)) && c.state.declined?.[t.id] !== taskRulingPin(t));
  const decisions = mechanicalDecisions({ port: c.ports.mechanical, plan: c.plan, candidates, queued, released: c.released, isMerged: c.isMerged, log: c.ports.log,
    holds: { since, nowMs: c.ports.clock.now() } });
  const held: Record<string, number> = {};
  let began = false;
  for (const [id, decision] of decisions) {
    if (decision.verdict === "hold") {
      held[id] = decision.count ?? 0;
      if (since[id] !== undefined && c.state.mechanicalHeld?.[id] === held[id]) continue;
      began ||= since[id] === undefined;
      since[id] ??= c.ports.clock.iso();
    }
    c.ports.log("machine_judge.mechanical_ruling", {
      task_id: id, ...mechanicalRulingRow(decision), ...(decision.count === undefined ? {} : { count: decision.count }),
      ...(decision.verdict === "hold" ? { held_since: since[id] } : decision.heldMs === undefined ? {} : { held_ms: decision.heldMs }),
    });
  }
  c.state.mechanicalHeld = held;
  c.state.mechanicalHeldSince = since;
  // A new start is saved at once: a pass that dies in a later model call must not begin the window again.
  if (began) writeAtomic(join(c.ports.stateDir, MACHINE_JUDGE_STATE_FILE), JSON.stringify(c.state) + "\n");
  return decisions;
}

export function staleRulingWithdrawalComment(stale: { id: string; pin: string; main_pin: string | null }[]): string {
  return "Withdrawing stale machine-filing rulings after origin/main changed:\n" +
    stale.map((r) => `${r.id}: ruling pin ${r.pin}; main pin ${r.main_pin ?? "removed"}`).join("\n");
}

/** W1-T11388: what the sweep gives the judge's withdraw for a CONFLICTED judge PR. */
export interface ConflictedJudgePrPorts {
  stateDir: string;
  prUrl: string;
  /** origin/main's text for each path (a path main no longer has is absent from the map). */
  readMain: (paths: string[]) => Promise<Map<string, string>>;
  closePr: (prUrl: string, comment: string) => Promise<void>;
  log: (step: string, fields: Record<string, unknown>) => void;
}

/**
 * W1-T11388: a conflicted judge PR whose ruled record moved on main can never pass a plan-scoped conflict round
 * (machine-author-verify refuses any merge carrying the stale pin), so it takes the judge's own withdraw: the PR is
 * closed with the stale-ruling comment, the pending entry and its rulings are cleared, and the judge re-rules on its
 * next pass. No strike is spent and nothing escalates. A PR the judge state does not name as pending, or whose
 * rulings all still match main, is `{ withdrawn: false }` and keeps the caller's round.
 */
export async function withdrawStaleConflictedJudgePr(ports: ConflictedJudgePrPorts): Promise<{ withdrawn: false } | { withdrawn: true; stale: { id: string; pin: string; main_pin: string | null }[] }> {
  const statePath = join(ports.stateDir, MACHINE_JUDGE_STATE_FILE);
  const state = readState(statePath);
  const pending = state.pending;
  if (pending === undefined || pending.prUrl !== ports.prUrl || pending.records === undefined || pending.records.length === 0) return { withdrawn: false };
  const stale = staleRulingPins(pending.records, await ports.readMain(pending.records.map((r) => r.relPath).filter(Boolean)));
  if (stale.length === 0) return { withdrawn: false };
  await ports.closePr(pending.prUrl, staleRulingWithdrawalComment(stale));
  ports.log("machine_judge.withdrawn", { pr_url: pending.prUrl, stale, reason: "conflict-stale-pin" });
  for (const id of pending.ids) delete state.rulings?.[id];
  state.pending = undefined;
  writeAtomic(statePath, JSON.stringify(state) + "\n");
  return { withdrawn: true, stale };
}

/** One pass: rule on every unjudged or stale machine record, then land or write the rewrites. */
export async function runMachineFilingJudge(ports: MachineJudgePorts): Promise<MachineJudgeReport> {
  const statePath = join(ports.stateDir, MACHINE_JUDGE_STATE_FILE);
  const state = readState(statePath);
  const report: MachineJudgeReport = { proceeded: [], escalated: [], unavailable: [], refused: [], failed: [], settled: [] };
  if (state.waitingLanding) {
    const w = state.waitingLanding;
    const staged = stagedTaskFiles(w.stateRoot).filter((f) => w.paths.includes(f.relPath));
    if (staged.some((f) => f.prUrl === undefined)) {
      ports.log("machine_judge.landing_waits", { ids: w.ids, paths: w.paths, since: w.since });
      return { ...report, waiting: w.ids };
    }
    state.waitingLanding = undefined;
    const prUrl = staged[0]?.prUrl;
    if (prUrl !== undefined) {
      state.pending = { prUrl, ids: w.ids, ...(w.records ? { records: w.records } : {}), ...(w.repoRoot ? { repoRoot: w.repoRoot } : {}) };
      ports.log("machine_judge.landing_carried", { landing_pr: prUrl, ids: w.ids });
    } else ports.log("machine_judge.landing_left_queue", { ids: w.ids, paths: w.paths });
    writeAtomic(statePath, JSON.stringify(state) + "\n");
  }
  if (state.pending) {
    const pr = ports.prState?.(state.pending.prUrl) ?? "unknown";
    if (pr === "open" || pr === "unknown") {
      const pendingPlan = await ports.plan();
      const records = state.pending.records ?? state.pending.ids.map((id) => ({
        id, relPath: shardRelPath(pendingPlan.byId.get(id) ?? {}) ?? "",
        pin: state.rulings?.[id]?.pin ?? "unknown", sourcePin: state.rulings?.[id]?.pin ?? "unknown",
      }));
      const source = pendingPlan.tasks.find((t) => t.sourcePath !== undefined)?.sourcePath;
      const root = state.pending.repoRoot ?? (source === undefined ? undefined : dirname(dirname(dirname(source))));
      if (root === undefined) throw new Error("machine judge: pending PR has no merge-target checkout");
      const stale = staleRulingPins(records, mainRecords(root, records.map((r) => r.relPath).filter(Boolean)));
      if (stale.length > 0) {
        const comment = staleRulingWithdrawalComment(stale);
        ghExec(["pr", "close", state.pending.prUrl, "--comment", comment], { encoding: "utf8", stdio: "pipe" });
        ports.log("machine_judge.withdrawn", { pr_url: state.pending.prUrl, stale });
        for (const id of state.pending.ids) delete state.rulings?.[id];
        state.pending = undefined;
        writeAtomic(statePath, JSON.stringify(state) + "\n");
        return report;
      }
      ports.log("machine_judge.waiting", { pr_url: state.pending.prUrl });
      return report;
    }
    if (pr === "closed") {
      const plan = await ports.plan();
      state.declined ??= {};
      for (const id of state.pending.ids) {
        const t = plan.byId.get(id);
        if (t) {
          state.declined[id] = taskRulingPin(t);
          (state.operatorDeclined ??= {})[id] = ports.clock.iso();
          delete state.mechanicalHeldSince?.[id];
        }
      }
    }
    state.pending = undefined;
  }

  const fullPlan = await ports.plan();
  // W1-T15246: an ops-only record is held out of everything below: no candidate, ruling, settlement, escalation or landing.
  const heldIds = ports.opsHeld?.() ?? new Set<string>();
  const heldCount = fullPlan.tasks.filter((t) => heldIds.has(t.id)).length;
  const plan: Plan = heldCount === 0 ? fullPlan : (() => {
    const tasks = fullPlan.tasks.filter((t) => !heldIds.has(t.id));
    return { tasks, byId: new Map(tasks.map((t) => [t.id, t])) };
  })();
  if (heldCount > 0) report.opsHeld = heldCount;
  const merged = ports.isMerged === undefined ? await mergedTasksForPass(plan, ports.log) : undefined;
  // An unreadable history contributes no credit and satisfies no dependency; its diagnostic names the repair.
  const isMerged = ports.isMerged ?? ((id: string) => merged?.has(id) === true);
  const excluded = new Set(ports.excludeFamilies ?? []);
  const releaseEvidence = qualifyReleaseEvidence(ports.releaseLedgerLines?.() ?? [], ports.operatorReleases?.() ?? readOperatorReleaseRecords(ports.stateDir), releaseContractPins(plan.tasks));
  if (releaseEvidence.unknownHistory) throw new Error("operator release history is unreadable: malformed ledger record");
  // W1-T14721: the durable file at ports.stateDir is the one the production operatorReleases port reads; a pass re-records
  // its legacy-formula releases once, after they qualified, so the next re-rank finds the current pin.
  const rerecorded = reRecordLegacyOperatorReleasePins(ports.stateDir, plan.byId);
  if (rerecorded.length > 0) report.rerecorded = rerecorded;
  for (const task of plan.tasks) if (operatorReleaseContractChanged(task) && releaseEvidence.authors.get(task.id) !== "operator") releaseEvidence.reapproval.add(task.id);
  // W1-T17918: the judge rules afresh on a machine record whose approval only the fleet's own amendment voided. The old
  // approval releases nothing: the record is judged like any other, and an escalation still waits for the operator.
  const voidedApprovals = releaseEvidence.reapproval.size === 0 ? new Map<string, ScopeVoidedApproval>() : readScopeVoidedApprovals(ports.stateDir);
  for (const id of [...releaseEvidence.reapproval]) {
    const task = plan.byId.get(id);
    const voided = voidedApprovals.get(id);
    if (task?.author_class !== "machine" || voided === undefined || isRulingShaped(task) || operatorReleaseContractChanged(task) ||
        !releasePinMatches(task, voided.amended_pin)) continue;
    releaseEvidence.reapproval.delete(id);
    if (state.approvalVoided?.[id] === voided.amended_pin) continue;
    (state.approvalVoided ??= {})[id] = voided.amended_pin;
    ports.log("machine_judge.approval_voided", { task_id: id, voided_pin: voided.voided_pin, amended_pin: voided.amended_pin,
      amendment_url: voided.amendment_url, reason: "the fleet's own scope amendment changed the approved contract; the judge rules on it afresh" });
  }
  const priorReapproval = new Set(state.operatorReapprovalRequired ?? []);
  state.operatorReapprovalRequired = [...releaseEvidence.reapproval].sort();
  const released = new Set([...releaseEvidence.authors].filter(([, author]) => author === "operator").map(([id]) => id));
  for (const id of releaseEvidence.reapproval) if (!priorReapproval.has(id) && plan.byId.get(id)?.verify === "human") {
    ports.log("machine_judge.reapproval_required", { task_id: id, reason: "operator release is unpinned or the contract changed; explicit reapproval required" });
  }
  const due = plan.tasks.filter(
    (t) =>
      !releaseEvidence.reapproval.has(t.id) && needsMachineJudgement(t, released) &&
      // W1-T10348: a release is masked only by a settled RELEASE; a settled escalation is what it overrules.
      (released.has(t.id)
        ? !releasePinMatches(t, (state.settledReleases ?? {})[t.id]) && !releasePinMatches(t, (state.refusedReleases ?? {})[t.id])
        : state.settled?.[t.id] !== taskRulingPin(t) && !excluded.has(judgementFamily(t)) && state.declined?.[t.id] !== taskRulingPin(t)),
  );
  const policy = ports.riskPolicy?.() ?? DEFAULT_RISK_POLICY;
  const dueIds = new Set(due.map((t) => t.id));
  state.rulings = Object.fromEntries(
    Object.entries(state.rulings ?? {}).filter(([id, c]) => dueIds.has(id) && c.pin === taskRulingPin(plan.byId.get(id)!)),
  );
  // Kept only while the plan still reads the record at the pin it was settled at.
  state.settled = Object.fromEntries(
    Object.entries(state.settled ?? {}).filter(([id, pin]) => {
      const t = plan.byId.get(id);
      return t !== undefined && pin === taskRulingPin(t);
    }),
  );
  state.settledReleases = Object.fromEntries(
    Object.entries(state.settledReleases ?? {}).filter(([id, pin]) => {
      const t = plan.byId.get(id);
      return t !== undefined && releasePinMatches(t, pin);
    }),
  );
  state.refusedReleases = Object.fromEntries(
    Object.entries(state.refusedReleases ?? {}).filter(([id, pin]) => {
      const t = plan.byId.get(id);
      return t !== undefined && releasePinMatches(t, pin);
    }),
  );
  const records = new Map<string, FamilyTrackRecord>();
  const ruled: Extract<MachineJudgement, { kind: "ruled" }>[] = [];
  // W1-T10371: the operator's four rulings come first; a record a rule decides is never judged or re-asked.
  const opsUnread = ports.ops?.().refusal !== undefined;
  const decisions = decideMechanically({ ports, plan, state, released, reapproval: releaseEvidence.reapproval, excluded, due, isMerged,
    unread: (id) => opsUnread || heldIds.has(id) });
  const mechRetire: { task: Task; decision: MechanicalDecision }[] = [];
  for (const [id, decision] of decisions) {
    const task = plan.byId.get(id)!;
    if (decision.verdict === "retire") mechRetire.push({ task, decision });
    else if (decision.verdict === "hold") (report.held ??= []).push(id);
    else {
      const family = judgementFamily(task);
      if (!records.has(family)) records.set(family, familyRecordForPass(plan, family, isMerged, ports, state, released));
      ruled.push({
        kind: "ruled", task, bar: 0, record: records.get(family)!, byRule: decision,
        ruling: { verdict: RULE_3_LOW_PRIVILEGE, action: "proceed", confidence: 1, reasons: [`${mechanicalRuleName(decision.rule)}: ${decision.evidence}`], judgedAt: ports.clock.iso() },
      });
    }
  }
  // W1-T9694: a flake-incident record is judged with the harness's retry and main-health facts, and one the
  // gardener's own classifier reads as main-inherited is retired rather than asked about.
  const flakePort = ports.flakeEvidence;
  const releasedFlakes = flakePort === undefined ? [] : plan.tasks.filter((t) => releasedFlake(t, released));
  const undecided = due.filter((t) => !decisions.has(t.id));
  const judgedNow = undecided.slice(0, ports.limit ?? undecided.length);
  const flakeTasks = [...judgedNow.filter((t) => isFlakeIncident(t) && !released.has(t.id)), ...releasedFlakes];
  const retries = flakePort !== undefined && flakeTasks.length > 0 ? flakePort.retries(flakeTasks) : new Map<string, FlakeIncidentRecordEvidence>();
  const retire: Retirement[] = [];
  for (const task of judgedNow) {
    const family = judgementFamily(task);
    if (!records.has(family)) records.set(family, familyRecordForPass(plan, family, isMerged, ports, state, released));
    let flakeLine: string | undefined;
    if (flakePort !== undefined && isFlakeIncident(task) && !released.has(task.id)) {
      const facts = await flakeFacts(task, retries, flakePort);
      if (mainInherited(facts)) {
        retire.push({ task, facts });
        continue;
      }
      flakeLine = flakeEvidenceLine(facts);
    }
    const cached = state.rulings[task.id];
    const judged: MachineJudgement = released.has(task.id)
      ? {
          kind: "ruled", task, bar: 0, record: records.get(family)!, byOperator: true,
          ruling: { verdict: "operator", action: "proceed", confidence: 1, reasons: ["released by the operator with rmd approve"], judgedAt: ports.clock.iso() },
        }
      : cached !== undefined
        ? { kind: "ruled", task, bar: cached.bar, record: records.get(family)!, ruling: cached.ruling }
        : await judgeMachineShard(task, records.get(family)!, { riskJudge: ports.riskJudge, policy, clock: ports.clock, log: ports.log, ...(flakeLine ? { evidence: flakeLine } : {}), ...codeRootFor(ports, task) });
    if (judged.kind === "unavailable") {
      report.unavailable.push(task.id);
      ports.log("machine_judge.unavailable", { task_id: task.id, reason: judged.reason });
      continue;
    }
    ruled.push(judged);
    if (cached !== undefined) {
      ports.log("machine_judge.reused", { task_id: task.id, action: judged.ruling.action, pin: cached.pin });
      continue;
    }
    if (!judged.byOperator) {
      state.rulings[task.id] = { pin: taskRulingPin(task), ruling: judged.ruling, bar: judged.bar };
      // W1-T17676: saved as it is made. A pass is a model call per record and can outlast a daemon handoff, which ends
      // it before landing (2026-12-21: two passes of ~11 min died at the 15:42Z and 16:37Z handoffs, no ruling saved).
      // The next pass reuses each saved ruling whose pin still matches (machine_judge.reused) and reaches landing.
      writeAtomic(statePath, JSON.stringify(state) + "\n");
    }
    ports.log("machine_judge.ruled", {
      task_id: task.id,
      action: judged.ruling.action,
      verdict: judged.ruling.verdict,
      confidence: judged.ruling.confidence,
      confidence_bar: judged.bar,
      family: judged.record.family,
      family_mean: judged.record.mean,
      reasons: judged.ruling.reasons,
    });
  }
  const withdraw = unansweredEscalations({ ports, plan, state, released, excluded }).filter((w) => !decisions.has(w.task.id));
  const reasks = await reaskParkedEscalations({
    ports, plan, state, report, records, released, reapproval: releaseEvidence.reapproval, excluded, isMerged, policy,
    room: ports.limit === undefined ? Infinity : ports.limit - undecided.length, withdrawing: new Set(withdraw.map((w) => w.task.id)),
    decided: new Set(decisions.keys()),
  });
  ruled.push(...[...reasks.values()].map((r) => r.judged));
  if (flakePort !== undefined) {
    ruled.push(...await reconsiderReleasedFlakes({ ports, port: flakePort, plan, state, report, records, isMerged, policy, releasedFlakes, released, retries, retire }));
  }
  // Persisted before landing, so a landing that throws never costs these rulings again.
  writeAtomic(statePath, JSON.stringify(state) + "\n");
  // W1-T14656: one landing PR carries one repository. The public records land first; the ops records' rewrites land on
  // a pass with no public rewrite, through the ops workspace, and wait (their rulings kept in `state.rulings`) otherwise.
  const opsRead = ports.ops?.();
  if (opsRead?.refusal !== undefined) report.opsRefusal = opsRead.refusal;
  const opsIds = opsRead?.ids ?? new Set<string>();
  const ofGroup = (items: { task: Task }[], ops: boolean): void => {
    for (let i = items.length - 1; i >= 0; i--) if (opsIds.has(items[i]!.task.id) !== ops) items.splice(i, 1);
  };
  const drops = riskStopWithdrawals((await ports.riskStopDrops?.()) ?? [], plan, state).filter((d) => !decisions.has(d.task.id) &&
    ![...ruled, ...retire, ...withdraw].some((other) => other.task.id === d.task.id));
  const work = [...ruled, ...retire, ...withdraw, ...mechRetire, ...drops];
  if (work.some(({ task }) => !opsIds.has(task.id)) && ports.writeRoot === undefined && ports.openWorkspace === undefined) {
    throw new Error("machine judge: neither a workspace nor a write root was supplied");
  }
  state.landingDue = Object.fromEntries(work.map(({ task }) => {
    const pin = taskRulingPin(task);
    const prior = state.landingDue?.[task.id];
    const since = prior?.pin === pin ? prior.since : state.rulings?.[task.id]?.ruling.judgedAt ?? ports.clock.iso();
    return [task.id, { pin, since }];
  }));
  writeAtomic(statePath, JSON.stringify(state) + "\n");
  const ready = (ops: boolean): boolean => {
    const group = work.filter(({ task }) => opsIds.has(task.id) === ops);
    // A silence-policy withdrawal is already at its deadline; waiting for company cannot extend it.
    return group.length > 0 && (ports.writeRoot !== undefined || group.length >= 5 ||
      withdraw.some(({ task }) => opsIds.has(task.id) === ops) ||
      group.some(({ task }) => Date.parse(state.landingDue![task.id]!.since) + 6 * 60 * 60 * 1000 <= ports.clock.now()));
  };
  const publicWork = ready(false);
  const opsWithdraw = withdraw.some(({ task }) => opsIds.has(task.id));
  const publicWithdraw = withdraw.some(({ task }) => !opsIds.has(task.id));
  const landingOps = (!publicWork || (opsWithdraw && !publicWithdraw)) && ready(true) &&
    ports.openOpsWorkspace !== undefined && ports.writeRoot === undefined;
  if (!publicWork && !landingOps) return report;
  for (const items of [ruled, retire, withdraw, mechRetire, drops] as { task: Task }[][]) ofGroup(items, landingOps);
  if (ruled.length === 0 && retire.length === 0 && withdraw.length === 0 && mechRetire.length === 0 && drops.length === 0) return report;

  const ws = landingOps ? await ports.openOpsWorkspace!() : ports.writeRoot === undefined ? await ports.openWorkspace?.() : undefined;
  const root = ports.writeRoot ?? ws?.root;
  // An ops record's declared files are public code, which the ops checkout does not hold.
  const codeRoot = landingOps ? ports.codeRoot ?? root : root;
  if (root === undefined) throw new Error("machine judge: neither a workspace nor a write root was supplied");
  try {
    let landed: (RulingPins & { action: string })[] = [];
    for (const { task, facts, key } of retire) {
      try {
        const relPath = shardRelPath(task)!;
        const text = readFileIfExists(join(root, relPath));
        const out = text === undefined ? { refused: `${relPath} is absent from the landing tree` } : renderRetiredShard(text, relPath, flakeRetirementReason(facts, ports.clock.iso()));
        if (key !== undefined) (state.flakeReleased ??= {})[task.id] = key;
        if ("refused" in out) {
          (state.declined ??= {})[task.id] = taskRulingPin(task);
          report.refused.push(task.id);
          ports.log("machine_judge.refused", { task_id: task.id, reason: out.refused, main_inherited: true });
          continue;
        }
        writeAtomic(join(root, relPath), out.contents);
        landed.push({ id: task.id, relPath, pin: taskRulingPin(shardRecord(out.contents, relPath)), sourcePin: taskRulingPin(shardRecord(text!, relPath)), action: "retire" });
        (report.retired ??= []).push(task.id);
        const r = facts.retries;
        // The row W1-T9551's main-health rung reads, so the red is routed where a new main-inherited one is.
        ports.log(FLAKE_INCIDENT_MAIN_INHERITED_STEP, {
          origin: task.origin, file: r.file, title: r.title, prs: r.prs, prs_count: r.prs.length, runs: r.runs, base_shas: r.baseShas,
          main_red: facts.mainRed, ...(facts.mainRedBaseSha ? { main_red_base_sha: facts.mainRedBaseSha } : {}), also_failed: r.alsoFailed,
          route: "main-health", task_id: task.id, source: "machine-judge",
        });
        ports.log("machine_judge.main_inherited", { task_id: task.id, origin: task.origin, recovered: r.recovered, also_failed: r.alsoFailed, main_red: facts.mainRed });
      } catch (e) {
        report.failed.push(task.id);
        ports.log("machine_judge.record_failed", { task_id: task.id, error: String((e as Error)?.message ?? e) });
      }
    }
    for (const { task, decision } of mechRetire) {
      try {
        const relPath = shardRelPath(task)!;
        const text = readFileIfExists(join(root, relPath));
        const out = text === undefined
          ? { refused: `${relPath} is absent from the landing tree` }
          : taskRulingPin(shardRecord(text, relPath)) !== taskRulingPin(task)
          ? { refused: `${task.id} changed since the rules read it` }
          : renderRetiredShard(text, relPath, mechanicalRetirementReason(decision, ports.clock.iso()));
        if ("refused" in out) {
          (state.declined ??= {})[task.id] = taskRulingPin(task);
          report.refused.push(task.id);
          ports.log("machine_judge.refused", { task_id: task.id, reason: out.refused, mechanical_rule: decision.rule });
          continue;
        }
        writeAtomic(join(root, relPath), out.contents);
        landed.push({ id: task.id, relPath, pin: taskRulingPin(shardRecord(out.contents, relPath)), sourcePin: taskRulingPin(shardRecord(text!, relPath)), action: "rule-retire" });
        (report.retired ??= []).push(task.id);
      } catch (e) {
        report.failed.push(task.id);
        ports.log("machine_judge.record_failed", { task_id: task.id, error: String((e as Error)?.message ?? e) });
      }
    }
    for (const w of withdraw) {
      const { task } = w;
      try {
        const relPath = shardRelPath(task)!;
        const text = readFileIfExists(join(root, relPath));
        const out = text === undefined
          ? { refused: `${relPath} is absent from the landing tree` }
          : taskRulingPin(shardRecord(text, relPath)) !== taskRulingPin(task)
          ? { refused: `${task.id} changed since its unanswered escalation was read` }
          : renderRetiredShard(text, relPath, unansweredWithdrawalReason(w, ports.clock.iso()), "withdrawn");
        if ("refused" in out) {
          (state.declined ??= {})[task.id] = taskRulingPin(task);
          report.refused.push(task.id);
          ports.log("machine_judge.refused", { task_id: task.id, reason: out.refused, unanswered: true });
          continue;
        }
        writeAtomic(join(root, relPath), out.contents);
        landed.push({ id: task.id, relPath, pin: taskRulingPin(shardRecord(out.contents, relPath)), sourcePin: taskRulingPin(shardRecord(text!, relPath)), action: "withdraw" });
        (report.withdrawn ??= []).push(task.id);
        (state.unansweredWithdrawn ??= {})[task.id] = ports.clock.iso();
        ports.log("machine_judge.unanswered_withdrawn", {
          task_id: task.id, family: judgementFamily(task), age_days: w.ageDays, age_band: w.band,
          withdraw_after_days: MACHINE_JUDGE_UNANSWERED_WITHDRAW_DAYS, escalated_at: w.escalatedAt, retirement: "withdrawn",
        });
      } catch (e) {
        report.failed.push(task.id);
        ports.log("machine_judge.record_failed", { task_id: task.id, error: String((e as Error)?.message ?? e) });
      }
    }
    for (const w of drops) {
      const { task } = w;
      try {
        const relPath = shardRelPath(task)!;
        const text = readFileIfExists(join(root, relPath));
        // A successor in the other catalog is named in the reason alone: this catalog's plan could not resolve its id.
        const supersededBy = w.successor !== undefined && opsIds.has(w.successor.id) === opsIds.has(task.id) ? w.successor.id : undefined;
        const out = text === undefined ? { refused: `${relPath} is absent from the landing tree` }
          : renderRetiredShard(text, relPath, riskStopWithdrawalReason(w, ports.clock.iso()), "withdrawn", supersededBy);
        if ("refused" in out) {
          (state.declined ??= {})[task.id] = taskRulingPin(task);
          report.refused.push(task.id);
          ports.log("machine_judge.refused", { task_id: task.id, reason: out.refused, risk_stop: true });
          continue;
        }
        writeAtomic(join(root, relPath), out.contents);
        landed.push({ id: task.id, relPath, pin: taskRulingPin(shardRecord(out.contents, relPath)), sourcePin: taskRulingPin(shardRecord(text!, relPath)), action: "risk-stop-drop" });
        (state.riskStopDropped ??= {})[task.id] = ports.clock.iso();
        (report.withdrawn ??= []).push(task.id);
      } catch (e) {
        report.failed.push(task.id);
        ports.log("machine_judge.record_failed", { task_id: task.id, error: String((e as Error)?.message ?? e) });
      }
    }
    for (const r of ruled) {
      try {
        const relPath = shardRelPath(r.task)!;
        const text = readFileIfExists(join(root, relPath));
        const judgedPin = taskRulingPin({ ...r.task, verify: "auto" });
        const admission = { plan, isMerged: (t: Task) => isMerged(t.id), pathExists: (p: string) => existsSync(join(codeRoot!, p)),
          releasesByRule: ws !== undefined && r.byRule !== undefined };
        let out = text === undefined
          ? { refused: `${relPath} is absent from the landing tree` }
          : r.byOperator && operatorReleasePin(shardRecord(text, relPath)) !== operatorReleasePin(r.task)
          ? { refused: `${r.task.id} operator-approved contract changed before landing` }
          : renderRuledShard(text, relPath, judgedPin, r.ruling, plan.byId, admission);
        if (text !== undefined && "refused" in out && out.lint && !r.byOperator && r.byRule === undefined) {
          // A proceed the record cannot honour is BROKEN, which is the operator's to see: park it,
          // pinned, with the reason, rather than re-asking the judge every pass.
          r.ruling = { ...r.ruling, action: "escalate", reasons: [...r.ruling.reasons, `the judge said proceed, but ${out.refused}`] };
          out = renderRuledShard(text, relPath, judgedPin, r.ruling, plan.byId, admission);
        }
        const reask = reasks.get(r.task.id);
        if (reask !== undefined) {
          // A re-ask counts as a flip only if it lands changed. If the record cannot honour a proceed,
          // it stays parked under its current pin, and nothing is rewritten.
          const held = r.ruling.action === "escalate";
          noteReask(state, reask, !held);
          if (held) {
            ports.log("machine_judge.reask_held", { task_id: r.task.id, reason: r.ruling.reasons.at(-1) });
            continue;
          }
        }
        if ("refused" in out) {
          // Settled by the record's pin, so an unchanged record is not re-judged every pass. A release
          // bypasses `declined`, so it is settled in its own map and told to the operator once.
          if (r.byOperator) {
            (state.refusedReleases ??= {})[r.task.id] = operatorReleasePin(r.task);
            ports.stageProposal(refusedReleaseProposal(r.task, out.refused));
          } else (state.declined ??= {})[r.task.id] = taskRulingPin(r.task);
          report.refused.push(r.task.id);
          ports.log("machine_judge.refused", { task_id: r.task.id, reason: out.refused, ...(r.byOperator ? { operator_release: true } : {}) });
          continue;
        }
        const pin = shardRecord(out.contents, relPath).risk_ruling!.pin;
        if (out.contents === text || (r.byOperator && withoutJudgedAt(out.contents) === withoutJudgedAt(text!))) {
          // Main already carries this ruling: the daemon's plan lags the landing tree, so landing it
          // again commits nothing or only a timestamp. Settled by its pin instead (W1-T5359, W1-T5406).
          delete state.rulings[r.task.id];
          state.settled[r.task.id] = taskRulingPin(r.task);
          if (r.byOperator) (state.settledReleases ??= {})[r.task.id] = operatorReleasePin(r.task);
          report.settled.push(r.task.id);
          ports.log("machine_judge.already_landed", { task_id: r.task.id, pin });
          continue;
        }
        if (r.byRule !== undefined) {
          // Rule 3's release row goes through approveParkedTask, every guard standing (a risk: high record is refused).
          // It is written only once the shard renders, so a refused rewrite leaves no release behind.
          const wrote = ports.mechanical!.release(r.task, mechanicalReleaseProvenance(r.byRule));
          if (wrote.code !== 0 || wrote.released !== true) {
            (state.declined ??= {})[r.task.id] = taskRulingPin(r.task);
            report.refused.push(r.task.id);
            ports.log("machine_judge.refused", { task_id: r.task.id, reason: wrote.message, mechanical_rule: r.byRule.rule });
            continue;
          }
        }
        writeAtomic(join(root, relPath), out.contents);
        if (releasedFlakes.some((task) => task.id === r.task.id)) {
          const evidence = retries.get(r.task.id)!;
          (state.flakeReleased ??= {})[r.task.id] = `${r.task.risk_ruling!.pin}:${JSON.stringify([evidence.recovered, evidence.alsoFailed, evidence.alsoFailedPrs, evidence.prs, evidence.baseShas])}`;
        }
        landed.push({ id: r.task.id, relPath, pin, sourcePin: taskRulingPin(shardRecord(text!, relPath)), action: r.ruling.action,
          ...(r.byOperator ? { operatorReleasePin: operatorReleasePin(r.task) } : {}) });
        if (r.ruling.action === "proceed") report.proceeded.push(r.task.id);
        else {
          // The inputs this escalation was judged on, kept so that a later move re-opens it (W1-T8830).
          (state.reask ??= {})[r.task.id] = {
            pin, inputs: machineJudgeEvidence(r.task, r.bar, ports.costEvidence?.(r.task), isMerged), askedAt: r.ruling.judgedAt, repeats: 0,
          };
          report.escalated.push(r.task.id);
          if (!ws) ports.stageProposal(machineJudgeProposal(r));
        }
      } catch (e) {
        // One bad record is ledgered and skipped; the rest of the pass still lands (2026-09-30).
        report.failed.push(r.task.id);
        ports.log("machine_judge.record_failed", { task_id: r.task.id, error: String((e as Error)?.message ?? e) });
      }
    }
    if (ws && landed.length > 0) {
      const stale = staleRulingPins(landed, mainRecords(root, landed.map((l) => l.relPath)));
      const staleIds = new Set(stale.map((r) => r.id));
      for (const r of stale) {
        delete state.rulings[r.id];
        ports.log("machine_judge.pin_stale", { task_id: r.id, pin: r.pin, main_pin: r.main_pin });
      }
      landed = landed.filter((l) => !staleIds.has(l.id));
      dropFromReport(report, staleIds);
      for (const r of ruled) if (report.escalated.includes(r.task.id)) ports.stageProposal(machineJudgeProposal(r));
    }
    if (ws && landed.length > 0) {
      const result = await ws.land({
        paths: landed.map((l) => l.relPath),
        title: `chore(plan): the machine-filing judge rules on ${landed.length} machine-filed task(s)`,
        body: machineJudgePrBody(landed),
      });
      // W1-T17745: the plan-PR preflight names the records it refused. Each is held at its pin like any refused ruling,
      // so it is judged again once it changes; the others keep their saved rulings and land without it on the next pass.
      const refusals = isGardenLandRefused(result) ? result.refused : isGardenLandWaiting(result) ? result.refused ?? [] : [];
      const reasons = new Map(landed.flatMap((l) => refusals.filter((f) => f.path === l.relPath).map((f) => [l.id, f.reason] as const)));
      for (const [id, reason] of reasons) {
        const task = plan.byId.get(id)!;
        const byOperator = ruled.some((r) => r.task.id === id && r.byOperator);
        if (byOperator) {
          (state.refusedReleases ??= {})[id] = operatorReleasePin(task);
          ports.stageProposal(refusedReleaseProposal(task, reason));
        } else (state.declined ??= {})[id] = taskRulingPin(task);
        report.refused.push(id);
        ports.log("machine_judge.refused", { task_id: id, reason, by_preflight: true, ...(byOperator ? { operator_release: true } : {}) });
      }
      dropFromReport(report, new Set(reasons.keys()));
      const carried = landed.filter((l) => !reasons.has(l.id));
      const ids = carried.map((l) => l.id);
      const repoRoot = dirname(dirname(dirname((ruled[0]?.task ?? retire[0]?.task ?? mechRetire[0]?.task ?? withdraw[0]?.task ?? drops[0]!.task).sourcePath!)));
      if (isGardenLandWaiting(result)) {
        state.waitingLanding = { ...result.waiting, ids, records: carried, repoRoot, since: ports.clock.iso() };
        report.waiting = ids;
      } else {
        report.prUrl = isGardenLandRefused(result) ? result.opened : result;
        if (report.prUrl) state.pending = { prUrl: report.prUrl, ids, records: carried, repoRoot };
        else report.unlanded = ids;
      }
      if (report.unlanded === undefined) ports.log("machine_judge.landed", { pr_url: report.prUrl ?? null, ids, ...(report.waiting ? { waiting: true } : {}) });
      else ports.log("machine_judge.landing_refused", { ids, held: [...reasons.keys()] });
    }
  } finally {
    await ws?.dispose();
  }
  writeAtomic(statePath, JSON.stringify(state) + "\n");
  return report;
}

/** Take the records a landing did not carry out of the pass's outcome lists. */
function dropFromReport(report: MachineJudgeReport, ids: ReadonlySet<string>): void {
  const kept = (list: string[]) => list.filter((id) => !ids.has(id));
  report.proceeded = kept(report.proceeded);
  report.escalated = kept(report.escalated);
  if (report.retired) report.retired = kept(report.retired);
  if (report.withdrawn) report.withdrawn = kept(report.withdrawn);
}

/** How each landed action reads in the judge PR, and the proof its acceptance block carries. */
const LANDED_NOTE: Record<string, { note: string; claim: (id: string) => string; grep: string }> = {
  retire: { note: " (a red inherited from main, routed to main-health; W1-T9694)", claim: (id) => `${id} is retired as a red inherited from main`, grep: "^  retirement: retired" },
  "rule-retire": {
    note: " (retired by the operator's mechanical rulings, rule 1 or 2; W1-T10371)",
    claim: (id) => `${id} is retired by a mechanical ruling`, grep: "^  retirement: retired",
  },
  withdraw: {
    note: " (escalated to a person and unanswered for 30 days, so withdrawn, never released; operator ruling 2026-10-13, W1-T9043)",
    claim: (id) => `${id} is withdrawn as an unanswered escalation`, grep: "^  retirement: withdrawn",
  },
  "risk-stop-drop": {
    note: " (two judges of different companies found a real fault in each of its builds, so withdrawn after two rebuilds; operator ruling 2026-12-26, W1-T19179)",
    claim: (id) => `${id} is withdrawn after two rebuilds with a confirmed fault`, grep: "^  retirement: withdrawn",
  },
};

function machineJudgePrBody(landed: { id: string; relPath: string; pin: string; action: string }[]): string {
  return [
    "The machine-filing judge (operator ruling 2026-09-29) ruled on these machine-filed records. A `proceed` ruling releases the record to `verify: auto`; an `escalate` ruling keeps it parked and stages its reasons in the inbox. Each ruling is pinned to the record it judged, so `machineAuthorVerifyViolation` refuses it if the record changes. Close this PR to decline; the judge will not ask again until a record changes.",
    "",
    ...landed.map((l) => `- \`${l.id}\`: **${l.action}**${LANDED_NOTE[l.action]?.note ?? ""}`),
    "",
    "## Acceptance",
    ...landed.flatMap((l) => {
      const n = LANDED_NOTE[l.action];
      return n !== undefined
        ? [`- claim: ${n.claim(l.id)}`, `  proof: grep: ${n.grep} in ${l.relPath}`]
        : [`- claim: ${l.id} carries the judge's pinned ${l.action} ruling`, `  proof: grep: pin: "${l.pin}" in ${l.relPath}`];
    }),
  ].join("\n");
}

/** Run the pass now, then on the interval, one at a time. */
export function startMachineFilingJudge(ports: MachineJudgePorts, intervalMs: number): { stop: () => void } {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runMachineFilingJudge(ports);
    } catch (error) {
      ports.log("machine_judge.failed", { error: String((error as Error)?.message ?? error) });
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 0);
  const timer = setInterval(tick, intervalMs);
  first.unref();
  timer.unref();
  return { stop: () => { clearTimeout(first); clearInterval(timer); } };
}
