import { isQueueJudgeEffectId, QUEUE_JUDGE_NAME } from "./queue-judge-gardener.js";
import { QUIET_FAILURE_LINE, quietFailureEscalation, quietFailureText, readQuietFailures } from "./gardener-quiet-failures.js";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { measuredRemedies, mostlyLeftOut, outsideCauses, spansLeftOut, type MeasuredRemedy, type OutsideCause } from "./after-check.js";
import { bodyCreditedMergeTimes, ciFrictionRoundRow, ciFrictionRoundsFromLedger, cutLedgerRows, readCiFrictionLedgerRecords, readCiFrictionPlanTasks, remedyRoundsOf, withCiFrictionDestinationPlan, type CiFrictionGit } from "./ci-friction-gardener.js";
import { CI_FRICTION_EFFECT_MAX_WINDOW_MS, ciFrictionRemedyEffect, isDocOnlyRemedy, isPreopenCause, parseCiFrictionOrigin, type CiFrictionRemedyTask, type RemedyRound } from "./ci-friction-remedy.js";
import { compareWithUntouched, type UntouchedComparison } from "./remedy-effect.js";
import { relative } from "node:path";
import { resolveRepoLayout } from "./repo-layout.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { ghIssueGateway, type Escalation } from "./escalate.js";
import { writeAtomic } from "./fs-race-safe.js";
import { GardenEffectsUnreadableError, GardenStateUnreadableError, gardenEffectsPath, gardenStatePath, readGardenEffects, readGardenState, writeGardenEffects, type GardenEffect, type PrState } from "./gardener.js";
import { briefCause } from "./flow-remedy-gardener.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { readLedgerUnionRecordsSync } from "./ledger-union.js";
import { GARDENER_RUNTIME_FILE, parseGardenerRuntime } from "./gardener-runtime.js";
import { measurementRunEscalation, measurementRunFault, readMeasurementRunHistory, type MeasurementRunReading } from "./measurement-run-health.js";
import { planDestinationRepository } from "./plan-destination.js";
import { loadPolicy, policyPath } from "./policy.js";
import type { ScoutClass } from "./scout-gardener.js";
import { loadRetroAttemptRecord, type RetroAttemptRecord } from "./retro.js";

/**
 * lib/gardener-overseer.ts (W1-T4802) — the gardener that watches every gardener.
 *
 * Until now nothing read what the gardeners write: selector-shadow failed 513 times in four days,
 * ci-friction sat inert for four days, and the test gardener merged near-identical proposals hourly,
 * each merge crediting its class. The overseer is ONE reader over the evidence they already leave —
 * `<name>.scorecard`, `.gardener_failed`, `.garden_filing_failed`, `.garden_filing_escalated`,
 * `.gardener_judged` ledger rows and `state/<name>-gardener.json` — read through the ledger union.
 * The registry inventory also exposes gardens that have left no pass row.
 *
 * LIVENESS answers in three self-healing tiers, one per pass of an episode, with no fixed thresholds:
 * NOTICE (ledger), HEAL (clear `lastCheap` and a `lastPass` that landed nothing, so the next pass
 * re-reads its inventory), ESCALATE once, only if the failure or silence persists after the heal.
 * Silence is judged against the gardener's OWN median gap between rows.
 * EFFECT and CHURN never touch another gardener's state file — that races its pass. They are written
 * to `state/<name>-gardener-effects.json`, which `runGarden` folds into its Beta record.
 * W1-T10728: the retro is watched on the same ladder through its own outcome rows, failures only
 * ({@link FAILURE_ONLY_LOOPS}). W1-T17949: and through its saved attempt streak ({@link retroStreakEvent}).
 * OFF SWITCH: `state/GARDENER_OVERSEER_OFF`.
 */

type Row = Record<string, unknown>;

export const GARDENER_OVERSEER_OFF = "GARDENER_OVERSEER_OFF";
const OVERSEER_NAME = "gardener_overseer";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** A gardener is silent once it has been quiet for this many of ITS OWN cadences. */
const SILENCE_CADENCES = 3;
/** A cadence needs this many observed gaps before silence can be judged against it. */
const MIN_GAPS = 3;
/** Two merges of near-identical changes are churn while they land within this many cadences. */
const CHURN_CADENCES = 2;
const KEEP_MS = 30 * DAY_MS;
/** Shorter than {@link KEEP_MS}, so a verdict is no longer offered when its receipt is dropped, and none counts twice. */
const REMEDY_VERDICT_DAYS = 14;
const SCOUT_FILING: ScoutClass = "file-uncovered-symptom";
/** How far back the production reader looks: the weekly scorecard plus a cadence's worth of history. */
export const OVERSEER_LEDGER_WINDOW_MS = 14 * DAY_MS;
export const OVERSEER_MIN_INTERVAL_MS = HOUR_MS;

/** The ledger lines the overseer reads — a raw-line prefilter, so the union is not parsed whole.
 *  W1-T10728: the retro's steps match whole, never as a suffix, as does W1-T12834's plan-PR refusal. */
export const OVERSEER_STEP_PATTERN = /"step":"([^"]*(\.(scorecard|gardener_failed|garden_filing_failed|garden_filing_escalated|gardener_judged|landing_refused|garden_dispose_failed)|garden\.(pass|due_failed)|evidence_coverage\.pass|selector-shadow\.report|flow\.report|fixlane\.report|machine_judge\.failed|host_resource\.(failed|file_failed)|(flow|flake_incident|evidence_coverage)\.filing_failed|issue_revalidation\.(failed|action_failed)|plan\.ops_landing_failed)|retro\.(marker\.advanced|no_op|error|preflight_failed|publication\.escalated)|retro_aborted_integrity|plan_pr\.preflight_refused)"/;
const OVERSEER_LINE_PATTERN = new RegExp(`${OVERSEER_STEP_PATTERN.source}|${QUIET_FAILURE_LINE}`);

/** W1-T18785: every field a pass reads of a row, beside the two price lists. The rows of 14 days were 367 MB of text on
 *  2026-12-24, nearly all of it scorecard detail that no pass reads, and the pass ran out of its heap. */
const OVERSEER_ROW_FIELDS = ["step", "ts", "name", "exit", "error", "reason", "heap_exhausted", "streak_failures", "delivered", "issue_url", "gardener",
  "filing_failed", "landing_refused", "pr_url", "acting", "actions", "awaiting", "causes", "total_pr_hours", "class", "hours", "failures",
  "gardener_origin", "lane", "exit_class", "untracked", "executionMs", "results"] as const;
const PRICE_LINE_FIELDS = ["cause", "key", "state", "minutes", "hours"] as const;
/** A cause is its name, or an object that names its kind too. */
const CAUSE_FIELDS = ["kind", "name"] as const;
const NAMING_FIELDS: ReadonlySet<string> = new Set(["class", "cause", "key", "kind", "name"]);

/** W1-T18951: the line of a failed pass's stderr that names its error: the `GardenPassError` line its child writes
 *  (W1-T15726), else the last line that names one, else the last line. */
function passErrorLine(stderr: unknown): string | undefined {
  if (typeof stderr !== "string") return undefined;
  const lines = stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const line = lines.findLast((l) => l.startsWith("GardenPassError: ")) ?? lines.findLast((l) => /^\w*Error\b.*: /.test(l)) ?? lines.at(-1);
  return line?.slice(0, 500);
}

/** Bump this when what {@link overseerRowCut} takes from a row changes: the rows kept beside each archive were cut by it. */
const OVERSEER_CUT_VERSION = "1";
const OVERSEER_KEPT_ROWS = {
  holder: OVERSEER_NAME, rawPattern: OVERSEER_LINE_PATTERN,
  reducerVersion: `${OVERSEER_CUT_VERSION}-${createHash("sha256").update(JSON.stringify(
    [OVERSEER_LINE_PATTERN.source, OVERSEER_ROW_FIELDS, PRICE_LINE_FIELDS, CAUSE_FIELDS])).digest("hex").slice(0, 16)}`,
};

/** Answers one held copy for equal texts, and any other value as it is. */
function oneCopyOfEach(): (value: unknown) => unknown {
  const held = new Map<string, string>();
  return (value) => {
    if (typeof value !== "string") return value;
    const known = held.get(value);
    if (known !== undefined) return known;
    held.set(value, value);
    return value;
  };
}

/** A row read back from its archive's kept rows has its own copy of every name: hold each once, as the cut does. */
function shareNames(kept: Row, once: (value: unknown) => unknown): void {
  for (const [field, value] of Object.entries(kept)) {
    if (NAMING_FIELDS.has(field) && typeof value === "string") kept[field] = once(value);
    else if (field === "quiet" && isRecord(value)) kept.quiet = { same: once(value.same), shown: once(value.shown) };
    else if (Array.isArray(value)) for (const line of value) { if (isRecord(line)) shareNames(line, once); }
    else if (isRecord(value)) shareNames(value, once);
  }
}

/** W1-T18785: cuts a row to those fields. A cause's name can be a whole refusal text and returns in every pass's rows, so
 *  each name is held once for all the rows of one read. */
export function overseerRowCut(once = oneCopyOfEach()): (row: Row) => Row {
  const cut = (row: Row, fields: readonly string[]): Row => {
    const kept: Row = {};
    for (const field of fields) {
      const value = row[field];
      if (value === undefined) continue;
      kept[field] = !NAMING_FIELDS.has(field) ? value : isRecord(value) ? cut(value, CAUSE_FIELDS) : once(value);
    }
    return kept;
  };
  return (row) => {
    const kept = cut(row, OVERSEER_ROW_FIELDS);
    const said = passErrorLine(row.stderr);
    if (said !== undefined) kept.stderr = said;
    const quiet = isRecord(row.gardener_origin) ? quietFailureText(row) : undefined;
    if (quiet !== undefined) kept.quiet = { same: once(quiet.same), shown: once(quiet.shown) };
    for (const list of ["ladder", "priced"]) {
      if (Array.isArray(row[list])) kept[list] = row[list].map((line: unknown) => isRecord(line) ? cut(line, PRICE_LINE_FIELDS) : line);
      else if (row[list] !== undefined) kept[list] = row[list];
    }
    return kept;
  };
}

/**
 * W1-T10728: loops the overseer judges by their failures alone, each with the ledger rows that are its evidence.
 * The retro is quiet whenever the spend gates close or merges stop — a healthy condition — and W1-T9119's
 * `noteRetroDeferral` already names a persisting deferral, so its silence never opens an episode. Such a loop
 * keeps no `state/<name>-gardener.json`, so HEAL clears nothing, and reads no `state/<NAME>_OFF-<class>`
 * switch, so ESCALATE offers none.
 */
const FAILURE_ONLY_LOOPS: ReadonlyMap<string, { failed: string; passed: string }> = new Map([
  ["retro", { failed: "`retro.error`, `retro.preflight_failed` and `retro_aborted_integrity`", passed: "`retro.marker.advanced` and `retro.no_op`" }],
]);

/** The attempt record the retro trigger saves right before every automated spawn (run-task.ts's `retroAttemptPath`). */
const RETRO_ATTEMPT_FILE = "last-retro-attempt.json";

type EventKind = "pass" | "failed" | "filing_failed" | "filing_escalated" | "judged";
const KIND_BY_SUFFIX: Record<string, EventKind> = {
  scorecard: "pass",
  gardener_failed: "failed",
  garden_filing_failed: "filing_failed",
  garden_filing_escalated: "filing_escalated",
  gardener_judged: "judged",
  // W1-T12843: a change the landing lint refused was not filed, and a checkout that stayed behind is the pass's own fault.
  landing_refused: "filing_failed",
  garden_dispose_failed: "failed",
};

