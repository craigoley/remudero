import { createHash } from "node:crypto";
import { join, posix } from "node:path";
import { fixedClock } from "./clock.js";
import { readActorEvidence } from "./actor-evidence.js";
import { failingRuleSuitesFromCiFailures, RULE_CHECKS_CHECK } from "./base-reproduction.js";
import { createIncrementalLedgerUnion, createLedgerRotationMemo, incrementalLedgerDigestVersion, listedLedgerFiles, realLedgerFs, rotationStatKey, readLedgerUnionRecordsSync } from "./ledger-union.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { appendLedger, ledgerRowActor, type LedgerLine } from "./ledger.js";

/**
 * W1-T8264: every hand action on the fleet is a cause-classed intervention.
 *
 * MEASURED 2026-10-11 (core ledger union): 5 `fleet.pause` + 5 `fleet.resume`, a `dispatch.breaker_released`, and
 * `cli.invoked release`/`review` rows written by a non-fleet actor, and on GitHub hand update-branches, a hand merge
 * and a hand push. None wrote a row saying an intervention happened or what it answered, and the fix-lane
 * gardener's class for a push was the causeless `operator-intervention:push`.
 *
 * Operator ruling: every hand action is a defect in rmd, so every intervention is evidence with no bound. One row
 * shape, `operator.intervention`, names the surface, the action and the CAUSE: the fleet state the action answered,
 * read from the ledger at or before it. The cause, never the action, is the class a remedy is filed against.
 */

export const OPERATOR_INTERVENTION_STEP = "operator.intervention";
export const INTERVENTION_INCIDENT_KIND = "intervention";

/** Fleet-control ledger steps whose non-fleet writer is, by definition, a hand action. */
export const CONTROL_INTERVENTION_STEPS: ReadonlySet<string> = new Set([
  "fleet.pause",
  "recycle.invoked",
  "fleet.resume",
  "dispatch.breaker_released",
  "automerge.hold_engaged",
  "automerge.hold_released",
]);

/**
 * `cli.invoked` verbs that change fleet state. `pause` and `resume` are absent on purpose: the same invocation
 * writes `fleet.pause`/`fleet.resume`, and counting both would double one action.
 */
export const CONTROL_INTERVENTION_VERBS: ReadonlySet<string> = new Set([
  "release", "review", "stop", "unstop", "retire", "requeue", "merge", "approve", "ratify",
]);

/** Actors that are fleet automation. Every other actor (operator_*, unknown, historical `operator`) is a hand. */
const FLEET_AUTOMATION_ACTORS: ReadonlySet<string> = new Set(["daemon", "service", "worker", "test", "host_automation", "run_child"]);

export type InterventionSurface = "control" | "pr";

/** W1-T12836: a session PR that finished a task the fleet's own run ended without. */
export const HAND_BUILD_ACTION = "hand-build";
/** BACKSTOP on one ledger row's size: how many changed paths an intervention row keeps; `files_total` says how many there were. */
export const MAX_EVIDENCE_FILES = 20;

/**
 * W1-T12836: what the hand changed. `files` is ordered most-changed first (insertions plus deletions, then path), so
 * `files[0]` is the file the incident fingerprint keys on. `files_unread` names why a file list is absent when a
 * read was attempted and failed — an absent list with no reason was never read.
 */
export interface InterventionEvidence {
  commit?: string;
  prior_head?: string;
  task?: string;
  files?: string[];
  files_total?: number;
  files_unread?: string;
  insertions?: number;
  deletions?: number;
}

export interface OperatorInterventionRow {
  at: string;
  surface: InterventionSurface;
  action: string;
  target: string;
  actor: string;
  actor_evidence?: unknown;
  invocation_id?: string;
  cause_class: string;
  source: string;
  evidence?: InterventionEvidence;
}

/** A changed-file list as evidence: most-changed first, bounded to {@link MAX_EVIDENCE_FILES}, with the totals. */
export function fileEvidence(files: readonly { path: string; additions?: number; deletions?: number }[]): InterventionEvidence {
  const churn = (f: { additions?: number; deletions?: number }) => (Number(f.additions) || 0) + (Number(f.deletions) || 0);
  const ranked = [...files].sort((a, b) => churn(b) - churn(a) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    files: ranked.slice(0, MAX_EVIDENCE_FILES).map((f) => f.path),
    files_total: files.length,
    insertions: files.reduce((n, f) => n + (Number(f.additions) || 0), 0),
    deletions: files.reduce((n, f) => n + (Number(f.deletions) || 0), 0),
  };
}

