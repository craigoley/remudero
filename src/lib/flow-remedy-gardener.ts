import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { checkoutHeadStamp } from "./checkout-head.js";
import { bodyCreditedMerges, CI_FRICTION_PAYBACK_MS, ciFrictionRecordVerdict, ciFrictionRemedyCostFloor, type CiFrictionMergedPr, ciFrictionRecencyWeight, gitCiFrictionOwnerSearch, isCiFrictionTestFile, type CiFrictionPlanState } from "./ci-friction-gardener.js";
import { CI_FRICTION_EFFECT_MAX_WINDOW_MS, CI_FRICTION_EFFECT_SETTLE_WINDOW_MS, CI_FRICTION_ESCALATE_RUNG, type CiFrictionRemedyTask, type OwnerSearch, type RemedyEffect } from "./ci-friction-remedy.js";
import { mostlyLeftOut, outsideCauses, outsideSpans, spansLeftOut, type OutsideCause } from "./after-check.js";
import type { Escalation } from "./escalate.js";
import { rowPrNumber } from "./fix-progress-judge.js";
import { compareWithUntouched, measureRemedy, prHoursMetric, REMEDY_WIDENED_BEFORE_WINDOW_MS, runBranchTaskId, type HoursCharge, type UntouchedComparison } from "./remedy-effect.js";
import { slug } from "./feedback-docket.js";
import { prepareGardenTaskIds, gardenRefusedAt, gardenLedgerBucket, type GardenTaskIdMinter, type GardenAction, type GardenCheckout, type GardenerDeps, type GardenSpec } from "./gardener.js";
import { ghJsonAsync, ghTextAsync } from "./github-transport.js";
import { PR_TERMINAL_STEP } from "./ledger-carry.js";
import { createHash } from "node:crypto";
import { createKeptTexts, ledgerRotationDigests, ledgerRotationEntries, readLedgerUnionRecordsSync, type LedgerGrepFsDeps, type LedgerRotationHook } from "./ledger-union.js";
import { machineShardFilingRefusal, machineShardLandingGuard, renderMachineShard } from "./machine-filing.js";
import { retirementReopensAt, type RetirementDated } from "./mechanical-rulings.js";
import { readLastGoodOpsCatalogSnapshot, readOpsCatalogSnapshotAsync } from "./ops-catalog-source.js";
import { newTestPath, parseTasksFromYaml, type Plan } from "./plan.js";
import { plainTestSlug } from "./rule-suites.js";
import { planDestinationRepository } from "./plan-destination.js";
import { blockerOwnerModule, PR_BLOCKERS, type PrBlocker } from "./pr-blocker.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { FAILED_RULE_SUITES_FIELD, modulesOfSuite, ruleSuiteCause, ruleSuiteOfCause, ruleSuitesByHead } from "./operator-interventions.js";
import type { LedgerRecord } from "./retro.js";
import { ADMISSION_FLOW_STEP, observeAdmissionFlow, type AdmissionFlowInput, type AdmissionFlowReport } from "./flow-gardener.js";
import { feedbackContentDigest } from "./contributor-admission.js";

export interface PrOutcome { state: "open" | "closed" | "merged"; at?: string; mergedBy?: string }
export interface Charge { pr: number; key: string; start: number; end: number; hours: number; reason: string; owner: string; handedOff?: boolean;
  /** The files a hand repair changed. */ files?: readonly string[] }
type EligibilityArm = "unowned" | "failed" | "past p90" | "open own-red" | "CI hand-off";
const FLOW_ROUND_STEPS = new Set(["fix.dispatch", "sweep.review_admitted", "review.posted"]);

export interface Episode {
  pr: number; key: string; owner: string; start: number; end: number;
  outcome: "open" | "cleared" | "failed" | "unknown"; eligible: boolean;
  charges: Charge[];
  handedOff?: boolean;
  flow?: { ownerActed: boolean; waitOnly: boolean; eligibilityArm?: EligibilityArm };
}
export interface Price { key: string; hours: number; prs: number; owners: string[]; thresholdHours?: number }
export interface Prior { task: CiFrictionRemedyTask; effect?: RemedyEffect }
export interface FlowAction extends GardenAction<"draft"> {
  price: Price; origin: string; rung: number; prior?: Prior; escalation?: string;
  charges: Charge[]; population: number[];
  admissionShadow?: boolean;
  eligibilityCounts?: Record<EligibilityArm, number>;
}
export interface Inventory {
  charges: Charge[]; episodes: Episode[]; priced: Price[]; candidates: Price[];
  /** W1-T18370: what one of this ladder's fixes costs, the fixes behind that number and the days of rows it was read over. */
  costFloor?: { minutes: number; remedies: number; days: number };
  /** `below_cost`: the blocker costs less than a fix, so it is neither drafted nor escalated. */
  /** `refused`: its filing was refused a short while ago, so the ladder went on to the next blocker. */
  next?: FlowAction; ladder: Array<{ cause: string; state: string; rung: number; effect?: RemedyEffect; reason?: string; origin?: string }>;
  /** W1-T19791: this ladder's filed remedies by the cause each aims at, for {@link ladderResults}. */
  remedies?: { taskId: string; key: string; mergedAt?: string }[];
  /** W1-T19791: cost older than this ladder prices, which only {@link ladderResults} counts. */
  earlierCharges?: (HoursCharge & { hours: number })[];
  /** W1-T19795: the results of the remedies whose cause has its own rules, which are not in `remedies`. */
  ruledResults?: LadderResult[];
}
/** W1-T12548: why the ladder cannot file this draft in this pass, or undefined when it can. */
export type LadderFileable = (action: FlowAction) => string | undefined;
/** W1-T20379: when the filing under this origin was refused, while the refusal holds; undefined when it may be filed. */
export type LadderRefusedAt = (origin: string) => string | undefined;
export interface FlowGardenSources {
  owner: string; repo: string;
  mintTaskId: GardenTaskIdMinter;
  ledgerRecords?: () => readonly LedgerRecord[];
  planState?: () => CiFrictionPlanState;
  prOutcomes?: (prs: readonly number[]) => ReadonlyMap<number, PrOutcome>;
  ownerSearch?: OwnerSearch;
  draftShard?: (action: FlowAction, taskId: string) => string;
  escalate?: (escalation: Escalation) => string | null;
  admission?: AdmissionFlowInput;
}

/** W1-T19795: what a ladder does differently for one kind of cause. A cause without rules keeps the ladder's own way. */
export interface CauseRules {
  /** The module the remedy of this rung starts from; no text search runs. */
  ownerFile?: (rung: number) => string | undefined;
  /** Why this cause is a question for the operator, never a task. */
  question?: string;
  /** The charges that name one cause a single change could remove, or why there are none. Only those are filed. */
  sharedCause?: (charges: readonly Charge[]) => { charges: Charge[] } | { none: string };
  /** What the remedy's builder does first, and what the remedy may not do. */
  task: string;
  /** How its effect is measured, in place of the share of PR-hours. */
  measuredBy: string;
}

/**
 * W1-T7421: the draft -> measure effect -> escalate ladder, kept ONE implementation. A garden that prices a
 * cause and files one remedy per cause names its {@link LadderKind}; the flow gardener is one (`flow-blocker`),
 * the fix-lane gardener another (`fix-lane`). Nothing below forks on which.
 */
export interface LadderKind {
  /** The garden's spec name (ledger prefix, branch stem). */
  name: string;
  /** The `origin:` prefix a remedy task carries: `<prefix>:<cause key>[#r<rung>]`. */
  prefix: string;
  /** The ledger step whose pr_url rows prove a filing is in flight, and the one an escalation is recorded on. */
  receiptStep: string;
  escalatedStep: string;
  /** The stem of the remedy's shard and test names. */
  stem: string;
  title: (action: FlowAction) => string;
  commitTitle: (cause: string) => string;
  claim: (cause: string) => string;
  ownerLine: (action: FlowAction) => string;
  evidenceLine: (pr: number, hours: number, reason: string) => string;
  escalationSummary: (cause: string) => string;
  /** Files a remedy may own when no source file mentions the cause's text. */
  fallbackFiles?: readonly string[];
  /** Admission proposals have a one-remedy/one-owner-judgment shadow budget, not live effects. */
  shadowAdmission?: boolean;
  /** W1-T9597: a `<PR blocker>:<reason>` key is owned by its declared owner's module, never by a text search. */
  declaredOwners?: boolean;
  /** W1-T11097: the modules that measure this ladder's own cause; a remedy scoped to one is a relabel, so it escalates. */
  ownModules?: readonly string[];
  /** This ladder's causes are refusals and holds, so its remedy must also keep the check that refuses. A cause with its own rules is no refusal. */
  refusalStillApplies?: boolean;
  /** W1-T17862, W1-T18952: the fields this ladder reads of a step's rows. A digest and a read hold these alone, `step` aside;
   *  a step without an entry keeps whole rows. */
  rowFields?: Readonly<Record<string, readonly string[]>>;
  /** W1-T17728: the class a stored origin's key belongs to today, so a remedy filed under an older key keeps its class. */
  classKey?: (key: string) => string;
  /** W1-T19795: a cause with its own rules, or undefined. */
  causeRules?: (key: string) => CauseRules | undefined;
  /** W1-T19795: the effect of a remedy whose cause has rules; the ladder's scorecard results leave such a remedy out. */
  effectOf?: (key: string, mergedMs: number, nowMs: number) => RemedyEffect;
}

function flowCauseLabel(cause: string): string {
  return cause.replace(/ \(round (?:<run>|DAEMON-<sha>:<n>:<sha>)\)$/, "");
}

/** W1-T18952: what a round's row says of its pull request ({@link rowPrNumber}) and its time. */
const ROUND_FIELDS = ["ts", "pr_number", "repair_pr_url", "pr_url"];
/** W1-T18952: a scorecard row is a filing's receipt; its price list and its ladder are the pass's report, read by no pass. */
const RECEIPT_FIELDS = ["ts", "pr_url", "next"];