/** W1-T12843: garden failure rows whose names fit no suffix above, each under its garden's own name. A pass that wrote
 *  one exited 0, so the registry counted it as a success and the overseer never noticed. */
const FAILURE_STEPS: ReadonlyMap<string, { name: string; kind: EventKind }> = new Map([
  ["flow.filing_failed", { name: "flow", kind: "filing_failed" }],
  ["actions_minutes.failed", { name: "flow", kind: "failed" }],
  ["fleet_standard.failed", { name: "flow", kind: "failed" }],
  ["flake_incident.filing_failed", { name: "flake_incident", kind: "filing_failed" }],
  ["evidence_coverage.filing_failed", { name: "evidence_coverage", kind: "filing_failed" }],
  ["host_resource.file_failed", { name: "host_resource", kind: "filing_failed" }],
  ["plan.ops_landing_failed", { name: "plan", kind: "filing_failed" }],
  ["issue_revalidation.failed", { name: "issue-revalidation", kind: "failed" }],
  ["issue_revalidation.action_failed", { name: "issue-revalidation", kind: "failed" }],
]);

const legacyName = (name: string): string => ({
  "machine-judge": "machine_judge", "host-resource": "host_resource",
  "evidence-coverage": "evidence_coverage", "selector-shadow": "flake_incident",
} as Record<string, string>)[name] ?? name;

interface GardenerEvent {
  at: number;
  kind: EventKind;
  row: Row;
}

/** Which gardener and what kind of evidence a ledger step is, or `undefined` for any other step. */
export function classifyGardenerStep(step: unknown): { name: string; kind: EventKind } | undefined {
  if (typeof step !== "string") return undefined;
  // evidence-coverage names its pass row `.pass`, not `.scorecard`.
  if (step === "evidence_coverage.pass") return { name: "evidence_coverage", kind: "pass" };
  // This producer reports collection success even while selector calibration remains insufficient.
  if (step === "selector-shadow.report") return { name: "selector-shadow", kind: "pass" };
  if (step === "flow.report") return { name: "flow", kind: "pass" };
  if (step === "machine_judge.failed") return { name: "machine_judge", kind: "failed" };
  if (step === "host_resource.failed") return { name: "host_resource", kind: "failed" };
  // W1-T10728: the retro's outcome rows. A skip (`retro.skipped_open_pr`, `retro.skipped_in_flight`) is neither.
  // W1-T17949: `retro.synthesized` is a finished draft, not a pass: 9 of 12 failed runs wrote one. Only the marker
  // advance follows an opened PR. A failed preflight is evidence; its attempt is counted by the saved streak.
  if (step === "retro.marker.advanced" || step === "retro.no_op") return { name: "retro", kind: "pass" };
  if (step === "retro.preflight_failed") return { name: "retro", kind: "judged" };
  if (step === "retro.publication.escalated") return { name: "retro", kind: "filing_escalated" };
  if (step === "retro.error" || step === "retro_aborted_integrity") return { name: "retro", kind: "failed" };
  const failure = FAILURE_STEPS.get(step);
  if (failure !== undefined) return { ...failure };
  const dot = step.lastIndexOf(".");
  const name = step.slice(0, dot);
  const suffix = step.slice(dot + 1);
  const kind = dot > 0 && Object.hasOwn(KIND_BY_SUFFIX, suffix) ? KIND_BY_SUFFIX[suffix] : undefined;
  return kind && name !== OVERSEER_NAME ? { name, kind } : undefined;
}

/** A gardener PR read from GitHub: where it stands and what it changed. */
export interface GardenerPrInfo {
  state: PrState;
  title: string;
  paths: string[];
  createdAt?: string;
  mergedAt?: string;
}

export interface OpportunityWindow {
  value: number;
  denominator: number;
  populationUnit: string;
  unit: string;
  start: string;
  end: string;
}
export interface OpportunityMeasurement {
  repo: string;
  key: string;
  revision: string;
  targetedCost: { before: OpportunityWindow; after: OpportunityWindow };
  failureRework?: { before: OpportunityWindow; after: OpportunityWindow };
  verdict?: "credit" | "debit";
}

export interface EffectReading {
  opportunityMeasurement?: OpportunityMeasurement;
  /** The targeted cost before the merge and after, in the same unit; lower is better. */
  before: number;
  after: number;
  /** One standard error of `before`. */
  se: number;
  /** A reading that decides its own verdict (a significance test, not one standard error) sets it. */
  verdict?: "credit" | "debit";
  /** Why, for the ledger row. */
  reason?: string;
  /** W1-T9060: the remedy task the reading judges. A reading that names one is recorded once per REMEDY (`effect:v3:<taskId>`),
   *  not once per filing PR, so a re-filed or re-merged remedy cannot be credited twice. */
  taskId?: string;
}

export interface TrackedGardenerPr {
  gardener: string;
  actionClass: string;
  url: string;
  openedAt: string;
  info?: GardenerPrInfo;
}

export interface GardenerOverseerPorts {
  stateDir: string;
  /** Every gardener ledger row in the look-back window, read through the ledger union. */
  readRows: () => Row[];
  registeredGardenNames?: () => readonly string[] | undefined;
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** Raises a persisting failure to a person (escalate.ts); absent, the tier is ledgered only. */
  escalate?: (escalation: Escalation) => string;
  clock?: Clock;
  /** Where a gardener PR stands and what it changed; `undefined` when it cannot be read this pass. */
  prInfo?: (prUrl: string) => GardenerPrInfo | undefined;
  /** What a merged PR did to the cost it targeted; `undefined` when it cannot yet be measured. */
  effectReading?: (pr: TrackedGardenerPr & { mergedAt: string }, rows: readonly Row[]) => EffectReading | undefined;
  /** W1-T19758: a gardener's merged filings that the after-check measured, each with the gardener and class that filed it. */
  measuredRemedies?: () => readonly (MeasuredRemedy & { gardener: string; actionClass: string })[];
  /** W1-T17949: the retro's saved attempt record; `undefined` when none is readable. */
  retroAttempt?: () => Pick<RetroAttemptRecord, "retroAttemptAt" | "streak"> | undefined;
  /** W1-T19132: how the measurement runs ended; `undefined` when their state file is absent or unreadable. */
  measurementRuns?: () => MeasurementRunReading | undefined;
  /** When the gardener's own state file last changed (ms); an idle pass still touches it. */
  stateMtime?: (name: string) => number | undefined;
  /** W1-T8866: closes an issue with a citing comment (escalate.ts's gateway); absent, a recovery closes nothing. */
  closeIssue?: (url: string, comment: string) => void;
  /** W1-T8866: this overseer's own `escalated` and `cleared` ledger rows; THROWS when they cannot be read,
   *  and an unreadable read closes nothing. */
  readEscalationRows?: () => Row[];
}

interface Episode {
  kind: "failure" | "silence";
  since: string;
  healedAt?: string;
  failuresAtHeal?: number;
  escalatedAt?: string;
  /** A filing streak `runGarden` already escalated: it belongs to gardener.ts, not to this tier ladder. */
  owned?: boolean;
}

interface IssuedVerdict {
  id: string;
  gardener: string;
  actionClass: string;
  verdict: "credit" | "debit";
  kind: "effect" | "churn";
  at: string;
  sequence?: number;
}

interface QuietFailureEpisode {
  since: string;
  foundAt: string;
  issueUrl: string | null;
}

interface FilingClassEpisode {
  since: string;
  blockedAt: string;
  gardens: string[];
  issueUrl: string | null;
}

export interface OverseerState {
  episodes: Record<string, Episode>;
  prs: Record<string, TrackedGardenerPr>;
  verdicts: IssuedVerdict[];
  churnEscalated: Record<string, string>;
  unobservedEscalated?: Record<string, string>;
  stalledEscalated?: Record<string, string>;
  /** W1-T12834: each failing check blocking the filings of several gardens, by check, until a quiet day clears it. */
  filingClasses?: Record<string, FilingClassEpisode>;
  /** W1-T19132: the one open finding about measurement runs that do not finish, and the lost runs it last told. */
  measurementRun?: { since: string; runs: number; issueUrl: string | null };
  /** W1-T19801: each step that fails in every pass of a passing gardener, by gardener and step, until a pass goes without it. */
  quietFailures?: Record<string, Record<string, QuietFailureEpisode>>;
  lastScorecardAt?: string;
  nextVerdictSequence?: number;
  pendingTelemetry?: Array<{ step: string; extra: Record<string, unknown> }>;
}

export function overseerStatePath(stateDir: string): string {
  return join(stateDir, "gardener-overseer.json");
}

function emptyState(): OverseerState {
  return { episodes: {}, prs: {}, verdicts: [], churnEscalated: {} };
}

class OverseerStateUnreadableError extends RmdError {
  constructor(readonly path: string, readonly failureClass: "unparseable" | "malformed", detail: string) {
    super("gardener", GENERIC_EXIT_CODE, `overseer state ${path} is ${failureClass}: ${detail}; repair or remove the file and the next pass retries`, { path, failureClass });
    this.name = "OverseerStateUnreadableError";
  }
}