/** The file a PR-surface intervention's incident keys on: its most-changed file, when the row recorded one. */
export function mostChangedFile(row: Pick<OperatorInterventionRow, "surface" | "evidence">): string | undefined {
  return row.surface === "pr" ? row.evidence?.files?.[0] : undefined;
}

function readEvidence(value: unknown): InterventionEvidence | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const out: InterventionEvidence = {};
  for (const key of ["commit", "prior_head", "task", "files_unread"] as const) if (typeof v[key] === "string") out[key] = v[key] as string;
  for (const key of ["files_total", "insertions", "deletions"] as const) if (typeof v[key] === "number" && Number.isFinite(v[key])) out[key] = v[key] as number;
  if (Array.isArray(v.files) && v.files.every((f) => typeof f === "string")) out.files = (v.files as string[]).slice(0, MAX_EVIDENCE_FILES);
  return out;
}

export function isFleetAutomationActor(actor: string): boolean {
  return FLEET_AUTOMATION_ACTORS.has(actor);
}

/** A free-text reason as a stable class token: numbers, shas and durations normalised away. */
export function normalizeClassToken(text: unknown, max = 40): string {
  if (typeof text !== "string") return "";
  return text.toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b[0-9a-f]{7,40}\b/g, " ")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|m|min|mins|h|hr|hrs|d|days?)\b/g, " ")
    .replace(/\d+/g, " ")
    .replace(/[^a-z]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

/** The `sweep.disposed` field that names the rule suites behind a red `rule-checks`. */
export const FAILED_RULE_SUITES_FIELD = "failed_rule_suites";

/** The field for a pull request that a red `rule-checks` holds. Beside another red check the suite is not the whole cause:
 *  the field is then empty, which also ends what an earlier pass read at this head. Nothing when no log names a suite. */
export function failedRuleSuiteFields(failures: Parameters<typeof failingRuleSuitesFromCiFailures>[0] | undefined): Record<string, string[]> {
  const suites = failingRuleSuitesFromCiFailures(failures ?? []);
  if (suites.length === 0) return {};
  return { [FAILED_RULE_SUITES_FIELD]: failures!.some((failure) => failure.name !== RULE_CHECKS_CHECK) ? [] : suites.sort() };
}

/** The suites each red head's newest row with the field names. A pass that did not read the log writes no field, and its
 *  row still has the head. */
export function ruleSuitesByHead(rows: readonly Record<string, unknown>[]): ReadonlyMap<string, readonly string[]> {
  const byHead = new Map<string, readonly string[]>();
  for (const row of [...rows].sort((a, b) => tsMs(a) - tsMs(b))) {
    const named = row[FAILED_RULE_SUITES_FIELD];
    if (typeof row.head_sha !== "string" || !Array.isArray(named)) continue;
    const suites = named.filter((suite): suite is string => typeof suite === "string" && suite.startsWith("test/"));
    if (suites.length > 0) byHead.set(row.head_sha, suites);
    else byHead.delete(row.head_sha);
  }
  return byHead;
}

/** What to call an own-red row's cause when its head's failed rule suites are known. The suite's own name comes first:
 *  a task's file name and an escalation's id are cut short, and the folder is the same for many suites. */
export function ruleSuiteCause(row: Record<string, unknown>, byHead: ReadonlyMap<string, readonly string[]>): string | undefined {
  const suites = row.blocker === "own-red" && typeof row.head_sha === "string" ? byHead.get(row.head_sha) : undefined;
  if (suites === undefined) return undefined;
  if (suites.length > 1) return "several rule suites";
  return `rule suite ${posix.basename(suites[0]!, ".test.ts")} in ${posix.dirname(suites[0]!)}`;
}

/** The suite a cause key names, as a path. */
export function ruleSuiteOfCause(key: string): string | undefined {
  const named = /(?:^|:)rule suite (\S+) in (test(?:\/\S+)?)$/.exec(key);
  return named ? `${named[2]}/${named[1]}.test.ts` : undefined;
}

/** Modules a suite imports to run, whatever it checks. */
const SUITE_TOOLS: ReadonlySet<string> = new Set(["src/lib/tmp.ts", "src/lib/clock.ts"]);

/** The code a suite checks: the src and scripts modules it imports, the one that shares most words with its name first. */
export function modulesOfSuite(suite: string, text: string, fileExists: (file: string) => boolean): string[] {
  const words = new Set(posix.basename(suite, ".test.ts").split("-"));
  const shared = (file: string) => posix.basename(file).replace(/\.\w+$/, "").split("-").filter((word) => words.has(word)).length;
  const modules = [...text.matchAll(/\bfrom\s+["']([^"']+)["']/g)].flatMap(([, specifier]) => {
    const path = specifier!.startsWith("#") ? specifier!.slice(1)
      : specifier!.startsWith(".") ? posix.join(posix.dirname(suite), specifier!) : "";
    if (!/^(?:src|scripts)\//.test(path)) return [];
    const file = [path, path.replace(/\.js$/, ".ts"), path.replace(/\.mjs$/, ".mts")].find(fileExists);
    return file === undefined || SUITE_TOOLS.has(file) ? [] : [file];
  });
  return [...new Set(modules)].sort((a, b) => shared(b) - shared(a));
}

const tsMs = (row: Record<string, unknown>): number => (typeof row.ts === "string" ? Date.parse(row.ts) : NaN);

/**
 * A PR's cause class: its newest `sweep.disposed` row at or before `atMs` — blocker, owner and reason signature.
 * `none` stands in for a missing owner; an empty reason signature is left off. A PR the sweep had not yet disposed
 * is `undisposed:none`, which names the absence of a recorded cause instead of falling back to the action.
 */
export function prCauseClass(rows: readonly Record<string, unknown>[], pr: number, atMs: number): string {
  let best: Record<string, unknown> | undefined;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    if (row.step !== "sweep.disposed" || Number(row.pr_number) !== pr) continue;
    const ms = tsMs(row);
    if (!Number.isFinite(ms) || ms > atMs || ms < bestMs) continue;
    best = row;
    bestMs = ms;
  }
  if (!best) return "undisposed:none";
  const blocker = normalizeClassToken(best.blocker) || "none";
  const owner = normalizeClassToken(best.blocker_owner) || "none";
  const head = best.head_sha;
  // W1-T18469: the rule a red rule-checks broke, as an earlier pass at this head may have read it.
  const seen = rows.filter((row) => row.step === "sweep.disposed" && row.head_sha === head && tsMs(row) <= atMs);
  const reason = ruleSuiteCause(best, ruleSuitesByHead(seen)) ?? normalizeClassToken(best.reason);
  return reason ? `${blocker}:${owner}:${reason}` : `${blocker}:${owner}`;
}

function latestBefore(rows: readonly Record<string, unknown>[], atMs: number, match: (row: Record<string, unknown>) => boolean) {
  let best: Record<string, unknown> | undefined;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const ms = tsMs(row);
    if (!Number.isFinite(ms) || ms > atMs || ms < bestMs || !match(row)) continue;
    best = row;
    bestMs = ms;
  }
  return best;
}