export const FLOW_LADDER: LadderKind = {
  name: "flow-remedy", prefix: "flow-blocker", receiptStep: "flow-remedy.scorecard", escalatedStep: "flow.remedy_escalated", stem: "flow",
  title: a => `THE FLOW GARDENER'S COSTLIEST UNOWNED BLOCKER — ${a.price.key} cost ${a.price.hours.toFixed(2)} PR-hours`,
  commitTitle: cause => `chore(plan): draft a flow remedy for ${cause}`,
  claim: cause => `${flowCauseLabel(cause)} is cleared by its owner without manual intervention`,
  ownerLine: a => {
    const owner = a.price.owners.includes("NONE") ? "NONE is absent" : a.price.owners.join(", ") + " failed to clear eligible episodes";
    const counts = Object.entries(a.eligibilityCounts ?? {}).map(([arm, count]) => `${arm} ${count}`).join(", ");
    return `Owner ${owner}.${counts ? ` Eligible episodes by arm: ${counts}.` : ""}`;
  },
  evidenceLine: (pr, hours, reason) => `- PR #${pr}: ${hours.toFixed(2)} PR-hours — ${reason}`,
  escalationSummary: cause => `Flow blocker: ${cause} still costs PR-hours`,
  declaredOwners: true,
  ownModules: ["src/lib/flow-remedy-gardener.ts"],
  rowFields: {
    "sweep.disposed": ["ts", "pr_number", "head_sha", "blocker", "blocker_owner", "disposition", "acted", "reason", "red_checks", FAILED_RULE_SUITES_FIELD],
    "review.posted": [...ROUND_FIELDS, "status_recovered", "status_confirmed", "review_source"],
    "fix.dispatch": ROUND_FIELDS, "sweep.review_admitted": ROUND_FIELDS, "flow-remedy.scorecard": RECEIPT_FIELDS,
  },
};

export const ADMISSION_FLOW_LADDER: LadderKind = { ...FLOW_LADDER, prefix: "admission-flow", shadowAdmission: true };

/** Distinct PR episodes, not retries, head pushes or repeated receipt rows, measure recurrence. */
export interface AdmissionRecurrenceSample {
  atMs: number; repositoryId: number; policyDigest: string; populationDigest: string;
  coverage: string; domain: "shadow"; population: number[]; episodes: string[];
}
export function admissionRecurrence(samples: readonly AdmissionRecurrenceSample[], mergedAtMs: number, nowMs: number): RemedyEffect {
  const unmeasured: RemedyEffect = { verdict: "unmeasurable", before: { k: 0, n: 0 }, after: { k: 0, n: 0 }, windowDays: 0, z: 0,
    reason: "unknown: no comparable controlled before/after windows and actual remedy merge" };
  const span = Math.min(nowMs - mergedAtMs, CI_FRICTION_EFFECT_MAX_WINDOW_MS);
  if (!Number.isFinite(span) || span <= 0) return unmeasured;
  const before = samples.filter(s => s.atMs >= mergedAtMs - span && s.atMs < mergedAtMs);
  const after = samples.filter(s => s.atMs >= mergedAtMs && s.atMs <= nowMs);
  const all = [...before, ...after], control = before[0];
  if (!control || !after.length || all.some(s => s.domain !== "shadow" || s.coverage !== "measured"
    || s.repositoryId !== control.repositoryId || s.policyDigest !== control.policyDigest || s.populationDigest !== control.populationDigest
    || feedbackContentDigest([...s.population].sort((a, b) => a - b)) !== s.populationDigest)) return unmeasured;
  const distinct = (rows: readonly AdmissionRecurrenceSample[]) => new Set(rows.flatMap(s => s.episodes));
  const beforeEpisodes = distinct(before), afterEpisodes = distinct(after);
  // A persistent old episode is not a new recurrence; retain its cause separately in the ladder.
  const k = [...afterEpisodes].filter(id => !beforeEpisodes.has(id)).length;
  const result = { before: { k: beforeEpisodes.size, n: control.population.length }, after: { k, n: control.population.length },
    windowDays: span / 86_400_000, z: 0 };
  if (result.before.n === 0 || result.before.k === 0) return { ...unmeasured, ...result };
  const persistent = [...afterEpisodes].some(id => beforeEpisodes.has(id));
  return { ...result, verdict: !persistent && k < result.before.k ? "credit" : "debit",
    reason: `observed distinct-episode recurrence: ${result.before.k}/${result.before.n} before, ${k}/${result.after.n} after; persistent ${persistent}; equal windows, no causal claim` };
}

function admissionEffect(records: readonly LedgerRecord[], cause: string, merge: number, now: number): RemedyEffect {
  const samples: AdmissionRecurrenceSample[] = [];
  for (const row of records.filter(r => r.step === ADMISSION_FLOW_STEP)) {
    if (row.mode !== "shadow" || row.corpusCoverage !== "measured" || !Number.isSafeInteger(row.repositoryId)
      || typeof row.policyDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.policyDigest)
      || typeof row.populationDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.populationDigest)
      || !Array.isArray(row.trusted) || !Array.isArray(row.affected) || !Number.isFinite(row.observedAtMs)) return admissionRecurrence([], merge, now);
    const prs = [...row.trusted, ...row.affected] as AdmissionFlowReport["affected"];
    if (prs.some(r => !Number.isSafeInteger(r.pr) || r.pr <= 0 || !Number.isSafeInteger(r.itemId) || r.itemId <= 0
      || !/^admission-[a-f0-9]{64}$/.test(r.causeKey))) return admissionRecurrence([], merge, now);
    samples.push({ atMs: Number(row.observedAtMs), repositoryId: Number(row.repositoryId), policyDigest: row.policyDigest,
      populationDigest: row.populationDigest, coverage: "measured", domain: "shadow", population: prs.map(r => r.pr),
      episodes: row.affected.filter((r: AdmissionFlowReport["affected"][number]) => r.causeKey === cause).map((r: AdmissionFlowReport["affected"][number]) => `${r.itemId}:${cause}`) });
  }
  return admissionRecurrence(samples, merge, now);
}

/** Typed cause keys enter the ONE ladder directly, never through the free-text SHA normalizer. */
export function admissionFlowInventory(report: AdmissionFlowReport, records: readonly LedgerRecord[], tasks: readonly CiFrictionRemedyTask[], nowMs: number): Inventory {
  const eligible = report.corpusCoverage === "measured" ? report.affected.filter(r => r.evidence !== "current-disposition" || r.status === "owner-action") : [];
  const episodes: Episode[] = eligible.map(r => ({ pr: r.pr, key: r.causeKey, owner: "admission-shadow", start: r.openedAtMs, end: nowMs,
    outcome: "unknown", eligible: true, charges: [{ pr: r.pr, key: r.causeKey, start: r.openedAtMs, end: nowMs,
      hours: (nowMs - r.openedAtMs) / 3_600_000, reason: r.originalReason ?? r.evidence, owner: "admission-shadow" }] }));
  const inv = ladderOf(ADMISSION_FLOW_LADDER, episodes, records, tasks, nowMs);
  if (inv.next) { inv.next.admissionShadow = true; inv.next.reason = `${inv.next.price.key}: observed open exposure, not causal attribution; shadow proposal only`; }
  return inv;
}

