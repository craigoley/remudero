import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { alarmRuleOf, alarmStanding, type AlarmStanding, type AlarmTask } from "./alarm-incidents.js";
import { fixedClock, systemClock } from "./clock.js";
import { daemonInstanceRegistryPath, instanceForStateRoot } from "./deployer.js";
import { writeAtomic } from "./fs-race-safe.js";
import { listFeedback, readLandedFeedbackEntryAsync, stageFeedbackCaptureAsync, type FeedbackEntry, type FeedbackOrigin, type FeedbackStatus } from "./feedback.js";
import { overlayQueuedFeedbackEntries } from "./feedback-landing.js";
import { runStepsAsync, runStepsSync, step, type Steps } from "./git-push.js";
import type { FleetLaneDeps } from "./fleet-lane.js";
import { type FleetFlowDetector, type FleetFlowInput } from "./fleet-flow-detectors.js";
import { evaluateForeignPauseDetectors, FOREIGN_PAUSE_DETECTOR_ID, foreignPauseDetector } from "./foreign-pause-detector.js";
import { evaluateIdleCapacityDetectors, idleCapacityDetector } from "./idle-capacity-detector.js";
import { evaluateStrandedTaskDetectors, STRANDED_TASK_DETECTOR_ID, strandedTaskDetector } from "./stranded-task-detector.js";
import { sweepStageRegressionDetector } from "./sweep-stage-regression-detector.js";
import { assertInstanceRegistryRuntimeCurrent, runtimeInstanceRegistryText, runtimeInstanceRegistryInstanceName, InstanceRegistryRuntimeError } from "./instance-registry-selection.js";
import { parseInstanceRegistry, type RegistryInstance } from "./instance-registry.js";
import { observeSelectedRegistrySync, selectedRegistryObserverInContext } from "./selected-registry-consumers.js";
import {
  type IncidentEvidence,
  type RunbookPassResult,
} from "./sre-runbooks.js";
import { readLiveLedgerRows } from "./sweep.js";
import { appendLedger, type LedgerLine } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { createLedgerRotationMemo, readLedgerUnionRecordsMemoized, type LedgerUnionRecordRead } from "./ledger-union.js";
import { createHash } from "node:crypto";
import {
  INCIDENT_TEMPLATE_REFUSAL_REASONS,
  isPublishableIncidentFingerprint,
  incidentTemplateFingerprint,
  laneOwnedIncidentTemplateId,
  renderIncidentPublication,
  type IncidentSample,
  resolveIncidentTemplate,
  summarizeIncidentRefusalRows,
  type IncidentTemplate,
  type IncidentTemplateRefusalReason,
} from "./incident-templates.js";
import {
  CONTROL_INTERVENTION_STEPS,
  chargedByFixLane,
  deriveControlInterventions,
  publishInterventionShare,
  interventionFieldsOfKey,
  interventionFromLedgerRow,
  interventionIncidentEvent,
  interventionKey,
  interventionLedgerLine,
  INTERVENTION_INCIDENT_KIND,
  OPERATOR_INTERVENTION_STEP,
  PR_DISPOSITION_STEP,
  targetedPullRequest,
  type OperatorInterventionRow,
} from "./operator-interventions.js";

export type { IncidentEvidence } from "./sre-runbooks.js";

/** Individual flow detectors register here when their own tasks land. */
export const SRE_LANE_DETECTORS: readonly FleetFlowDetector[] = [
  idleCapacityDetector(), strandedTaskDetector(), foreignPauseDetector(), sweepStageRegressionDetector(),
];

/**
 * lib/sre-lane.ts (W1-T4385) — the SRE gardener's phase 3, in its OWN lane, not inside the core
 * daemon: a shared thread starved by fix dispatches cannot see the stall it should catch (operator
 * ruling 2026-09-23). A small own-timer loop (mirrors gardener.ts, fleet-lane.ts) reads incident
 * evidence (W1-T4383 `incident.event`/`incident.sampled`, W1-T4384 invariant findings), dedupes
 * against work the fleet already has open, gathers evidence, and files one `incident#<fingerprint>`
 * entry per pass via {@link stageFeedbackCaptureAsync} (W1-T9615) — the existing feedback -> triage -> plan -> build
 * pipeline builds the rest.
 *
 * INVARIANT: flow incident rows and filing feedback are this lane's write surfaces besides the allowlisted, reversible
 * runbooks (sre-runbooks.ts, W1-T4386) each incident is handed to first; it never dispatches a build.
 *
 * PACING: never more filings a day than the fleet merged in the last day (mirrors fleet-lane.ts).
 * `sre-lane-decisions.json` tracks what it filed; `state/SRE_LANE_OFF` is its pause switch.
 *
 * TRAP left honest rather than papered over: production wiring (src/run-task.ts) cannot yet supply
 * everything this lane wants. {@link RegistryInstance} has no `state_dir`, so `readEvents` reads
 * only this daemon's own ledger; `framesFor` returns `[]` since incident-events.ts deliberately
 * ledgers no raw frames yet.
 *
 * FALSIFIER: test/sre-lane.test.ts; {@link suspectPullRequests} is proven there with injected
 * frames, ready the day a frame store lands.
 *
 * W1-T13131 — TEMPLATE BOUNDARY: every event this lane considers must resolve a source-owned template
 * (incident-templates.ts) before it is aggregated, handed to a runbook or published. An unresolved
 * one is refused and counted once per input across passes ({@link admitTemplatedEvents}); the filed
 * body is the template's literal plus named safe fields ({@link renderIncidentPublication}), never a
 * ledgered message, name or route. W1-T14647: every in-process producer now writes a source-literal
 * template id (ci-incidents.ts, cost-anomaly.ts, incident-invariants.ts, sweep.ts and this lane's own
 * flow/intervention producers); a legacy `incident.event` row with none stays refused. A row of a
 * `groupedByTemplate` template is grouped under its template's fingerprint, never its producer's.
 */

// ── evidence ──────────────────────────────────────────────────────────────────────────────────

/** One `incident.event`/`incident.sampled` ledger row (incident-events.ts, incident-invariants.ts)
 *  as this lane reads it — read-only, across whichever instance ledger(s) `readEvents` covers. */
export interface IncidentLedgerEvent {
  fingerprint: string;
  /** Epoch ms — the ledger's own `ts` field, already parsed. */
  ts: number;
  kind: string;
  name: string;
  message?: string;
  route?: string;
  sha?: string;
  /** Which registry instance this row came from — surfaced in the filed evidence. */
  instance: string;
  /** W1-T14005: the {@link interventionKey} an intervention row was routed under; {@link aggregateIncidents} counts each once. */
  interventionKey?: string;
  /** W1-T13131: the row's catalog template id, unchecked — {@link resolveIncidentTemplate} decides it. */
  templateId?: unknown;
  /** W1-T13131: the reporting source the row names; a template must declare it. */
  source?: string;
  /** W1-T18463: a flow row's own fields as text, unchecked — the flow template's policies decide what is printed. */
  flow?: Readonly<Record<string, string>>;
}

/** The fields a flow detector writes beside a finding's name. */
const FLOW_ROW_FIELDS = ["subject", "population", "measured", "bound"] as const;

/** One `incident.event`/`incident.sampled` ledger row (loosely typed like the rest of this repo's
 *  ledger readers: any object, since a torn or foreign line must never throw mid-scan) reduced to
 *  an {@link IncidentLedgerEvent} — `undefined` for a row missing `fingerprint`, `ts` or `kind`/
 *  `name`, which a live ledger's OWN rotation and unrelated steps make routine, not exceptional. */
export function incidentEventFromLedgerRow(row: Record<string, unknown>, instance: string): IncidentLedgerEvent | undefined {
  const fingerprint = row.fingerprint;
  const kind = row.kind;
  const name = row.name;
  const tsRaw = row.ts;
  if (typeof fingerprint !== "string" || typeof kind !== "string" || typeof name !== "string" || typeof tsRaw !== "string") {
    return undefined;
  }
  const ts = Date.parse(tsRaw);
  if (!Number.isFinite(ts)) return undefined;
  const message = typeof row.message === "string" ? row.message : undefined;
  const route = typeof row.route === "string" ? row.route : undefined;
  const sha = typeof row.sha === "string" ? row.sha : undefined;
  const key = typeof row.intervention_key === "string" ? { interventionKey: row.intervention_key } : {};
  // W1-T13131: the row's own template id, unchecked; admitTemplatedEvents resolves it (or binds this lane's own kinds).
  const template = row.template_id === undefined ? {} : { templateId: row.template_id };
  const source = typeof row.source === "string" ? { source: row.source } : {};
  const flow = kind !== "flow" ? {} : { flow: Object.fromEntries(FLOW_ROW_FIELDS.flatMap((field) =>
    typeof row[field] === "string" || typeof row[field] === "number" ? [[field, String(row[field])]] : [])) };
  return { fingerprint, ts, kind, name, message, route, sha, instance, ...key, ...template, ...source, ...flow };
}

/** One reported in-app frame — mirrors {@link import("./incident-events.js").IncidentEventFrame}
 *  without importing it, since this lane's own frame source is independent of the ingest route's
 *  wire shape (see the module doc's "what production wiring cannot yet supply"). */
export interface IncidentFrameLike {
  file: string;
  fn: string;
}