/**
 * W1-T17899: what a hand-run `review` or `release` was pointed at, for its `cli.invoked` row: `pr#<number>` or a task id,
 * read from the first argument only. Any other shape is undefined, so no free text can reach the ledger through it. A
 * review of another repository's pull request (`--repo` naming one) is undefined too: its number means nothing in this
 * instance's ledger. Only 0 of 49 hand reviews from 2026-12-14 to 2026-12-22 could be tied to a pull request.
 */
export function cliInvocationTarget(verb: string | undefined, argv: readonly string[], selfRepo: () => string): string | undefined {
  if (verb === "release") return /^[A-Z][A-Z0-9]{0,15}-T\d{1,9}$/.test(argv[0] ?? "") ? argv[0] : undefined;
  if (verb !== "review") return undefined;
  const pr = /^#?([1-9]\d{0,6})$/.exec(argv[0] ?? "")?.[1];
  if (pr === undefined) return undefined;
  const at = argv.findIndex((arg) => arg === "--repo" || arg.startsWith("--repo="));
  const repo = at < 0 ? undefined : argv[at].startsWith("--repo=") ? argv[at].slice("--repo=".length) : argv[at + 1] ?? "";
  return repo === undefined || repo.split("/").at(-1) === selfRepo() ? `pr#${pr}` : undefined;
}