/** Write intent before any diagnostic acknowledgement; lost acknowledgement never resets it. */
export function recordAdmissionFlowProposal(deps: GardenerDeps, action: FlowAction): void {
  if (!/^admission-[a-f0-9]{64}$/.test(action.price.key) || action.admissionShadow !== true || ![1, 2].includes(action.rung)) {
    deps.log("admission_flow.proposal_unknown", { reason: "invalid-proposal", permission: "not-granted" }); return;
  }
  const effect = action.escalation ? "owner-judgment" : "remedy";
  const dir = join(deps.stateDir, "admission-flow-shadow-intents");
  const token = join(dir, `${action.price.key}-${effect}.json`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(token, JSON.stringify({ version: "admission-flow-intent-v1", mode: "shadow", effect, cause: action.price.key,
      origin: action.origin, permission: "not-granted", originalReasons: action.charges.map(c => c.reason), atMs: (deps.clock ?? systemClock).now() }) + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    // EEXIST includes unreadable/corrupt existing tokens: never delete them into a fresh budget.
    deps.log("admission_flow.proposal_unknown", { cause: action.price.key, reason: (error as NodeJS.ErrnoException).code === "EEXIST"
      ? "existing-intent-or-lost-acknowledgement" : "intent-unreadable", permission: "not-granted" }); return;
  }
  deps.log("admission_flow.proposal_shadow", { cause: action.price.key, effect, mode: "shadow", permission: "not-granted",
    remedy_max: 1, owner_judgment_max: 1, original_reason: "retained-in-private-intent", required_checks: "ordinary-current-head-checks-required" });
}

const originOf = (kind: LadderKind, key: string, rung: number) => `${kind.prefix}:${key}${rung > 1 ? `#r${rung}` : ""}`;
const parseOrigin = (kind: LadderKind, origin: string) =>
  new RegExp(`^${kind.prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(.+?)(?:#r(\\d+))?$`).exec(origin);
/** The cause and the rung that a filing's origin names, under the key this ladder prices the cause by today. */
function classifiedOrigin(kind: LadderKind, origin: unknown) {
  const parsed = typeof origin === "string" ? parseOrigin(kind, origin) : undefined;
  if (!parsed) return;
  // Admission uses typed, opaque keys. Free-text origins have already passed the original classifier.
  const settled = kind.shadowAdmission ? parsed[1]! : volatileReasonValues(parsed[1]!);
  const key = kind.classKey?.(settled) ?? settled;
  const rung = Number(parsed[2] ?? 1);
  return { key, rung, origin: originOf(kind, key, rung), lineage: parsed[1]! };
}

// The round suffix follows either run id. Stored origins can already have the old SHA and number placeholders.
const FIX_RUN = /\b(?:DAEMON-(?:\d+\b|<sha>)|work-fix-dispatch-(?:[\w-]+?-(?:<sha>|<n>)-(?:[a-f0-9]{4}\b|<n>)|\w+(?:-\w+)*))(?::(?:\d+|<n>):(?:\d+\b|<sha>|<n>))?/g;
const volatileReasonValues = (reason: string) => reason
  .replace(FIX_RUN, "<run>")
  .replace(/\bW\d+-T\d+\b/g, "<task>")
  .replace(/(?<!\w)[+-]?\b\d+(?:\.\d+)?(ms|s|m|h|d)\b/g, "<n>$1")
  .replace(/(?<![\w-])-(?=\d+(?:\.\d+)?\b|<n>)/g, "");
/** Normalises a free-text reason into a class key: shas, PR numbers and counts collapse, the detail after " — " drops. */
export const reasonClass = (reason: string) => volatileReasonValues(reason.split(" — ")[0]!)
  .replace(/\b[0-9a-f]{7,40}\b/gi, "<sha>")
  .replace(/\/pull\/\d+/g, "/pull/<n>").replace(/\b\d+(?:\.\d+)?\b/g, "<n>").trim();
/** W1-T18793: the longest cause name a ledger row carries whole. */
const LEDGER_CAUSE_CHARS = 160;
/** W1-T18793: a cause as a ledger row names it. A class can be a whole refusal text, and one pass wrote it into three rows, so
 *  a scorecard row reached 4.8 MB. A long name keeps its first line's start and a digest of all of it, so two causes never
 *  share a name; a name already in this form is unchanged. The garden itself keeps the whole key: it matches filed origins. */
export function briefCause(cause: string): string {
  if (cause.length <= LEDGER_CAUSE_CHARS) return cause;
  const start = cause.split("\n", 1)[0]!.slice(0, LEDGER_CAUSE_CHARS - 20).trimEnd();
  return `${start} … #${createHash("sha256").update(cause).digest("hex").slice(0, 12)}`;
}
/** A recurring check and its observed red heads, read beside the sweep's disposition rows. */
export const CI_LESSON_HANDOFF_STEP = "ci_learning.ladder_handoff";
/** The fleet App as REST (`remudero-fleet[bot]`), `gh` (`app/remudero-fleet`) and GraphQL (`remudero-fleet`) spell it —
 *  `readOutcomes` asks GraphQL, so the bare login is the one a fleet merge actually carries (sweep's isFleetAppAuthor). */
export const isFleet = (actor: string | undefined) =>
  actor === "remudero-fleet[bot]" || actor === "app/remudero-fleet" || actor === "remudero-fleet";

/** Bump whenever {@link ladderRotationDigests}' reduce changes. */
export const LADDER_DIGEST_VERSION = "1";
/** A ladder read's digest store: one per step set, so two ladders' reads never replace each other's digests. */
export function ladderDigestHolder(steps: readonly string[]): string {
  return `ladder.${createHash("sha256").update([...new Set(steps)].sort().join("\n")).digest("hex").slice(0, 16)}`;
}

/**
 * W1-T15630: a ladder read's archived rotations, answered from durable digests ({@link ledgerRotationDigests}) reduced to
 * `steps`. A ladder pass is a fresh garden child process, and its read has no time window, so before this every pass
 * gunzipped and parsed every archived rotation (330 on the fleet host, 1.41 GB, 47 new a day) once per ladder it reads.
 * OBSERVED 2026-12-01: one flow-remedy pass used 283.7 CPU-seconds. A rotation is written once, so a later pass
 * decompresses only rotations cut since the last one; the rows are the full read's. Only a line naming a wanted step
 * (or a torn one) is parsed.
 */
export function ladderRotationDigests(stateDir: string, steps: readonly string[], fsDeps?: LedgerGrepFsDeps,
  rowFields?: LadderKind["rowFields"]): LedgerRotationHook {
  const wanted = new Set(steps);
  const rawPattern = new RegExp([...wanted].map((name) => JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).concat("^[^{]", "[^}]$").join("|"));
  return ledgerRotationDigests(stateDir, (rows) => rows.filter((row) => wanted.has(row.step as string)).map((row) => rowCutTo(rowFields, row)),
    { holder: ladderDigestHolder(steps), reducerVersion: digestVersion(rowFields), rawPattern }, fsDeps).rotationRecords;
}

/** The kept fields are part of the version, so a digest cut to other fields is never read as this one. A ladder that cuts
 *  sweep rows alone keeps the version of W1-T17862, so its digests are not made anew. */
function digestVersion(rowFields: LadderKind["rowFields"] = {}): string {
  return [LADDER_DIGEST_VERSION, ...Object.entries(rowFields).flatMap(([step, fields]) => step === "sweep.disposed" ? fields : [`${step}:`, ...fields])].join(",");
}

/** W1-T17862: a `row` cut to the fields its step names; a row of any other step stays whole. */
function rowCutTo(rowFields: LadderKind["rowFields"], row: Record<string, unknown>): Record<string, unknown> {
  const fields = rowFields?.[row.step as string];
  return fields === undefined ? row
    : Object.fromEntries(["step", ...fields].flatMap((field) => row[field] === undefined ? [] : [[field, row[field]]]));
}

/** W1-T17862: takes the union's rows one by one, cuts each and keeps it once. The archives' rows come cut and the live file's
 *  whole, so a replay is only seen once both are cut; the union then keeps no row of its own. W1-T18952: the kept rows hold
 *  each equal text once. */
function cutRowCollector(rowFields: NonNullable<LadderKind["rowFields"]>): { rows: LedgerRecord[]; take: (row: Record<string, unknown>) => false } {
  const rows: LedgerRecord[] = [];
  const sameTime = new Map<unknown, LedgerRecord[]>();
  const { share } = createKeptTexts();
  return { rows, take: (whole) => {
    const row = rowCutTo(rowFields, whole) as LedgerRecord;
    const kept = sameTime.get(row.ts);
    if (kept?.some((other) => JSON.stringify(other) === JSON.stringify(row))) return false;
    if (kept === undefined) sameTime.set(row.ts, [row]);
    else kept.push(row);
    share([row]);
    rows.push(row);
    return false;
  } };
}

/** The ledger union the ladder reads: `steps` plus the kind's own receipt and escalation rows. Archived rotations come
 *  from {@link ladderRotationDigests}; an injected hook replaces them, and `null` parses every archive and keeps whole rows. */
export function readLadderRecords(stateDir: string, kind: LadderKind, steps: readonly string[] = ["sweep.disposed"],
  rotationRecords?: LedgerRotationHook | null): LedgerRecord[] {
  const step = [...new Set([...steps, kind.receiptStep, kind.escalatedStep, PR_TERMINAL_STEP])];
  const hook = rotationRecords === undefined ? ladderRotationDigests(stateDir, step, undefined, kind.rowFields) : rotationRecords;
  const cut = hook === null || kind.rowFields === undefined ? undefined : cutRowCollector({ ...kind.rowFields, [kind.receiptStep]: RECEIPT_FIELDS });
  const read = readLedgerUnionRecordsSync(stateDir, {
    step, requireArchives: true, refuseIncomplete: true, ...(hook === null ? {} : { rotationRecords: hook }),
    ...(cut === undefined ? {} : { dedupe: false, where: cut.take }),
  });
  if (!read.ok) throw new Error(`${kind.stem} ledger union unreadable: ${read.unread.join(", ") || "missing or incomplete rotations"}`);
  return cut?.rows ?? read.rows as LedgerRecord[];
}

export function readLadderPlan(repoRoot: string, kind: LadderKind, opsPlan?: Plan): CiFrictionPlanState {
  const git = (args: string[]) => execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  let degraded: string | undefined;
  try { git(["fetch", "--quiet", "--no-write-fetch-head", "origin", "+refs/heads/main:refs/remotes/origin/main"]); }
  catch (error) {
    const reason = `fetch failed (${String(error)}); read the last fetched origin/main`;
    degraded = reason;
  }
  const shards = relative(repoRoot, join(resolveRepoLayout(repoRoot).planDir, "tasks.d"));
  let listed = "";
  try { listed = git(["grep", "-l", "-E", `^[[:space:]]*origin:[[:space:]]*[\"']?${kind.prefix}:`, "origin/main", "--", shards]); }
  catch (error) { if ((error as { status?: number }).status !== 1) throw error; }
  const tasks: Array<CiFrictionRemedyTask & CiFrictionMergedPr & RetirementDated> = [];
  const unreadable: string[] = [];
  for (const path of listed.trim().split("\n").filter(Boolean).map(p => p.replace("origin/main:", ""))) {
    try {
      // W1-T12025: one shard is not a plan. `loadPlanFromYaml` resolves depends_on and superseded_by inside the blob
      // it is given, so a ladder shard naming a task in another shard read as unreadable and failed the pass
      // (W1-T11062 superseded_by W1-T11172, 2026-11-10). The shard's own schema is still checked here.
      const text = git(["show", `origin/main:${path}`]);
      for (const task of parseTasksFromYaml(text, path)) {
        if (!task.origin || !parseOrigin(kind, task.origin)) continue;
        const reopensAt = task.retirement !== undefined ? retirementReopensAt(text) : undefined;
        tasks.push({ id: task.id, origin: task.origin, status: task.status, retired: task.retirement !== undefined,
          files: [...(task.files ?? [])], path, ...(reopensAt ? { reopensAt } : {}) });
      }
    } catch (error) {
      const reason = `${path}: ${String(error)}`;
      unreadable.push(reason);
    }
  }
  if (opsPlan) {
    const publicIds = new Set(tasks.map(task => task.id));
    for (const task of opsPlan.tasks) {
      if (publicIds.has(task.id) || !task.origin || !parseOrigin(kind, task.origin)) continue;
      tasks.push({ id: task.id, origin: task.origin, status: task.status, retired: task.retirement !== undefined,
        files: [...(task.files ?? [])] });
    }
  }
  const merges = bodyCreditedMerges(git, "origin/main", tasks.map(task => task.id));
  for (const task of tasks) {
    const merge = merges.get(task.id);
    if (merge) { task.mergedAt = merge.at; task.mergedPr = merge.pr; }
  }
  return { tasks, degraded, unreadable };
}

export async function readOutcomes(prs: readonly number[], sources: Pick<FlowGardenSources, "owner" | "repo">): Promise<ReadonlyMap<number, PrOutcome>> {
  const result = new Map<number, PrOutcome>();
  // W1-T5538: one batched read per fifty PRs; a missing merger remains unknown, never owner-cleared.
  for (let offset = 0; offset < prs.length; offset += 50) {
    const batch = prs.slice(offset, offset + 50);
    const query = `query { repository(owner:${JSON.stringify(sources.owner)}, name:${JSON.stringify(sources.repo)}) { ${batch.map(pr =>
      `p${pr}:pullRequest(number:${pr}) { state mergedAt closedAt mergedBy { login } }`).join(" ")} } }`;
    const body = await ghJsonAsync(["api", "graphql", "-f", `query=${query}`]) as {
      errors?: unknown; data?: { repository?: Record<string, { state: string; mergedAt?: string; closedAt?: string; mergedBy?: { login: string } } | null> | null } | null };
    if (body.errors) throw new Error("flow PR outcomes unreadable: GraphQL errors");
    if (body.data === undefined || body.data === null) throw new Error("flow PR outcomes unreadable: data missing");
    const repository = body.data.repository;
    if (repository === undefined || repository === null) throw new Error("flow PR outcomes unreadable: repository missing");
    for (const pr of batch) {
      const row = repository[`p${pr}`];
      if (!row || !["OPEN", "CLOSED", "MERGED"].includes(row.state)) throw new Error(`flow PR #${pr} outcome missing`);
      result.set(pr, { state: row.state.toLowerCase() as PrOutcome["state"], at: row.mergedAt ?? row.closedAt ?? undefined, mergedBy: row.mergedBy?.login });
    }
  }
  return result;
}

/** W1-T14140: the checks a `sweep.disposed` row names red — its `red_checks` when it carries them (written only on a pass
 *  that dispatched a fix, W1-T4459), else the `<check> failed on <sha>` clauses describeCiFailures writes. `required checks
 *  red`, the reason for every PR whose rollup reads red, names none, so such a row joins a hand-off by its head alone. */
export function redChecksOf(row: LedgerRecord): string[] {
  if (Array.isArray(row.red_checks)) return row.red_checks.filter((check): check is string => typeof check === "string");
  return String(row.reason ?? "").split("; ")
    .flatMap((clause) => /^(.+?) failed on [0-9a-f]{7,40}(?= — |$)/i.exec(clause)?.[1] ?? []);
}

/** A hand-off's checks by PR, one entry per red head ({@link CI_LESSON_HANDOFF_STEP}'s `red_heads`). */
function handedOffChecks(records: readonly LedgerRecord[]): Map<number, { gate: string; sha: string }[]> {
  const byPr = new Map<number, { gate: string; sha: string }[]>();
  for (const { step, gate, red_heads: heads } of records) {
    if (step !== CI_LESSON_HANDOFF_STEP || typeof gate !== "string" || !Array.isArray(heads)) continue;
    for (const head of heads) {
      if (!head || !Number.isSafeInteger(head.pr) || head.pr <= 0 || typeof head.sha !== "string" || !head.sha) continue;
      const checks = byPr.get(head.pr) ?? [];
      checks.push({ gate, sha: head.sha });
      byPr.set(head.pr, checks);
    }
  }
  return byPr;
}

function flowEpisodeEvidence(records: readonly LedgerRecord[], now: number) {
  const rounds = new Map<number, number[]>();
  const terminals = new Map<number, PrOutcome>();
  for (const row of records) {
    if (row.step === undefined || (row.step !== PR_TERMINAL_STEP && !FLOW_ROUND_STEPS.has(row.step))) continue;
    const pr = rowPrNumber(row);
    if (pr === undefined || !Number.isSafeInteger(pr) || pr <= 0) continue;
    if (row.step === PR_TERMINAL_STEP) {
      if (row.state !== "closed" && row.state !== "merged") continue;
      const at = row.state === "merged" ? row.merged_at : row.closed_at;
      const previous = terminals.get(pr);
      if (typeof at === "string" && Date.parse(at) <= now && (!previous || Date.parse(at) >= Date.parse(previous.at!))) {
        terminals.set(pr, { state: row.state, at });
      }
    } else {
      if (row.step === "review.posted" &&
        (row.status_recovered === true || row.status_confirmed === true || row.review_source === "github-comment")) continue;
      const at = Date.parse(row.ts ?? "");
      if (Number.isFinite(at) && at <= now) {
        const times = rounds.get(pr) ?? [];
        times.push(at);
        rounds.set(pr, times);
      }
    }
  }
  return { rounds, terminals };
}

function flowTerminal(ledger: PrOutcome | undefined, current: PrOutcome | undefined): PrOutcome | undefined {
  // An open PR can have an earlier close receipt from before it was reopened.
  if (!ledger || current?.state === "open" || (current && current.state !== ledger.state)) return current;
  return { ...current, ...ledger };
}

/** The ordinary flow ladder joins owner actions and terminal cutoffs. The fix-lane ladder uses the observed pass gaps. */
export function episodesOf(records: readonly LedgerRecord[], outcomes: ReadonlyMap<number, PrOutcome>, now: number, forFlowRemedy = false): Episode[] {
  const byPr = new Map<number, LedgerRecord[]>();
  const handoffs = handedOffChecks(records);
  const evidence = forFlowRemedy ? flowEpisodeEvidence(records, now) : undefined;
  for (const r of records) {
    if (r.step !== "sweep.disposed" || !Number.isSafeInteger(r.pr_number) || Number(r.pr_number) <= 0 ||
        !PR_BLOCKERS.includes(r.blocker as PrBlocker) || typeof r.ts !== "string" || !Number.isFinite(Date.parse(r.ts)) ||
        Date.parse(r.ts) > now || typeof r.reason !== "string" || typeof r.blocker_owner !== "string") continue;
    const pr = Number(r.pr_number);
    const rows = byPr.get(pr) ?? [];
    rows.push(r);
    byPr.set(pr, rows);
  }
  const episodes: Episode[] = [];
  for (const [pr, observations] of byPr) {
    const rows = [...new Map(observations.sort((a, b) => Date.parse(a.ts!) - Date.parse(b.ts!)).map(r => [r.ts!, r])).values()];
    const terminal = forFlowRemedy ? flowTerminal(evidence?.terminals.get(pr), outcomes.get(pr)) : outcomes.get(pr);
    const terminalAt = Date.parse(terminal?.at ?? "");
    const cutoff = forFlowRemedy && terminal?.state !== "open" && Number.isFinite(terminalAt) ? terminalAt : Infinity;
    const actions = evidence ? [
      ...(evidence.rounds.get(pr) ?? []),
      ...observations.filter(row => row.acted === true).map(row => Date.parse(row.ts!)),
    ] : [];
    const actedDuring = (from: number, to: number) => actions.some(at => at >= from && at < to);
    const suites = ruleSuitesByHead(rows);
    let episode: Episode | undefined;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const start = Date.parse(r.ts!);
      if (start >= cutoff) break;
      // W1-T18469: a red rule-checks is the rule it broke; "rule-checks failed" alone joins causes with nothing in common.
      const key = `${r.blocker}:${ruleSuiteCause(r, suites) ?? reasonClass(String(r.reason))}`;
      if (!episode || episode.key !== key || episode.owner !== r.blocker_owner) {
        if (episode) {
          episode.outcome = "cleared";
          episode.end = start;
          if (episode.flow) episode.flow.ownerActed = actedDuring(episode.start, start);
        }
        episode = { pr, key, owner: String(r.blocker_owner), start, end: start, outcome: "open", eligible: false, charges: [] };
        if (forFlowRemedy) episode.flow = { ownerActed: false, waitOnly: true };
        episodes.push(episode);
      }
      if (episode.flow) episode.flow.waitOnly &&= r.disposition === "wait";
      // Join the evidence on the PR: the row is the handed check's when it names that check, or when it was written at a
      // head where the check read red. Sweep gives one aggregate reason for most red rollups and names no check in it.
      const named = redChecksOf(r);
      const handed = r.blocker === "own-red" && handoffs.get(pr)?.some(({ gate, sha }) => named.includes(gate) || r.head_sha === sha) === true;
      if (handed) episode.handedOff = true;
      const next = rows[i + 1];
      if (next) {
        const end = Math.min(Date.parse(next.ts!), cutoff);
        episode.end = end;
        episode.charges.push({ pr, key, start, end, hours: (end - start) / 3_600_000, reason: String(r.reason), owner: episode.owner,
          ...(handed ? { handedOff: true } : {}) });
      }
    }
    if (!episode) continue;
    if (episode.flow) episode.flow.ownerActed = actedDuring(episode.start, cutoff);
    if (terminal && terminal.state !== "open") {
      episode.end = Number.isFinite(terminalAt) ? Math.max(episode.end, terminalAt) : episode.end;
      episode.outcome = terminal.state === "closed" ? "failed" : terminal.mergedBy === undefined ? "unknown" : isFleet(terminal.mergedBy) ? "cleared" : "failed";
    }
  }
  return episodes;
}