/** One merged pull request and the files its commit touched — {@link suspectPullRequests}'s input. */
export interface MergedPrFiles {
  url: string;
  files: string[];
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Group `events` by fingerprint and reduce each group to its {@link IncidentEvidence}. Pure.
 *  W1-T14005: an event that names its intervention key counts once per key, at its first routing, so a repeat routing
 *  never moves the count, the span or the burn. Any other event counts by itself, as on origin/main: a keyless one
 *  origin/main wrote names no intervention, so it cannot be told from another of its message. */
export function aggregateIncidents(events: readonly IncidentLedgerEvent[]): IncidentEvidence[] {
  const byFingerprint = new Map<string, IncidentLedgerEvent[]>();
  for (const event of events) {
    const list = byFingerprint.get(event.fingerprint);
    if (list) list.push(event);
    else byFingerprint.set(event.fingerprint, [event]);
  }
  const out: IncidentEvidence[] = [];
  for (const [fingerprint, rows] of byFingerprint) {
    const counted = new Set<string>();
    const sorted = [...rows].sort((a, b) => a.ts - b.ts).filter((e) => {
      if (e.interventionKey === undefined) return true;
      if (counted.has(e.interventionKey)) return false;
      counted.add(e.interventionKey);
      return true;
    });
    const firstSeenMs = sorted[0].ts;
    const lastSeenMs = sorted[sorted.length - 1].ts;
    const spanHours = Math.max(1, (lastSeenMs - firstSeenMs) / HOUR_MS);
    const deployShas = [...new Set(sorted.map((e) => e.sha).filter((s): s is string => !!s))];
    const instances = [...new Set(sorted.map((e) => e.instance))];
    const sampleMessages = [...new Set(sorted.map((e) => e.message).filter((m): m is string => !!m))].slice(0, 3);
    out.push({
      fingerprint,
      kind: sorted[0].kind,
      name: sorted[0].name,
      sampleMessages,
      firstSeenMs,
      lastSeenMs,
      count: sorted.length,
      burnPerHour: sorted.length / spanHours,
      deployShas,
      instances,
    });
  }
  return out;
}

/** The worst-burning fingerprint among `evidence` for which `isOpen` says no work is already
 *  open — `undefined` when every fingerprint already has open work, or there is none. Pure. */
export function worstOpenIncident(
  evidence: readonly IncidentEvidence[],
  isOpen: (fingerprint: string) => boolean,
): IncidentEvidence | undefined {
  return runStepsSync(worstOpenIncidentSteps(evidence, isOpen));
}

/** W1-T13368: {@link worstOpenIncident}'s walk, written once; the pass awaits an `isOpen` that reads git. */
function* worstOpenIncidentSteps(
  evidence: readonly IncidentEvidence[],
  isOpen: (fingerprint: string) => boolean | Promise<boolean>,
): Steps<IncidentEvidence | undefined> {
  // Sorted first, then the first not-open one: the same answer as filter-then-sort (the sort is stable),
  // but `isOpen` runs only until a survivor is found, since W1-T9624's landed check costs a git read.
  for (const e of [...evidence].sort((a, b) => b.burnPerHour - a.burnPerHour)) {
    if (!(yield* step(() => isOpen(e.fingerprint)))) return e;
  }
  return undefined;
}

// ── dedupe against open work ─────────────────────────────────────────────────────────────────

/** The `FeedbackOrigin` this lane files under — new machine-origin shape (feedback.ts's own union
 *  is grown to accept it), one per fingerprint, never invented text. */
export function incidentFeedbackOrigin(fingerprint: string): FeedbackOrigin {
  return `incident#${fingerprint}` as FeedbackOrigin;
}

/** A `rejected` feedback entry is a closed, considered-and-declined decision — the only status
 *  that does NOT count as "already open" for this fingerprint. Every other status (including
 *  `accepted`, once a task exists) still means the fleet already has this incident in hand. */
const CLOSED_FEEDBACK_STATUS: FeedbackStatus = "rejected";

/** Every `incident#<fingerprint>` origin this repo has open feedback for right now — a read over
 *  {@link listFeedback}, the same store {@link stageFeedbackCaptureAsync} writes into. W1-T9615: given `stateRoot`, the
 *  records waiting in its landing queue count too, so a filing staged last pass is seen before it lands. */
export function openIncidentFeedbackOrigins(root: string, stateRoot?: string): Set<string> {
  return readIncidentFeedback(root, stateRoot).open;
}

/** W1-T14032: the one {@link listFeedback} walk (with the landing-queue overlay) a pass makes, read two ways: the open
 *  `incident#` origins, and each `incident#` entry by id, so a pass can tell a rejected entry from no entry. */
function readIncidentFeedback(root: string, stateRoot?: string): { open: Set<string>; byId: Map<string, FeedbackEntry> } {
  const open = new Set<string>();
  const byId = new Map<string, FeedbackEntry>();
  const entries = listFeedback(root);
  for (const entry of stateRoot === undefined ? entries : overlayQueuedFeedbackEntries(entries, stateRoot)) {
    if (typeof entry.origin !== "string" || !entry.origin.startsWith("incident#")) continue;
    byId.set(entry.id, entry);
    if (entry.status !== CLOSED_FEEDBACK_STATUS) open.add(entry.origin);
  }
  return { open, byId };
}

/** The feedback id this lane files a fingerprint under. */
export function incidentFeedbackId(fingerprint: string): string {
  return `incident-${fingerprint.slice(0, 16)}`;
}

/** W1-T9624: true when origin/main already holds this fingerprint's entry, open. The working tree can lack
 *  a landed entry while the checkout's HEAD lags main, and {@link openIncidentFeedbackOrigins} reads only
 *  the working tree. */
export function landedIncidentOpen(fingerprint: string, readLanded: (id: string) => FeedbackEntry | null): boolean {
  return landedEntryOpen(fingerprint, readLanded(incidentFeedbackId(fingerprint)));
}

function landedEntryOpen(fingerprint: string, landed: FeedbackEntry | null): boolean {
  return landed !== null && landed.origin === incidentFeedbackOrigin(fingerprint) && landed.status !== CLOSED_FEEDBACK_STATUS;
}

/** True when `fingerprint` already has open feedback (this repo's own store) or an open plan task
 *  (`hasOpenTask`, injected — the plan-side half of the same check) — the never-file-twice guard
 *  the design names. */
export function fingerprintAlreadyOpen(
  fingerprint: string,
  openFeedbackOrigins: ReadonlySet<string>,
  hasOpenTask: (fingerprint: string) => boolean,
): boolean {
  return openFeedbackOrigins.has(incidentFeedbackOrigin(fingerprint)) || hasOpenTask(fingerprint);
}

// ── suspect commits ──────────────────────────────────────────────────────────────────────────

/** Merged PRs (each with the files its commit touched) filtered to the ones that touched a file
 *  named in the incident's own in-app frames — the design's "suspect commits". Pure: intersects
 *  two sets, nothing more; `mergedPrs`/`frameFiles` are read by the caller. */
export function suspectPullRequests(mergedPrs: readonly MergedPrFiles[], frameFiles: readonly string[]): string[] {
  const frames = new Set(frameFiles);
  if (frames.size === 0) return [];
  return mergedPrs.filter((pr) => pr.files.some((f) => frames.has(f))).map((pr) => pr.url);
}

/** Real merged-PR-with-files reader: every first-parent commit merged to `origin/main` since
 *  `sinceSha` (exclusive) — or, with no known deploy sha, the last 24 hours — resolved to its own
 *  PR url via this repo's own squash-merge convention (a subject ending `(#NNNN)`) and the files
 *  that commit touched. A commit whose subject carries no PR number names no suspect — this repo's
 *  squash-merge titles always do, so that is a torn/foreign commit, not evidence to guess from.
 *  W1-T9637: ONE awaited `git log --name-only` child, never a synchronous `git show` per commit —
 *  measured 2026-10-15, that per-commit form held the daemon loop 9-16 s a filing (256-259 spawns). */
export async function mergedPrsSince(
  repoDir: string,
  owner: string,
  repo: string,
  sinceSha: string | undefined,
  run: (args: string[]) => Promise<string> = defaultGitRead,
): Promise<MergedPrFiles[]> {
  const range = sinceSha ? [`${sinceSha}..origin/main`] : ["origin/main", "--since=24 hours ago"];
  try {
    const out = await run(["-C", repoDir, "log", ...range, "--first-parent", "--name-only", "--format=%x00%H%x01%s"]);
    const merged: MergedPrFiles[] = [];
    for (const chunk of out.split("\0")) {
      const [head = "", ...files] = chunk.split("\n");
      const [sha, subject] = head.split("\u0001");
      const match = sha && subject ? /\(#(\d+)\)\s*$/.exec(subject) : null;
      if (match) merged.push({ url: `https://github.com/${owner}/${repo}/pull/${match[1]}`, files: files.filter(Boolean) });
    }
    return merged;
  } catch {
    // deliberate: an unreadable merge window names no suspects — never a guessed one.
    return [];
  }
}

const execFileAsync = promisify(execFile);
/** The awaited git read {@link mergedPrsSince} spawns by default: the loop keeps turning while it runs. */
async function defaultGitRead(args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { encoding: "utf8", maxBuffer: 1 << 26 })).stdout;
}

// ── pace ─────────────────────────────────────────────────────────────────────────────────────

/** How many more incidents this lane may file this pass — never more than the fleet merged in the
 *  last day, minus what this lane already filed today. Mirrors fleet-lane.ts's own pacing
 *  arithmetic exactly, kept as its own function so the two lanes never share a state file. */
export function sreLaneRoom(mergedLastDay: number, filedToday: number): number {
  return Math.max(0, mergedLastDay - filedToday);
}

// ── state ────────────────────────────────────────────────────────────────────────────────────

/** `count` (W1-T12836) is the incident's event count when it was filed: the base {@link interventionCountDoubled} reads.
 *  W1-T20001, alarms of core's own rules only: `id` is the entry filed last, `finding` the message the rule wrote. */
export type SreLaneStore = Record<string, { ts: string; count?: number; id?: string; finding?: string }>;

/**
 * W1-T12836: an intervention incident whose count has doubled since it was filed is filed again, even while its
 * first filing is open or accepted. Measured 2026-11-15: incident-88280dcecd16e359 grew to 64 pushes after triage read
 * it as "already decided", and its task sat held — an open entry hid a recurrence that kept costing hand actions.
 * A store row with no recorded count (filed before this) has no base and is never re-filed on count.
 */
export function interventionCountDoubled(evidence: Pick<IncidentEvidence, "kind" | "count">, filed: SreLaneStore[string] | undefined): boolean {
  const base = filed?.count;
  return evidence.kind === INTERVENTION_INCIDENT_KIND && typeof base === "number" && base > 0 && evidence.count >= 2 * base;
}

export function sreLaneStorePath(stateDir: string): string {
  return join(stateDir, "sre-lane-decisions.json");
}

export function sreLaneOffPath(stateDir: string): string {
  return join(stateDir, "SRE_LANE_OFF");
}

export function readSreLaneStore(stateDir: string): SreLaneStore {
  const path = sreLaneStorePath(stateDir);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as SreLaneStore;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // deliberate: an unreadable store restarts empty for pacing purposes only — the feedback-origin
    // dedupe above is the durable guard against a re-file, so nothing unsafe follows from this.
    return {};
  }
}

// ── a rejected fingerprint (W1-T14032) ───────────────────────────────────────────────────────

/** The count each passed-over fingerprint was last declined at: written only with its `sre_lane.declined` row. */
type SreLaneDeclinedStore = Record<string, { ts: string; count: number }>;

function sreLaneDeclinedPath(stateDir: string): string {
  return join(stateDir, "sre-lane-declined.json");
}