class OverseerReceiptUnavailableError extends RmdError {
  constructor(readonly path: string) {
    super("gardener", GENERIC_EXIT_CODE,
      `gardener receipt ${path} is unavailable beyond the retained 200 IDs; repair the receipt before replay`,
      { path, failureClass: "unavailable" });
    this.name = "OverseerReceiptUnavailableError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isDate = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

function readOverseerState(path: string): OverseerState {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT" && lstatSync(path, { throwIfNoEntry: false }) === undefined) return emptyState();
    throw new OverseerStateUnreadableError(path, "unparseable", String((e as Error)?.message ?? e));
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (e) { throw new OverseerStateUnreadableError(path, "unparseable", String((e as Error)?.message ?? e)); }
  if (!isRecord(parsed) || !isRecord(parsed.episodes) || !isRecord(parsed.prs) ||
    !Array.isArray(parsed.verdicts) || !isRecord(parsed.churnEscalated) ||
    Object.values(parsed.episodes).some((e) => !isRecord(e) || (e.kind !== "failure" && e.kind !== "silence") ||
      !isDate(e.since) || (e.healedAt !== undefined && !isDate(e.healedAt)) ||
      (e.escalatedAt !== undefined && !isDate(e.escalatedAt)) ||
      (e.failuresAtHeal !== undefined && !isCount(e.failuresAtHeal)) ||
      (e.owned !== undefined && typeof e.owned !== "boolean")) ||
    Object.values(parsed.churnEscalated).some((at) => !isDate(at)) ||
    [parsed.unobservedEscalated, parsed.stalledEscalated].some((history) => history !== undefined &&
      (!isRecord(history) || Object.values(history).some((at) => !isDate(at)))) ||
    parsed.verdicts.some((v: unknown) => !isRecord(v) || typeof v.id !== "string" || typeof v.gardener !== "string" ||
      typeof v.actionClass !== "string" || (v.verdict !== "credit" && v.verdict !== "debit") ||
      (v.kind !== "effect" && v.kind !== "churn") || !isDate(v.at) ||
      (v.sequence !== undefined && (!Number.isSafeInteger(v.sequence) || (v.sequence as number) < 1))) ||
    (parsed.nextVerdictSequence !== undefined && (!Number.isSafeInteger(parsed.nextVerdictSequence) || (parsed.nextVerdictSequence as number) < 0)) ||
    (parsed.lastScorecardAt !== undefined && !isDate(parsed.lastScorecardAt)) ||
    (parsed.filingClasses !== undefined && (!isRecord(parsed.filingClasses) || Object.values(parsed.filingClasses).some((c) => !isRecord(c) ||
      !isDate(c.since) || !isDate(c.blockedAt) || !Array.isArray(c.gardens) || c.gardens.some((g: unknown) => typeof g !== "string") ||
      (c.issueUrl !== null && typeof c.issueUrl !== "string")))) ||
    (parsed.measurementRun !== undefined && (!isRecord(parsed.measurementRun) || !isDate(parsed.measurementRun.since) ||
      !isCount(parsed.measurementRun.runs) || (parsed.measurementRun.issueUrl !== null && typeof parsed.measurementRun.issueUrl !== "string"))) ||
    (parsed.quietFailures !== undefined && (!isRecord(parsed.quietFailures) || Object.values(parsed.quietFailures).some((steps) => !isRecord(steps) ||
      Object.values(steps).some((c) => !isRecord(c) || !isDate(c.since) || !isDate(c.foundAt) || (c.issueUrl !== null && typeof c.issueUrl !== "string"))))) ||
    (parsed.pendingTelemetry !== undefined && (!Array.isArray(parsed.pendingTelemetry) || parsed.pendingTelemetry.some((t: unknown) => !isRecord(t) || typeof t.step !== "string" || !isRecord(t.extra)))) ||
    Object.values(parsed.prs).some((p) => !isRecord(p) || typeof p.gardener !== "string" || typeof p.actionClass !== "string" ||
      typeof p.url !== "string" || !isDate(p.openedAt) || (p.info !== undefined &&
        (!isRecord(p.info) || !["open", "merged", "closed", "unknown"].includes(String(p.info.state)) ||
          typeof p.info.title !== "string" || !Array.isArray(p.info.paths) || p.info.paths.some((v: unknown) => typeof v !== "string") ||
          (p.info.createdAt !== undefined && !isDate(p.info.createdAt)) ||
          (p.info.mergedAt !== undefined && !isDate(p.info.mergedAt)))))
  ) throw new OverseerStateUnreadableError(path, "malformed", "required history fields are missing or invalid");
  const state = parsed as unknown as OverseerState;
  if (new Set(state.verdicts.map((v) => v.id)).size !== state.verdicts.length) {
    throw new OverseerStateUnreadableError(path, "malformed", "verdict identities are not unique");
  }
  const sequences = state.verdicts.map((v) => v.sequence);
  if (sequences.some((n) => n !== undefined) && (sequences.some((n) => n === undefined) ||
    sequences.some((n, i) => i > 0 && n! <= sequences[i - 1]!) ||
    (state.nextVerdictSequence ?? 0) < (sequences.at(-1) ?? 0))) {
    throw new OverseerStateUnreadableError(path, "malformed", "verdict sequences are not ordered and complete");
  }
  let sequence = state.nextVerdictSequence ?? 0;
  for (const verdict of state.verdicts) {
    if (verdict.sequence === undefined) verdict.sequence = ++sequence;
    else sequence = Math.max(sequence, verdict.sequence);
  }
  state.nextVerdictSequence = sequence;
  return state;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function tsOf(row: Row): number {
  return typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
}

/** A gardener's own median gap between its rows — its cadence — or `undefined` while too few are seen. */
export function gardenerCadenceMs(atMs: readonly number[]): number | undefined {
  const sorted = [...atMs].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) if (sorted[i]! > sorted[i - 1]!) gaps.push(sorted[i]! - sorted[i - 1]!);
  // Cheap fingerprints bucket by the hour, so a pass cannot be expected more often than that.
  return gaps.length >= MIN_GAPS ? Math.max(median(gaps), HOUR_MS) : undefined;
}

interface Health {
  kind: "failure" | "silence";
  failures: number;
  lastError?: string;
  owned: boolean;
  silenceMs?: number;
}

function groupEvents(rows: readonly Row[], registered: readonly string[] | undefined): Map<string, GardenerEvent[]> {
  const byName = new Map<string, GardenerEvent[]>();
  for (const row of rows) {
    const registry = row.step === "garden.pass" || row.step === "garden.due_failed";
    const heap = row.heap_exhausted === true || (typeof row.error === "string" && row.error.startsWith("heap_exhausted"));
    const c = registry
      ? typeof row.name === "string" && row.name !== "overseer" && (registered === undefined || registered.includes(row.name))
        ? { name: row.name, kind: row.step === "garden.due_failed" || heap || (typeof row.exit === "number" && row.exit !== 0) || typeof row.error === "string"
          ? "failed" as const : row.exit === 0 ? "pass" as const : "judged" as const }
        : undefined
      : classifyGardenerStep(row.step);
    const at = tsOf(row);
    if (!c || Number.isNaN(at) || c.name === "overseer") continue;
    // A scorecard written beside a failed filing or a refused landing is a measurement, not a healthy pass: counting it
    // would hide the filing streak it sits next to.
    const name = legacyName(c.name);
    const list = byName.get(name) ?? [];
    list.push({ at, kind: c.kind === "pass" && (row.filing_failed !== undefined || row.landing_refused === true) ? "judged" : c.kind, row });
    byName.set(name, list);
  }
  for (const list of byName.values()) {
    list.sort((a, b) => a.at - b.at);
    let dueFailed = false;
    for (const event of list) {
      if (event.row.step === "garden.due_failed") dueFailed = true;
      if (event.row.step !== "garden.pass") continue;
      // A successful child cannot repair the due probe that failed immediately before it.
      if (dueFailed && event.kind === "pass") event.kind = "judged";
      dueFailed = false;
    }
  }
  return byName;
}

/**
 * W1-T17949 — the retro attempts that published nothing, as one failure event. OBSERVED 2026-12-19..22: 12 attempts in a
 * row failed and nobody was told. Four were killed and wrote no outcome row, so no ledger row can count them; the record
 * is saved BEFORE each spawn, so its streak does. The newest attempt may still be running, so it is never counted, and a
 * publication after it ({@link judgeHealth}'s last pass) clears it. The event is derived, never a ledger row: it has no step.
 */
function retroStreakEvent(attempt: Pick<RetroAttemptRecord, "retroAttemptAt" | "streak"> | undefined, list: readonly GardenerEvent[], nowMs: number): GardenerEvent | undefined {
  if (attempt === undefined || !Number.isSafeInteger(attempt.streak) || attempt.streak < 2) return undefined;
  const at = Date.parse(attempt.retroAttemptAt);
  // An attempt older than the ledger window cannot be placed against a publication, so it is not judged.
  if (Number.isNaN(at) || at > nowMs || at < nowMs - OVERSEER_LEDGER_WINDOW_MS) return undefined;
  const failures = attempt.streak - 1;
  const check = list.filter((e) => e.row.step === "retro.preflight_failed").at(-1)?.row.exit_class;
  return { at, kind: "failed", row: { streak_failures: failures,
    error: `${failures} automated retro attempt(s) in a row published nothing, by state/${RETRO_ATTEMPT_FILE}; ` +
      (typeof check === "string" ? `the newest failed pre-publish check ended \`${check}\`` : "no pre-publish check recorded a failure") } };
}

/** The gardens the registry ran inside the window and no longer lists. Only a registered garden writes `garden.pass`, so a
 *  loop that never was one is not here: its silence is still judged. An unread or empty registry removes nothing. */
function removedGardens(rows: readonly Row[], registered: readonly string[] | undefined): Set<string> {
  if (registered === undefined || registered.length === 0) return new Set();
  const listed = new Set(registered.map(legacyName));
  return new Set(rows.filter((row) => row.step === "garden.pass" && typeof row.name === "string")
    .map((row) => legacyName(row.name as string)).filter((name) => !listed.has(name)));
}

/** W1-T18951: how many passes failed. A failed pass writes its garden's own failure rows and then one `garden.pass` row, so
 *  the rows written while that pass ran are the same failure. A row with no such pass around it counts on its own. */
function failedPassCount(failures: readonly GardenerEvent[]): number {
  const passes = failures.filter((e) => e.row.step === "garden.pass");
  const within = (e: GardenerEvent) => passes.some((p) => typeof p.row.executionMs === "number" && e.at <= p.at && e.at >= p.at - p.row.executionMs);
  return passes.length + failures.filter((e) => e.row.step !== "garden.pass" && !within(e)).length;
}

function plannedWaitMs(row: Row): number {
  return row.step === "garden.pass" && typeof row.wait_ms === "number" && row.wait_ms > 0 ? row.wait_ms : 0;
}

function judgeHealth(events: readonly GardenerEvent[], nowMs: number, mtimeMs: number | undefined, failureOnly: boolean): { health?: Health; cadence?: number } {
  const cadence = gardenerCadenceMs(events.map((e) => e.at));
  const registryPasses = events.filter(e => e.row.step === "garden.pass");
  const passEvents = registryPasses.length > 0 ? registryPasses : events;
  const lastPassAt = passEvents.reduce((m, e) => (e.kind === "pass" ? Math.max(m, e.at) : m), Number.NEGATIVE_INFINITY);
  const since = events.filter((e) => e.at > lastPassAt);
  const failed = since.filter((e) => e.kind === "failed");
  const filing = since.filter((e) => e.kind === "filing_failed");
  if (failed.length + filing.length > 0) {
    const last = [...failed, ...filing].sort((a, b) => a.at - b.at).at(-1)!;
    const lastError = String(last.row.error ?? last.row.reason ?? (last.row.heap_exhausted === true ? "heap_exhausted" :
      last.row.step === "garden.pass" ? passErrorLine(last.row.stderr) ?? `garden.pass exited ${String(last.row.exit)}` : ""));
    // The retro's own publication notice owns the streak it already raised, unless that notice was never delivered.
    const owned = failed.every((e) => e.row.streak_failures !== undefined) &&
      since.some((e) => e.kind === "filing_escalated" && e.row.delivered !== false);
    const streak = failed.find((e) => e.row.streak_failures !== undefined)?.row.streak_failures;
    return { cadence, health: { kind: "failure", failures: Math.max(failedPassCount([...failed, ...filing]), typeof streak === "number" ? streak : 0), lastError, owned } };
  }
  if (cadence !== undefined && !failureOnly) {
    // W1-T19794: a garden that keeps its own pace said on its last pass how long it waits; the silence starts after that.
    const lastActivity = events.reduce((m, e) => Math.max(m, e.at + plannedWaitMs(e.row)), mtimeMs ?? Number.NEGATIVE_INFINITY);
    const silenceMs = nowMs - lastActivity;
    if (silenceMs > SILENCE_CADENCES * cadence) return { cadence, health: { kind: "silence", failures: 0, owned: false, silenceMs } };
  }
  return { cadence };
}

/** Tier 2: clear what makes a skip-if-unchanged pass trust a stale look, so the next pass re-reads. */
export function healGardener(stateDir: string, name: string): { cleared: string[]; unreadable?: string } {
  const path = gardenStatePath(stateDir, name);
  if (!existsSync(path)) return { cleared: [] };
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    return { cleared: [], unreadable: String((error as Error)?.message ?? error) };
  }
  const cleared: string[] = [];
  if ("lastCheap" in state) {
    delete state.lastCheap;
    cleared.push("lastCheap");
  }
  const lastPass = state.lastPass as { landed?: string } | undefined;
  if (lastPass && lastPass.landed === undefined) {
    delete state.lastPass;
    cleared.push("lastPass");
  }
  if (cleared.length > 0) writeAtomic(path, JSON.stringify(state, null, 2) + "\n");
  return { cleared };
}

function livenessEscalation(name: string, health: Health): Escalation {
  const what = health.kind === "failure"
    ? `its passes have failed ${health.failures} times in a row`
    : `it has been silent for ${Math.round((health.silenceMs ?? 0) / HOUR_MS)} hours, well past its own cadence`;
  // W1-T10728: a failure-only loop names its own rows, and is offered no `_OFF-<class>` switch that nothing reads.
  const loop = FAILURE_ONLY_LOOPS.get(legacyName(name));
  const healed = loop ? `the ${name} keeps no gardener state, so nothing was cleared` : "cleared the gardener's `lastCheap` and any `lastPass` that landed nothing";
  const history = loop ? `The ledger's ${loop.failed} rows carry the failures, and its ${loop.passed} rows the passes.`
    : `The ledger's \`${name}.gardener_failed\` and \`${name}.scorecard\` rows carry the history.`;
  return {
    class: "BLOCKED",
    taskId: `${name}-gardener-liveness`,
    summary: `the ${name}${loop ? "" : " gardener"} is unhealthy: ${what}`,
    detail: `The gardener overseer noticed, then healed (${healed}), and the condition persisted.${health.lastError ? ` Latest error:\n\n${health.lastError}\n\n` : " "}${history}`,
    options: [
      { label: "fix-gardener", detail: "repair what the latest error names; the next pass then recovers on its own" },
      ...(loop ? [] : [{ label: "switch-off", detail: `touch state/${name.toUpperCase()}_OFF-<class> to stop the class` }]),
    ],
    recommendation: "fix-gardener",
    headDedup: "independent",
  };
}

function nearIdentical(a: GardenerPrInfo, b: GardenerPrInfo): boolean {
  const norm = (t: string) => t.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  if (norm(a.title) !== norm(b.title)) return false;
  const pa = new Set(a.paths);
  const shared = b.paths.filter((p) => pa.has(p)).length;
  const smaller = Math.min(pa.size, new Set(b.paths).size);
  return smaller > 0 && shared / smaller >= 0.5;
}

type MergedPr = TrackedGardenerPr & { info: GardenerPrInfo & { mergedAt: string } };

function mergedPrs(state: OverseerState): MergedPr[] {
  return Object.values(state.prs).filter((p): p is MergedPr => p.info?.state === "merged" && typeof p.info.mergedAt === "string" && p.actionClass !== "");
}

/** Every repeat, as the near-identical merges of one gardener and class up to and including it, oldest first. */
function churnRuns(state: OverseerState, cadences: ReadonlyMap<string, number | undefined>): MergedPr[][] {
  const groups = new Map<string, MergedPr[]>();
  for (const pr of mergedPrs(state)) {
    const key = `${pr.gardener}\u0000${pr.actionClass}`;
    groups.set(key, [...(groups.get(key) ?? []), pr]);
  }
  const runs: MergedPr[][] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => Date.parse(a.info.mergedAt) - Date.parse(b.info.mergedAt));
    const windowMs = CHURN_CADENCES * Math.max(cadences.get(group[0]!.gardener) ?? 0, HOUR_MS);
    let run: MergedPr[] = [];
    for (const pr of group) {
      const prev = run.at(-1);
      run = prev && nearIdentical(prev.info, pr.info) && Date.parse(pr.info.mergedAt) - Date.parse(prev.info.mergedAt) < windowMs ? [...run, pr] : [pr];
      if (run.length >= 2) runs.push(run);
    }
  }
  return runs;
}