function priceEpisodes(episodes: readonly Episode[], now: number): Price[] {
  const byKey = new Map<string, { hours: number; prs: Set<number>; owners: Set<string> }>();
  for (const episode of episodes) {
    const hours = episode.charges.reduce((sum, c) => sum + c.hours * ciFrictionRecencyWeight(fixedClock(c.end).iso(), now), 0);
    if (hours <= 0) continue;
    const price = byKey.get(episode.key) ?? { hours: 0, prs: new Set<number>(), owners: new Set<string>() };
    price.hours += hours; price.prs.add(episode.pr); price.owners.add(episode.owner);
    byKey.set(episode.key, price);
  }
  return [...byKey].map(([key, p]) => ({ key, hours: p.hours, prs: p.prs.size, owners: [...p.owners].sort() }))
    .sort((a, b) => b.hours - a.hours || b.prs - a.prs || a.key.localeCompare(b.key));
}

/** W1-T12548: an open own-red episode older than this is eligible whatever the p90 of cleared ones is. */
export const FLOW_OWN_RED_OPEN_AGE_MS = 60 * 60_000;

/** W1-T13524 design item 3: a pending-checks wait or a held draft is never an owner failure, on any arm. */
function neverFlowEligible(e: Episode): boolean {
  return e.flow !== undefined && (e.flow.waitOnly || e.key.startsWith("held-draft:"));
}

/** W1-T13524 design item 1: an owner-acted episode is never eligible on the failed or open-age arms. The unowned arm
 *  stays: a blocker with no owner is not cleared by a round its owner never ran (invariant:owner-failures-still-file). */
function ownerActed(e: Episode): boolean {
  return e.flow?.ownerActed === true;
}

/** Marks which episodes are worth a remedy: no owner, a failed end, an open wait past the p90 of cleared ones,
 *  or an own-red episode open past {@link FLOW_OWN_RED_OPEN_AGE_MS}. */
export function markEligibility(episodes: Episode[], now: number): Map<string, number> {
  const thresholds = new Map<string, number>();
  for (const key of new Set(episodes.map(e => e.key))) {
    const cleared = episodes.filter(e => e.key === key && e.owner !== "NONE" && e.outcome === "cleared")
      .map(e => (e.end - e.start) / 3_600_000).sort((a, b) => a - b);
    if (cleared.length) thresholds.set(key, cleared[Math.ceil(cleared.length * 0.9) - 1]!);
  }
  for (const e of episodes) {
    const threshold = thresholds.get(e.key);
    const arm = neverFlowEligible(e) ? undefined
      : e.owner === "NONE" ? "unowned"
      : ownerActed(e) ? undefined
      : e.outcome === "failed" ? "failed"
      : e.outcome === "open" && threshold !== undefined && (now - e.start) / 3_600_000 > threshold ? "past p90"
      : e.outcome === "open" && e.key.startsWith("own-red:") && now - e.start > FLOW_OWN_RED_OPEN_AGE_MS ? "open own-red"
      : undefined;
    e.eligible = arm !== undefined;
    if (e.flow) e.flow.eligibilityArm = arm;
  }
  return thresholds;
}

function inventoryOf(records: readonly LedgerRecord[], tasks: readonly (CiFrictionRemedyTask & CiFrictionMergedPr)[], outcomes: ReadonlyMap<number, PrOutcome>,
  now: number, fileable?: LadderFileable, refusedAt?: LadderRefusedAt): Inventory {
  const episodes = episodesOf(records, outcomes, now, true);
  const thresholds = markEligibility(episodes, now);
  return ladderOf(FLOW_LADDER, episodes, records, tasks, now, thresholds, fileable, refusedAt);
}

/** What an episode puts up for a remedy: all of an eligible episode, else only the charges a CI-lesson hand-off names
 *  (W1-T14140). One aggregate-red episode can span heads where different checks read red; the hand-off owns only its own. */
function eligibleSlice(e: Episode): Episode[] {
  if (e.eligible) return [e];
  // W1-T13524 criterion 2: a pending-checks wait or a held draft is never an owner failure, hand-off or not.
  if (neverFlowEligible(e)) return [];
  // A CI-lesson hand-off is the evidence that the owner's rounds did not clear the check (W1-T14140): the lesson reopened
  // three times. So the charges it names stay eligible even when the owner acted inside the episode (W1-T13524).
  const handed = e.charges.filter(c => c.handedOff);
  return handed.length ? [{ ...e, charges: handed }] : [];
}