function readSreLaneDeclined(stateDir: string): SreLaneDeclinedStore {
  const path = sreLaneDeclinedPath(stateDir);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as SreLaneDeclinedStore;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // deliberate: a torn memory costs one repeated sre_lane.declined row and nothing else; it never files or skips.
    return {};
  }
}

/**
 * W1-T14032: the filing's pick, after the runbook step has had the top survivor. A rejected entry is a declined decision
 * (CLOSED_FEEDBACK_STATUS), so its fingerprint survives the open skip, and filing it again only made the capture return
 * the entry that already exists, rewrite the store and log `sre_lane.filed` while every lower-burning survivor waited.
 * The walk is the pick's own, in the same burn order: `passOver` names the entry of a fingerprint whose entry is rejected
 * and whose count has not doubled, and that fingerprint is passed over with no capture, no suspect-commit read and no
 * store rewrite. It logs one `sre_lane.declined` row only when its count differs from the one it was last declined at.
 * The first survivor not passed over is what the pass files, or `undefined` when none is left.
 */
async function declineRejectedIncident(input: {
  evidence: readonly IncidentEvidence[];
  isOpen: (fingerprint: string) => boolean | Promise<boolean>;
  passOver: (fingerprint: string) => FeedbackEntry | undefined;
  stateDir: string;
  nowMs: number;
  log: SreLaneInput["log"];
}): Promise<IncidentEvidence | undefined> {
  const byFingerprint = new Map(input.evidence.map((e) => [e.fingerprint, e]));
  let declined: SreLaneDeclinedStore | undefined;
  return runStepsAsync(worstOpenIncidentSteps(input.evidence, async (fp) => {
    if (await input.isOpen(fp)) return true;
    const entry = input.passOver(fp);
    if (entry === undefined) return false;
    const { count } = byFingerprint.get(fp)!;
    declined ??= readSreLaneDeclined(input.stateDir);
    if (declined[fp]?.count !== count) {
      declined[fp] = { ts: fixedClock(input.nowMs).iso(), count };
      writeAtomic(sreLaneDeclinedPath(input.stateDir), JSON.stringify(declined) + "\n");
      input.log("sre_lane.declined", { fingerprint: fp, count, feedback_id: entry.id, status: entry.status });
    }
    return true;
  }));
}

// ── an alarm of core's own rules that was filed before (W1-T20001) ─────────────────────────────

/** Each alarm's last judgement: the entry as it was then, and what {@link alarmStanding} answered. */
type SreLaneAlarmStore = Record<string, { ts: string; entry: string; standing: AlarmStanding }>;

export function sreLaneAlarmsPath(stateDir: string): string {
  return join(stateDir, "sre-lane-alarms.json");
}

/** The alarm's standing, judged once a day for each state of its entry: the judgement reads main's history. The day's first
 *  judgement that an open task covers it is logged, so the firing is on record with the task that is to end it. */
async function filedAlarmStanding(
  fingerprint: string, entry: FeedbackEntry, evidence: IncidentEvidence, nowMs: number, deps: Pick<SreLaneInput, "stateDir" | "log"> & Required<Pick<SreLaneInput, "alarmTasks">>,
): Promise<AlarmStanding> {
  const path = sreLaneAlarmsPath(deps.stateDir);
  let store: SreLaneAlarmStore = {};
  try {
    if (existsSync(path)) store = JSON.parse(readFileSync(path, "utf8")) as SreLaneAlarmStore;
  } catch {
    // deliberate: a torn memory costs one more judgement and one repeated row; it never files or skips.
  }
  const key = `${entry.id} ${entry.status}`;
  const last = store[fingerprint];
  if (last?.entry === key && nowMs - Date.parse(last.ts) < DAY_MS) return last.standing;
  let standing: AlarmStanding;
  try {
    standing = await alarmStanding(entry, evidence.lastSeenMs, () => deps.alarmTasks(entry));
  } catch (error) {
    // Unknown is not judged: the entry counts as it did before W1-T20001, nothing is stored, and the next pass asks again.
    deps.log("sre_lane.alarm_unjudged", { fingerprint, feedback_id: entry.id, reason: String((error as Error)?.message ?? error).slice(0, 300) });
    return { kind: entry.status === CLOSED_FEEDBACK_STATUS ? "closed" : "open" };
  }
  writeAtomic(path, JSON.stringify({ ...store, [fingerprint]: { ts: fixedClock(nowMs).iso(), entry: key, standing } }) + "\n");
  if (standing.kind === "covered") {
    deps.log("sre_lane.alarm_covered", { rule: alarmRuleOf(fingerprint), fingerprint, count: evidence.count, feedback_id: entry.id, covered_by: standing.taskId });
  }
  return standing;
}

// ── the feedback body ────────────────────────────────────────────────────────────────────────

/** W1-T13131: the body is built from the resolved template and named safe fields only, never a sampled message. */
function incidentFeedbackRaw(evidence: IncidentEvidence, admitted: AdmittedIncident, suspectPrs: readonly string[]): string {
  return renderIncidentPublication({
    fingerprint: evidence.fingerprint,
    template: admitted.template,
    kind: evidence.kind,
    sources: [...admitted.sources],
    count: evidence.count,
    firstSeenMs: evidence.firstSeenMs,
    lastSeenMs: evidence.lastSeenMs,
    burnPerHour: evidence.burnPerHour,
    deployShas: evidence.deployShas,
    suspectPrs,
    samples: [...admitted.samples.values()].sort((a, b) => a.atMs - b.atMs),
  });
}

// ── the template gate (W1-T13131) ────────────────────────────────────────────────────────────

/** One fingerprint's resolved template and the declared sources its admitted events named. */
export interface AdmittedIncident {
  template: IncidentTemplate;
  sources: Set<string>;
  /** W1-T17900: each intervention's (W1-T18463: and flow finding's) raw fields by its key, so a repeat routing is one sample. Unchecked values: only
   *  {@link renderIncidentPublication}'s policies decide what is printed. */
  samples: Map<string, IncidentSample>;
}

export interface TemplateAdmission {
  events: IncidentLedgerEvent[];
  admitted: Map<string, AdmittedIncident>;
  /** Refused inputs this pass saw, by reason, whether or not an earlier pass counted them. */
  refused: Record<IncidentTemplateRefusalReason, number>;
  /** How many of those no earlier pass had counted. */
  newlyCounted: number;
}

export function sreLaneTemplateRefusalsPath(stateDir: string): string {
  return join(stateDir, "sre-lane-template-refusals.json");
}

/** A refused input's counting key: a hash, so the store holds no ledgered value. Two rows identical in every field it
 *  reads (instance, fingerprint, ts, kind, template id, intervention key) are one input. */
function refusalKey(event: IncidentLedgerEvent): string {
  const basis = JSON.stringify([event.instance, event.fingerprint, event.ts, event.kind, typeof event.templateId === "string" ? event.templateId : null,
    event.interventionKey ?? null]);
  return createHash("sha256").update(basis, "utf8").digest("hex");
}

/** How long a counted refusal is remembered: longer than any window this lane reads an incident row over. */
const REFUSAL_MEMORY_MS = 8 * DAY_MS;