/** W1-T18890: one report stands for a whole series, so its mark is put on every change of it. True when `run` was reported. */
function carryChurnMark(state: OverseerState, run: readonly MergedPr[]): boolean {
  const reportedAt = run.map((p) => state.churnEscalated[p.url]).find((at) => at !== undefined);
  if (reportedAt === undefined) return false;
  for (const p of run) state.churnEscalated[p.url] ??= reportedAt;
  return true;
}

function churnEscalation(name: string, actionClass: string, run: readonly TrackedGardenerPr[]): Escalation {
  return {
    class: "BLOCKED",
    taskId: `${name}-gardener-churn`,
    summary: `the ${name} gardener's \`${actionClass}\` class keeps merging near-identical changes`,
    detail: `${run.length} merged PRs with titles that differ only in counts and overlapping changed paths landed faster than the class's metric could move, and the overseer's churn debits did not slow it:\n\n${run.map((p) => `- ${p.url} — ${p.info?.title ?? ""}`).join("\n")}`,
    options: [
      { label: "fix-class", detail: "make the class's action idempotent, or its fingerprint sensitive to the thing that changed" },
      { label: "switch-off", detail: `touch state/${name.toUpperCase()}_OFF-${actionClass} to stop the class` },
    ],
    recommendation: "fix-class",
    headDedup: "independent",
  };
}

function scorecardRow(
  rows: readonly Row[],
  events: Map<string, GardenerEvent[]>,
  state: OverseerState,
  stateDir: string,
  nowMs: number,
  churnByGardener: Map<string, number>,
  stateNames: readonly string[],
): Record<string, unknown> {
  const from = nowMs - WEEK_MS;
  const names = new Set<string>([...events.keys(), ...stateNames]);
  const gardeners: Record<string, unknown> = {};
  for (const name of [...names].sort()) {
    const week = (events.get(name) ?? []).filter((e) => e.at >= from);
    const stamps = [from, ...week.map((e) => e.at), nowMs].sort((a, b) => a - b);
    let longest = 0;
    for (let i = 1; i < stamps.length; i++) longest = Math.max(longest, stamps[i]! - stamps[i - 1]!);
    const prs = Object.values(state.prs).filter((p) => p.gardener === name && Date.parse(p.openedAt) >= from);
    const verdicts = state.verdicts.filter((v) => v.gardener === name && Date.parse(v.at) >= from);
    const means: Record<string, number> = {};
    const path = gardenStatePath(stateDir, name);
    if (existsSync(path)) {
      try {
        const classes = (JSON.parse(readFileSync(path, "utf8")) as { classes?: Record<string, { alpha: number; beta: number }> }).classes ?? {};
        for (const [c, r] of Object.entries(classes)) means[c] = Math.round((r.alpha / (r.alpha + r.beta)) * 1000) / 1000;
      } catch (error) {
        // deliberate: an unreadable state file leaves its class means out of the row, never the row itself.
        void error;
      }
    }
    gardeners[name] = {
      passes: (week.some(e => e.row.step === "garden.pass") ? week.filter(e => e.row.step === "garden.pass") : week)
        .filter(e => e.kind === "pass").length,
      failures: week.filter((e) => e.kind === "failed" || e.kind === "filing_failed").length,
      longest_silence_ms: longest,
      prs_opened: prs.length,
      prs_merged: prs.filter((p) => p.info?.state === "merged").length,
      prs_closed: prs.filter((p) => p.info?.state === "closed").length,
      effect_credits: verdicts.filter((v) => v.kind === "effect" && v.verdict === "credit").length,
      effect_debits: verdicts.filter((v) => v.kind === "effect" && v.verdict === "debit").length,
      churn_episodes: churnByGardener.get(name) ?? 0,
      class_beta_means: means,
    };
  }
  return { window_days: 7, gardeners, rows_read: rows.length };
}

/** The issue a gardener's episode opened, from the durable ledger — never memory: the latest `escalated` row naming it
 *  unless a later delivered `cleared` row already closed it. `null` when there is nothing left to close. */
function openEscalationUrl(rows: readonly Row[], name: string): string | null {
  const ordered = rows.map((row, i) => ({ row, i })).sort((a, b) => {
    const ta = typeof a.row.ts === "string" ? a.row.ts : "";
    const tb = typeof b.row.ts === "string" ? b.row.ts : "";
    return ta < tb ? -1 : ta > tb ? 1 : a.i - b.i;
  });
  let url: string | null = null;
  for (const { row } of ordered) {
    if (row.gardener !== name) continue;
    if (row.step === `${OVERSEER_NAME}.escalated`) url = typeof row.issue_url === "string" && row.issue_url !== "" ? row.issue_url : null;
    else if (row.step === `${OVERSEER_NAME}.cleared` && row.delivered !== false) url = null;
  }
  return url;
}

/** Gardener state files present on disk: `<name>-gardener.json`. */
function gardenerNamesOnDisk(stateDir: string): string[] {
  if (!existsSync(stateDir)) return [];
  return readdirSync(stateDir)
    .map((f) => /^(.+)-gardener\.json$/.exec(f)?.[1])
    .filter((n): n is string => n !== undefined);
}

interface LadderReading {
  cause: string;
  cost: number;
  unit: "minutes" | "hours";
  settled: string[];
}

function ladderReading(row: Row): LadderReading | undefined {
  if (!Array.isArray(row.ladder)) return undefined;
  const ladder = row.ladder.filter(isRecord);
  const settledStates = new Set(["resolved", "retired", "reported", "in_progress", "measuring", "escalated", "below_cost"]);
  const settled = ladder.filter(line => settledStates.has(String(line.state))).map(line => String(line.cause));
  const above: string[] = [];
  const prices = Array.isArray(row.priced) ? row.priced.filter(isRecord) : ladder;
  for (const price of prices) {
    const cause = typeof price.cause === "string" ? price.cause : typeof price.key === "string" ? price.key :
      isRecord(price.cause) && typeof price.cause.kind === "string" && typeof price.cause.name === "string"
        ? `${price.cause.kind}:${price.cause.name}` : undefined;
    if (!cause) continue;
    if (settled.includes(cause)) { above.push(cause); continue; }
    const line = ladder.find(item => item.cause === cause);
    const minutes = price.minutes ?? line?.minutes;
    const hours = price.hours ?? line?.hours ?? (row.causes === 1 ? row.total_pr_hours : undefined);
    if (isCount(minutes)) return { cause: briefCause(cause), cost: minutes, unit: "minutes", settled: above.map(briefCause) };
    if (isCount(hours)) return { cause: briefCause(cause), cost: hours, unit: "hours", settled: above.map(briefCause) };
    return undefined;
  }
  return undefined;
}

/** An escalated stall's `[gardener, cause]` key with the cause as {@link briefCause} names it. */
function briefStalledKey(key: string): string {
  const [name, cause] = JSON.parse(key) as [string, string];
  return JSON.stringify([name, briefCause(cause)]);
}

function stalledCause(events: readonly GardenerEvent[], rows: readonly Row[], name: string): { reading: LadderReading; costs: number[] } | undefined {
  const history = events.filter(e => typeof e.row.step === "string" && e.row.step.endsWith(".scorecard"));
  const cards = history.slice(-3);
  if (cards.length !== 3 || cards.some(e => e.row.filing_failed !== undefined || typeof e.row.pr_url === "string" || typeof e.row.awaiting === "string" ||
    (typeof e.row.actions === "number" && e.row.actions > 0) || (Array.isArray(e.row.acting) && e.row.acting.length > 0))) return undefined;
  const readings = cards.map(e => {
    if (name !== "fix-lane") return ladderReading(e.row);
    const previous = history[history.indexOf(e) - 1]?.at ?? Number.NEGATIVE_INFINITY;
    const prices = rows.filter(row => row.step === "fixlane.report" && typeof row.class === "string" &&
      tsOf(row) > previous && tsOf(row) <= e.at).map(row => ({ key: row.class, hours: row.hours }))
      .sort((a, b) => Number(b.hours) - Number(a.hours));
    return ladderReading(prices.length > 0 ? { ...e.row, priced: prices } : e.row);
  });
  const latest = readings[2];
  if (!latest || readings.some(r => !r || r.cause !== latest.cause || r.unit !== latest.unit)) return undefined;
  const costs = readings.map(r => r!.cost);
  return cards[0]!.at < cards[1]!.at && cards[1]!.at < cards[2]!.at && costs[0]! < costs[1]! && costs[1]! < costs[2]!
    ? { reading: latest, costs } : undefined;
}