/** The pull request number a `cli.invoked` row targets, or undefined. */
export function targetedPullRequest(target: unknown): number | undefined {
  const pr = typeof target === "string" ? /^pr#(\d+)$/.exec(target)?.[1] : undefined;
  return pr === undefined ? undefined : Number(pr);
}

/** The step a pull request's cause is read from ({@link prCauseClass}). */
export const PR_DISPOSITION_STEP = "sweep.disposed";

const scopeOf = (row: Record<string, unknown>): string =>
  row.scope === "fleet" ? "fleet" : typeof row.instance === "string" ? row.instance : "instance";

/** The breaker record a release answered: the trip's verified disposition, or that it was never verified. */
function breakerCauseClass(task: unknown, atMs: number, all: readonly Record<string, unknown>[]): string | undefined {
  const verified = latestBefore(all, atMs, (r) => r.step === "dispatch.circuit_broken.verified" && (r.task_id ?? r.task) === task);
  if (verified) return `breaker:${normalizeClassToken(verified.disposition) || "unclassified"}`;
  return latestBefore(all, atMs, (r) => r.step === "dispatch.circuit_broken" && (r.task_id ?? r.task) === task) ? "breaker:unverified" : undefined;
}

/** W1-T17899: whether the caller read the pull requests' dispositions. "unread" is never reported as "nothing found". */
export type DispositionRead = "read" | "unread";

/** The cause a control row answered, read from the ledger at or before the row. */
function controlCauseClass(row: Record<string, unknown>, atMs: number, all: readonly Record<string, unknown>[], dispositions: DispositionRead): string {
  switch (row.step) {
    case "fleet.resume": {
      const pause = latestBefore(all, atMs, (r) => r.step === "fleet.pause" && scopeOf(r) === scopeOf(row) && tsMs(r) < atMs);
      if (!pause) return "hold-ended:unrecorded-hold";
      const kind = isFleetAutomationActor(ledgerRowActor(pause)) ? "automation-pause" : "foreign-pause";
      return `${kind}:${normalizeClassToken(pause.reason) || "no-reason"}`;
    }
    case "recycle.invoked":
      return `hand-recycle:${readActorEvidence(row.actor_evidence)?.caller_class ?? "actor unrecorded"}`;
    case "fleet.pause":
      return `hand-pause:${normalizeClassToken(row.reason) || "no-reason"}`;
    case "dispatch.breaker_released":
      return breakerCauseClass(row.task_id ?? row.task, atMs, all) ?? "breaker:not-tripped";
    case "automerge.hold_engaged":
    case "automerge.hold_released":
      return `automerge-hold:${normalizeClassToken(row.reason) || "no-reason"}`;
    default: {
      // cli.invoked: W1-T17899's target names what to look up; a row with none keeps the verb's own unclassified class.
      const verb = normalizeClassToken(row.verb) || "unknown";
      const pr = targetedPullRequest(row.target);
      if (pr !== undefined) {
        if (dispositions === "unread") return `cli-${verb}:pull-request-disposition-unread`;
        const cause = prCauseClass(all, pr, atMs);
        return cause === "undisposed:none" ? `cli-${verb}:pull-request-has-no-recorded-disposition` : cause;
      }
      if (typeof row.target === "string") return breakerCauseClass(row.target, atMs, all) ?? `cli-${verb}:task-has-no-recorded-breaker`;
      return `cli-${verb}:no-recorded-cause`;
    }
  }
}

function controlTarget(row: Record<string, unknown>): string {
  if (row.step === "dispatch.breaker_released") return String(row.task_id ?? row.task ?? "unknown");
  if (row.step === "cli.invoked" && typeof row.target === "string") return row.target;
  if (row.step === "cli.invoked") return `cli:${String(row.verb ?? "unknown")}`;
  if (typeof row.pr_number === "number") return `pr#${row.pr_number}`;
  return scopeOf(row);
}