function readRefusalMemory(path: string): Map<string, number> {
  if (!existsSync(path)) return new Map();
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { counted?: unknown };
  const counted = typeof parsed === "object" && parsed !== null && typeof parsed.counted === "object" && parsed.counted !== null ? parsed.counted : {};
  return new Map(Object.entries(counted).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
}

/**
 * W1-T13131: the template gate. Each event resolves its template ({@link resolveIncidentTemplate}); one that does not, or
 * names an unpublishable fingerprint, is refused, and so is every event of a fingerprint whose events name two different
 * templates (its identity is contested). Refused events are dropped BEFORE aggregation, so a refused worst never hides a
 * later valid candidate, and never reaches a runbook or a filing. Each refused input is counted once: its
 * {@link refusalKey} is kept, at the row's own instant, until it is older than every read window. A pass that counts any
 * input logs one `sre_lane.template_refused` row of bounded counts by reason. An unreadable memory is logged and counts
 * nothing that pass, so a torn store can never re-count an input.
 */
export function admitTemplatedEvents(
  events: readonly IncidentLedgerEvent[],
  input: { stateDir: string; nowMs: number; log: SreLaneInput["log"]; readRefusalRows?: SreLaneInput["readRefusalRows"] },
): TemplateAdmission {
  const zero = () => Object.fromEntries(INCIDENT_TEMPLATE_REFUSAL_REASONS.map((r) => [r, 0])) as Record<IncidentTemplateRefusalReason, number>;
  // W1-T14647: a row an in-process producer templated (groupedByTemplate) keeps its own fingerprint for that producer's
  // other readers; this lane groups it under the template's, AFTER the template resolved. Every other row (HTTP ingest,
  // whose fingerprint already is the template's, and this lane's own flow/intervention rows) groups by its own, as before.
  const resolutions = events.map((event) => {
    const templateId = event.templateId !== undefined ? event.templateId : laneOwnedIncidentTemplateId(event.source, event.kind);
    const resolved = resolveIncidentTemplate({ templateId, kind: event.kind, source: event.source });
    if (!resolved.ok) return resolved;
    const group = event.templateId !== undefined && resolved.template.groupedByTemplate
      ? incidentTemplateFingerprint(resolved.template, event.kind) : event.fingerprint;
    return isPublishableIncidentFingerprint(group) ? { ...resolved, group } : { ok: false as const, reason: "malformed" as const };
  });
  const templatesOf = new Map<string, Set<string>>();
  for (const resolved of resolutions) {
    if (resolved.ok) templatesOf.set(resolved.group, (templatesOf.get(resolved.group) ?? new Set()).add(resolved.template.id));
  }
  const admitted = new Map<string, AdmittedIncident>();
  const eligible: IncidentLedgerEvent[] = [];
  const refusals: Array<{ event: IncidentLedgerEvent; reason: IncidentTemplateRefusalReason }> = [];
  events.forEach((event, i) => {
    const resolved = resolutions[i];
    if (!resolved.ok) return void refusals.push({ event, reason: resolved.reason });
    if (templatesOf.get(resolved.group)!.size > 1) return void refusals.push({ event, reason: "mismatched" });
    const bound = admitted.get(resolved.group) ?? { template: resolved.template, sources: new Set<string>(), samples: new Map<string, IncidentSample>() };
    if (event.source !== undefined) bound.sources.add(event.source);
    const fields = event.interventionKey === undefined ? undefined : interventionFieldsOfKey(event.interventionKey);
    if (fields !== undefined) {
      const { atMs, ...values } = fields;
      bound.samples.set(event.interventionKey!, { atMs, values: { ...values, cause: event.name } });
    }
    // W1-T18463: a finding's own row is its sample. One read twice is the same finding at the same instant.
    if (event.flow !== undefined) {
      bound.samples.set(JSON.stringify([event.name, event.flow.subject, event.ts]), { atMs: event.ts, values: { ...event.flow, finding: event.name } });
    }
    admitted.set(resolved.group, bound);
    eligible.push(resolved.group === event.fingerprint ? event : { ...event, fingerprint: resolved.group });
  });
  const refused = zero();
  for (const { reason } of refusals) refused[reason] += 1;
  let newlyCounted = 0;
  if (refusals.length) {
    const path = sreLaneTemplateRefusalsPath(input.stateDir);
    let counted: Map<string, number> | undefined;
    try {
      counted = readRefusalMemory(path);
    } catch (error) {
      input.log("sre_lane.template_refusals_unread", { error: String((error as Error)?.message ?? error) });
    }
    if (counted) {
      const reasons = zero();
      for (const { event, reason } of refusals) {
        const key = refusalKey(event);
        if (counted.has(key)) continue;
        counted.set(key, event.ts);
        newlyCounted += 1;
        reasons[reason] += 1;
      }
      if (newlyCounted) {
        for (const [key, ts] of counted) if (ts < input.nowMs - REFUSAL_MEMORY_MS) counted.delete(key);
        writeAtomic(path, JSON.stringify({ counted: Object.fromEntries(counted) }) + "\n");
        // The ledger's own refusal rows (ingest and earlier passes), read by step: counts only, context for this pass's count.
        const ledgered = input.readRefusalRows ? { ledgered: summarizeIncidentRefusalRows(input.readRefusalRows()) } : {};
        input.log("sre_lane.template_refused", { refused: newlyCounted, ...reasons, ...ledgered });
      }
    }
  }
  return { events: eligible, admitted, refused, newlyCounted };
}

// ── one pass ─────────────────────────────────────────────────────────────────────────────────

/** `stateDir`, `mergedLastDay` and `clock` are fleet-lane.ts's own members — this lane paces and
 *  pauses exactly as that one does — so they are reused from {@link FleetLaneDeps}, not redeclared. */
export type SreLaneInput = Pick<FleetLaneDeps, "stateDir" | "mergedLastDay" | "clock"> & {
  /** Repo root — where {@link stageFeedbackCaptureAsync}/{@link listFeedback} read and write. */
  root: string;
  /** W1-T9615: the daemon's state root, whose landing queue the per-poll async sweep drains. A filing is staged there and
   *  never landed inline. Absent, the entry stays in `root`'s checkout for that sweep's dirty scan. */
  landingStateRoot?: string;
  /** Every incident.event/incident.sampled row this pass should consider, read-only. */
  readEvents: () => IncidentLedgerEvent[];
  /** W1-T13131: the ledger's rows, read only for their refusal steps ({@link summarizeIncidentRefusalRows}). Optional. */
  readRefusalRows?: () => ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** True when a plan task already exists for this fingerprint (the plan-side dedupe half). */
  hasOpenTask: (fingerprint: string) => boolean;
  /** The in-app frames captured for a fingerprint's recent samples, for suspect-commit matching. */
  framesFor: (fingerprint: string) => IncidentFrameLike[];
  /** Merged PRs (with files) since a deploy sha — `undefined` sha reads the last 24 hours. */
  mergedPrsSince: (sinceSha: string | undefined) => MergedPrFiles[] | Promise<MergedPrFiles[]>;
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** W1-T4386: the runbook pass is composed at the daemon boundary. Absent, incidents file as before. */
  runbookPass?: (incident: IncidentEvidence) => Promise<RunbookPassResult>;
  /** W1-T13367: the daemon's reader of {@link SRE_LANE_FLOW_SLICE}. A pass reads it once, off the loop, and each
   *  detector gets its rows from it. Absent, or with `readFlowRows`, each detector reads as before. */
  flowHistory?: (stateDir: string) => Promise<LedgerUnionRecordRead>;
  /** W1-T14005 seam: the intervention incident.event rows written since an instant, rotated ones included. Absent,
   *  {@link readInterventionRoutingHistory} over `stateDir`'s ledger union. */
  readRoutingHistory?: InterventionRoutingHistory;
  /** W1-T17899 seam: a hand review's pull request dispositions. Absent, one read of `stateDir`'s ledger union. */
  readDispositions?: DispositionReader;
  /** W1-T20001: the tasks an alarm's entry stands on, with their state. Absent, a filed alarm is treated like any incident. */
  alarmTasks?: (entry: FeedbackEntry) => Promise<readonly AlarmTask[]>;
  detectors?: readonly FleetFlowDetector[];
  readFlowRows?: FleetFlowInput["readRows"];
  writeFlowEvent?: FleetFlowInput["writeEvent"];
  /** W1-T9624 seam: the entry origin/main holds for a feedback id. Absent, {@link readLandedFeedbackEntryAsync}. */
  readLandedEntry?: (id: string) => FeedbackEntry | null | Promise<FeedbackEntry | null>;
};

export interface SreLanePass {
  /** The fingerprint filed this pass, if any. */
  filed?: string;
  /** How many more this pass could have filed under the pace, after this pass's own filing. */
  room: number;
  /** What the runbook matcher did with this pass's incident, when a catalog is wired. */
  runbook?: RunbookPassResult;
}

/** One pass: aggregate evidence, skip fingerprints with open feedback or an open task, hand the
 *  worst-burning survivor to {@link runMatchingRunbook}, and file it at the fleet's own pace unless a
 *  runbook still owns it. The runbook step is NOT paced: a fleet that merged nothing is exactly the
 *  one whose stale checkout most needs healing, and whose fast burn most needs the operator. Never files more than one fingerprint a pass —
 *  the same one-at-a-time discipline fleet-lane.ts's `triageFleetLane` uses, and for the same
 *  reason: a burst of concurrent filers racing the same checkout is worse than a slower lane. */
export async function runSreLanePass(deps: SreLaneInput): Promise<SreLanePass> {
  if (existsSync(sreLaneOffPath(deps.stateDir))) return { room: 0 };
  const now = (deps.clock ?? systemClock).now();
  const detectors = deps.detectors ?? SRE_LANE_DETECTORS;
  const flowInput = { stateDir: deps.stateDir, nowMs: now, readRows: deps.readFlowRows ?? sliceFlowRows(deps, detectors), writeEvent: deps.writeFlowEvent };
  // W1-T8240: the stranded-task detector takes its bound from the ledger and keeps its own dedupe memory, so the
  // shared evaluator (which rewrites the fleet-flow store whole each pass) never sees it.
  const flowRows = [
    ...await evaluateIdleCapacityDetectors({
      ...flowInput,
      detectors: detectors.filter((d) => d.id !== STRANDED_TASK_DETECTOR_ID && d.id !== FOREIGN_PAUSE_DETECTOR_ID),
    }),
    ...await evaluateStrandedTaskDetectors({ ...flowInput, detectors }),
    // W1-T8245: a foreign hold is judged by its idle cost against the instance's own automation holds, from the ledger.
    ...await evaluateForeignPauseDetectors({ ...flowInput, detectors }),
    // W1-T8264: every hand action is a cause-classed intervention, routed as one incident per class.
    ...await routeOperatorInterventions({ ...flowInput, detectors, readRoutingHistory: deps.readRoutingHistory, readDispositions: deps.readDispositions, log: deps.log }),
  ];
  await publishInterventionShare(deps.stateDir, now);
  const store = readSreLaneStore(deps.stateDir);
  const withinDay = (ts: string) => now - Date.parse(ts) < DAY_MS;
  const filedToday = Object.values(store).filter((d) => withinDay(d.ts)).length;
  const room = sreLaneRoom(deps.mergedLastDay(), filedToday);
  const runMatchingRunbook = deps.runbookPass;
  if (room <= 0 && !runMatchingRunbook) return { room };

  const feedback = readIncidentFeedback(deps.root, deps.landingStateRoot);
  const openOrigins = feedback.open;
  const routedHere = (key: string | undefined) => {
    const fields = key === undefined ? undefined : interventionFieldsOfKey(key);
    return fields === undefined || !chargedByFixLane(fields);
  };
  const events = deps.readEvents().filter((e) => routedHere(e.interventionKey));
  // An injected or lagging incident reader may not yet see this pass's writes. Include each once.
  for (const row of flowRows) {
    if (events.some((e) => e.fingerprint === row.fingerprint && e.ts === now && e.message === row.message)) continue;
    const event = incidentEventFromLedgerRow({ ...row, ts: fixedClock(now).iso() }, deps.root);
    if (event) events.push(event);
  }
  // W1-T14005 round 5: the daemon's incident reader reads the live ledger file only, and a rotation moves keyed routings
  // out of it, so the class's count fell and its burn rose with no new intervention. The routing memory the pass just
  // wrote holds every keyed routing whose row is still read, rotated or not, and reading it decompresses no rotation;
  // aggregateIncidents counts each key once, so a routing in both is counted once.
  const instanceOf = new Map(events.map((e) => [e.fingerprint, e.instance]));
  for (const routing of keyedRoutingEvidence(deps.stateDir, deps.log)) {
    if (!routedHere(routing.interventionKey)) continue; // routed before this lane left it to the fix-lane gardener
    events.push({ ...routing, instance: instanceOf.get(routing.fingerprint) ?? deps.root });
  }
  // W1-T13131: no event reaches aggregation, a runbook or a filing without a resolved template.
  const admission = admitTemplatedEvents(events, { stateDir: deps.stateDir, nowMs: now, log: deps.log, readRefusalRows: deps.readRefusalRows });
  const evidence = aggregateIncidents(admission.events);
  const readLanded = deps.readLandedEntry ?? ((id: string) => readLandedFeedbackEntryAsync(deps.root, id));
  const byFingerprint = new Map(evidence.map((e) => [e.fingerprint, e]));
  const doubled = (fp: string) => interventionCountDoubled(byFingerprint.get(fp)!, store[fp]);
  // W1-T13368: the landed read is awaited, and one pass asks it once for a fingerprint.
  const landed = new Map<string, FeedbackEntry | null>();
  const landedIsOpen = async (fp: string): Promise<boolean> => {
    if (!landed.has(fp)) landed.set(fp, await readLanded(newestId(fp)));
    return landedEntryOpen(fp, landed.get(fp)!);
  };
  // W1-T20001: an alarm of core's own rules can have been filed more than once; its newest entry speaks for it.
  const newestId = (fp: string) => (alarmRuleOf(fp) === undefined ? undefined : store[fp]?.id) ?? incidentFeedbackId(fp);
  const returning = new Set<string>();
  const { alarmTasks } = deps;
  // Both walks of a pass ask, and one answer serves them.
  const alarmsOpen = new Map<string, Promise<boolean | undefined>>();
  const alarmIsOpen = (fp: string) => {
    if (!alarmsOpen.has(fp)) alarmsOpen.set(fp, judgeAlarm(fp));
    return alarmsOpen.get(fp)!;
  };
  const judgeAlarm = async (fp: string): Promise<boolean | undefined> => {
    if (alarmTasks === undefined || alarmRuleOf(fp) === undefined) return undefined;
    const local = feedback.byId.get(newestId(fp));
    const entry = (local !== undefined && local.status !== CLOSED_FEEDBACK_STATUS) || !await landedIsOpen(fp) ? local ?? landed.get(fp) : landed.get(fp);
    if (!entry || entry.origin !== incidentFeedbackOrigin(fp)) return undefined;
    const standing = await filedAlarmStanding(fp, entry, byFingerprint.get(fp)!, now, { stateDir: deps.stateDir, log: deps.log, alarmTasks });
    if (standing.kind === "returns") returning.add(fp);
    return standing.kind === "open" || standing.kind === "covered";
  };
  const isOpen = async (fp: string) => !doubled(fp) &&
    (await alarmIsOpen(fp) ?? (fingerprintAlreadyOpen(fp, openOrigins, deps.hasOpenTask) || landedIsOpen(fp)));
  const worst = await runStepsAsync(worstOpenIncidentSteps(evidence, isOpen));
  if (!worst) return { room };

  const runbook = runMatchingRunbook ? await runMatchingRunbook(worst) : undefined;
  if (room <= 0 || (runbook && !runbook.fileFeedback)) return { room, runbook };

  // W1-T14032: the entry the capture would return (the checkout or its queue first, then origin/main), when rejected.
  const rejectedEntry = (fp: string): FeedbackEntry | undefined => {
    if (returning.has(fp)) return undefined;
    const entry = feedback.byId.get(newestId(fp)) ?? landed.get(fp);
    return entry?.origin === incidentFeedbackOrigin(fp) && entry.status === CLOSED_FEEDBACK_STATUS ? entry : undefined;
  };
  const incident = await declineRejectedIncident({
    evidence, isOpen, passOver: (fp) => (doubled(fp) ? undefined : rejectedEntry(fp)), stateDir: deps.stateDir, nowMs: now, log: deps.log,
  });
  if (!incident) return { room, runbook };
  const returns = returning.has(incident.fingerprint);
  const refiled = returns || doubled(incident.fingerprint);
  const baseId = incidentFeedbackId(incident.fingerprint);
  // A re-filing is its own entry: the first one's id still names the filing that is open, accepted or closed.
  const id = returns ? `${baseId}-r${fixedClock(now).iso().slice(0, 10).replaceAll("-", "")}` : refiled ? `${baseId}-n${incident.count}` : baseId;

  const frameFiles = deps.framesFor(incident.fingerprint).map((f) => f.file);
  const suspectPrs = suspectPullRequests(await deps.mergedPrsSince(incident.deployShas[0]), frameFiles);
  const staged = await stageFeedbackCaptureAsync(deps.root, deps.landingStateRoot, {
    raw: incidentFeedbackRaw(incident, admission.admitted.get(incident.fingerprint)!, suspectPrs),
    origin: incidentFeedbackOrigin(incident.fingerprint),
    id,
  });
  const priorCount = store[incident.fingerprint]?.count;
  const finding = alarmRuleOf(incident.fingerprint) === undefined ? undefined
    : admission.events.filter((e) => e.fingerprint === incident.fingerprint).sort((a, b) => b.ts - a.ts)[0]?.message;
  store[incident.fingerprint] = { ts: fixedClock(now).iso(), count: incident.count, ...(finding === undefined ? {} : { id, finding }) };
  writeAtomic(sreLaneStorePath(deps.stateDir), JSON.stringify(store) + "\n");
  deps.log("sre_lane.filed", {
    fingerprint: incident.fingerprint,
    count: incident.count,
    ...(refiled ? { refiled: true, prior_count: priorCount } : {}),
    burn_per_hour: incident.burnPerHour,
    suspect_prs: suspectPrs.length,
    landing: staged.queued ? "queued" : "checkout",
    ...(staged.error === undefined ? {} : { landing_error: staged.error }),
  });
  return { filed: incident.fingerprint, room: room - 1, runbook };
}

/** Run {@link runSreLanePass} on its own timer, never two at once — mirrors gardener.ts's and
 *  fleet-lane.ts's own tick wrappers. Returns a `(pollIntervalMs) => {stop}` starter, the exact
 *  shape `src/run-task.ts`'s daemon `gardens` array already takes every other lane as;
 *  `settled()` resolves once the pass in flight (if any) finishes. */
export function startSreLane(deps: SreLaneInput): (pollIntervalMs: number) => { stop: () => void; settled: () => Promise<void> } {
  return (pollIntervalMs: number) => {
    // A runbook awaits its act, so a slow pass must not overlap the next tick: skip, never queue.
    let inFlight: Promise<void> | undefined;
    const tick = () => {
      if (inFlight) return;
      inFlight = runSreLanePass(deps)
        .then(
          () => undefined,
          (e: unknown) => deps.log("sre_lane.failed", { error: String((e as Error)?.message ?? e) }),
        )
        .finally(() => {
          inFlight = undefined;
        });
    };
    tick();
    const timer = setInterval(tick, pollIntervalMs);
    timer.unref?.();
    return { stop: () => clearInterval(timer), settled: async () => inFlight };
  };
}

/** The daemon's lane input (src/run-task.ts): `readEvents` reads only this daemon's own ledger and
 *  `hasOpenTask`/`framesFor` answer nothing yet — the module doc's TRAP. W1-T9615: a filing is staged in the landing
 *  queue of the daemon's state root (the parent of `stateDir` unless named), never landed on the loop. */
export async function daemonSreLaneInput(
  input: Pick<SreLaneInput, "stateDir" | "root" | "mergedLastDay" | "log" | "runbookPass" | "flowHistory" | "alarmTasks"> & { ledgerPath: string; owner: string; repo: string; landingStateRoot?: string },
): Promise<SreLaneInput> {
  const instance = await resolveSreLaneInstance({
    stateRoot: dirname(input.stateDir),
    registryPath: process.env.RMD_SELECTED_INSTANCE_REGISTRY !== undefined
      ? process.env.RMD_SELECTED_INSTANCE_REGISTRY.trim()
      : process.env.RMD_INSTANCE_REGISTRY?.trim() || daemonInstanceRegistryPath(input.root),
  });
  const name = instance.resolved ? instance.name : "unknown";
  return {
    stateDir: input.stateDir,
    root: input.root,
    landingStateRoot: input.landingStateRoot ?? dirname(input.stateDir),
    detectors: SRE_LANE_DETECTORS.map((detector) =>
      detector.id === "idle-capacity" ? idleCapacityDetector(name)
        : detector.id === FOREIGN_PAUSE_DETECTOR_ID ? foreignPauseDetector(name) : detector),
    flowHistory: input.flowHistory,
    // W1-T13367: the live file's rows only, as before, from the tail that parses only the bytes added since its last read.
    readEvents: () =>
      readLiveLedgerRows(input.ledgerPath)
        .filter((row) => row.task_id === "INCIDENT" && (row.step === "incident.event" || row.step === "incident.sampled"))
        .map((row) => incidentEventFromLedgerRow(row, instance.resolved ? instance.name : input.repo))
        .filter((event): event is IncidentLedgerEvent => event !== undefined),
    readRefusalRows: () => readLiveLedgerRows(input.ledgerPath),
    hasOpenTask: () => false,
    framesFor: () => [],
    mergedPrsSince: (sinceSha) => mergedPrsSince(input.root, input.owner, input.repo, sinceSha),
    mergedLastDay: input.mergedLastDay,
    log: input.log,
    runbookPass: input.runbookPass,
    alarmTasks: input.alarmTasks,
  };
}

// ── which instance runs the lane (W1-T8232) ───────────────────────────────────────────────────

/**
 * W1-T8232 — the daemon's own registry row, as the lane's start decision reads it, or why it could
 * not be resolved. MEASURED 2026-10-11: the lane started only on `RMD_SRE_LANE=1`, no container was
 * given that variable, and 284 `incident.event` rows that day reached no reader. The registry's
 * `primary: true` row (W1-T4527) is the selector the old opt-in was waiting for.
 */
export type SreLaneInstance =
  | ({ resolved: true; resolvedBy?: SreLaneResolvedBy } & Pick<RegistryInstance, "name" | "live" | "primary">)
  | { resolved: false; why: string; resolvedBy?: SreLaneResolvedBy };

/**
 * W1-T9500 — how the instance was looked up: `env` is the `RMD_INSTANCE_NAME` the container's
 * creator passed, `state_root` is W1-T8232's match of the state root against the registry's
 * `state_dir`. Absent only when the registry itself could not be read or parsed.
 */
export type SreLaneResolvedBy = "env" | "state_root";

/** The env names the start decision reads — passed in, never read here, so the predicate is pure. */
export interface SreLaneEnv {
  RMD_SRE_LANE?: string;
}

export interface SreLaneStartInput {
  instance: SreLaneInstance;
  env: SreLaneEnv;
}

export type SreLaneDecision =
  | { enabled: true; instance: string | null; enabledBy: "primary" | "env" }
  | { enabled: false; instance: string | null; reason: string };

/**
 * W1-T8232 — whether this daemon runs the SRE lane, and why. `RMD_SRE_LANE=0` is an explicit off
 * that wins everywhere; otherwise the registry's live `primary: true` row runs it with no opt-in;
 * `RMD_SRE_LANE=1` still turns it on anywhere, for existing hand setups. An instance that cannot be
 * resolved is OFF, and the reason says why — never "behave as if primary".
 */
export function sreLaneDecision({ instance, env }: SreLaneStartInput): SreLaneDecision {
  const name = instance.resolved ? instance.name : null;
  const flag = env.RMD_SRE_LANE?.trim();
  if (flag === "0") return { enabled: false, instance: name, reason: "RMD_SRE_LANE=0 turns the lane off explicitly" };
  if (instance.resolved && instance.live && instance.primary === true) return { enabled: true, instance: name, enabledBy: "primary" };
  if (flag === "1") return { enabled: true, instance: name, enabledBy: "env" };
  if (!instance.resolved) return { enabled: false, instance: null, reason: instance.why };
  if (!instance.live) return { enabled: false, instance: name, reason: `instance '${instance.name}' is retired in the registry` };
  return { enabled: false, instance: name, reason: `instance '${instance.name}' is not the registry's primary instance` };
}

/** W1-T8232 — the ONE predicate the daemon decides the lane with (src/run-task.ts). */
export function sreLaneEnabled(input: SreLaneStartInput): boolean {
  return sreLaneDecision(input).enabled;
}

/**
 * W1-T8232 — the one ledger row a daemon start writes about the lane, so "is the SRE lane running"
 * is a ledger read and not a container inspect: `sre_lane.started` {instance, enabled_by} or
 * `sre_lane.disabled` {instance, reason}. W1-T9500: each also carries `resolved_by` (env or
 * state_root) whenever the registry was read, so a disabled row says which lookup missed.
 */
export function sreLaneStartRow(input: SreLaneStartInput): { step: "sre_lane.started" | "sre_lane.disabled"; fields: Record<string, unknown> } {
  const decision = sreLaneDecision(input);
  const by = input.instance.resolvedBy === undefined ? {} : { resolved_by: input.instance.resolvedBy };
  return decision.enabled
    ? { step: "sre_lane.started", fields: { instance: decision.instance, enabled_by: decision.enabledBy, ...by } }
    : { step: "sre_lane.disabled", fields: { instance: decision.instance, reason: decision.reason, ...by } };
}

/**
 * W1-T8232 — this daemon's registry row, or why it could not be resolved. An unreadable registry,
 * a registry the parser refuses, and no or an ambiguous match each resolve to `{resolved: false}`
 * naming the reason.
 *
 * W1-T9500 — THE CREATOR'S NAME FIRST. W1-T8232 matched the state root against each row's
 * `state_dir` ({@link instanceForStateRoot}), but those are HOST paths and inside every container
 * the root is /home/node/Remudero; mountinfo reads the filesystem-relative source (/state2), so the
 * host path cannot be recovered in there either. MEASURED 2026-10-14: 63 `sre_lane.disabled` rows
 * and 0 `sre_lane.started` on core. So `deploy/recycle-container.sh --instance` and the installed
 * launcher pass `RMD_INSTANCE_NAME`, and a set name wins: it must name a parsed row (the parser
 * refuses a name declared twice), and a name the registry does not hold resolves false naming it —
 * never a fallback to the root match, which would hide a misconfigured creator. With no name (a
 * host-side caller), the root match runs as before. `env` defaults to `process.env`: the daemon's callers (src/run-task.ts and
 * {@link daemonSreLaneInput}) read it from the container's own environment.
 */
export async function resolveSreLaneInstance(input: {
  stateRoot: string;
  registryPath: string;
  readText?: (path: string) => string;
  env?: { RMD_INSTANCE_NAME?: string };
}): Promise<SreLaneInstance> {
  await assertInstanceRegistryRuntimeCurrent();
  const selectedText = runtimeInstanceRegistryText();
  if (selectedText === undefined && process.env.RMD_SELECTED_INSTANCE_REGISTRY !== undefined) {
    throw new InstanceRegistryRuntimeError("selection_missing");
  }
  const result = resolveLegacySreLaneInstance(selectedText === undefined ? input : {
    ...input, registryPath: "selected registry", readText: () => selectedText,
    env: { RMD_INSTANCE_NAME: runtimeInstanceRegistryInstanceName() },
  });
  if (selectedText !== undefined && !result.resolved) {
    throw new InstanceRegistryRuntimeError("target_missing_or_mismatched");
  }
  return observeSelectedRegistrySync(selectedRegistryObserverInContext(), "sre-target", {
    instanceName: result.resolved ? result.name : undefined, stateRoot: input.stateRoot,
    namespace: result.resolvedBy === "env" ? "container" : "host",
  }, () => result);
}

function resolveLegacySreLaneInstance(input: {
  stateRoot: string;
  registryPath: string;
  readText?: (path: string) => string;
  env?: { RMD_INSTANCE_NAME?: string };
}): SreLaneInstance {
  let text: string;
  try {
    text = (input.readText ?? ((path) => readFileSync(path, "utf8")))(input.registryPath);
  } catch (error) {
    return { resolved: false, why: `the instance registry ${input.registryPath} is unreadable: ${(error as Error).message}` };
  }
  const named = (input.env ?? process.env).RMD_INSTANCE_NAME?.trim() || undefined;
  const resolvedBy: SreLaneResolvedBy = named === undefined ? "state_root" : "env";
  const name = named ?? instanceForStateRoot(text, input.stateRoot);
  if (name === undefined) {
    return { resolved: false, resolvedBy, why: `state root ${input.stateRoot} is not exactly one instance's state_dir in ${input.registryPath}` };
  }
  let row: RegistryInstance | undefined;
  try {
    // The parser refuses a name declared twice (duplicate_instance), so a found row is the only one.
    row = parseInstanceRegistry(text).instances.find((instance) => instance.name === name);
  } catch (error) {
    return { resolved: false, why: `the instance registry ${input.registryPath} is refused: ${(error as Error).message}` };
  }
  if (row === undefined && named !== undefined) return { resolved: false, resolvedBy, why: `RMD_INSTANCE_NAME '${name}' names no instance in ${input.registryPath}` };
  if (row === undefined) return { resolved: false, resolvedBy, why: `instance '${name}' is not a parsed row of ${input.registryPath}` };
  return { resolved: true, resolvedBy, name: row.name, live: row.live, ...(row.primary === undefined ? {} : { primary: row.primary }) };
}

// ── W1-T8264: hand actions as cause-classed interventions ─────────────────────────────────────

/** Every ledger step the control-surface deriver and its cause lookup read. */
const INTERVENTION_INPUTS: readonly string[] = [
  ...CONTROL_INTERVENTION_STEPS, "cli.invoked", "cli.completed", "dispatch.circuit_broken", "dispatch.circuit_broken.verified", OPERATOR_INTERVENTION_STEP,
];
const INTERVENTION_WINDOW_MS = 7 * DAY_MS;

/** W1-T13367: the one ledger slice the daemon's lane reads: the registered detectors' inputs and the intervention
 *  inputs. No registered input has a `*`, so each is named as a step; {@link sliceFlowRows} keeps a detector whose
 *  input is not named here on its own reader. */
export const SRE_LANE_FLOW_SLICE = {
  holder: "sre-lane.flow-history",
  steps: [...new Set([...SRE_LANE_DETECTORS.flatMap((d) => [...d.inputs]), ...INTERVENTION_INPUTS])],
  // No asker looks back further (Idle-capacity, 12 days, the widest), so older rotations are neither read nor held.
  // OBSERVED 2026-12-16 on the Azure host: the full-history slice held 263,508 rows (99 MB) and 187,349 of its 200,822
  // cli.invoked rows were over 7 days old.
  rotationWindowMs: Math.max(INTERVENTION_WINDOW_MS, ...SRE_LANE_DETECTORS.map(flowLookbackMs)),
};

function flowLookbackMs(detector: FleetFlowDetector): number {
  return detector.lookbackMs ?? detector.policy.longMs;
}

/** W1-T13367: the row seam over {@link SreLaneInput.flowHistory}. One pass reads the slice once. Each asker gets the
 *  rows of its own steps and window, as its own union read returns them, and fails with its own text when the slice
 *  is not whole. Undefined with no reader, or for a detector whose input or window the slice does not cover. */
export function sliceFlowRows(deps: Pick<SreLaneInput, "flowHistory" | "stateDir">, detectors: readonly FleetFlowDetector[]): FleetFlowInput["readRows"] {
  const history = deps.flowHistory;
  if (!history || !detectors.every((d) => flowLookbackMs(d) <= SRE_LANE_FLOW_SLICE.rotationWindowMs &&
    d.inputs.every((input) => SRE_LANE_FLOW_SLICE.steps.includes(input)))) return undefined;
  let read: Promise<TimedFlowSlice> | undefined;
  return async (sinceMs, nowMs, asker) => {
    if (nowMs - sinceMs > SRE_LANE_FLOW_SLICE.rotationWindowMs) throw new Error(`${asker.reader} asks further back than the flow history holds`);
    const { slice, times, latest } = await (read ??= history(deps.stateDir).then(timeFlowSlice));
    if (!slice.ok) throw new Error(`${asker.reader} ledger unreadable: ${slice.unread.join(", ")}`);
    // W1-T16869: every row before the first whose running latest time reaches the window is timed before it.
    let lo = 0;
    for (let hi = latest.length; lo < hi;) {
      const mid = (lo + hi) >>> 1;
      if (latest[mid] < sinceMs) lo = mid + 1;
      else hi = mid;
    }
    // The union's own `since` rule: a row with no `ts` string is dropped, and one timed before the window is.
    const rows: Array<Record<string, unknown>> = [];
    for (let i = lo; i < slice.rows.length; i++) {
      const row = slice.rows[i];
      if (typeof row.ts === "string" && !(times[i] < sinceMs) && typeof row.step === "string" && asker.inputs.includes(row.step)) rows.push(row);
    }
    return rows;
  };
}

/** W1-T16869: each flow-history row's parsed `ts`, for the row's life. The union hands back the rows it already holds
 *  as the same objects pass after pass, so a pass parses only the rows it has not seen. NaN when the `ts` does not parse. */
const flowRowMs = new WeakMap<object, number>();

/** W1-T16869: a slice read with each row's time and the running latest of those times, in the slice's own order. */
interface TimedFlowSlice {
  slice: LedgerUnionRecordRead;
  times: Float64Array;
  latest: Float64Array;
}

/** Times a whole slice once a read. A `ts` that does not parse counts as +Infinity in the running latest, since the
 *  window rule keeps such a row in every window; a row with no `ts` string is never kept, so it does not count. */
function timeFlowSlice(slice: LedgerUnionRecordRead): TimedFlowSlice {
  const count = slice.ok ? slice.rows.length : 0;
  const times = new Float64Array(count);
  const latest = new Float64Array(count);
  let max = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const row = slice.rows[i];
    if (typeof row.ts === "string") {
      let ms = flowRowMs.get(row);
      if (ms === undefined) flowRowMs.set(row, ms = Date.parse(row.ts));
      times[i] = ms;
      max = Number.isNaN(ms) ? Number.POSITIVE_INFINITY : Math.max(max, ms);
    } else times[i] = Number.NaN;
    latest[i] = max;
  }
  return { slice, times, latest };
}
const interventionReaders = new Map<string, ReturnType<typeof createLedgerRotationMemo>>();