function observationEscalation(name: string, condition: "unobserved" | "stalled_cause", detail: string): Escalation {
  return {
    class: "BLOCKED", taskId: `${name}-gardener-${condition}`,
    summary: `the ${name} gardener is ${condition === "unobserved" ? "unobserved" : "stalled"}`,
    detail, headDedup: "independent",
    options: [{ label: "repair-gardener", detail: "restore its pass evidence or remedy selection" },
      { label: "inspect-inputs", detail: "check the named ledger evidence and inventory" }],
    recommendation: "repair-gardener",
  };
}

/** W1-T12834: a filing class is judged over the trailing day, and is one when its check refuses this many gardens. */
const FILING_CLASS_WINDOW_MS = DAY_MS;
const FILING_CLASS_MIN_GARDENS = 3;
const FILING_CLASS_GAP_MS = FILING_CLASS_WINDOW_MS / 4;
const LINT_TAG = /^\[([a-z0-9][a-z0-9-]*)\]/;

/** W1-T12834: the checks a `plan_pr.preflight_refused` row names — each lint tag in brackets on a failure's lines,
 *  else the failure's own check. */
export function refusedChecks(row: Row): string[] {
  const checks = new Set<string>();
  for (const failure of Array.isArray(row.failures) ? row.failures.filter(isRecord) : []) {
    const tags = (Array.isArray(failure.lines) ? failure.lines : [])
      .flatMap((line: unknown) => (typeof line === "string" ? LINT_TAG.exec(line.trim())?.[1] ?? [] : []));
    if (tags.length > 0) for (const tag of tags) checks.add(tag);
    else if (typeof failure.check === "string") checks.add(failure.check);
  }
  return [...checks];
}

/** The garden a refusal row came from: the gardener origin its pass stamped, else the lane that landed it. */
function refusingGarden(row: Row): string | undefined {
  const origin = row.gardener_origin;
  if (isRecord(origin) && typeof origin.name === "string" && origin.name !== "") return origin.name;
  return typeof row.lane === "string" && row.lane !== "" ? row.lane : undefined;
}

/** The trailing day's plan-PR refusals, joined across gardens by the check that refused them. */
function refusalsByCheck(rows: readonly Row[], nowMs: number): Map<string, { gardens: Set<string>; refusals: number; firstAt: number }> {
  const byCheck = new Map<string, { gardens: Set<string>; refusals: number; firstAt: number }>();
  for (const row of rows) {
    const at = tsOf(row);
    const garden = refusingGarden(row);
    if (row.step !== "plan_pr.preflight_refused" || !(at > nowMs - FILING_CLASS_WINDOW_MS) || garden === undefined) continue;
    for (const check of refusedChecks(row)) {
      const c = byCheck.get(check) ?? { gardens: new Set<string>(), refusals: 0, firstAt: at };
      c.gardens.add(garden);
      c.refusals++;
      c.firstAt = Math.min(c.firstAt, at);
      byCheck.set(check, c);
    }
  }
  return byCheck;
}

/** W1-T18887: whether the ledger shows the gardens at work through the whole trailing day. A fleet that stood still wrote
 *  no refusal either, and that day says nothing about the check. A longer gap only delays the close. */
function observedThroughout(rows: readonly Row[], nowMs: number): boolean {
  const start = nowMs - FILING_CLASS_WINDOW_MS;
  const seen = rows.map(tsOf).filter((at) => at > start && at <= nowMs).sort((a, b) => a - b);
  return [...seen, nowMs].every((at, i) => at - (seen[i - 1] ?? start) <= FILING_CLASS_GAP_MS);
}

function filingClassEscalation(check: string, gardens: readonly string[], refusals: number, since: string): Escalation {
  return {
    class: "BLOCKED",
    taskId: `filing-class-blocked:${check}`,
    summary: `the plan-PR preflight's \`${check}\` check refuses the filings of ${gardens.length} gardens`,
    detail: `${refusals} \`plan_pr.preflight_refused\` rows in the trailing 24 hours name \`${check}\`, from ${gardens.map((g) => `\`${g}\``).join(", ")}; ` +
      `the first at ${since}. One check refusing several gardens is the check's cause, not any one garden's: each garden's own ladder ` +
      "only retries into the same refusal. This clears once 24 hours pass with no refusal naming the check.",
    options: [
      { label: "fix-check", detail: `repair what \`${check}\` refuses in the gardens' drafts, or the check if it refuses a healthy draft` },
      { label: "switch-off", detail: "touch state/<GARDEN>_OFF-<class> for each garden whose filings it refuses" },
    ],
    recommendation: "fix-check",
    headDedup: "independent",
  };
}

export interface OverseerPass {
  ran: boolean;
  gardeners: string[];
}