/** W1-T16296: the `cli.completed` rows, by the run_id of the `cli.invoked` row they close. */
function completedCliInvocations(rows: readonly Record<string, unknown>[]): ReadonlyMap<string, Record<string, unknown>[]> {
  const byRun = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    if (row.step !== "cli.completed" || typeof row.run_id !== "string") continue;
    byRun.set(row.run_id, [...(byRun.get(row.run_id) ?? []), row]);
  }
  return byRun;
}

/** W1-T16296: true when a `cli.completed` row of this invocation says its handler was dispatched and exited 0. Two
 *  invocations can share a run_id in one millisecond, so a row that names its writer's pid must match the invocation's. */
function cliInvocationRan(invoked: Record<string, unknown>, completed: ReadonlyMap<string, Record<string, unknown>[]>): boolean {
  const closing = typeof invoked.run_id === "string" ? completed.get(invoked.run_id) ?? [] : [];
  return closing.some((row) => row.dispatched === true && row.exit_code === 0 &&
    (row.actor_pid === undefined || invoked.actor_pid === undefined || row.actor_pid === invoked.actor_pid));
}

/**
 * The control-surface deriver. Takes ledger rows the fleet already writes, and returns one
 * {@link OperatorInterventionRow} per fleet-control row whose actor is not fleet automation. W1-T7839's actor
 * evidence rides along when the row carries it. A pure function of its input: the same rows give the same answer,
 * so a re-read of the same window never mints a second intervention.
 */