function interventionMemoryPath(stateDir: string): string {
  return join(stateDir, "operator-interventions.json");
}

/** The latest finite instant among `values`; NaN when none is. */
function latestMs(...values: Array<number | undefined>): number {
  const finite = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return finite.length ? Math.max(...finite) : Number.NaN;
}

const keyAtMs = (key: string) => Date.parse(key.slice(key.lastIndexOf("|") + 1));

/**
 * W1-T14005: the routing memory, each routed key with the latest instant a row that carried it was stamped at: the
 * later of that row's ledger `ts` and its intervention's `at`. A memory written before this holds bare keys, which
 * recorded only their `at`. Absent, it is empty; unparseable or malformed, it throws: a structured entry whose `seen` is
 * not a readable instant is malformed, never read as a bare key, since a key read past it would suppress a routing.
 */
function readInterventionMemory(path: string): InterventionMemory {
  const routed = new Map<string, number>();
  const routings = new Map<string, InterventionRouting>();
  if (!existsSync(path)) return { routed, routings, complete: false };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { routed?: unknown; complete?: unknown; pending?: unknown };
  const invalid = () => new Error(`Invalid operator-intervention memory: ${path}`);
  if (parsed.routed !== undefined && !Array.isArray(parsed.routed)) throw invalid();
  if (parsed.complete !== undefined && typeof parsed.complete !== "boolean") throw invalid();
  for (const entry of (parsed.routed ?? []) as unknown[]) {
    if (typeof entry === "string") {
      routed.set(entry, latestMs(routed.get(entry), keyAtMs(entry)));
      continue;
    }
    const record = (typeof entry === "object" && entry !== null ? entry : {}) as { key?: unknown; seen?: unknown };
    const seenMs = typeof record.seen === "string" ? Date.parse(record.seen) : Number.NaN;
    if (typeof record.key !== "string" || !Number.isFinite(seenMs)) throw invalid();
    routed.set(record.key, latestMs(routed.get(record.key), seenMs, keyAtMs(record.key)));
    const routing = (record as { routing?: unknown }).routing;
    if (routing === undefined) continue;
    const r = (typeof routing === "object" && routing !== null ? routing : {}) as { at?: unknown; fingerprint?: unknown; name?: unknown; message?: unknown };
    const atMs = typeof r.at === "string" ? Date.parse(r.at) : Number.NaN;
    if (!Number.isFinite(atMs) || typeof r.fingerprint !== "string" || typeof r.name !== "string" || typeof r.message !== "string") throw invalid();
    routings.set(record.key, { atMs, fingerprint: r.fingerprint, name: r.name, message: r.message });
  }
  let pending: InterventionMemory["pending"];
  if (parsed.pending !== undefined) {
    const marker = (typeof parsed.pending === "object" && parsed.pending !== null ? parsed.pending : {}) as { since?: unknown; through?: unknown };
    const sinceMs = typeof marker.since === "string" ? Date.parse(marker.since) : Number.NaN;
    const throughMs = typeof marker.through === "string" ? Date.parse(marker.through) : Number.NaN;
    if (!Number.isFinite(sinceMs) || !Number.isFinite(throughMs)) throw invalid();
    pending = { sinceMs, throughMs };
  }
  return { routed, routings, complete: parsed.complete === true, ...(pending ? { pending } : {}) };
}