/**
 * W1-T18370: the rule {@link ciFrictionRemedyCostFloor} gives the CI-friction gardener, for the ordinary flow ladder. A fix
 * costs the median time its merged pull requests were open; a blocker costs its eligible PR-hours in the rows read, projected
 * to {@link CI_FRICTION_PAYBACK_MS} from the days those rows span, because the kept ledger can be shorter. No recency weight:
 * the span already gives the rate. Too few measured fixes, or rows over less than a day, set no floor.
 */
function flowCostFloor(eligible: readonly Episode[], records: readonly LedgerRecord[], tasks: readonly (CiFrictionRemedyTask & CiFrictionMergedPr)[],
  now: number): { floor: NonNullable<Inventory["costFloor"]>; below: (key: string) => boolean } | undefined {
  const cost = ciFrictionRemedyCostFloor(records, tasks, origin => parseOrigin(FLOW_LADDER, origin) !== null);
  let first = Infinity, last = -Infinity;
  for (const r of records) {
    const at = r.step === "sweep.disposed" ? Date.parse(String(r.ts)) : NaN;
    if (at <= now) { first = Math.min(first, at); last = Math.max(last, at); }
  }
  const spanMs = last - first;
  if (cost === undefined || !(spanMs >= 24 * 3_600_000)) return undefined;
  const minutes = new Map<string, number>();
  for (const e of eligible) minutes.set(e.key, (minutes.get(e.key) ?? 0) + e.charges.reduce((sum, c) => sum + c.hours * 60, 0));
  return { floor: { ...cost, days: Math.round(spanMs / (24 * 3_600_000) * 10) / 10 },
    below: key => (minutes.get(key) ?? Infinity) * CI_FRICTION_PAYBACK_MS / spanMs < cost.minutes };
}

function flowEligibilityCounts(episodes: readonly Episode[]): Record<EligibilityArm, number> {
  const counts = { unowned: 0, failed: 0, "past p90": 0, "open own-red": 0, "CI hand-off": 0 };
  for (const episode of episodes) counts[episode.flow?.eligibilityArm ?? "CI hand-off"]++;
  return counts;
}

/** One merged remedy measured against causes that no remedy aimed at; the overseer turns its verdict into the gardener's record. */
export interface LadderResult extends UntouchedComparison { task_id: string; cause: string }

/** A merge is live only after a restart, so the week after it starts this much later, as in the after-check. */
const LADDER_LIVE_AFTER_MS = 12 * 3_600_000;
/** How far back {@link ladderResults} looks: from the start of the week before a merge to the last moment it is measured. */
export const LADDER_RESULTS_REACH_MS = 3 * CI_FRICTION_EFFECT_SETTLE_WINDOW_MS + LADDER_LIVE_AFTER_MS;

/** PR-hours of each cause in `[from, to)`. A charge can hold more hours than it lasted: a hand action is priced on top of the
 *  wait, or alone. Those hours count at its start. */
function hoursByCause(charges: readonly (HoursCharge & { hours?: number })[], from: number, to: number): Map<string, number> {
  const hours = new Map<string, number>();
  for (const c of charges) {
    const ms = Math.min(c.end, to) - Math.max(c.start, from);
    const priced = c.start >= from && c.start < to ? Math.max(0, (c.hours ?? 0) - (c.end - c.start) / 3_600_000) : 0;
    const spent = Math.max(0, ms) / 3_600_000 + priced;
    if (spent > 0) hours.set(c.key, (hours.get(c.key) ?? 0) + spent);
  }
  return hours;
}

/** W1-T19792: a charge as the time it lasted and, apart from it, the hours priced on top, so that cutting the time moves neither. */
function heldAndPriced(c: HoursCharge & { hours?: number }): Array<HoursCharge & { hours?: number }> {
  const lasted = (c.end - c.start) / 3_600_000, priced = (c.hours ?? 0) - lasted;
  return [{ key: c.key, start: c.start, end: c.end }, ...(priced > 0 ? [{ key: c.key, start: c.start, end: c.start, hours: priced }] : [])];
}

/**
 * W1-T19791: a merged remedy's cause over the week before its merge and the week after it is live, beside every cause that
 * no remedy merged for between those two weeks' ends. A second remedy of the same cause in that time leaves both unmeasured.
 * A remedy is measured for a week after its windows end, so its verdict does not move with later weeks. A cause that is
 * gone still counts: that is the best result, and the ladder no longer lists it.
 */
export function ladderResults(charges: readonly (HoursCharge & { hours?: number })[], remedies: readonly { taskId: string; key: string; mergedAt?: string }[], now: number,
  leftOut: (key: string, taskId: string) => readonly OutsideCause[] = () => []): LadderResult[] {
  const span = CI_FRICTION_EFFECT_SETTLE_WINDOW_MS;
  const merged = remedies.flatMap(r => {
    const at = Date.parse(r.mergedAt ?? "");
    return Number.isFinite(at) ? [{ ...r, at }] : [];
  });
  return merged.flatMap(({ taskId, key, at }) => {
    const live = at + LADDER_LIVE_AFTER_MS, due = live + span;
    if (now < due || now >= due + span) return [];
    const near = merged.filter(o => o.taskId !== taskId && o.at > at - span && o.at < due);
    if (near.some(o => o.key === key)) return [];
    const aimedAt = new Set([key, ...near.map(o => o.key)]);
    // W1-T19792: hours with a known outside cause are left out for every cause alike.
    const spans = leftOut(key, taskId);
    if (mostlyLeftOut(spans, at - span, at) || mostlyLeftOut(spans, live, due)) return [];
    const measured = outsideSpans(spans.length === 0 ? charges : charges.flatMap(heldAndPriced), spans);
    const before = hoursByCause(measured, at - span, at), after = hoursByCause(measured, live, due);
    const costs = (cause: string) => ({ before: before.get(cause) ?? 0, after: after.get(cause) ?? 0 });
    return [{ task_id: taskId, cause: key, ...compareWithUntouched(costs(key), [...before.keys()].filter(k => !aimedAt.has(k)).map(costs)) }];
  });
}

/**
 * The shared rung logic: price the episodes' cause keys, find each cause's remedy among the plan's tasks, measure the
 * effect of a merged one, and name the next draft or escalation. A cause with a remedy still open drafts nothing.
 * W1-T12548: a draft `fileable` refuses is `skipped` with its reason and the walk goes on; an escalation is never skipped.
 * W1-T12838: a top record retired by rule 2 (cause stopped) or withdrawn reads as retired only until a charge on its cause
 * ends after that retirement; from then the cause drafts at the next rung, as a debit does.
 */
export function ladderOf(kind: LadderKind, episodes: Episode[], records: readonly LedgerRecord[], tasks: readonly (CiFrictionRemedyTask & CiFrictionMergedPr & RetirementDated)[],
  now: number, thresholds: ReadonlyMap<string, number> = new Map(), fileable?: LadderFileable, refusedAt?: LadderRefusedAt): Inventory {
  const charges = episodes.flatMap(e => e.charges);
  const priced = priceEpisodes(episodes, now);
  const eligible = episodes.flatMap(eligibleSlice);
  const ordinaryFlow = kind.prefix === FLOW_LADDER.prefix;
  const recentCauses = ordinaryFlow ? new Set(eligible.flatMap(e => e.charges)
    .filter(c => Math.min(c.end, now) > Math.max(c.start, now - REMEDY_WIDENED_BEFORE_WINDOW_MS)).map(c => c.key)) : undefined;
  const candidates = priceEpisodes(eligible, now).filter(p => recentCauses === undefined || recentCauses.has(p.key))
    .map(p => ({ ...p, thresholdHours: thresholds.get(p.key) }));
  const costs = ordinaryFlow ? flowCostFloor(eligible, records, tasks, now) : undefined;
  const ladder: Inventory["ladder"] = [];
  let next: FlowAction | undefined;
  const classifyOrigin = (origin: unknown) => classifiedOrigin(kind, origin);
  const siblings = tasks.flatMap(task => {
    const classified = classifyOrigin(task.origin);
    return classified ? [{ task, ...classified }] : [];
  });
  // A filing PR the sweep recorded closed unmerged (`pr.terminal`, W1-T5318) holds nothing: its cause drafts again.
  const closedUnmerged = new Set(records.filter(r => r.step === PR_TERMINAL_STEP && r.state !== "merged").map(r => Number(r.pr_number)));
  const receipts = new Set(records.filter(r => r.step === kind.receiptStep && typeof r.pr_url === "string" && /\/pull\/\d+$/.test(r.pr_url)
      && !closedUnmerged.has(Number(/(\d+)$/.exec(r.pr_url)![1])))
    .map(r => classifyOrigin((r.next as { origin?: string } | undefined)?.origin)?.origin));
  const escalated = new Set(records.filter(r => r.step === kind.escalatedStep && typeof r.issue_url === "string")
    .map(r => classifyOrigin(r.origin)?.origin));
  const terminalAt = (task: RetirementDated & CiFrictionRemedyTask) => Date.parse(task.mergedAt ?? task.reopensAt ?? "") || 0;
  const undatedRetirement = (task: RetirementDated & CiFrictionRemedyTask) => task.retired && !task.mergedAt && terminalAt(task) === 0;
  for (const price of candidates) {
    const mine = siblings.filter(t => t.key === price.key);
    // One origin's own ladder keeps origin/main's top, its highest rung. Across origins that differ only in a volatile
    // value, the latest merge or retirement is top, so an older retired rung never outranks a newer merged sibling.
    // A retirement with no date (every ops retirement) cannot be ordered by time: at a higher rung it stays top and holds.
    const ranked = mine.sort((a, b) => b.rung - a.rung || terminalAt(b.task) - terminalAt(a.task)
      || b.task.id.localeCompare(a.task.id, undefined, { numeric: true }));
    const lineageTops = ranked.filter((sibling, i) => ranked.findIndex(other => other.lineage === sibling.lineage) === i);
    const latest = [...lineageTops].sort((a, b) => terminalAt(b.task) - terminalAt(a.task) || b.rung - a.rung
      || b.task.id.localeCompare(a.task.id, undefined, { numeric: true }))[0];
    const newest = lineageTops.find(sibling => latest && sibling.rung > latest.rung && undatedRetirement(sibling.task)) ?? latest;
    const top = newest?.task;
    let rung = newest?.rung ?? 1;
    let state = "draft";
    let effect: RemedyEffect | undefined;
    let prior: Prior | undefined;
    let unverifiable: string | undefined;
    const rules = kind.causeRules?.(price.key);
    const openSibling = mine.some(({ task }) => !task.retired && !task.mergedAt);
    if (openSibling) state = "in_progress";
    else if (top?.retired && !top.mergedAt) {
      const reopensAt = Date.parse(top.reopensAt ?? "");
      if (Number.isFinite(reopensAt) && charges.some(c => c.key === price.key && c.end > reopensAt)) { rung++; prior = { task: top }; }
      else state = "retired";
    }
    else if (top?.mergedAt) {
      // expiring-fixture: exempt -- effect fixtures use an injected fixed Clock, independent of wall time
      const merge = Date.parse(top.mergedAt);
      if (!Number.isFinite(merge)) state = "in_progress";
      else {
        // W1-T9060: ONE measurement for every ladder. An `unmeasurable` effect is never `resolved`: it keeps measuring, and
        // once the after-window is full it escalates "effect unverifiable" to a person.
        effect = kind.shadowAdmission ? admissionEffect(records, price.key, merge, now)
          : rules && kind.effectOf ? kind.effectOf(price.key, merge, now)
          : measureRemedy({ id: top.id, origin: originOf(kind, price.key, rung) }, prHoursMetric(kind.name, kind.prefix, charges), merge, now).effect;
        const afterFull = now - merge >= CI_FRICTION_EFFECT_MAX_WINDOW_MS;
        state = effect.verdict === "credit" ? "resolved" : effect.verdict === "debit" ? "draft" : "measuring";
        if (effect.verdict === "unmeasurable" && afterFull) {
          state = "escalate"; prior = { task: top, effect };
          unverifiable = `effect unverifiable: ${effect.reason}`;
        }
        if (state === "draft") { rung++; prior = { task: top, effect }; }
      }
    }
    const origin = originOf(kind, price.key, rung);
    if (receipts.has(origin) && !mine.some(t => t.origin === origin)) state = "in_progress";
    if (!openSibling && escalated.has(origin)) state = "escalated";
    if (state === "draft" && rung >= (kind.shadowAdmission ? 2 : CI_FRICTION_ESCALATE_RUNG)) state = "escalate";
    if (state === "draft" && rules?.question !== undefined) state = "escalate";
    if ((state === "draft" || state === "escalate") && costs?.below(price.key)) state = "below_cost";
    const refused = state === "draft" ? refusedAt?.(origin) : undefined;
    if (refused !== undefined) {
      ladder.push({ cause: price.key, state: "refused", rung, effect, origin, reason: `its filing was refused at ${refused}` });
      continue;
    }
    const causeEpisodes = !next && (state === "draft" || state === "escalate") ? eligible.filter(e => e.key === price.key) : undefined;
    const action: FlowAction | undefined = causeEpisodes ? {
      class: "draft", target: origin, origin, rung, price, prior,
      charges: causeEpisodes.flatMap(e => e.charges),
      ...(ordinaryFlow ? { eligibilityCounts: flowEligibilityCounts(causeEpisodes) } : {}),
      population: candidates.map(p => p.hours), reason: `${price.key} cost ${price.hours.toFixed(2)} PR-hours; owner ${price.owners.join(", ")}`,
      ...(state === "escalate" ? { escalation: rules?.question ?? unverifiable ?? `${rung - 1} remedy rungs did not reduce the share of PR-hours` } : {}) } : undefined;
    const shared = action && state === "draft" ? rules?.sharedCause?.(action.charges) : undefined;
    if (action && shared && "charges" in shared) action.charges = shared.charges;
    const skipped = shared && "none" in shared ? shared.none : action && state === "draft" ? fileable?.(action) : undefined;
    ladder.push({ cause: price.key, state: skipped === undefined ? state : "skipped", rung, effect, ...(skipped === undefined ? {} : { reason: skipped }) });
    if (action && skipped === undefined) next = action;
  }
  const remedies = siblings.filter(({ key }) => kind.causeRules?.(key) === undefined).map(({ task, key }) => ({ taskId: task.id, key, mergedAt: task.mergedAt }));
  return { episodes, charges, priced, candidates, ladder, next, remedies, ...(costs ? { costFloor: costs.floor } : {}) };
}