/** One pass of the overseer. */
export function runGardenerOverseer(deps: GardenerOverseerPorts): OverseerPass {
  if (existsSync(join(deps.stateDir, GARDENER_OVERSEER_OFF))) return { ran: false, gardeners: [] };
  const clock = deps.clock ?? systemClock;
  const nowMs = clock.now();
  const statePath = overseerStatePath(deps.stateDir);
  const state = readOverseerState(statePath);
  const recordTelemetry = (step: string, extra: Record<string, unknown>): void => {
    (state.pendingTelemetry ??= []).push({ step, extra });
  };
  // Read every existing handoff before any pass activity can overwrite unreadable evidence.
  const handoffs = new Map<string, GardenEffect[]>();
  for (const file of (existsSync(deps.stateDir) ? readdirSync(deps.stateDir) : []).filter((f) => f.endsWith("-gardener-effects.json"))) {
    handoffs.set(file.slice(0, -"-gardener-effects.json".length), readGardenEffects(join(deps.stateDir, file)));
  }
  const receipts = new Map<string, { through: number; folded: Set<string> }>();
  const readReceipt = (name: string): void => {
    const garden = readGardenState(gardenStatePath(deps.stateDir, name), []);
    if ((garden.foldedEffectThrough ?? 0) > (state.nextVerdictSequence ?? 0) ||
      (garden.foldedLegacyEffects === undefined && garden.foldedEffectThrough === undefined && (garden.foldedEffects?.length ?? 0) >= 200 &&
      state.verdicts.some((v) => v.gardener === name && !garden.foldedEffects!.includes(v.id)))) {
      throw new OverseerReceiptUnavailableError(gardenStatePath(deps.stateDir, name));
    }
    receipts.set(name, { through: garden.foldedEffectThrough ?? 0, folded: new Set([...(garden.foldedEffects ?? []), ...(garden.foldedLegacyEffects ?? [])]) });
  };
  for (const name of new Set([...state.verdicts.map((v) => v.gardener), ...handoffs.keys()])) {
    readReceipt(name);
  }
  for (const [name, effects] of handoffs) {
    const receipt = receipts.get(name)!;
    if (effects.some((e) => !(name === QUEUE_JUDGE_NAME && isQueueJudgeEffectId(e.id)) && !state.verdicts.some((v) => v.gardener === name && v.id === e.id) &&
      !receipt.folded.has(e.id) && (e.sequence === undefined || e.sequence > receipt.through))) {
      throw new OverseerReceiptUnavailableError(gardenStatePath(deps.stateDir, name));
    }
  }
  const registered = deps.registeredGardenNames?.();
  const rows = deps.readRows().filter(row => tsOf(row) >= nowMs - OVERSEER_LEDGER_WINDOW_MS && tsOf(row) <= nowMs);
  const events = groupEvents(rows, registered);
  const removed = removedGardens(rows, registered);
  const streak = retroStreakEvent(deps.retroAttempt?.(), events.get("retro") ?? [], nowMs);
  if (streak) events.set("retro", [...(events.get("retro") ?? []), streak].sort((a, b) => a.at - b.at));
  for (const [name, list] of events) {
    if (!receipts.has(name) && list.some((e) => e.kind === "pass" && typeof e.row.pr_url === "string" &&
      Array.isArray(e.row.acting) && typeof e.row.acting[0] === "string")) readReceipt(name);
  }
  const diskNames = gardenerNamesOnDisk(deps.stateDir).map(legacyName);
  const registeredNames = (registered ?? []).filter(name => name !== "overseer").map(legacyName);
  const names = new Set<string>([...events.keys(), ...diskNames, ...registeredNames]);
  for (const name of Object.keys(state.episodes)) {
    if (legacyName(name) !== name && names.has(legacyName(name))) names.add(name);
  }
  const mtimeOf = deps.stateMtime ?? ((name: string) => {
    const path = gardenStatePath(deps.stateDir, name);
    return existsSync(path) ? statSync(path).mtimeMs : undefined;
  });
  const cadences = new Map<string, number | undefined>();

  state.unobservedEscalated ??= {};
  state.stalledEscalated ??= {};
  for (const name of registeredNames) {
    const list = events.get(name) ?? [];
    if (list.some(e => e.row.step === "garden.pass" || e.kind === "pass")) {
      delete state.unobservedEscalated[name];
    } else if (state.unobservedEscalated[name] === undefined) {
      const detail = `No pass for ${name} was observed in the ${OVERSEER_LEDGER_WINDOW_MS / DAY_MS}-day ledger window. Check the registered garden's scheduling and pass telemetry.`;
      const issueUrl = deps.escalate?.(observationEscalation(name, "unobserved", detail));
      if (issueUrl !== undefined) state.unobservedEscalated[name] = clock.iso();
      recordTelemetry(`${OVERSEER_NAME}.unobserved`, { gardener: name, issue_url: issueUrl ?? null, window_ms: OVERSEER_LEDGER_WINDOW_MS });
    }
  }
  for (const name of ["ci-friction", "flow-remedy", "fix-lane"]) {
    const list = events.get(name) ?? [];
    const stalled = stalledCause(list, rows, name);
    if (!stalled) {
      const latest = list.filter(e => e.row.step === `${name}.scorecard`).at(-1)?.row;
      if (name === "flow-remedy" && latest && typeof latest.causes === "number" && latest.causes > 1 &&
        !Array.isArray(latest.priced) && Array.isArray(latest.ladder) && latest.ladder.some(line => isRecord(line) &&
          (line.state === "draft" || line.state === "escalate"))) {
        recordTelemetry(`${OVERSEER_NAME}.stalled_unmeasured`, { gardener: name, reason: "scorecard omits per-cause prices", causes: latest.causes });
      }
      continue;
    }
    const { reading, costs } = stalled;
    const key = JSON.stringify([name, reading.cause]);
    // W1-T18793: a cause escalated under its whole text stays escalated under its brief name.
    if (Object.keys(state.stalledEscalated).some((held) => held === key || briefStalledKey(held) === key)) continue;
    const detail = `Cause ${reading.cause} grew across three successive scorecards (${costs.join(" -> ")} ${reading.unit}) while nothing was drafted or filed. Settled causes above it: ${reading.settled.join(", ") || "none"}.`;
    const escalation = observationEscalation(name, "stalled_cause", detail);
    escalation.taskId += `:${reading.cause}`;
    escalation.summary += ` on ${reading.cause}`;
    const issueUrl = deps.escalate?.(escalation);
    if (issueUrl !== undefined) state.stalledEscalated[key] = clock.iso();
    recordTelemetry(`${OVERSEER_NAME}.stalled_cause`, { gardener: name, cause: reading.cause, costs, unit: reading.unit,
      settled_causes: reading.settled, issue_url: issueUrl ?? null });
  }

  // W1-T12834: one check refusing the filings of several gardens is ONE blocked class, raised once and keyed by the
  // check, so the dedup is the check and not the garden; a day with no refusal naming it clears it.
  state.filingClasses ??= {};
  const refusing = refusalsByCheck(rows, nowMs);
  let closedThisPass = false;
  for (const [check, episode] of Object.entries(state.filingClasses)) {
    if (refusing.has(check)) continue;
    if (episode.issueUrl !== null && deps.closeIssue) {
      // W1-T18887: the class closes the issue it opened, one close per pass. Until it can, the episode is kept.
      if (closedThisPass || !observedThroughout(rows, nowMs)) continue;
      closedThisPass = true;
      try {
        deps.closeIssue(episode.issueUrl, `No filing was refused by \`${check}\` in the last 24 hours. Closing automatically; a relapse opens its own issue.`);
      } catch (error) {
        deps.log(`${OVERSEER_NAME}.clear_failed`, { check, issue_url: episode.issueUrl, error: String((error as Error)?.message ?? error) });
        continue;
      }
    }
    delete state.filingClasses[check];
    recordTelemetry(`${OVERSEER_NAME}.filing_class_cleared`, { check, since: episode.since, gardens: episode.gardens,
      issue_url: episode.issueUrl, quiet_ms: FILING_CLASS_WINDOW_MS });
  }
  for (const [check, c] of [...refusing].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (c.gardens.size < FILING_CLASS_MIN_GARDENS || state.filingClasses[check] !== undefined) continue;
    const gardens = [...c.gardens].sort();
    const since = fixedClock(c.firstAt).iso();
    const issueUrl = deps.escalate?.(filingClassEscalation(check, gardens, c.refusals, since)) ?? null;
    state.filingClasses[check] = { since, blockedAt: clock.iso(), gardens, issueUrl };
    recordTelemetry(`${OVERSEER_NAME}.filing_class_blocked`, { check, gardens, refusals: c.refusals, first_refusal_at: since, issue_url: issueUrl });
  }

  // W1-T19801: a step that fails in every pass of a gardener whose passes succeed is one finding per gardener and step. It is
  // told once, and the first complete pass that goes without the row closes it.
  state.quietFailures ??= {};
  const quiet = readQuietFailures(rows, (step) => step.endsWith(".pass") || classifyGardenerStep(step)?.kind === "pass",
    (step) => classifyGardenerStep(step) !== undefined);
  for (const [gardener, steps] of Object.entries(state.quietFailures)) {
    for (const [step, episode] of Object.entries(steps)) {
      if (!quiet.recovered(gardener, step)) continue;
      if (episode.issueUrl !== null && deps.closeIssue) {
        if (closedThisPass) continue;
        closedThisPass = true;
        try {
          deps.closeIssue(episode.issueUrl, `The ${gardener} gardener finished a pass without \`${step}\`. Closing automatically; a relapse opens its own issue.`);
        } catch (error) {
          deps.log(`${OVERSEER_NAME}.clear_failed`, { gardener, step_name: step, issue_url: episode.issueUrl, error: String((error as Error)?.message ?? error) });
          continue;
        }
      }
      delete steps[step];
      recordTelemetry(`${OVERSEER_NAME}.quiet_failure_cleared`, { gardener, step_name: step, since: episode.since, issue_url: episode.issueUrl });
    }
    if (Object.keys(steps).length === 0) delete state.quietFailures[gardener];
  }
  for (const failure of quiet.findings) {
    const steps = (state.quietFailures[failure.gardener] ??= {});
    if (steps[failure.step] !== undefined) continue;
    const issueUrl = deps.escalate?.(quietFailureEscalation(failure)) ?? null;
    const since = fixedClock(failure.since).iso();
    steps[failure.step] = { since, foundAt: clock.iso(), issueUrl };
    recordTelemetry(`${OVERSEER_NAME}.quiet_failure`, { gardener: failure.gardener, step_name: failure.step, passes: failure.passes, since, said: failure.texts.slice(0, 5), issue_url: issueUrl });
  }

  // W1-T19132: the measurement run is no garden, so nothing here can heal it: one finding, told again when another run is
  // lost (the escalation's own dedup keeps that on the open issue), closed by the first run that finishes.
  const measured = deps.measurementRuns?.();
  const fault = measured && measurementRunFault(measured, nowMs);
  const held = state.measurementRun;
  if (fault && (held === undefined || held.issueUrl === null || fault.runs > held.runs)) {
    const issueUrl = deps.escalate?.(measurementRunEscalation(fault)) || held?.issueUrl || null;
    state.measurementRun = { since: held?.since ?? clock.iso(), runs: fault.runs, issueUrl };
  } else if (measured && !fault && held !== undefined && (held.issueUrl === null || (deps.closeIssue && !closedThisPass))) {
    try {
      if (held.issueUrl !== null) {
        closedThisPass = true;
        deps.closeIssue!(held.issueUrl, `${measured.enabled ? `A measurement run finished at ${measured.lastFinishedAt}` : "The measurement runs are switched off"}. ` +
          "Closing automatically; a relapse opens its own issue.");
      }
      delete state.measurementRun;
      deps.log(`${OVERSEER_NAME}.cleared`, { gardener: "measurement-run", kind: "failure", issue_url: held.issueUrl,
        recovered_at: measured.lastFinishedAt ?? null, delivered: held.issueUrl !== null });
    } catch (error) {
      deps.log(`${OVERSEER_NAME}.clear_failed`, { task: "measurement-run", issue_url: held.issueUrl, error: String((error as Error)?.message ?? error) });
    }
  }

  // LIVENESS — notice, then heal, then escalate once per episode.
  for (const name of names) {
    const list = events.get(legacyName(name)) ?? [];
    const { health: judged, cadence } = judgeHealth(list, nowMs, mtimeOf(legacyName(name)), FAILURE_ONLY_LOOPS.has(legacyName(name)));
    cadences.set(name, cadence);
    // A garden that was removed or switched off has no next pass, so neither its silence nor its last failure can end.
    const gone = removed.has(legacyName(name));
    const health = gone ? undefined : judged;
    if (!health) {
      const recovered = state.episodes[name];
      if (recovered?.escalatedAt !== undefined && deps.closeIssue && deps.readEscalationRows) {
        // W1-T8866: the producer closes the issue it opened. One close per pass; the episode is KEPT (so the next pass
        // retries) when the cap is spent or the ledger or the close could not be read, never closed on a guess.
        if (closedThisPass) continue;
        let url: string | null;
        try {
          url = openEscalationUrl(deps.readEscalationRows(), name);
        } catch (error) {
          deps.log(`${OVERSEER_NAME}.clear_unreadable`, { gardener: name, error: String((error as Error)?.message ?? error) });
          continue;
        }
        if (url !== null) {
          const healedMs = Date.parse(recovered.healedAt ?? recovered.since);
          const passAt = list.find((e) => e.kind === "pass" && e.at >= healedMs) ?? [...list].reverse().find((e) => e.kind === "pass");
          const recoveredAt = passAt ? fixedClock(passAt.at).iso() : clock.iso();
          // W1-T10728: a failure-only loop passes by its own outcome row, not a scorecard.
          const passing = passAt && FAILURE_ONLY_LOOPS.has(legacyName(name)) ? `\`${String(passAt.row.step)}\` row` : "scorecard";
          closedThisPass = true;
          try {
            deps.closeIssue(url, gone
              ? `The ${name} gardener is no longer one of the gardens this daemon runs, so no pass is due. Closing automatically.`
              : `Recovered: first passing ${passing} at ${recoveredAt}. Closing automatically; a relapse opens its own issue.`);
          } catch (error) {
            deps.log(`${OVERSEER_NAME}.clear_failed`, { gardener: name, issue_url: url, error: String((error as Error)?.message ?? error) });
            continue;
          }
          deps.log(`${OVERSEER_NAME}.cleared`, { gardener: name, kind: recovered.kind, issue_url: url, recovered_at: recoveredAt, delivered: true });
        }
      }
      delete state.episodes[name];
      continue;
    }
    const episode = state.episodes[name];
    if (!episode && Object.keys(state.episodes).some(other => other !== name && legacyName(other) === legacyName(name))) continue;
    if (!episode || episode.kind !== health.kind) {
      state.episodes[name] = { kind: health.kind, since: clock.iso(), ...(health.owned ? { owned: true } : {}) };
      deps.log(health.owned ? `${OVERSEER_NAME}.deferred` : `${OVERSEER_NAME}.noticed`, {
        gardener: name,
        kind: health.kind,
        failures: health.failures,
        silence_ms: health.silenceMs ?? null,
        last_error: health.lastError ?? null,
        note: health.owned ? "a filing streak gardener.ts already escalated" : undefined,
      });
      continue;
    }
    if (health.owned) {
      episode.owned = true;
      continue;
    }
    if (episode.healedAt === undefined) {
      const healed = healGardener(deps.stateDir, legacyName(name));
      episode.healedAt = clock.iso();
      episode.failuresAtHeal = health.failures;
      deps.log(`${OVERSEER_NAME}.healed`, { gardener: name, kind: health.kind, cleared: healed.cleared, unreadable: healed.unreadable ?? null });
      continue;
    }
    if (episode.escalatedAt !== undefined) continue;
    const persists = health.kind === "failure"
      ? health.failures > (episode.failuresAtHeal ?? 0)
      : nowMs - Date.parse(episode.healedAt) > (cadence ?? HOUR_MS);
    if (!persists || !deps.escalate) continue;
    const issueUrl = deps.escalate(livenessEscalation(name, health));
    episode.escalatedAt = clock.iso();
    deps.log(`${OVERSEER_NAME}.escalated`, { gardener: name, kind: health.kind, issue_url: issueUrl, last_error: health.lastError ?? null });
  }
  for (const name of Object.keys(state.episodes)) if (!names.has(name)) delete state.episodes[name];

  // Gardener PRs, discovered from the scorecard rows that name one.
  for (const [name, list] of events) {
    for (const e of list) {
      const url = e.row.pr_url;
      if (e.kind !== "pass" || typeof url !== "string" || state.prs[url]) continue;
      const acting = Array.isArray(e.row.acting) ? e.row.acting[0] : undefined;
      state.prs[url] = { gardener: name, actionClass: typeof acting === "string" ? acting : "", url, openedAt: fixedClock(e.at).iso() };
    }
  }
  // Before a change is forgotten its mark goes to the rest of its series, or the rest would be reported as a new one.
  for (const run of churnRuns(state, cadences)) carryChurnMark(state, run);
  for (const [url, pr] of Object.entries(state.prs)) {
    if (nowMs - Date.parse(pr.openedAt) > KEEP_MS) {
      delete state.prs[url];
      delete state.churnEscalated[url];
      continue;
    }
    if (pr.info && pr.info.state !== "open" && pr.info.state !== "unknown") continue;
    const info = deps.prInfo?.(url);
    if (info) pr.info = info;
  }
  state.verdicts = state.verdicts.filter((v) => {
    const receipt = receipts.get(v.gardener);
    const acknowledged = (v.sequence ?? 0) <= (receipt?.through ?? 0) || receipt?.folded.has(v.id);
    return !acknowledged || nowMs - Date.parse(v.at) <= KEEP_MS;
  });

  const issue = (v: Omit<IssuedVerdict, "at">): void => {
    const at = clock.iso();
    const sequence = (state.nextVerdictSequence ?? 0) + 1;
    state.nextVerdictSequence = sequence;
    state.verdicts.push({ ...v, at, sequence });
  };
  const hasVerdict = (id: string): IssuedVerdict | undefined => state.verdicts.find((v) => v.id === id);

  // EFFECT — a merged change whose targeted cost fell beyond one standard error credits its class; a rise debits it.
  const merged = mergedPrs(state);
  for (const pr of merged) {
    // ci-friction's effect is judged by the remedy's share of fix rounds (ci-friction-remedy.ts) from
    // 2026-10-02; the old decayed-minutes verdicts stand under their own id and these are new ones.
    const legacyId = pr.gardener === "ci-friction" ? `effect:v2:${pr.url}` : `effect:${pr.url}`;
    if (hasVerdict(legacyId)) continue;
    const reading = deps.effectReading?.({ ...pr, mergedAt: pr.info.mergedAt }, rows);
    if (!reading) continue;
    // W1-T9060: a reading that names its remedy task is keyed by it; the PR-keyed id stays for gardeners with no task.
    const id = reading.taskId ? `effect:v3:${reading.taskId}` : legacyId;
    if (hasVerdict(id)) continue;
    const verdict = reading.verdict ?? (reading.before - reading.after > reading.se ? "credit" : reading.after - reading.before > reading.se ? "debit" : undefined);
    if (!verdict) continue;
    issue({ id, gardener: pr.gardener, actionClass: pr.actionClass, verdict, kind: "effect" });
    recordTelemetry(`${OVERSEER_NAME}.effect_verdict`, { gardener: pr.gardener, class: pr.actionClass, pr_url: pr.url, ...(reading.taskId ? { task_id: reading.taskId } : {}), verdict, before: reading.before, after: reading.after, se: reading.se, ...(reading.reason ? { reason: reading.reason } : {}), ...(reading.opportunityMeasurement ? { opportunity_measurement: reading.opportunityMeasurement } : {}) });
  }

  // W1-T19758: a filing the after-check measured against untouched steps. One landing PR can hold many, so each task has its own verdict.
  for (const { taskId, gardener, actionClass, verdict, before, after, compared, fellAsFar } of deps.measuredRemedies?.() ?? []) {
    const id = `effect:v3:${taskId}`;
    if (hasVerdict(id)) continue;
    issue({ id, gardener, actionClass, verdict, kind: "effect" });
    recordTelemetry(`${OVERSEER_NAME}.effect_verdict`, { gardener, class: actionClass, task_id: taskId, verdict, before, after,
      reason: `${fellAsFar} of ${compared} steps of a similar size that nobody fixed fell as far` });
  }

  // W1-T19791: the remedies the flow and fix-lane gardeners measured against causes that nobody fixed, as their scorecards say.
  for (const gardener of ["flow-remedy", "fix-lane"]) for (const { taskId, verdict, before, after, compared, fellAsFar } of ladderVerdicts(events.get(gardener) ?? [])) {
    const id = `effect:v3:${taskId}`;
    if (hasVerdict(id)) continue;
    issue({ id, gardener, actionClass: "draft", verdict, kind: "effect" });
    recordTelemetry(`${OVERSEER_NAME}.effect_verdict`, { gardener, class: "draft", task_id: taskId, verdict, before, after,
      reason: `${fellAsFar} of ${compared} causes of a similar size that nobody fixed fell as far` });
  }

  // CHURN — near-identical merges from one gardener and class, landing faster than its metric could move.
  const churnEpisodes = new Map<string, number>();
  for (const run of churnRuns(state, cadences)) {
    const pr = run.at(-1)!;
    const id = `churn:${pr.url}`;
    if (!hasVerdict(id)) {
      issue({ id, gardener: pr.gardener, actionClass: pr.actionClass, verdict: "debit", kind: "churn" });
      if (run.length === 2) churnEpisodes.set(pr.gardener, (churnEpisodes.get(pr.gardener) ?? 0) + 1);
      recordTelemetry(`${OVERSEER_NAME}.churn`, { gardener: pr.gardener, class: pr.actionClass, pr_url: pr.url, run: run.length, title: pr.info.title });
    }
    if (carryChurnMark(state, run)) continue;
    // A debit can only deter a new proposal. The scorecard may be written after GitHub opens the PR.
    // For cached PRs without GitHub's creation time, the scorecard and merge bound the opening time.
    const openedBy = Math.min(Date.parse(pr.info.createdAt ?? pr.openedAt), Date.parse(pr.info.mergedAt));
    const repeatedAfterDebit = run.slice(1, -1).some((p) => {
      const v = hasVerdict(`churn:${p.url}`);
      return v !== undefined && Date.parse(v.at) < openedBy;
    });
    if (repeatedAfterDebit && deps.escalate) {
      const issueUrl = deps.escalate(churnEscalation(pr.gardener, pr.actionClass, run));
      for (const p of run) state.churnEscalated[p.url] = clock.iso();
      recordTelemetry(`${OVERSEER_NAME}.churn_escalated`, { gardener: pr.gardener, class: pr.actionClass, run: run.length, issue_url: issueUrl });
    }
  }
  if (state.lastScorecardAt === undefined || nowMs - Date.parse(state.lastScorecardAt) >= WEEK_MS) {
    recordTelemetry(`${OVERSEER_NAME}.scorecard`, scorecardRow(rows, events, state, deps.stateDir, nowMs, churnEpisodes, [...names]));
    state.lastScorecardAt = clock.iso();
  }
  for (const name of new Set(state.verdicts.map((v) => v.gardener))) {
    if (!receipts.has(name)) readReceipt(name);
  }
  // Commit identities and telemetry before delivery; a failed handoff retries this same outbox.
  writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
  for (const name of new Set([...state.verdicts.map((v) => v.gardener), ...handoffs.keys()])) {
    const path = gardenEffectsPath(deps.stateDir, name);
    const receipt = receipts.get(name) ?? { through: 0, folded: new Set<string>() };
    const pending = state.verdicts.filter((v) => v.gardener === name && (v.sequence ?? 0) > receipt.through && !receipt.folded.has(v.id))
      .slice(0, 200).map((v): GardenEffect => ({ id: v.id, actionClass: v.actionClass, verdict: v.verdict, kind: v.kind, at: v.at, sequence: v.sequence }));
    const existing = readGardenEffects(path);
    const own = name === QUEUE_JUDGE_NAME ? existing.filter((e) => isQueueJudgeEffectId(e.id)) : [];
    // The consumer requires a wholly sequenced or wholly unsequenced batch. Keep our outbox until the judge folds its own batch.
    const delivery = own.length > 0 ? own : pending;
    if (delivery.length > 0) {
      if (JSON.stringify(existing) !== JSON.stringify(delivery)) writeGardenEffects(path, delivery);
    } else if (existing.length > 0) rmSync(path);
  }

  for (const telemetry of state.pendingTelemetry ?? []) deps.log(telemetry.step, telemetry.extra);
  state.pendingTelemetry = [];
  writeAtomic(statePath, JSON.stringify(state, null, 2) + "\n");
  return { ran: true, gardeners: [...names].sort() };
}