/**
 * W1-T14005 round 5: the routing memory as one pass reads and writes it.
 * - `routed`: each routed key with its `seen` instant ({@link readInterventionMemory}).
 * - `complete`: every routing of a row a pass has read is in `routed`. A pass that ends with nothing deferred writes it,
 *   so a key not in a complete memory was never routed and needs no proof from the ledger. A memory written before
 *   this change, or absent, is not complete.
 * - `pending`: written BEFORE a pass writes its first event and cleared by its last memory write. When present, a pass
 *   may have routed rows its memory does not name (its last write failed). `since` is that pass's clock (its events
 *   are stamped at it, so the routing history is read from there, not from a row's own later `ts`); `through` is the
 *   latest instant among the rows it read, so a row stamped after it was not read by that pass.
 * - `routings`: for a key routed keyed, its event's instant, fingerprint, name and message: the lane's evidence of that
 *   intervention once the event has rotated out of the live file ({@link keyedRoutingEvidence}).
 */
interface InterventionMemory {
  routed: Map<string, number>;
  routings: Map<string, InterventionRouting>;
  complete: boolean;
  pending?: { sinceMs: number; throughMs: number };
}

interface InterventionRouting { atMs: number; fingerprint: string; name: string; message: string }

function writeInterventionMemory(path: string, memory: InterventionMemory): void {
  writeAtomic(path, JSON.stringify({
    routed: [...memory.routed].map(([key, seenMs]) => {
      const routing = memory.routings.get(key);
      return { key, seen: fixedClock(seenMs).iso(),
        ...(routing ? { routing: { at: fixedClock(routing.atMs).iso(), fingerprint: routing.fingerprint, name: routing.name, message: routing.message } } : {}) };
    }),
    complete: memory.complete,
    ...(memory.pending ? { pending: { since: fixedClock(memory.pending.sinceMs).iso(), through: fixedClock(memory.pending.throughMs).iso() } } : {}),
  }) + "\n");
}