export function deriveControlInterventions(rows: readonly Record<string, unknown>[], dispositions: DispositionRead = "read"): OperatorInterventionRow[] {
  const seen = new Set<string>();
  const out: OperatorInterventionRow[] = [];
  const timeline = [...rows].filter((r) => Number.isFinite(tsMs(r))).sort((a, b) => tsMs(a) - tsMs(b));
  const completed = completedCliInvocations(rows);
  for (const row of timeline) {
    const step = String(row.step);
    // W1-T16296: a row that records `recognised` is a hand intervention only for a registered verb whose handler ran
    // to a zero exit; a row without the field (written before this change) derives as it always did.
    if (step === "cli.invoked" && typeof row.recognised === "boolean" && !(row.recognised && cliInvocationRan(row, completed))) continue;
    const recycle = step === "recycle.invoked";
    const automatedRecycle = recycle && typeof row.caller === "string" &&
      (row.caller === "deploy-tick" || /^(?:watchdog|sre-runbook):.+$/.test(row.caller));
    if (automatedRecycle) continue;
    const control = recycle || CONTROL_INTERVENTION_STEPS.has(step) ||
      (step === "cli.invoked" && typeof row.verb === "string" && CONTROL_INTERVENTION_VERBS.has(row.verb));
    if (!control) continue;
    const actor = ledgerRowActor(row);
    if (!recycle && isFleetAutomationActor(actor)) continue;
    const invocation = recycle ? JSON.stringify([row.run_id ?? "", row.pid ?? "", row.writer_start ?? ""]) : undefined;
    const key = `${step}\u0000${String(row.ts)}\u0000${controlTarget(row)}\u0000${String(row.run_id ?? "")}\u0000${invocation ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      at: String(row.ts),
      surface: "control",
      action: step === "cli.invoked" ? `cli.${String(row.verb)}` : step,
      target: controlTarget(row),
      actor,
      ...(row.actor_evidence !== undefined ? { actor_evidence: row.actor_evidence } : {}),
      ...(invocation !== undefined ? { invocation_id: invocation } : {}),
      cause_class: controlCauseClass(row, tsMs(row), timeline, dispositions),
      source: "ledger",
    });
  }
  return out;
}

/** The fields of an `operator.intervention` row, as a gardener's `log(step, fields)` takes them. */
export function interventionLedgerFields(row: OperatorInterventionRow): Record<string, unknown> {
  return {
    at: row.at,
    surface: row.surface,
    action: row.action,
    target: row.target,
    intervention_actor: row.actor,
    ...(row.actor_evidence !== undefined ? { actor_evidence: row.actor_evidence } : {}),
    ...(row.invocation_id !== undefined ? { invocation_id: row.invocation_id } : {}),
    cause_class: row.cause_class,
    source: row.source,
    ...(row.evidence !== undefined ? { evidence: row.evidence } : {}),
  };
}

/** The `operator.intervention` ledger line for one intervention. */
export function interventionLedgerLine(row: OperatorInterventionRow): LedgerLine {
  return {
    run_id: `INTERVENTION-${Date.parse(row.at)}`,
    task_id: "INCIDENT",
    step: OPERATOR_INTERVENTION_STEP,
    ...interventionLedgerFields(row),
  };
}

/** Invocation identity separates recycles sharing an instant; the final timestamp also bounds routing memory. */
export function interventionKey(row: Pick<OperatorInterventionRow, "surface" | "action" | "target" | "at" | "invocation_id">): string {
  const invocation = row.invocation_id !== undefined ? `|${encodeURIComponent(row.invocation_id)}` : "";
  return `${row.surface}|${row.action}|${row.target}${invocation}|${row.at}`;
}

/**
 * W1-T17900: the fields an {@link interventionKey} carries, or undefined for a string that is not one. Every routed
 * `incident.event` names its key, rows written before this change included, so the published body needs no new row field.
 */
export function interventionFieldsOfKey(key: string): { surface: string; action: string; target: string; atMs: number } | undefined {
  const parts = key.split("|");
  const atMs = Date.parse(parts.at(-1) ?? "");
  return parts.length < 4 || !Number.isFinite(atMs) ? undefined : { surface: parts[0], action: parts[1], target: parts[2], atMs };
}

/** An `operator.intervention` ledger row read back as an {@link OperatorInterventionRow}; undefined if malformed. */
export function interventionFromLedgerRow(row: Record<string, unknown>): OperatorInterventionRow | undefined {
  if (row.step !== OPERATOR_INTERVENTION_STEP) return undefined;
  const { at, surface, action, target, intervention_actor: actor, cause_class: cause, source } = row;
  if (typeof at !== "string" || (surface !== "control" && surface !== "pr") || typeof action !== "string" ||
      typeof target !== "string" || typeof actor !== "string" || typeof cause !== "string" || typeof source !== "string") {
    return undefined;
  }
  if (row.invocation_id !== undefined && typeof row.invocation_id !== "string") return undefined;
  const evidence = readEvidence(row.evidence);
  return { at, surface, action, target, actor, cause_class: cause, source,
    ...(row.invocation_id !== undefined ? { invocation_id: row.invocation_id } : {}),
    ...(row.actor_evidence !== undefined ? { actor_evidence: row.actor_evidence } : {}),
    ...(evidence !== undefined ? { evidence } : {}) };
}

/**
 * True for a hand action that the fix-lane gardener charges to a cause: every pull-request one but a hand build. It writes
 * these rows itself, prices each cause, and files a remedy for the costliest open one. MEASURED 2026-12-28: the SRE lane had
 * also filed 242 intervention incidents since 18 December, nearly all for these rows, with the file withheld and the cause
 * cut to its family. Triage had settled 66 and made no task; 176 waited in one queue with real alarms.
 */
export function chargedByFixLane(row: { surface: string; action: string }): boolean {
  return row.surface === "pr" && row.action !== HAND_BUILD_ACTION;
}

/**
 * The routing identity of an intervention class: kind plus name, so one class is one incident however often it recurs.
 * W1-T12836: a PR-surface row that recorded its most-changed file keys on that file too — measured 2026-11-15, one
 * cause class held 64 pushes on unrelated files as a single incident. A row with no file keeps the class-only key.
 */
export function interventionFingerprint(causeClass: string, file?: string): string {
  const key = file === undefined ? `${INTERVENTION_INCIDENT_KIND}\u0000${causeClass}` : `${INTERVENTION_INCIDENT_KIND}\u0000${causeClass}\u0000${file}`;
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** The `incident.event` that carries an intervention to the SRE lane: kind `intervention`, name = cause class. */
export function interventionIncidentEvent(row: OperatorInterventionRow, nowMs: number): LedgerLine {
  const file = mostChangedFile(row);
  const message = `surface=${row.surface} action=${row.action} target=${row.target} actor=${row.actor} ` +
    `cause=${row.cause_class}${file === undefined ? "" : ` file=${file}`} — a hand action answered a fleet state no lane resolved`;
  return {
    run_id: `INTERVENTION-${nowMs}`,
    task_id: "INCIDENT",
    step: "incident.event",
    source: "sre-lane",
    kind: INTERVENTION_INCIDENT_KIND,
    // W1-T14647: the lane-owned intervention template (incident-templates.ts); the row keeps its own fingerprint.
    template_id: "sre-lane.intervention",
    name: row.cause_class,
    fingerprint: interventionFingerprint(row.cause_class, file),
    subject: file === undefined ? `cause=${row.cause_class}` : `cause=${row.cause_class} file=${file}`,
    message,
  };
}


export const INTERVENTION_SHARE_STEP = "intervention.share";
const SHARE_INPUTS = [OPERATOR_INTERVENTION_STEP, "pr.terminal", INTERVENTION_SHARE_STEP];
const SHARE_PATTERN = /"(?:operator\.intervention|pr\.terminal|intervention\.share)"|^[^{]|[^}]$/;
const SHARE_DAY_MS = 86_400_000;
type ShareRow = Record<string, unknown>;
export interface InterventionShare {
  count: number;
  surfaces: Record<InterventionSurface, number>;
  classes: Record<string, number>;
  merged: number;
  touched: number;
  share: number | null;
}

/** Actions in the window; the share joins all earlier hand actions to PRs merged in the window. */
export function measureInterventionShare(rows: readonly ShareRow[], start: number, end: number): InterventionShare {
  const actions = new Map<string, OperatorInterventionRow>();
  const merged = new Set<number>();
  for (const row of rows) {
    const action = interventionFromLedgerRow(row);
    if (action && Date.parse(action.at) < end) actions.set(interventionKey(action), action);
    const at = Date.parse(String(row.merged_at ?? row.ts));
    const pr = Number(row.pr_number ?? /\/pull\/(\d+)/.exec(String(row.pr_url))?.[1]);
    if (row.step === "pr.terminal" && row.state === "merged" && at >= start && at < end && pr > 0) merged.add(pr);
  }
  const surfaces = { control: 0, pr: 0 };
  const classes: Record<string, number> = Object.create(null);
  const touched = new Set<number>();
  for (const action of actions.values()) {
    const pr = action.surface === "pr" ? Number(/^pr#(\d+)(?:@|$)/.exec(action.target)?.[1]) : NaN;
    if (merged.has(pr)) touched.add(pr);
    if (Date.parse(action.at) < start) continue;
    surfaces[action.surface]++;
    classes[action.cause_class] = (classes[action.cause_class] ?? 0) + 1;
  }
  return { count: surfaces.control + surfaces.pr, surfaces, classes, merged: merged.size,
    touched: touched.size, share: merged.size ? touched.size / merged.size : null };
}

function shareRowsReadable(read: { ok: boolean; torn: number; rows: ShareRow[]; coldExcluded?: unknown }): boolean {
  return read.ok && read.coldExcluded === undefined && read.torn === 0 && !read.rows.some(row => row.step === OPERATOR_INTERVENTION_STEP &&
    (!interventionFromLedgerRow(row) || !Number.isFinite(Date.parse(String(row.at)))));
}

/** Strict union read: missing, torn or incomplete evidence cannot be reported as zero. */
export function readInterventionShareRows(stateDir: string): ShareRow[] | undefined {
  // `step` filters parsed records, not source lines. Reject unrelated telemetry before parsing,
  // but retain damaged framing so a torn ledger still reads unknown (as do unread archives).
  const read = readLedgerUnionRecordsSync(stateDir, { step: SHARE_INPUTS, pattern: SHARE_PATTERN, refuseIncomplete: true });
  return shareRowsReadable(read) ? read.rows : undefined;
}

function priorInterventionMedian(rows: readonly ShareRow[], before: number) {
  const days = Array.from({ length: 7 }, (_, i) => measureInterventionShare(rows,
    before - (i + 1) * SHARE_DAY_MS, before - i * SHARE_DAY_MS));
  const median = (values: number[]) => {
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return values.length ? (values[mid] + values[Math.ceil(values.length / 2) - 1]) / 2 : null;
  };
  return { count: median(days.map(day => day.count)), control: median(days.map(day => day.surfaces.control)),
    share: median(days.flatMap(day => day.share === null ? [] : [day.share])) };
}

export function interventionShareLine(rows: readonly ShareRow[] | undefined, nowMs: number): string {
  if (!rows) return "interventions : unknown (ledger unreadable)";
  const current = measureInterventionShare(rows, nowMs - SHARE_DAY_MS, nowMs);
  const today = Date.parse(fixedClock(nowMs).iso().slice(0, 10));
  const prior = priorInterventionMedian(rows, today);
  const percent = (n: number | null) => n === null ? "n/a" : `${(n * 100).toFixed(1)}%`;
  const leading = Object.entries(current.classes).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return `interventions : ${current.count} last 24 h; hand-touched ${current.touched}/${current.merged} (${percent(current.share)}); ` +
    `leading ${leading ? `${leading[0]} ${leading[1]}` : "none 0"}; control ${current.surfaces.control}; ` +
    `7-day median ${prior.count} actions, ${percent(prior.share)}`;
}

/** The share of the newest day published. */
export function latestInterventionShareRow(rows: readonly ShareRow[] | undefined): ShareRow | undefined {
  return rows?.filter(row => row.step === INTERVENTION_SHARE_STEP).sort((a, b) => String(a.day).localeCompare(String(b.day))).at(-1);
}

function createShareHistory() {
  const holder = "operator-interventions.share";
  let shareLoaded = new Map<string, string>();
  const shareUnion = createIncrementalLedgerUnion({ holder, reducerVersion: "1", rawPattern: SHARE_PATTERN,
    onForget: () => { shareLoaded.clear(); return 0; } });
  return async (stateDir: string) => {
    const entries = listedLedgerFiles(stateDir, realLedgerFs).rotations;
    const keys = new Map(entries.map(entry => [entry.path, rotationStatKey(realLedgerFs.statSync(entry.path))]));
    const fresh = entries.filter(entry => shareLoaded.get(entry.path) !== keys.get(entry.path));
    if (fresh.length) {
      const memo = createLedgerRotationMemo(rows => rows.filter(row => SHARE_INPUTS.includes(String(row.step))), {
        holder, pattern: SHARE_PATTERN, requireObjects: true,
        durableDigest: { reducerVersion: incrementalLedgerDigestVersion("1", SHARE_INPUTS, SHARE_PATTERN) },
      });
      await memo.load(fresh);
      for (const entry of fresh) {
        const key = keys.get(entry.path)!;
        const read = memo.kept(entry.path, key);
        if (!read) { memo.forget(); return undefined; }
        shareUnion.seed(entry.path, key, read);
      }
      memo.forget();
    }
    shareLoaded = keys;
    return shareUnion(stateDir, { step: SHARE_INPUTS, refuseIncomplete: true });
  };
}
const readInterventionShareHistory = createShareHistory();
/** Called by the SRE pass after intervention routing; completed-day identity survives ledger rotation and restart. */
export async function publishInterventionShare(stateDir: string, nowMs: number): Promise<void> {
  const read = await readInterventionShareHistory(stateDir);
  // A ledger that holds no action, merge or earlier share is no evidence of a day without interventions.
  if (!read || !shareRowsReadable(read) || read.rows.length === 0) return;
  const end = Date.parse(fixedClock(nowMs).iso().slice(0, 10));
  const start = end - SHARE_DAY_MS;
  const day = fixedClock(start).iso().slice(0, 10);
  if (read.rows.some(row => row.step === INTERVENTION_SHARE_STEP && row.day === day)) return;
  appendLedger(join(stateDir, LEDGER_FILENAME), { run_id: `INTERVENTION-SHARE-${day}`, task_id: "measurement-cadence",
    step: INTERVENTION_SHARE_STEP, day, ...measureInterventionShare(read.rows, start, end),
    median7d: priorInterventionMedian(read.rows, start) });
}