/** The overseer on its own timer beside the other gardens: never two passes at once, a catch that ledgers.
 *  It reads the ledger union, so it never runs more often than {@link OVERSEER_MIN_INTERVAL_MS} however
 *  fast the daemon polls (the ledger-reading gardens measured 57 s of every 300 s on the event loop). */
export function startGardenerOverseer(deps: GardenerOverseerPorts, intervalMs: number): { stop: () => void } {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    try {
      runGardenerOverseer(deps);
    } catch (e) {
      const unreadable = e instanceof OverseerStateUnreadableError || e instanceof GardenEffectsUnreadableError ||
        e instanceof GardenStateUnreadableError || e instanceof OverseerReceiptUnavailableError
        ? { path: e.path, failure_class: e instanceof OverseerReceiptUnavailableError ? "unavailable" : e.failureClass } : {};
      deps.log(`${OVERSEER_NAME}.overseer_failed`, { error: String((e as Error)?.message ?? e), ...unreadable });
    } finally {
      running = false;
    }
  };
  tick();
  const timer = setInterval(tick, Math.max(intervalMs, OVERSEER_MIN_INTERVAL_MS));
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

/** The verdicts a PR-hour ladder's scorecards carry. A result with no verdict had too little to compare, and is left out. */
function ladderVerdicts(cards: readonly GardenerEvent[]): Array<Omit<MeasuredRemedy, "origin">> {
  return cards.flatMap(({ row }) => (Array.isArray(row.results) ? row.results : []).flatMap((r: unknown) =>
    isRecord(r) && typeof r.task_id === "string" && (r.verdict === "credit" || r.verdict === "debit")
      ? [{ taskId: r.task_id, verdict: r.verdict, before: Number(r.before), after: Number(r.after), compared: Number(r.compared), fellAsFar: Number(r.fellAsFar) }] : []));
}

/** W1-T19791: the rounds of a remedy's cause beside those of every cause no remedy aimed at, over the windows its share was judged on. */
function untouchedRounds(rounds: readonly RemedyRound[], key: string, mergedAtMs: number, nowMs: number, remedies: readonly CiFrictionRemedyTask[]): UntouchedComparison {
  const span = Math.min(Math.max(0, nowMs - mergedAtMs), CI_FRICTION_EFFECT_MAX_WINDOW_MS);
  const aimedAt = new Set(remedies.flatMap((r) => {
    const at = Date.parse(r.mergedAt ?? "");
    return at > mergedAtMs - span && at <= nowMs ? [parseCiFrictionOrigin(r.origin)?.key] : [];
  }));
  const costs = new Map<string, { before: number; after: number }>();
  for (const r of rounds) {
    const at = Date.parse(r.at ?? "");
    const side = at >= nowMs - span && at <= nowMs ? "after" : at < mergedAtMs && at >= mergedAtMs - span ? "before" : undefined;
    if (side === undefined || isPreopenCause(r.causeKey) !== isPreopenCause(key)) continue;
    const held = costs.get(r.causeKey) ?? { before: 0, after: 0 };
    held[side]++;
    costs.set(r.causeKey, held);
  }
  return compareWithUntouched(costs.get(key) ?? { before: 0, after: 0 }, [...costs].filter(([k]) => k !== key && !aimedAt.has(k)).map(([, c]) => c));
}

/**
 * What a merged ci-friction `draft` did to its cause, judged on the REMEDY's build — not the filing PR's
 * merge, which only adds a plan record. Undecided until the filed task's build has merged and its
 * equal before/after windows hold enough evidence (`ciFrictionRemedyEffect`). A docs-only record is a
 * debit as soon as it merges: it changes no code path, so the filing bought nothing.
 * W1-T19791: a fall that half of the untouched causes of a similar size matched is no credit but a debit.
 */