/** W1-T14005: the intervention incident.event rows written since `sinceMs`, rotated ones included. */
export type InterventionRoutingHistory = (sinceMs: number) => Promise<readonly IncidentLedgerEvent[]>;

/** W1-T14005: a rotation's intervention incident.event rows reduced to one per intervention key, which is all
 *  {@link routedKeysIn} reads; a keyless row proves no routing and is dropped. Associative: reduce(a ++ b) =
 *  reduce(reduce(a) ++ b). */
function latestRoutingRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const latest = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (row.step !== "incident.event" || row.kind !== INTERVENTION_INCIDENT_KIND || typeof row.ts !== "string") continue;
    if (typeof row.intervention_key !== "string") continue;
    const { ts, step, task_id, kind, name, fingerprint, message, intervention_key } = row;
    latest.set(intervention_key, { ts, step, task_id, kind, name, fingerprint, message, intervention_key });
  }
  return [...latest.values()];
}

const routingHistoryReaders = new Map<string, ReturnType<typeof createLedgerRotationMemo>>();

/**
 * W1-T14005: the default {@link InterventionRoutingHistory}: the ledger union of `stateDir`, so a routing rotated out of
 * the live file still counts. Rotations are loaded off the loop and kept reduced ({@link latestRoutingRows}); the live
 * file is read from its tail ({@link readLiveLedgerRows}), never whole. An unreadable union throws: what was routed is
 * then unknown, and {@link routeOperatorInterventions} defers the rows it would have proved.
 */
async function readInterventionRoutingHistory(stateDir: string, sinceMs: number): Promise<IncidentLedgerEvent[]> {
  let memo = routingHistoryReaders.get(stateDir);
  if (!memo) {
    memo = createLedgerRotationMemo(latestRoutingRows, { pattern: /"kind"\s*:\s*"intervention"/ });
    routingHistoryReaders.set(stateDir, memo);
  }
  const live = join(stateDir, LEDGER_FILENAME);
  const result = await readLedgerUnionRecordsMemoized(stateDir, memo, {
    since: fixedClock(sinceMs).iso(), step: ["incident.event"], refuseIncomplete: true,
    readLiveRecords: () => readLiveLedgerRows(live) as Iterable<Record<string, unknown>>,
  });
  if (!result.ok) throw new Error(`Operator-intervention routing history unreadable: ${result.unread.join(", ")}`);
  return result.rows.flatMap((row) => {
    const event = row.kind === INTERVENTION_INCIDENT_KIND ? incidentEventFromLedgerRow(row, stateDir) : undefined;
    return event ? [event] : [];
  });
}

/** W1-T14005 round 5: the keyed routings the routing memory of `stateDir` holds, as incident events. Unreadable or
 *  malformed, none, logged: the routing pass that wrote it has already thrown, and the evidence is the live file's. */
function keyedRoutingEvidence(stateDir: string, log: SreLaneInput["log"]): IncidentLedgerEvent[] {
  let memory: InterventionMemory;
  try {
    memory = readInterventionMemory(interventionMemoryPath(stateDir));
  } catch (error) {
    log("sre_lane.routing_memory_unread", { error: String((error as Error)?.message ?? error) });
    return [];
  }
  // W1-T13131: the memory holds only this lane's own routings, so each names that producer's source.
  return [...memory.routings].map(([interventionKey, r]) => ({
    fingerprint: r.fingerprint, ts: r.atMs, kind: INTERVENTION_INCIDENT_KIND, name: r.name, message: r.message, instance: stateDir, interventionKey,
    source: "sre-lane",
  }));
}

/**
 * W1-T14005: the intervention keys `history` shows routed, though the memory may have lost them (a routing rotated out
 * of the live file, a memory never written after its pass). Only an event naming its key shows a routing. An event
 * origin/main wrote names none, so it proves nothing: a late row whose only earlier routing is keyless routes once more
 * at the upgrade, carrying its key, and never again.
 */
function routedKeysIn(history: readonly IncidentLedgerEvent[]): ReadonlyMap<string, IncidentLedgerEvent> {
  return new Map(history.flatMap((event) => event.interventionKey === undefined ? [] : [[event.interventionKey, event] as const]));
}

/**
 * W1-T14005: the routed keys a pass keeps — each one whose carrying row can still be read, by the union's own `since`
 * rule (a row stamped before `sinceMs` is not read). The bound is the read window itself: a key outlives no row that
 * could route it again, and nothing older stays. The fix-lane gardener records a PR-surface intervention after the hand
 * action, so a row read by its `ts` can carry an `at` already outside the window; pruned by `at` alone, its key was
 * dropped on every pass and routed again on every pass. MEASURED on the core ledger, 2026-11-19 12:17Z to 11-20 14:25Z:
 * 130,837 intervention incident.event rows over 1,149 passes for 142 distinct messages, each routed on every pass.
 */
function interventionMemoryKeep(memory: ReadonlyMap<string, number>, sinceMs: number): Map<string, number> {
  return new Map([...memory].filter(([, seenMs]) => seenMs >= sinceMs));
}