/** W1-T9597 — a PR blocker's remedy is owned by the module its declared owner names (`PR_BLOCKER_OWNER_MODULES`), read
 *  off the charges' `blocker_owner`; no text search runs. No module, or charges naming several owners, is no owner. */
function declaredOwnerFile(action: FlowAction, kind: LadderKind): { file: string; line: string } {
  const owners = [...new Set([...action.charges.map(c => c.owner), ...action.price.owners])].sort();
  const file = owners.length === 1 ? blockerOwnerModule(owners[0]!) : undefined;
  if (file === undefined) {
    throw new Error(`${kind.stem} gardener: no source owner found for ${action.price.key}: declared owner ` +
      `${owners.join(", ") || "(none)"} names no module in PR_BLOCKER_OWNER_MODULES`);
  }
  return { file, line: `${owners[0]} → ${file}` };
}

/** W1-T16789 — a reason's own segments, most specific first: placeholders and a parenthesised tail split off. */
function reasonSegments(reason: string): string[] {
  const pieces = reason.replace(/\s*\([^()]*\)\s*$/, "").split(/:|<[a-z]+>\w*/)
    .map(piece => piece.replace(/^[\s,;=#-]+|[\s,;=#-]+$/g, "")).filter(piece => piece && piece !== reason);
  return [...new Set(pieces)].sort((a, b) => b.length - a.length);
}

const WORD = /\w/;
/** W1-T16789 — `text`'s lines holding `term` as a whole token outside any test file path token (a listed test path is
 *  evidence, not ownership). */
function hitsOutsideTestPaths(text: string, term: string): number {
  let hits = 0;
  for (const line of text.split("\n")) {
    for (let at = line.indexOf(term); at >= 0; at = line.indexOf(term, at + 1)) {
      const end = at + term.length;
      if (WORD.test(line[at - 1] ?? "") || WORD.test(line[end] ?? "")) continue;
      let from = at, to = end;
      while (from > 0 && !/[\s"'`,;()[\]{}<>=]/.test(line[from - 1]!)) from--;
      while (to < line.length && !/[\s"'`,;()[\]{}<>=]/.test(line[to]!)) to++;
      if (!isCiFrictionTestFile(line.slice(from, to).replace(/:\d+$/, ""))) { hits++; break; }
    }
  }
  return hits;
}

/** The owner choice, factored out of {@link draftShard} so a ladder can read the owner file before it drafts. */
function chooseOwner(action: FlowAction, search: OwnerSearch, kind: LadderKind): { owner?: { file: string; line: string }; files: { file: string; hits: number }[] } {
  const named = kind.causeRules?.(action.price.key)?.ownerFile?.(action.rung);
  if (named !== undefined) {
    if (!search.fileExists(named)) throw new Error(`${kind.stem} gardener: no source owner found for ${action.price.key}: ${named} is gone`);
    return { files: [{ file: named, hits: 0 }] };
  }
  const [blocker, ...reason] = action.price.key.split(":");
  // W1-T18469: a rule suite's owner is the code it checks. Its name in a text search finds lists of suites instead.
  const suite = ruleSuiteOfCause(action.price.key);
  const checked = suite === undefined ? [] : modulesOfSuite(suite, search.readSource?.(suite) ?? "", search.fileExists);
  if (checked.length) return { files: checked.map(file => ({ file, hits: 0 })) };
  const owner = kind.declaredOwners && PR_BLOCKERS.includes(blocker as PrBlocker) ? declaredOwnerFile(action, kind) : undefined;
  // A file counts only its hits outside test paths, and one with none drops out at every step (W1-T16789).
  const owned = (term: string) => search.filesContaining(term).flatMap(({ file, hits }) => {
    const text = term ? search.readSource?.(file) : undefined;
    const kept = text === undefined ? hits : hitsOutsideTestPaths(text, term);
    return kept > 0 ? [{ file, hits: kept }] : [];
  });
  const whole = reason.join(":");
  let found = owner ? [{ file: owner.file, hits: 0 }] : [];
  // W1-T17830: an owner's name says who holds the cause, not where it is, so no search runs on it. The search stops at the
  // first term that finds a file a remedy may own; with none, the first term's files stand and are refused by name as before.
  const names = new Set([...action.price.owners, ...action.charges.map(c => c.owner)]);
  for (const term of owner || suite !== undefined ? [] : [whole, ...reasonSegments(whole), blocker!].filter(t => !names.has(t))) {
    const hit = owned(term);
    const ownable = hit.filter(({ file }) => remedyScopeRefusal(file, kind) === undefined);
    if (ownable.length) { found = ownable; break; }
    if (!found.length) found = hit;
  }
  const files = (found.length ? found : (kind.fallbackFiles ?? []).filter(f => search.fileExists(f)).map(file => ({ file, hits: 0 })))
    .sort((a, b) => b.hits - a.hits || a.file.localeCompare(b.file));
  if (!files.length) throw new Error(`${kind.stem} gardener: no source owner found for ${action.price.key}`);
  return { ...(owner ? { owner } : {}), files };
}

/**
 * W1-T11097 — a reason the ladder cannot scope a remedy to `ownerFile`, or undefined when it can: the file is not a
 * source module (a data file, a test, a doc), is one of the ladder's own measuring modules (the remedy would only
 * relabel the classifier), or is the file a prior remedy whose effect did not fall already used.
 */
export function remedyScopeRefusal(ownerFile: string, kind: LadderKind, prior?: Prior): string | undefined {
  if (!/^(src|scripts)\/.+\.(ts|mts|js|mjs)$/.test(ownerFile)) {
    return `the owner file ${ownerFile} is not a source module (a .ts, .mts, .js or .mjs file under src/ or scripts/)`;
  }
  if (kind.ownModules?.includes(ownerFile)) {
    return `the owner file ${ownerFile} is the ${kind.name} ladder's own classifier; a remedy scoped to it only relabels the cause`;
  }
  if (prior && prior.task.files[0] === ownerFile) {
    return `the owner file ${ownerFile} is the file previous remedy ${prior.task.id} already used and its effect did not fall`;
  }
  return undefined;
}

/** One name for the record's file and for its new test: the sizing check counts a test whose name differs as a second concern. */
const recordSlug = (kind: LadderKind, action: FlowAction): string => plainTestSlug(`${kind.stem}-${slug(flowCauseLabel(action.price.key), 80)}`);

export function draftShard(action: FlowAction, taskId: string, search: OwnerSearch, kind: LadderKind): string {
  const { owner, files } = chooseOwner(action, search, kind);
  const stem = slug(flowCauseLabel(action.price.key), 80);
  const testPath = newTestPath(recordSlug(kind, action), [files[0]!.file], "flow-remedy-gardener");
  const rules = kind.causeRules?.(action.price.key);
  const label = flowCauseLabel(action.price.key);
  const evidence = new Map<number, { hours: number; reason: string }>();
  for (const c of action.charges) {
    const prior = evidence.get(c.pr);
    evidence.set(c.pr, { hours: (prior?.hours ?? 0) + c.hours, reason: c.reason });
  }
  return renderMachineShard({ taskId, origin: action.origin,
    title: kind.title(action),
    files: [files[0]!.file, testPath], cost: action.price.hours, costPopulation: action.population,
    acceptance: [{ claim: kind.claim(action.price.key),
      proof: `grep: test("${taskId}: ${kind.stem}-${stem} clears without a person" in ${testPath}` }],
    invariants: { declared: [{ slug: "other-blockers-still-hold",
      statement: `the remedy clears ${label} and nothing else; a PR held by any other blocker is still held exactly as before.`,
      claim: `a PR held by a blocker other than ${label} is still held after the change`,
      proof: `grep: test("${taskId}: ${kind.stem}-${stem} leaves other blockers held" in ${testPath}`,
      guard: true }, // W1-T14924: preserves every other blocker's hold
    // OBSERVED 2026-12-29: the filing judge sent 7 of 16 fix-lane records to a person, asking each time what keeps the refusal in
    // force. Four of them gained this guard and nothing else, and it released all four.
    ...(kind.refusalStillApplies && !rules ? [{ slug: "refusal-still-applies",
      statement: `while the condition that ${label} reports is still true of a PR, that PR is still refused or held exactly as before; the remedy clears only a PR whose condition is gone, and it never removes or weakens the check that found it.`,
      claim: `a PR that still meets the condition behind ${label} is still refused or held after the change`,
      proof: `grep: test("${taskId}: ${kind.stem}-${stem} still refuses while its cause is real" in ${testPath}`,
      guard: true }] : [])] },
    note: `Filed by ${kind.stem} at rung ${action.rung}; ${rules ? rules.measuredBy : "measure the cause's share of PR-hours after the build merges."}`,
    rationale: [action.reason, kind.ownerLine(action), ...(rules ? [rules.task] : []),
      `Source owner: ${owner?.line ?? files[0]!.file}. Top five PRs by observed hours, with original blocker reasons:`,
      ...[...evidence].sort((a, b) => b[1].hours - a[1].hours || (rules ? b[0] - a[0] : a[0] - b[0])).slice(0, 5)
        .map(([pr, e]) => kind.evidenceLine(pr, e.hours, e.reason)),
      ...(action.prior ? [`Previous remedy ${action.prior.task.id}: ${action.prior.task.files.join(", ")}; ${action.prior.effect?.reason}. Take a structurally different remedy.`] : []),
      rules?.measuredBy ?? "Effect compares this cause's share of total PR-hours in equal windows before and after its build merge; a debit reopens one rung up.",
    ],
  }).text;
}

/** What a ladder garden supplies: its kind, how to read its inventory, and the filing seams. */
export interface LadderSpecInput {
  kind: LadderKind;
  sources: Pick<FlowGardenSources, "mintTaskId" | "ownerSearch" | "draftShard" | "escalate">;
  /** W1-T12548: `ladderGardenSpec` passes the `fileable` check a ladder hands to {@link ladderOf}. */
  inventory: (fileable: LadderFileable, refusedAt: LadderRefusedAt) => Inventory;
  inventoryAsync?: (fileable: LadderFileable, refusedAt: LadderRefusedAt) => Promise<Inventory>;
  /** The pacing bucket the cheap fingerprint carries; the flow ladder re-reads hourly, the fix-lane ladder daily. */
  bucket?: (clock: Clock) => number;
  /** Called once per pass with the scorecard the pass is about to log (the fix-lane garden writes its report here). */
  onScorecard?: (inventory: Inventory, scorecard: Record<string, unknown>) => void;
}

/** The draft -> measure -> escalate ladder as a garden spec (W1-T7421: one implementation for every ladder). */
export function ladderGardenSpec(deps: GardenerDeps, input: LadderSpecInput): GardenSpec<"draft", Inventory, FlowAction, GardenCheckout> {
  const { kind, sources } = input;
  const clock = deps.clock ?? systemClock;
  const bucket = input.bucket ?? gardenLedgerBucket;
  // An owner read can be megabytes (a generated test-path map is over 5 MB), so the buffer is the ci-friction gardener's.
  const searchOf = (): OwnerSearch => sources.ownerSearch ?? gitCiFrictionOwnerSearch(args => execFileSync("git", ["-C", deps.repoRoot, ...args], { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }));
  // An owner the search cannot name is left to draftShard, which throws its own "no source owner" error.
  const scopeRefusalOf = (action: FlowAction): string | undefined => {
    let file: string;
    try { file = chooseOwner(action, searchOf(), kind).files[0]!.file; } catch (err) {
      // No nameable owner is not a scope refusal: draftShard re-runs the same choice and throws "no source owner found" itself.
      void err; return undefined;
    }
    return remedyScopeRefusal(file, kind, action.prior);
  };
  // W1-T12548: a draft with no nameable owner, or a refused owner file, is skipped for this pass instead of filed.
  const fileable: LadderFileable = action => {
    let file: string;
    try { file = chooseOwner(action, searchOf(), kind).files[0]!.file; } catch (err) {
      if (!(err instanceof Error) || !/no source owner found/.test(err.message)) throw err;
      return err.message;
    }
    return remedyScopeRefusal(file, kind, action.prior);
  };
  const logSkips = (inv: Inventory): Inventory => {
    for (const rung of inv.ladder) {
      // The row names its cause once. Quoted in the reason, a cause such as "a check failed" reads as a failed step.
      if (rung.state === "skipped") deps.log(`${kind.name}.cause_skipped`, { cause: rung.cause, rung: rung.rung, reason: rung.reason?.replaceAll(rung.cause, "it") });
    }
    return inv;
  };
  const inventoryAsync = input.inventoryAsync;
  return {
    name: kind.name, landingRefusal: machineShardLandingGuard(deps, sources.ownerSearch?.fileExists), classes: ["draft"], review: { draft: "a remedy task is a judgement call for the machine-filing judge or a person" },
    measuredLater: ["draft"],
    cheapFingerprint: () => {
      const head = checkoutHeadStamp(deps.repoRoot, clock);
      const archives = ledgerRotationEntries(readdirSync(deps.stateDir), deps.stateDir).map(e => {
        const s = statSync(e.path); return `${basename(e.path)}:${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}`;
      }).join("|");
      return `${head}:${bucket(clock)}:${archives}`;
    },
    inventory: () => logSkips(input.inventory(fileable, gardenRefusedAt(deps, kind.name))),
    ...(inventoryAsync ? { inventoryAsync: async () => logSkips(await inventoryAsync(fileable, gardenRefusedAt(deps, kind.name))) } : {}),
    unfinished: inv => inv.next !== undefined,
    fingerprint: inv => `${inv.candidates.map(p => `${p.key}:${p.hours}`).join(",")}|${inv.next?.origin ?? ""}`,
    candidates: inv => inv.next ? [inv.next] : [],
    setAside: inv => inv.ladder.flatMap(rung => rung.state === "refused" ? [rung.origin!] : []),
    scorecard: inv => {
      const outside = outsideCauses(deps.stateDir);
      const results = [...ladderResults([...inv.charges, ...(inv.earlierCharges ?? [])], inv.remedies ?? [], clock.now(), (key, taskId) => spansLeftOut(outside, affects => classifiedOrigin(kind, affects)?.key === key, taskId)), ...inv.ruledResults ?? []];
      const scorecard = { causes: inv.priced.length, total_pr_hours: inv.priced.reduce((sum, p) => sum + p.hours, 0),
        priced: inv.priced.map(({ key, hours }) => ({ key: briefCause(key), hours })),
        next: inv.next ? { origin: inv.next.origin, rung: inv.next.rung } : null, ladder: inv.ladder.map(rung => ({ ...rung, cause: briefCause(rung.cause) })),
        ...(results.length ? { results: results.map(result => ({ ...result, cause: briefCause(result.cause) })) } : {}),
        ...(inv.costFloor ? { cost_floor: inv.costFloor } : {}) };
      input.onScorecard?.(inv, scorecard);
      return scorecard;
    },
    prepare: (ws, plan, async) => prepareGardenTaskIds(ws, plan.actions[0] && !plan.actions[0].admissionShadow && !plan.actions[0].escalation && scopeRefusalOf(plan.actions[0]) === undefined ? 1 : 0, sources.mintTaskId, async),
    apply: (ws, plan, _scorecard, heldIds) => {
      const action = plan.actions[0];
      if (!action) return undefined;
      if (action.admissionShadow) { recordAdmissionFlowProposal(deps, action); return undefined; }
      const escalationReason = action.escalation ?? scopeRefusalOf(action);
      if (escalationReason !== undefined) {
        const escalation: Escalation = { class: "BLOCKED", taskId: `${kind.stem}-${slug(action.price.key, 60)}`,
          summary: kind.escalationSummary(action.price.key), detail: `${action.reason}\n${escalationReason}\n${action.prior?.effect?.reason ?? ""}`,
          options: [{ label: "design-remedy", detail: "name a structural remedy and file it" }, { label: "accept-cost", detail: `retire ${action.origin}` }],
          recommendation: "design-remedy", headDedup: "independent" };
        const issue = sources.escalate ? sources.escalate(escalation) : deps.escalate?.(escalation);
        deps.log(kind.escalatedStep, { origin: action.origin, rung: action.rung, reason: escalationReason, issue_url: issue ?? null });
        return undefined;
      }
      if (!ws.branch) throw new Error(`${kind.stem} gardener: filing workspace has no reservation branch`);
      const id = (heldIds ?? prepareGardenTaskIds(ws, 1, sources.mintTaskId) as string[])[0]!;
      const search = searchOf();
      const contents = sources.draftShard ? sources.draftShard(action, id) : draftShard(action, id, search, kind);
      const verdict = ciFrictionRecordVerdict(contents, `${kind.stem}:${id}`);
      if (!verdict.ok) throw new Error(`${kind.stem} gardener: drafted record failed lint (${verdict.reason})`);
      const dir = join(resolveRepoLayout(ws.root).planDir, "tasks.d");
      const path = join(dir, `${id}-${recordSlug(kind, action)}.yaml`);
      // lint-plan's verdict before the draft reaches disk; the spec's `landingRefusal` re-reads the landing.
      const refused = machineShardFilingRefusal(contents, relative(ws.root, path), {
        pathExists: p => existsSync(join(ws.root, p)) || existsSync(join(deps.repoRoot, p)),
        pathExistsAtBase: search.fileExists
      });
      if (refused !== undefined) throw new Error(`${kind.stem} gardener: drafted record failed machine-filing admission (${refused})`);
      mkdirSync(dir, { recursive: true }); writeFileSync(path, contents);
      const relPath = relative(ws.root, path);
      const originPattern = JSON.stringify(action.origin).slice(1, -1).replace(/[.\[\]*^$\\]/g, "\\$&");
      return { paths: [relPath], title: kind.commitTitle(slug(action.price.key, 55)),
        body: `${action.reason}\n\nAcceptance:\n- the costliest unowned blocker is filed once | grep: ${originPattern} in ${relPath}` };
    },
  };
}

/** W1-T16234: `task id -> merge time` from merged public PRs: an exact `Remudero-Task:` line in the PR body, or a
 *  `run-<id>-<epoch>` head branch. The earliest merge wins, as in mergeCredit. */
function mergedPrCredits(nodes: readonly unknown[]): Map<string, string> {
  const credits = new Map<string, string>();
  for (const node of nodes as ReadonlyArray<{ body?: unknown; headRefName?: unknown; mergedAt?: unknown } | null>) {
    const at = typeof node?.mergedAt === "string" ? Date.parse(node.mergedAt) : NaN;
    if (!Number.isFinite(at)) continue;
    const trailers = [...String(node?.body ?? "").matchAll(/^Remudero-Task:[ \t]*(W[0-9]+-T[0-9]+)[ \t]*$/gm)].map(match => match[1]!);
    const branch = runBranchTaskId(String(node?.headRefName ?? ""))?.taskId;
    for (const id of [...trailers, ...(branch ? [branch] : [])]) {
      const prior = credits.get(id);
      if (prior === undefined || Date.parse(prior) > at) credits.set(id, node!.mergedAt as string);
    }
  }
  return credits;
}

/** W1-T16234: each task id's merged public PRs, looked up by the id itself so no recent-PR window can age a credit out.
 *  One GraphQL read per ten ids, two searches each: PRs whose body names the id, and PRs from a `run-<id>-` branch.
 *  Search is a candidate list only; {@link mergedPrCredits} keeps the exact trailer or branch. A malformed answer throws. */
async function lookupMergedPrCredits(owner: string, repo: string, ids: readonly string[]): Promise<Map<string, string>> {
  const credits = new Map<string, string>();
  const search = (alias: string, terms: string) => `${alias}:search(type:ISSUE,first:20,query:${JSON.stringify(`repo:${owner}/${repo} is:pr is:merged ${terms}`)}){nodes{...on PullRequest{body headRefName mergedAt}}}`;
  for (let offset = 0; offset < ids.length; offset += 10) {
    const batch = ids.slice(offset, offset + 10);
    const query = `query{${batch.map((id, i) => `${search(`t${i}`, `in:body "${id}"`)} ${search(`h${i}`, `head:run-${id}-`)}`).join(" ")}}`;
    const response = JSON.parse(await ghTextAsync(["api", "graphql", "-f", `query=${query}`], { timeout: 60_000 })) as { errors?: unknown; data?: Record<string, { nodes?: unknown } | null> } | null;
    const data = response?.data;
    if (response?.errors !== undefined || !data) throw new Error("merged PR lookup unreadable");
    const nodes = batch.flatMap((_, i) => [`t${i}`, `h${i}`].flatMap(alias => {
      const found = data[alias]?.nodes;
      if (!Array.isArray(found)) throw new Error(`merged PR lookup ${alias} unreadable`);
      return found as unknown[];
    }));
    for (const [id, at] of mergedPrCredits(nodes)) if (batch.includes(id)) credits.set(id, at);
  }
  return credits;
}

/** A ladder's read of the remedies it filed in the ops catalog. */
export interface LadderOpsReader {
  /** True while a plan destination is configured, so a plan read that skips ops would miss this ladder's own remedies. */
  needed: () => boolean;
  /** The public and ops remedies as one plan, merges credited; undefined when no destination is configured. Unreadable throws. */
  read: () => Promise<{ opsPlan: Plan; plan: CiFrictionPlanState } | undefined>;
  unavailable: (reason: string) => never;
}

/** W1-T16234 for the flow ladder, W1-T17719 for the fix-lane ladder: one ops read for every ladder that files there. */
export function ladderOpsReader(deps: GardenerDeps, kind: LadderKind, sources: Pick<FlowGardenSources, "owner" | "repo" | "planState">): LadderOpsReader {
  const degradedStep = `${kind.stem}.origins_degraded`;
  const unavailable = (reason: string): never => {
    deps.log(degradedStep, { reason });
    throw new Error(`${kind.stem} ops catalog unreadable: ${reason}`);
  };
  const readOpsPlan = async (): Promise<Plan | undefined> => {
    if (sources.planState) return;
    const destination = planDestinationRepository(deps.stateDir);
    if (destination.outcome === "off") return;
    if (destination.outcome === "unreadable") return unavailable("destination-unreadable");
    const target = { repository: `${destination.owner}/${destination.repo}` };
    const options = { stateDir: deps.stateDir };
    const live = await readOpsCatalogSnapshotAsync(target, undefined, options);
    if (live.outcome === "ok" && live.plan) return live.plan;
    const kept = await readLastGoodOpsCatalogSnapshot(target, undefined, options);
    if (kept.outcome !== "ok" || !kept.plan) return unavailable(`ops-${live.outcome}`);
    deps.log(degradedStep, { reason: `ops-${live.outcome}; using last good snapshot` });
    return kept.plan;
  };
  // An ops remedy's build lands in this public repository. A merge its squash body does not credit is looked up by the
  // task's id: a merged PR's exact trailer or run branch. An unreadable lookup credits nothing; the remedy still holds.
  const creditOpsMerges = async (plan: CiFrictionPlanState, opsPlan: Plan): Promise<CiFrictionPlanState> => {
    const opsIds = new Set(opsPlan.tasks.map(task => task.id));
    const open = plan.tasks.filter(task => task.path === undefined && opsIds.has(task.id) && !task.retired && !task.mergedAt);
    const ids = open.map(task => task.id).filter(id => /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id));
    if (!ids.length) return plan;
    try {
      const credits = await lookupMergedPrCredits(sources.owner, sources.repo, ids);
      for (const task of open) {
        const at = credits.get(task.id);
        if (at) task.mergedAt = at;
      }
    } catch (error) {
      deps.log(degradedStep, { reason: "ops-merge-credit-unreadable", error: String(error) });
    }
    return plan;
  };
  return {
    needed: () => !sources.planState && planDestinationRepository(deps.stateDir).outcome !== "off",
    read: async () => {
      const opsPlan = await readOpsPlan();
      return opsPlan ? { opsPlan, plan: await creditOpsMerges(readLadderPlan(deps.repoRoot, kind, opsPlan), opsPlan) } : undefined;
    },
    unavailable,
  };
}

/** W1-T5538: prices observed PR waits and files one admitted remedy for an unowned or uncleared cause. */
export function flowGardenSpec(deps: GardenerDeps, sources: FlowGardenSources): GardenSpec<"draft", Inventory, FlowAction, GardenCheckout> {
  const clock = deps.clock ?? systemClock;
  const readInputs = (opsPlan?: Plan, opsRead?: CiFrictionPlanState) => {
    const records = sources.ledgerRecords ? sources.ledgerRecords()
      : readLadderRecords(deps.stateDir, FLOW_LADDER, ["sweep.disposed", CI_LESSON_HANDOFF_STEP, "pr.opened", ...FLOW_ROUND_STEPS]);
    const plan = opsRead ?? (sources.planState ? sources.planState() : readLadderPlan(deps.repoRoot, FLOW_LADDER, opsPlan));
    if (plan.degraded) deps.log("flow.origins_degraded", { reason: plan.degraded });
    if (plan.unreadable?.length) throw new Error(`flow plan shards unreadable: ${plan.unreadable.join(", ")}`);
    // W1-T13524 criterion 2: an unowned PR's rows after its merge or close charge nothing, so its outcome is read too.
    const prs = [...new Set(episodesOf(records, new Map(), clock.now()).filter(e => e.outcome === "open").map(e => e.pr))];
    return { records, tasks: plan.tasks, prs };
  };
  const inventory = (fileable: LadderFileable, refusedAt: LadderRefusedAt): Inventory => {
    if (!sources.prOutcomes) throw new Error("flow PR outcomes require asynchronous inventory or an injected reader");
    const { records, tasks, prs } = readInputs();
    return inventoryOf(records, tasks, sources.prOutcomes(prs), clock.now(), fileable, refusedAt);
  };
  const admission = sources.admission;
  const enabled = admission?.settings?.mode === "shadow" && admission.settings.disposition === "shadow";
  const ops = ladderOpsReader(deps, FLOW_LADDER, sources);
  const spec = ladderGardenSpec(deps, {
    kind: FLOW_LADDER, sources,
    inventory: (fileable, refusedAt) => ops.needed() ? ops.unavailable("ops-async-read-required") : inventory(fileable, refusedAt),
    inventoryAsync: async (fileable, refusedAt) => {
      const { opsPlan, plan: opsRead } = await ops.read() ?? {};
      const { records: rows, tasks: planned, prs } = readInputs(opsPlan, opsRead);
      const outcomes = sources.prOutcomes ? sources.prOutcomes(prs) : await readOutcomes(prs, sources);
      const ordinary = inventoryOf(rows, planned, outcomes, clock.now(), fileable, refusedAt);
      if (!enabled) return ordinary;
      try {
        const report = await observeAdmissionFlow(deps, admission);
        const records = sources.ledgerRecords ? sources.ledgerRecords() : readLadderRecords(deps.stateDir, ADMISSION_FLOW_LADDER, [ADMISSION_FLOW_STEP]);
        const plan = sources.planState ? sources.planState() : readLadderPlan(deps.repoRoot, ADMISSION_FLOW_LADDER, opsPlan);
        if (plan.degraded || plan.unreadable?.length) throw new Error("admission-plan-unreadable");
        // The default plan status/trailer-only history cannot manufacture a build merge. A
        // bounded current PR window credits both the exact trailer and independent run branch;
        // a missing/older credit holds only the next admission rung as unmeasured.
        const tasks = sources.planState ? plan.tasks : plan.tasks.map(t => ({ ...t, mergedAt: report.mergeCredits[t.id] }));
        const shadow = admissionFlowInventory(report, records, tasks, clock.now());
        if (shadow.next) {
          const effect = shadow.next.escalation ? "owner-judgment" : "remedy";
          const token = join(deps.stateDir, "admission-flow-shadow-intents", `${shadow.next.price.key}-${effect}.json`);
          // A previous intent, readable or not, is a spent proposal budget, not an open-PR hold.
          if (existsSync(token)) shadow.next = undefined;
        }
        return { ...ordinary, episodes: [...ordinary.episodes, ...shadow.episodes], charges: [...ordinary.charges, ...shadow.charges],
          priced: [...ordinary.priced, ...shadow.priced], candidates: [...ordinary.candidates, ...shadow.candidates],
          ladder: [...ordinary.ladder, ...shadow.ladder], next: ordinary.next ?? shadow.next };
      } catch { // Admission evidence loss holds only its proposal; ordinary trusted flow remains available.
        deps.log("admission_flow.proposal_unknown", { reason: "admission-inventory-unreadable", permission: "not-granted" }); return ordinary;
      }
    },
  });
  return { ...spec, get inventoryAsync() { return enabled || !sources.prOutcomes || ops.needed() ? spec.inventoryAsync : undefined; } };
}