export function ciFrictionEffectReading(
  pr: { gardener: string; url: string; mergedAt: string },
  rows: readonly Row[],
  remedyFor: (origin: string) => CiFrictionRemedyTask | undefined,
  rounds: () => readonly RemedyRound[],
  nowMs: number,
  remedies: () => readonly CiFrictionRemedyTask[] = () => [],
  outside: () => readonly OutsideCause[] = () => [],
): EffectReading | undefined {
  if (pr.gardener !== "ci-friction") return undefined;
  const filing = rows.find((r) => r.step === "ci-friction.scorecard" && r.pr_url === pr.url);
  const origin = typeof filing?.untracked === "string" ? `ci-friction:${filing.untracked}` : undefined;
  const parsed = origin ? parseCiFrictionOrigin(origin) : undefined;
  if (!origin || !parsed) return undefined;
  const remedy = remedyFor(origin);
  const mergedAtMs = Date.parse(remedy?.mergedAt ?? "");
  if (!remedy || !Number.isFinite(mergedAtMs)) return undefined;
  if (isDocOnlyRemedy(remedy)) {
    return { before: 0, after: 0, se: 0, verdict: "debit", taskId: remedy.id, reason: `${remedy.id} was built as a docs-only record, which changes no code path` };
  }
  // W1-T19792: rounds in hours with a known outside cause are left out for every cause alike.
  const spans = spansLeftOut(outside(), (affects) => parseCiFrictionOrigin(affects)?.key === parsed.key, remedy.id);
  const span = Math.min(Math.max(0, nowMs - mergedAtMs), CI_FRICTION_EFFECT_MAX_WINDOW_MS);
  if (mostlyLeftOut(spans, mergedAtMs - span, mergedAtMs) || mostlyLeftOut(spans, nowMs - span, nowMs)) return undefined;
  const counted = spans.length === 0 ? rounds() : rounds().filter((r) => !spans.some((s) => Date.parse(r.at ?? "") >= s.fromMs && Date.parse(r.at ?? "") < s.toMs));
  const effect = ciFrictionRemedyEffect(counted, parsed.key, mergedAtMs, nowMs);
  if (effect.verdict !== "credit" && effect.verdict !== "debit") return undefined;
  const untouched = effect.verdict === "credit" ? untouchedRounds(counted, parsed.key, mergedAtMs, nowMs, remedies()) : undefined;
  const matched = untouched?.verdict === "debit";
  const share = (w: { k: number; n: number }) => (w.n > 0 ? w.k / w.n : 0);
  return { before: share(effect.before), after: share(effect.after), se: 0, verdict: matched ? "debit" : effect.verdict, taskId: remedy.id,
    reason: `${remedy.id}: ${effect.reason}${untouched ? `; ${untouched.fellAsFar} of ${untouched.compared} causes of a similar size that nobody fixed fell as far` : ""}` };
}

/** A gardener's PR URL: its owner, repository and number. */
const GITHUB_PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/;
/** W1-T16797: the fixed reason a PR in another repository is not read. */
const FOREIGN_PR_REPOSITORY = "the pull request's repository is neither this instance's repository nor its plan destination, so it is not read";

/** The production wiring: the ledger union, GitHub REST for PRs (in the repository each URL names), and the ci-friction
 *  remedies of the public catalog and the plan destination's. */
export function productionGardenerOverseerPorts(opts: {
  stateDir: string;
  repoRoot: string;
  owner: string;
  repo: string;
  fetch: (args: string[]) => unknown;
  log: GardenerOverseerPorts["log"];
  escalate?: GardenerOverseerPorts["escalate"];
  closeIssue?: GardenerOverseerPorts["closeIssue"];
  clock?: Clock;
  registeredGardenNames?: GardenerOverseerPorts["registeredGardenNames"];
}): GardenerOverseerPorts {
  const clock = opts.clock ?? systemClock;
  const checkout = opts.repoRoot;
  // Read lazily and once per pass: only a merged ci-friction filing awaiting its verdict needs them.
  let remedies: CiFrictionRemedyTask[] | undefined;
  let rounds: RemedyRound[] | undefined;
  const gitIn = (dir: string): CiFrictionGit => (args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const git = gitIn(opts.repoRoot);
  const shardsOf = (root: string): string => relative(root, join(resolveRepoLayout(root).planDir, "tasks.d"));
  // W1-T16797: the plan destination's ci-friction remedies, read beside the public ones (`withCiFrictionDestinationPlan`)
  // at the destination checkout's last fetched main, as the public catalog is read at the core checkout's. A destination
  // commit is a filing, never a build, so each remedy is dated by its build's trailer commit on CORE main — the same
  // body-credited time a public remedy gets. A destination that cannot be read leaves only its own remedies unmeasured;
  // no row quotes git or names the checkout (W1-T11768).
  const destinationRemedies = (publicRemedies: CiFrictionRemedyTask[]): CiFrictionRemedyTask[] => {
    const plan = withCiFrictionDestinationPlan({ tasks: publicRemedies }, opts.stateDir, (checkoutDir) => {
      const unreadable: string[] = [];
      const tasks = readCiFrictionPlanTasks(gitIn(checkoutDir), shardsOf(checkoutDir), "origin/main", (path, reason) => unreadable.push(`${path}: ${reason}`), "destination");
      return { tasks, ...(unreadable.length > 0 ? { unreadable } : {}) };
    });
    if (plan.destination?.outcome === "unreadable") {
      opts.log(`${OVERSEER_NAME}.remedy_plan_unreadable`, { catalog: "destination", reason: plan.destination.reason });
      return [];
    }
    const added = plan.tasks.filter((task) => task.catalog === "destination");
    if (added.length === 0) return [];
    let builds = new Map<string, string>();
    try {
      builds = bodyCreditedMergeTimes(git, "origin/main", added.map((task) => task.id));
    } catch {
      // Not "never built": the remedies stay unmeasured this pass, under a row naming why.
      opts.log(`${OVERSEER_NAME}.remedy_plan_unreadable`, { catalog: "destination", reason: "the build commits of the plan destination's remedies could not be read on core main" });
    }
    return added.map(({ mergedAt: _filedOrFlipped, ...task }) => {
      const builtAt = builds.get(task.id);
      return builtAt ? { ...task, mergedAt: builtAt } : task;
    });
  };
  // An unreadable plan or ledger leaves the effect UNMEASURED, under a row naming why — never a verdict.
  const remediesOnce = (): CiFrictionRemedyTask[] => {
    if (!remedies) {
      let publicRemedies: CiFrictionRemedyTask[] = [];
      try {
        publicRemedies = readCiFrictionPlanTasks(git, shardsOf(opts.repoRoot));
      } catch (error) {
        opts.log(`${OVERSEER_NAME}.remedy_plan_unreadable`, { error: String((error as Error)?.message ?? error).split("\n")[0] });
      }
      remedies = [...publicRemedies, ...destinationRemedies(publicRemedies)];
    }
    return remedies;
  };
  const remedyFor = (origin: string): CiFrictionRemedyTask | undefined => remediesOnce().find((t) => t.origin === origin);
  const roundsOnce = (): RemedyRound[] => {
    if (!rounds) {
      try {
        rounds = remedyRoundsOf(ciFrictionRoundsFromLedger(readCiFrictionLedgerRecords(opts.stateDir, undefined, undefined, ciFrictionRoundRow)));
      } catch (error) {
        opts.log(`${OVERSEER_NAME}.remedy_rounds_unreadable`, { error: String((error as Error)?.message ?? error) });
        rounds = [];
      }
    }
    return rounds;
  };
  /** `<owner>/<repo>` to read a PR in: the configured core repository, or the repository the plan destination names. */
  const pullsRepository = (owner: string, repo: string): string | undefined => {
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    if (same(owner, opts.owner) && same(repo, opts.repo)) return `${opts.owner}/${opts.repo}`;
    const destination = planDestinationRepository(opts.stateDir);
    return destination.outcome === "named" && same(owner, destination.owner) && same(repo, destination.repo) ? `${destination.owner}/${destination.repo}` : undefined;
  };
  return {
    stateDir: opts.stateDir,
    log: opts.log,
    escalate: opts.escalate,
    clock,
    registeredGardenNames: opts.registeredGardenNames ?? (() => {
      try {
        return parseGardenerRuntime(JSON.parse(readFileSync(join(opts.stateDir, GARDENER_RUNTIME_FILE), "utf8")))
          .gardens.filter(garden => garden.enabled).map(garden => garden.name);
      } catch (error) {
        opts.log(`${OVERSEER_NAME}.registry_unreadable`, { error: String((error as Error)?.message ?? error) });
        return undefined;
      }
    }),
    readRows: () => {
      const since = fixedClock(clock.now() - OVERSEER_LEDGER_WINDOW_MS).iso();
      const once = oneCopyOfEach();
      const held = cutLedgerRows(overseerRowCut(once));
      const read = readLedgerUnionRecordsSync(opts.stateDir, { ...held.options, since, pattern: OVERSEER_LINE_PATTERN,
        rotationRecords: held.keptArchives(opts.stateDir, OVERSEER_KEPT_ROWS, kept => shareNames(kept, once)),
        rotationWindowMs: OVERSEER_LEDGER_WINDOW_MS, minRotations: 2, refuseIncomplete: true });
      if (!read.ok) throw new Error(`overseer ledger union incomplete: ${read.unread.length} file(s) unread`);
      return held.rows;
    },
    retroAttempt: () => loadRetroAttemptRecord(join(opts.stateDir, RETRO_ATTEMPT_FILE)),
    measurementRuns: () => {
      const history = readMeasurementRunHistory(opts.stateDir);
      if (history === undefined) return undefined;
      const { enabled, minIntervalMinutes } = loadPolicy(policyPath(checkout)).values.measurementCadence;
      return { ...history, enabled, minIntervalMinutes };
    },
    prInfo: (url) => {
      const named = GITHUB_PR_URL.exec(url);
      if (!named) return undefined;
      const [, owner, repo, n] = named;
      // W1-T16797: the PR is read in the repository its URL names — this instance's, or the plan destination a gardener
      // now files in. Any other repository is not read: its number would name an unrelated PR here.
      const where = pullsRepository(owner!, repo!);
      if (!where) {
        opts.log(`${OVERSEER_NAME}.pr_unreadable`, { pr_url: url, reason: FOREIGN_PR_REPOSITORY });
        return undefined;
      }
      try {
        const pr = opts.fetch(["api", `repos/${where}/pulls/${n}`]) as { merged?: boolean; state?: string; title?: string; created_at?: string; merged_at?: string | null };
        const state: PrState = pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open";
        if (state === "open") return { state, title: pr.title ?? "", paths: [] };
        const files = opts.fetch(["api", `repos/${where}/pulls/${n}/files?per_page=100`]) as Array<{ filename?: string }>;
        return { state, title: pr.title ?? "", paths: files.map((f) => f.filename).filter((f): f is string => typeof f === "string"),
          ...(isDate(pr.created_at) ? { createdAt: pr.created_at } : {}), ...(pr.merged_at ? { mergedAt: pr.merged_at } : {}) };
      } catch (error) {
        opts.log(`${OVERSEER_NAME}.pr_unreadable`, { pr_url: url, error: String((error as Error)?.message ?? error) });
        return undefined;
      }
    },
    effectReading: (pr, rows) => ciFrictionEffectReading(pr, rows, remedyFor, roundsOnce, clock.now(), remediesOnce, () => outsideCauses(opts.stateDir)),
    measuredRemedies: () => measuredRemedies(opts.stateDir, fixedClock(clock.now() - REMEDY_VERDICT_DAYS * DAY_MS).iso().slice(0, 10))
      .flatMap((remedy) => (remedy.origin.startsWith("scout:") ? [{ ...remedy, gardener: "scout", actionClass: SCOUT_FILING }] : [])),
    closeIssue: opts.closeIssue ?? ((url, comment) => {
      const gateway = ghIssueGateway(opts.owner, opts.repo);
      if (!gateway.closeWithComment) throw new Error("issue gateway cannot close issues");
      gateway.closeWithComment(url, comment);
    }),
    readEscalationRows: () => {
      const read = readLedgerUnionRecordsSync(opts.stateDir, {
        since: fixedClock(clock.now() - KEEP_MS).iso(), step: [`${OVERSEER_NAME}.escalated`, `${OVERSEER_NAME}.cleared`],
        rotationWindowMs: KEEP_MS, minRotations: 2, refuseIncomplete: true,
      });
      if (!read.ok) throw new Error(`the ledger union was incomplete: ${read.unread.length} file(s) unread`);
      return read.rows;
    },
  };
}