/** W1-T17899: how far before a hand review its pull request's last disposition is looked for. The sweep disposes every
 *  open pull request on each full pass, so a day is many passes. */
const DISPOSITION_LOOKBACK_MS = DAY_MS;

/** W1-T17899: the `sweep.disposed` rows of these pull requests since an instant. */
export type DispositionReader = (prs: ReadonlySet<number>, sinceMs: number) => Promise<ReadonlyArray<Record<string, unknown>>>;

/** One read, kept by nothing: `sweep.disposed` is too frequent to join the lane's standing slice, and a hand review that
 *  needs it comes a few times a day. */
async function readPullRequestDispositions(stateDir: string, prs: ReadonlySet<number>, sinceMs: number, nowMs: number): Promise<Array<Record<string, unknown>>> {
  const wanted = (rows: Array<Record<string, unknown>>) => rows.filter((r) => r.step === PR_DISPOSITION_STEP && prs.has(Number(r.pr_number)));
  const result = await readLedgerUnionRecordsMemoized(stateDir, createLedgerRotationMemo(wanted, { pattern: /"step"\s*:\s*"sweep\.disposed"/ }), {
    since: fixedClock(sinceMs).iso(), rotationWindowMs: Math.max(DISPOSITION_LOOKBACK_MS, nowMs - sinceMs), step: PR_DISPOSITION_STEP, refuseIncomplete: true,
  });
  if (!result.ok) throw new Error(`Pull request dispositions unreadable: ${result.unread.join(", ")}`);
  return wanted(result.rows);
}

/**
 * Derive the control-surface interventions from the ledger, write each new one as an `operator.intervention` row,
 * and route every intervention as ONE `incident.event` of kind `intervention` named by its cause class: the control
 * ones, and the hand builds the fix-lane gardener recorded. It charges its other pull-request rows itself
 * ({@link chargedByFixLane}). The dedupe memory lives beside the fleet-flow store, keyed by {@link interventionKey}: a
 * re-read of the same window never routes a second event.
 */
export async function routeOperatorInterventions(
  input: FleetFlowInput & { readRoutingHistory?: InterventionRoutingHistory; readDispositions?: DispositionReader; log?: SreLaneInput["log"] },
): Promise<LedgerLine[]> {
  const sinceMs = input.nowMs - INTERVENTION_WINDOW_MS;
  let rows: readonly Record<string, unknown>[];
  if (input.readRows) rows = await input.readRows(sinceMs, input.nowMs, { reader: "Operator-intervention", inputs: INTERVENTION_INPUTS });
  else {
    const key = JSON.stringify([input.stateDir, INTERVENTION_INPUTS]);
    let memo = interventionReaders.get(key);
    if (!memo) {
      const pattern = new RegExp(`"step"\\s*:\\s*"(?:${INTERVENTION_INPUTS.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})"`);
      memo = createLedgerRotationMemo((records) => records.filter((r) => typeof r.step === "string" && INTERVENTION_INPUTS.includes(r.step)), { pattern });
      interventionReaders.set(key, memo);
    }
    const result = await readLedgerUnionRecordsMemoized(input.stateDir, memo, {
      since: fixedClock(sinceMs).iso(), rotationWindowMs: INTERVENTION_WINDOW_MS, step: [...INTERVENTION_INPUTS], refuseIncomplete: true,
    });
    if (!result.ok) throw new Error(`Operator-intervention ledger unreadable: ${result.unread.join(", ")}`);
    rows = result.rows;
  }
  const write = (line: LedgerLine) => {
    if (input.writeEvent) input.writeEvent(line);
    else appendLedger(join(input.stateDir, LEDGER_FILENAME), line, { clock: fixedClock(input.nowMs) });
  };
  const all = new Map<string, OperatorInterventionRow>();
  // W1-T14005: the latest ledger `ts` this pass read each key's row at, which is what decides whether it is read again.
  const carried = new Map<string, number>();
  // W1-T14005: the earliest, which is when the intervention could first have been routed.
  const firstRead = new Map<string, number>();
  for (const row of rows) {
    const read = interventionFromLedgerRow(row);
    if (!read || chargedByFixLane(read)) continue;
    const key = interventionKey(read);
    all.set(key, read);
    const tsMs = typeof row.ts === "string" ? Date.parse(row.ts) : undefined;
    carried.set(key, latestMs(carried.get(key), tsMs));
    if (typeof tsMs === "number" && tsMs < (firstRead.get(key) ?? Number.POSITIVE_INFINITY)) firstRead.set(key, tsMs);
  }
  const path = interventionMemoryPath(input.stateDir);
  const memory = readInterventionMemory(path);
  const { routed, pending } = memory;
  // W1-T14005: a row not in the memory that an earlier pass may have routed is unproven; its keyed routings say. A
  // memory that is not complete (absent, or written before this change) may have lost any key read before this pass.
  // A complete one names every routing, except those of a pass whose last write failed (round 5): `pending` names the
  // rows that pass could have read. Any other row was never routed and routes now, with no ledger read. When the
  // routings cannot be read, only the unproven rows wait for the next readable pass, and every other routes now.
  const firstReadOf = (key: string) => firstRead.get(key) ?? input.nowMs;
  const mayBeRouted = (key: string) => (!memory.complete && firstReadOf(key) < input.nowMs) ||
    (pending !== undefined && firstReadOf(key) <= pending.throughMs);
  const unproven = [...all].filter(([key, row]) => !routed.has(key) && Date.parse(row.at) <= input.nowMs && mayBeRouted(key))
    .map(([key]) => key);
  const readHistory = input.readRoutingHistory ?? ((since: number) => readInterventionRoutingHistory(input.stateDir, since));
  let shown: ReadonlyMap<string, IncidentLedgerEvent> = new Map();
  let deferred: ReadonlySet<string> = new Set();
  if (unproven.length) {
    // From the earliest first read, or the failed pass's clock when it is earlier: that pass stamped its events at its
    // clock, which is before the ts of a row the fix-lane gardener appended after that clock was taken.
    const historySinceMs = Math.min(...unproven.map(firstReadOf), pending?.sinceMs ?? Number.POSITIVE_INFINITY);
    try {
      shown = routedKeysIn(await readHistory(historySinceMs));
    } catch (error) {
      deferred = new Set(unproven);
      input.log?.("sre_lane.routing_deferred", { deferred: deferred.size, error: String((error as Error)?.message ?? error) });
    }
  }
  // A row already in the ledger, or already routed, is never written a second time (a reader that lags the
  // pass's own writes must not mint it again).
  const recorded = new Set([...all.keys(), ...routed.keys()]);
  const controls = rows.filter((r) => r.step !== OPERATOR_INTERVENTION_STEP);
  let interventions = deriveControlInterventions(controls, "unread");
  // W1-T17899: a new hand review's cause is its pull request's last disposition, read only when there is such a review.
  const reviews = interventions.filter((i) => i.action === "cli.review" && targetedPullRequest(i.target) !== undefined && !recorded.has(interventionKey(i)));
  if (reviews.length) {
    const prs = new Set(reviews.map((i) => targetedPullRequest(i.target)!));
    const since = Math.min(...reviews.map((i) => Date.parse(i.at))) - DISPOSITION_LOOKBACK_MS;
    try {
      const found = await (input.readDispositions ?? ((p, s) => readPullRequestDispositions(input.stateDir, p, s, input.nowMs)))(prs, since);
      interventions = deriveControlInterventions([...controls, ...found]);
    } catch (error) {
      input.log?.("sre_lane.dispositions_unread", { reviews: reviews.length, error: String((error as Error)?.message ?? error) });
    }
  }
  for (const derived of interventions) {
    const key = interventionKey(derived);
    // The recorded row keeps the cause it was written with: a later pass does not read its pull request again.
    if (derived.action === "cli.review" && all.has(key)) continue;
    if (!recorded.has(key)) {
      write(interventionLedgerLine(derived));
      carried.set(key, latestMs(carried.get(key), input.nowMs));
      firstRead.set(key, input.nowMs);
    }
    all.set(key, derived);
  }
  const toRoute: Array<[string, OperatorInterventionRow]> = [];
  for (const [key, row] of [...all].sort(([, a], [, b]) => Date.parse(a.at) - Date.parse(b.at))) {
    if (routed.has(key) || deferred.has(key) || !(Date.parse(row.at) <= input.nowMs)) continue;
    const proof = shown.get(key);
    if (proof === undefined) toRoute.push([key, row]);
    else {
      routed.set(key, Number.NaN);
      if (proof.message !== undefined) memory.routings.set(key, { atMs: proof.ts, fingerprint: proof.fingerprint, name: proof.name, message: proof.message });
    }
  }
  const settled = (): Map<string, number> => {
    for (const [key, seenMs] of routed) routed.set(key, latestMs(seenMs, carried.get(key), keyAtMs(key)));
    const keep = interventionMemoryKeep(routed, sinceMs);
    for (const key of memory.routings.keys()) if (!keep.has(key)) memory.routings.delete(key);
    return keep;
  };
  if (toRoute.length) {
    // W1-T14005 round 5: the marker is written before the first event, so a pass whose last memory write fails leaves
    // the rows it may have routed named for the next pass to prove. Unwritable, the pass throws before any event.
    const throughMs = latestMs(input.nowMs, ...carried.values(), pending?.throughMs);
    const sinceMarkMs = Math.min(input.nowMs, pending?.sinceMs ?? Number.POSITIVE_INFINITY);
    writeInterventionMemory(path, { routed: settled(), routings: memory.routings, complete: memory.complete, pending: { sinceMs: sinceMarkMs, throughMs } });
  }
  const events: LedgerLine[] = [];
  for (const [key, row] of toRoute) {
    // The key rides on the event, so the lane's evidence counts this intervention once however often it is routed.
    const event: LedgerLine = { ...interventionIncidentEvent(row, input.nowMs), intervention_key: key };
    write(event);
    events.push(event);
    routed.set(key, Number.NaN);
    memory.routings.set(key, { atMs: input.nowMs, fingerprint: String(event.fingerprint), name: String(event.name), message: String(event.message) });
  }
  // Every row this pass read is now routed, proven routed, or not yet due, unless some were deferred: then the memory
  // stays as complete as it was, and an earlier failed pass's marker stays until a readable pass proves its rows.
  const keptPending = deferred.size && pending && pending.throughMs >= sinceMs ? { pending } : {};
  writeInterventionMemory(path, { routed: settled(), routings: memory.routings, complete: memory.complete || deferred.size === 0, ...keptPending });
  return events;
}
