import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import { filingDatesFromPlanHistory, openDependentFanout } from "./dispatch-value.js";
import type { Escalation } from "./escalate.js";
import { stagedTaskFiles, type TaskFileInput } from "./feedback-landing.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { writeAtomic } from "./fs-race-safe.js";
import {
  gardenEffectsPath, gardenStatePath, initialGardenState, readGardenEffects, readGardenState, writeGardenEffects,
  type GardenAction, type GardenCheckout, type GardenEffect, type GardenerDeps, type GardenSpec,
} from "./gardener.js";
import { gardenLedgerDigests, medianMs, type GardenLedgerReadStats } from "./gardener-runtime.js";
import { readMainHistory, type MainCommit } from "./main-history.js";
import { readIncidentLifecycleStore, type IncidentLifecycleRecord } from "./incident-lifecycle.js";
import type { CapabilityLadder, Mount } from "./mounts.js";
import { OPENWEIGHT_CONTEXT_WINDOWS, OPENWEIGHT_MAX_COMPLETION_TOKENS, openWeightEffectiveWindow, selectOpenWeightModel } from "./worker-provider.js";
import { readLedgerUnionRecordsSync } from "./ledger-union.js";
import { reparkStaleRuling } from "./machine-filing.js";
import { BACKLOG_OPS_REPO, backlogCitedSteps, backlogLandingGuard } from "./backlog-gardener.js";
import { streakRefusal } from "./non-worker-verdict.js";
import { planDestinationRepository } from "./plan-destination.js";
import {
  planInventory, planShards, productionPlanGardenOps,
  type PlanGardenOps, type PlanInventory, type PlanOpsCatalog, type PlanOpsRead, type ProductionPlanGardenOpsOptions,
} from "./plan-gardener.js";
import { escapeGrepLiteral } from "./plan-pr-emitter.js";
import { loadCreditStore } from "./status.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import type { Task } from "./plan.js";

/**
 * W1-T9925: an LLM judge re-ranks the queue by measured cost of delay, and is judged on its own predictions.
 *
 * Dispatch (dispatch-value.ts) already turns `priority` into urgency; this gardener makes the number mean something
 * again by rewriting a queued task's `priority:` through its own reviewed plan PR, with a one-line reason on the
 * priority line (the repo's existing reason field) and a marker beneath `status: queued`. Nothing here is a fixed
 * cap: the cadence, the size of a pass and the judge's authority are each read from a measurement (its own review
 * cost, the fleet's starts per hour, its scored predictions) and reported with their inputs.
 */

export type QueueJudgeClass = "raise" | "lower";
export const QUEUE_JUDGE_CLASSES: readonly QueueJudgeClass[] = ["raise", "lower"];
export const QUEUE_JUDGE_NAME = "queue-judge";

type Row = Record<string, unknown>;

/** The operator's rule for what a priority measures, carried verbatim into the judge's prompt. */
export const COST_OF_DELAY_RULE =
  "cost of delay = what waiting costs (dependents and capacity unblocked, incidents and red PRs it ends, protective intent), never the task's age alone";

export const QUEUE_JUDGE_PREDICTION_STEP = "queue_judge.prediction";
export const QUEUE_JUDGE_OUTCOME_STEP = "queue_judge.outcome";
const ESCALATED_STEP = "queue_judge.escalated";
const ESCALATION_CLOSED_STEP = "queue_judge.escalation_closed";
const ESCALATION_CLOSE_FAILED_STEP = "queue_judge.escalation_close_failed";
const UNAVAILABLE_STEP = "queue_judge.unavailable";
/** Written only when the judge answered: a pass that ended in {@link UNAVAILABLE_STEP} throws before it. */
export const QUEUE_JUDGE_SCORECARD_STEP = "queue_judge.scorecard";
/** W1-T13987: an action dropped because origin/main's shard already carries its priority and exact marker. */
export const QUEUE_JUDGE_NOOP_STEP = "queue_judge.noop_skipped";

export interface QueueJudgeAvailability { lastCompletedAt: string | undefined; staleMs: number | undefined }

/** W1-T12551: the time since the queue judge last completed a pass. An unavailable row is never a completed pass.
 *  With no completed pass in the rows, the time since its first unavailable row; with no rows, undefined. */
export function queueJudgeAvailability(records: readonly Row[], nowMs: number): QueueJudgeAvailability {
  let completed: number | undefined, firstUnavailable: number | undefined;
  let lastCompletedAt: string | undefined;
  for (const r of records) {
    const at = typeof r.ts === "string" ? Date.parse(r.ts) : Number.NaN;
    if (!Number.isFinite(at) || at > nowMs) continue;
    if (r.step === QUEUE_JUDGE_SCORECARD_STEP && (completed === undefined || at > completed)) { completed = at; lastCompletedAt = r.ts as string; }
    if (r.step === UNAVAILABLE_STEP && (firstUnavailable === undefined || at < firstUnavailable)) firstUnavailable = at;
  }
  const since = completed ?? firstUnavailable;
  return { lastCompletedAt, staleMs: since === undefined ? undefined : nowMs - since };
}

const PACKS_LEFT_OUT_STEP = "queue_judge.packs_left_out";
const PROMPT_BOUND_STEP = "queue_judge.prompt_bound";

/**
 * W1-T12549: characters per token in the judge prompt, a low estimate. From 2026-11-12T12:06Z the fit gate
 * (4 bytes a token) admitted prompts of about 147,000 real tokens to a 131,072-token window, so this
 * JSON-dense prompt holds nearer 3.3 characters a token.
 */
const QUEUE_JUDGE_CHARS_PER_TOKEN = 3;

/** The window of the model the route picks for the judge's mount, or why it is unknown. */
export type QueueJudgeRouteWindow = { tokens: number; model: string } | { tokens: undefined; reason: string };

/** The route's first choice for a cash mount: the first ready deployment of its capability row. */
export function queueJudgeRouteWindow(mount: Pick<Mount, "model" | "effort" | "provider">, capabilities: CapabilityLadder | undefined): QueueJudgeRouteWindow {
  if (mount.provider !== "cash") return { tokens: undefined, reason: `the judge mount's provider is ${mount.provider ?? "unset"}, not cash` };
  try {
    const { model } = selectOpenWeightModel(capabilities, mount.model, mount.effort);
    const tokens = openWeightEffectiveWindow(model);
    return tokens === undefined ? { tokens: undefined, reason: "the routed deployment declares no context window" } : { tokens, model };
  } catch (e) {
    return { tokens: undefined, reason: `the route could not be read (${String((e as Error)?.message ?? e).slice(0, 120)})` };
  }
}

/**
 * W1-T12549, PRIMARY CONTROL: the prompt bound follows the routed model's window, less the reply reserve,
 * times {@link QUEUE_JUDGE_CHARS_PER_TOKEN}. An unknown window falls back to the smallest declared one.
 */
export function queueJudgePromptBound(window: QueueJudgeRouteWindow): { maxChars: number; windowTokens: number; source: "route-window" | "unknown-window-default"; model?: string; reason?: string } {
  const smallest = Math.min(...Object.values(OPENWEIGHT_CONTEXT_WINDOWS).map((w) => w.totalTokens));
  const windowTokens = window.tokens ?? smallest;
  const maxChars = Math.max(0, windowTokens - OPENWEIGHT_MAX_COMPLETION_TOKENS) * QUEUE_JUDGE_CHARS_PER_TOKEN;
  return window.tokens !== undefined
    ? { maxChars, windowTokens, source: "route-window", model: window.model }
    : { maxChars, windowTokens, source: "unknown-window-default", reason: window.reason };
}

/** The queue judge's own rows are read without a window: a prediction is scored whenever its task resolves. */
const OWN_STEPS = [QUEUE_JUDGE_PREDICTION_STEP, QUEUE_JUDGE_OUTCOME_STEP, ESCALATED_STEP, ESCALATION_CLOSED_STEP] as const;
/** The rest of the evidence, each step named: the read is never an unfiltered union (W1-T5363). */
const EVIDENCE_STEPS = [
  "run.start", "verdict", "verdict.merged", "review.posted", "backlog.scorecard", "sweep.disposed",
  "escalation.issue_opened", "escalation.auto_resolved", "escalation.superseded", "dispatch.cost_of_delay.ready",
] as const;
const QUEUE_JUDGE_LEDGER_STEPS: readonly string[] = [...OWN_STEPS, ...EVIDENCE_STEPS, PACKS_LEFT_OUT_STEP];
/** A read window, not a policy bound: how far back evidence rows are read. */
const EVIDENCE_WINDOW_MS = 30 * 24 * 3_600_000;
const HOUR_MS = 3_600_000;
const PLAN_TASK_ID = /^[A-Z][A-Z0-9]*-T\d+$/;
const STUCK_DISPOSITION = /^(?:blocked|refused|conflicted|held|escalat)/;

// ── shard text ───────────────────────────────────────────────────────────────────────────────────────────────────

const PRIORITY_LINE = /^ {2}priority:[ \t]*(-?\d+(?:\.\d+)?)[ \t]*(?:#[ \t]*(.*?))?[ \t]*$/m;
const ANY_PRIORITY_KEY = /^ {2}(?:priority|["']priority["'])[ \t]*:/gm;
const QUEUE_MARKER = /^ {2}# queue judge: priority=(-?\d+(?:\.\d+)?) evidence=([a-f0-9]{16})[ \t]*$/m;
const OPERATOR_PIN = /^operator[- ]\d{4}-\d{2}-\d{2}/;
const evidenceHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

export interface ShardPriority {
  /** The declared value, or undefined when the shard declares none. */
  value: number | undefined;
  comment: string | undefined;
  /** An operator pinned this line (`# operator-YYYY-MM-DD` or `# operator YYYY-MM-DD`). */
  operatorPin: boolean;
  /** The judge's own marker value, when the shard carries one. */
  marker: number | undefined;
  /** W1-T13987: the evidence signature the judge's marker names, when the shard carries one. */
  markerEvidence?: string;
  /** The marker names a value the priority no longer holds: someone else edited it after the judge. */
  editedSinceMarker: boolean;
  /** More than one priority key, or one the line rule cannot read: the shard cannot be edited safely. */
  unreadable: boolean;
}

export function readShardPriority(text: string): ShardPriority {
  const keys = text.match(ANY_PRIORITY_KEY) ?? [];
  const line = PRIORITY_LINE.exec(text);
  const marker = QUEUE_MARKER.exec(text);
  const value = line ? Number(line[1]) : undefined;
  const markerValue = marker ? Number(marker[1]) : undefined;
  return {
    value, comment: line?.[2], operatorPin: line?.[2] !== undefined && OPERATOR_PIN.test(line[2]),
    marker: markerValue, ...(marker ? { markerEvidence: marker[2] } : {}), editedSinceMarker: markerValue !== undefined && value !== markerValue,
    unreadable: keys.length > 1 || (keys.length === 1 && line === null),
  };
}

// ── evidence ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface EvidenceFact { ref: string; text: string; source: string }

export interface EvidencePack {
  id: string;
  title: string;
  priority: number | null;
  /** The priority is not the judge's to raise in number: an operator pin, or an edit made after the judge's marker. */
  pinned: boolean;
  facts: EvidenceFact[];
  /** Every dependent the judge may name as unblocked (transitive), every incident and PR it may name as ended. */
  dependents: string[];
  incidents: string[];
  prs: number[];
  heldBy: string | undefined;
  signature: string;
}

export interface QueueJudgeSources {
  /** W1-T12549: the context window of the model the route picks for the judge, which sizes the prompt. */
  promptWindow: () => QueueJudgeRouteWindow;
  repoRoot: string;
  stateDir: string;
  clock: Clock;
  plan: () => PlanInventory;
  readShard: (rel: string) => string;
  /** Rows of exactly the named steps; `sinceIso` bounds the read, absent reads each step whole. */
  ledger: (steps: readonly string[], sinceIso?: string) => readonly Row[];
  incidents: () => readonly IncidentLifecycleRecord[];
  openPrNumbers: () => ReadonlySet<number>;
  /** Task id → filing time (ms), from first-parent plan history. */
  filingDates: () => ReadonlyMap<string, number> | Promise<ReadonlyMap<string, number>>;
  history: (sinceIso: string) => readonly MainCommit[];
  /** W1-T17743: the ops repository's own merges, which an ops landing's PR number is looked up in; undefined with none read. */
  opsHistory?: (sinceIso: string) => Promise<OpsMergeHistory | undefined>;
  /** W1-T17743: record paths whose edit already waits for a landing or rides an open one: not ranked again until it settles. */
  opsStaged?: () => ReadonlySet<string>;
  /** Distinct tasks filed, merged, retired or re-prioritized since a ranking: a read of the checkout's files, never a spawn. */
  churn: (since: ChurnSince | undefined) => number;
  /** How many tasks the merge-credit store holds, the merged half of the churn count. */
  credited: () => number;
  /** One tool-less judge spawn. */
  judgeText: (prompt: string) => Promise<string>;
  /** Tasks with a run in flight and the files they declare, for the file-overlap holder. */
  inFlight?: (rows: readonly Row[]) => ReadonlyMap<string, readonly string[]>;
  /** Closes an escalation issue the judge opened and its corrected rule no longer holds; absent, the issue stays open. */
  closeIssue?: (url: string, comment: string) => void | Promise<void>;
}

const newestFirst = (rows: readonly Row[]): Row[] => [...rows].sort((a, b) => Date.parse(String(b.ts)) - Date.parse(String(a.ts)));
const tsMs = (row: Row): number => Date.parse(String(row.ts));
const physicalFiles = (task: Task): string[] => (task.files ?? []).filter((p) => !/[?*\[\]{}]/.test(p));

/** Runs with a `run.start` and no closing row in the evidence window, newest start per task. */
export function inFlightTasks(rows: readonly Row[], tasks: readonly Task[]): Map<string, readonly string[]> {
  const closed = new Set(rows.filter((r) => (r.step === "verdict" || r.step === "verdict.merged") && typeof r.run_id === "string").map((r) => r.run_id as string));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out = new Map<string, readonly string[]>();
  for (const r of rows) {
    if (r.step !== "run.start" || typeof r.run_id !== "string" || typeof r.task_id !== "string" || closed.has(r.run_id)) continue;
    const task = byId.get(r.task_id);
    if (task) out.set(task.id, physicalFiles(task));
  }
  return out;
}

/** An escalation is open until a later row settles its issue. */
export function openEscalations(rows: readonly Row[]): Row[] {
  const settled = new Set(rows.flatMap((r) => (r.step === "escalation.auto_resolved" && typeof r.issue_url === "string" ? [r.issue_url]
    : r.step === "escalation.superseded" && typeof r.superseded_issue_url === "string" ? [r.superseded_issue_url] : [])));
  return rows.filter((r) => r.step === "escalation.issue_opened" && typeof r.issue_url === "string" && !settled.has(r.issue_url));
}

/** W1-T18775: one pass's evidence rows, looked up by task or pull request. The catalog holds over a thousand queued tasks, and
 *  a pack that scans every row for itself made a pass take 49 minutes on 2026-12-24. */
export interface EvidenceIndex {
  /** The newest `sweep.disposed` row of each open pull request, newest first. */
  openPrRows: ReadonlyMap<number, Row>;
  /** `run.start` rows by task, in row order. */
  starts: ReadonlyMap<string, readonly Row[]>;
  /** `verdict` and `verdict.merged` rows by task, newest first. */
  verdicts: ReadonlyMap<string, readonly Row[]>;
  /** `escalation.issue_opened` rows by task, in row order. */
  escalations: ReadonlyMap<string, readonly Row[]>;
  /** `sweep.disposed` rows with a stuck disposition by task, in row order. */
  stuck: ReadonlyMap<string, readonly Row[]>;
  /** The newest `dispatch.cost_of_delay.ready` row. */
  costOfDelay: Row | undefined;
}

export function evidenceIndex(rows: readonly Row[], openPrs: ReadonlySet<number>): EvidenceIndex {
  const starts = new Map<string, Row[]>(), verdicts = new Map<string, Row[]>(), escalations = new Map<string, Row[]>(), stuck = new Map<string, Row[]>();
  const newestByPr = new Map<number, Row>();
  let costOfDelay: Row | undefined;
  const newer = (r: Row, than: Row | undefined): boolean => than === undefined || tsMs(r) > tsMs(than);
  const file = (into: Map<string, Row[]>, r: Row): void => {
    if (typeof r.task_id !== "string") return;
    const held = into.get(r.task_id);
    if (held === undefined) into.set(r.task_id, [r]);
    else held.push(r);
  };
  for (const r of rows) {
    if (r.step === "run.start") file(starts, r);
    else if (r.step === "verdict" || r.step === "verdict.merged") file(verdicts, r);
    else if (r.step === "escalation.issue_opened") file(escalations, r);
    else if (r.step === "dispatch.cost_of_delay.ready") { if (newer(r, costOfDelay)) costOfDelay = r; }
    else if (r.step === "sweep.disposed") {
      if (STUCK_DISPOSITION.test(String(r.disposition))) file(stuck, r);
      const pr = r.pr_number;
      if (typeof pr === "number" && openPrs.has(pr) && newer(r, newestByPr.get(pr))) newestByPr.set(pr, r);
    }
  }
  for (const [id, of] of verdicts) verdicts.set(id, newestFirst(of));
  return { openPrRows: new Map(newestFirst([...newestByPr.values()]).map((r) => [r.pr_number as number, r])), starts, verdicts, escalations, stuck, costOfDelay };
}

/** The open tasks that wait on each task, in plan order. */
export function openDependents(all: readonly Task[], openIds: ReadonlySet<string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const t of all) {
    if (!openIds.has(t.id)) continue;
    for (const d of new Set(t.depends_on)) {
      const held = out.get(d);
      if (held === undefined) out.set(d, [t.id]);
      else held.push(t.id);
    }
  }
  return out;
}

export interface EvidenceContext {
  evidence: EvidenceIndex;
  now: Date;
  /** Median open-to-first-start wait in ms, when at least one filed task has started. */
  medianWaitMs: number | undefined;
}

/** The median wait the way a started task's wait reads: from filing to its first `run.start`. */
export function measuredMedianWaitMs(rows: readonly Row[], filed: ReadonlyMap<string, number>): number | undefined {
  const firstStart = new Map<string, number>();
  for (const r of rows) {
    if (r.step !== "run.start" || typeof r.task_id !== "string" || !PLAN_TASK_ID.test(r.task_id) || !Number.isFinite(tsMs(r))) continue;
    firstStart.set(r.task_id, Math.min(firstStart.get(r.task_id) ?? Infinity, tsMs(r)));
  }
  const waits = [...firstStart].flatMap(([id, at]) => (filed.has(id) && at >= filed.get(id)! ? [at - filed.get(id)!] : []));
  return medianMs(waits);
}

/** Why a queued task is not dispatching when that is not its rank. */
export function heldBy(task: Task, openIds: ReadonlySet<string>, now: Date, inFlight: ReadonlyMap<string, readonly string[]>): string | undefined {
  if (task.verify === "human") return "verify-human";
  if (task.dispatch_hold === true) return "dispatch-hold";
  if (task.not_before !== undefined && now.getTime() < Date.parse(task.not_before)) return `not-before:${task.not_before}`;
  const dependency = task.depends_on.find((d) => openIds.has(d));
  if (dependency !== undefined) return `unmerged-dependency:${dependency}`;
  const mine = new Set(physicalFiles(task));
  for (const [other, files] of inFlight) if (other !== task.id && files.some((f) => mine.has(f))) return `file-overlap:${other}`;
  return undefined;
}

export function buildEvidencePack(
  task: Task, shardText: string, waitingOn: ReadonlyMap<string, readonly string[]>, openIds: ReadonlySet<string>, fanout: ReadonlyMap<string, number>,
  ctx: EvidenceContext & { filed: ReadonlyMap<string, number>; incidents: readonly IncidentLifecycleRecord[]; escalations: readonly Row[]; inFlight: ReadonlyMap<string, readonly string[]> },
): EvidencePack {
  const facts: EvidenceFact[] = [];
  const add = (ref: string, text: string, source: string): void => void facts.push({ ref, text, source });
  const shard = readShardPriority(shardText);
  const cited = backlogCitedSteps(task);
  const text = `${task.title}\n${task.rationale ?? ""}\n${shardText}`;

  // Dependents: the open tasks that wait on this one, with the count the dispatch score reads.
  const direct = waitingOn.get(task.id) ?? [];
  const transitive = new Set<string>();
  for (const stack = [...direct]; stack.length > 0;) {
    const id = stack.pop()!;
    if (transitive.has(id)) continue;
    transitive.add(id);
    stack.push(...(waitingOn.get(id) ?? []));
  }
  const dependents = [...transitive].sort();
  if (dependents.length > 0) add("dependents", `${fanout.get(task.id) ?? dependents.length} open dependent(s): ${dependents.join(", ")} (direct: ${direct.join(", ") || "none"})`, `plan depends_on (${task.id})`);

  // Incidents: open records whose fingerprint or title the shard cites, or whose title names the task.
  const incidents = ctx.incidents.filter((i) => i.status !== "verified" && (text.includes(i.fingerprint) || i.title.includes(task.id)));
  for (const i of incidents) add(`incident:${i.fingerprint}`, `open incident (${i.status}, ${i.count24h} in 24h): ${i.title}`, `incident store ${i.fingerprint}`);

  // Escalations: open ones whose row names the task or a fingerprint the shard cites.
  for (const e of ctx.escalations) {
    const named = e.task_id === task.id || (typeof e.summary === "string" && e.summary.includes(task.id)) || incidents.some((i) => JSON.stringify(e).includes(i.fingerprint));
    if (named) add(`escalation:${String(e.issue_url)}`, `open escalation ${String(e.issue_url)}`, `ledger escalation.issue_opened ${String(e.ts)}`);
  }

  // Red PRs it would fix: the newest disposition of each open PR, naming the task or a ledger step the shard cites.
  const prs: number[] = [];
  const stuck: number[] = [];
  for (const [n, r] of ctx.evidence.openPrRows) {
    const reason = typeof r.reason === "string" ? r.reason : "";
    if (r.task_id !== task.id && !reason.includes(task.id) && !cited.some((s) => reason.includes(s))) continue;
    prs.push(n);
    if (STUCK_DISPOSITION.test(String(r.disposition))) stuck.push(n);
  }
  prs.sort((a, b) => a - b);
  if (prs.length > 0) add("prs", `${prs.length} open PR(s) cite it: ${prs.map((n) => `#${n}`).join(", ")}; stuck disposition cites it: ${stuck.length > 0 ? stuck.map((n) => `#${n}`).join(", ") : "none"}`, "ledger sweep.disposed (newest per PR)");

  // Age, in measured median waits.
  const filedAt = ctx.filed.get(task.id);
  if (filedAt !== undefined) {
    const ageMs = Math.max(0, ctx.now.getTime() - filedAt);
    add("age", ctx.medianWaitMs ? `${(ageMs / ctx.medianWaitMs).toFixed(1)} median waits (${(ageMs / HOUR_MS).toFixed(1)} h; median wait ${(ctx.medianWaitMs / HOUR_MS).toFixed(1)} h)` : `${(ageMs / HOUR_MS).toFixed(1)} h; no started task yet measures a median wait`, "first-parent plan history");
  }

  // Attempts and failures.
  const runs = ctx.evidence.starts.get(task.id) ?? [];
  const verdicts = ctx.evidence.verdicts.get(task.id) ?? [];
  const refusals = verdicts.filter((r) => streakRefusal(r) !== undefined).length;
  if (runs.length > 0 || task.attempts > 0 || verdicts.length > 0) {
    add("attempts", `${runs.length} run.start row(s), ${refusals} non-worker refusal(s), shard attempts=${task.attempts}, last verdict=${String(verdicts[0]?.verdict ?? "none")}`, "ledger run.start/verdict");
  }

  // Operator origin.
  const origin = shard.operatorPin ? `operator pin on the priority line (${shard.comment})` : /operator/i.test(task.origin ?? "") ? `origin names an operator session: ${task.origin}` : undefined;
  if (origin !== undefined) add("origin", origin, `shard ${task.id}`);
  if (shard.editedSinceMarker) add("edited", `priority ${String(shard.value)} was edited after the judge's marker (priority=${String(shard.marker)}); the current value is authoritative`, `shard ${task.id}`);

  // Why it is not dispatching, when that is not its rank.
  const held = heldBy(task, openIds, ctx.now, ctx.inFlight);
  if (held !== undefined) add(`held:${held}`, `not dispatching because of ${held}, not its rank`, `shard ${task.id}`);

  const unscored = ctx.evidence.costOfDelay;
  if (unscored && Array.isArray(unscored.unscored) && unscored.unscored.includes(task.id)) add("score", "unscored by the dispatch cost-of-delay context", `ledger dispatch.cost_of_delay.ready ${String(unscored.ts)}`);

  const pinned = shard.operatorPin || shard.editedSinceMarker;
  const body = { id: task.id, priority: shard.value ?? null, facts: facts.map((f) => [f.ref, f.text]) };
  return { id: task.id, title: task.title, priority: shard.value ?? null, pinned, facts, dependents, incidents: incidents.map((i) => i.fingerprint), prs, heldBy: held, signature: evidenceHash(body) };
}

// ── the judge's answer ───────────────────────────────────────────────────────────────────────────────────────────

export interface ExpectedOutcome { unblocks_tasks: string[]; ends_incidents: string[]; unsticks_prs: number[]; starts_within: number }

export interface JudgeMove {
  id: string;
  priority: number;
  reason: string;
  evidence: string[];
  expected_cost_of_delay: number;
  expected_outcome: ExpectedOutcome;
}

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Strict parse, as `parseFixProgressVerdict` reads its answer: anything malformed is undefined, never guessed. */
/** Why an answer could not be read at all. The ledger carries this and the answer's length, never its text. */
export type QueueJudgeAnswerShape = "not-json" | "no-moves-list";
export interface QueueJudgeAnswerReading {
  moves: JudgeMove[];
  /** Rows the judge wrote that are not a move: refused one by one, the rest of the answer still stands (W1-T12028). */
  malformedRows: Array<{ index: number; id: string | undefined; field: string }>;
  /** What each malformed row held at its field, in the same order: a kind such as "missing" or "string", never its text. */
  malformedKinds: string[];
  shape?: QueueJudgeAnswerShape;
}

/** The JSON value in a judge's answer: the whole text, else a fenced block, else the outermost object or array span. */
function judgeAnswerJson(text: string): { value: unknown } | undefined {
  const trimmed = text.trim();
  const candidates = [trimmed.replace(/^```(?:json)?\s*|\s*```$/g, "")];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/.exec(trimmed);
  if (fenced) candidates.push(fenced[1]!);
  const spans = ([["{", "}"], ["[", "]"]] as const)
    .map(([open, close]) => ({ from: trimmed.indexOf(open), to: trimmed.lastIndexOf(close) }))
    .filter((x) => x.from >= 0 && x.to > x.from)
    .sort((x, y) => x.from - y.from);
  for (const x of spans) candidates.push(trimmed.slice(x.from, x.to + 1));
  for (const candidate of candidates) {
    try { return { value: JSON.parse(candidate) }; }
    catch { /* the next candidate */ }
  }
  return undefined;
}

/** The first field of a judged row that is not the shape the prompt asks for, or undefined when the row is a move. */
function malformedMoveField(v: Record<string, unknown>): string | undefined {
  const o = v.expected_outcome as Record<string, unknown> | undefined;
  if (typeof v.id !== "string") return "id";
  if (typeof v.priority !== "number" || !Number.isFinite(v.priority)) return "priority";
  if (typeof v.reason !== "string" || !v.reason.trim()) return "reason";
  if (!isStringList(v.evidence)) return "evidence";
  if (typeof v.expected_cost_of_delay !== "number" || !Number.isFinite(v.expected_cost_of_delay) || v.expected_cost_of_delay < 0) return "expected_cost_of_delay";
  if (!o || typeof o !== "object") return "expected_outcome";
  if (!isStringList(o.unblocks_tasks)) return "expected_outcome.unblocks_tasks";
  if (!isStringList(o.ends_incidents)) return "expected_outcome.ends_incidents";
  if (!Array.isArray(o.unsticks_prs) || !o.unsticks_prs.every((n) => Number.isSafeInteger(n))) return "expected_outcome.unsticks_prs";
  if (typeof o.starts_within !== "number" || !Number.isFinite(o.starts_within) || o.starts_within <= 0) return "expected_outcome.starts_within";
  return undefined;
}

/** What a malformed row holds at `field`: its kind, never its text. */
function malformedValueKind(row: unknown, field: string): string {
  const value = field === "row" ? row : field.split(".").reduce<unknown>((v, key) => (v as Record<string, unknown>)[key], row);
  return value === undefined ? "missing" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

/**
 * Reads a judge's answer (W1-T12028). OBSERVED 2026-11-06 to 11-10: 12 queue-judge passes failed on "malformed judge
 * answer" beside 14 predictions, and the ledger held nothing about why. An answer with prose around its JSON is read,
 * a row that is not a move is refused alone, and only an answer with no JSON or no moves list is unreadable.
 */
export function readQueueJudgeAnswer(text: string): QueueJudgeAnswerReading {
  const parsed = judgeAnswerJson(text);
  if (parsed === undefined) return { moves: [], malformedRows: [], malformedKinds: [], shape: "not-json" };
  const value = parsed.value;
  const list = Array.isArray(value) ? value : value && typeof value === "object" ? (value as Record<string, unknown>).moves : undefined;
  if (!Array.isArray(list)) return { moves: [], malformedRows: [], malformedKinds: [], shape: "no-moves-list" };
  const moves: JudgeMove[] = [];
  const malformedRows: QueueJudgeAnswerReading["malformedRows"] = [];
  const malformedKinds: string[] = [];
  list.forEach((m, index) => {
    if (!m || typeof m !== "object" || Array.isArray(m)) { malformedRows.push({ index, id: undefined, field: "row" }); malformedKinds.push(malformedValueKind(m, "row")); return; }
    const v = m as Record<string, unknown>;
    const field = malformedMoveField(v);
    if (field !== undefined) { malformedRows.push({ index, id: typeof v.id === "string" ? v.id : undefined, field }); malformedKinds.push(malformedValueKind(v, field)); return; }
    const o = v.expected_outcome as Record<string, unknown>;
    moves.push({ id: v.id as string, priority: v.priority as number, reason: (v.reason as string).replace(/\s+/g, " ").trim(), evidence: v.evidence as string[],
      expected_cost_of_delay: v.expected_cost_of_delay as number,
      expected_outcome: { unblocks_tasks: o.unblocks_tasks as string[], ends_incidents: o.ends_incidents as string[], unsticks_prs: o.unsticks_prs as number[], starts_within: o.starts_within as number } });
  });
  return { moves, malformedRows, malformedKinds };
}

/**
 * The judge's own open floor escalations that the corrected rule admits: a recorded proposal that LOWERED a queued task's
 * urgency (`to` larger than `from`), whose task is not an operator pin the proposal would move to a larger number.
 * Those were escalated under the smallest-pin floor only because the rule ignored the task's current priority.
 * One row per issue; an issue already closed or without a url is never returned.
 */
export function admittedFloorEscalations(own: readonly Row[], packs: ReadonlyMap<string, EvidencePack>): Row[] {
  const closed = new Set(own.filter((r) => r.step === ESCALATION_CLOSED_STEP && typeof r.issue_url === "string").map((r) => String(r.issue_url)));
  const out = new Map<string, Row>();
  for (const r of own) {
    if (r.step !== ESCALATED_STEP || typeof r.issue_url !== "string" || closed.has(r.issue_url) || out.has(r.issue_url)) continue;
    if (typeof r.task_id !== "string" || typeof r.from !== "number" || typeof r.to !== "number" || r.to <= r.from) continue;
    const pack = packs.get(r.task_id);
    if (!pack || pack.priority === null) continue;
    if (pack.pinned && r.to > pack.priority) continue;
    out.set(r.issue_url, r);
  }
  return [...out.values()];
}

export interface QueueJudgeAction extends GardenAction<QueueJudgeClass> {
  from: number | null;
  to: number;
  evidence: string[];
  signature: string;
  expectedCostOfDelay: number;
  expectedOutcome: ExpectedOutcome;
  pinned: boolean;
  heldBy: string | undefined;
}

export interface MoveRefusal { id: string; reason: string }

/**
 * The deterministic checks after the judge, row by row. An unknown id, a task that is not queued, a value outside
 * lint's [0, 99], a cited evidence ref (or claimed dependent, incident, PR) that is not in the pack: each refuses its
 * own row. A pinned priority is never moved to a larger number and nothing may be RAISED above the smallest operator
 * pin: those proposals become escalations, never writes. A proposal that lowers a task's urgency never makes it more
 * urgent than it is, so the smallest-pin floor does not hold it: it is judged as a lower.
 */
export function checkMoves(moves: readonly JudgeMove[], packs: ReadonlyMap<string, EvidencePack>, judged: ReadonlyMap<string, EvidencePack> = packs): { accepted: QueueJudgeAction[]; refused: MoveRefusal[]; escalate: QueueJudgeAction[] } {
  const accepted: QueueJudgeAction[] = [], escalate: QueueJudgeAction[] = [], refused: MoveRefusal[] = [];
  const pins = [...packs.values()].filter((p) => p.pinned && p.priority !== null).map((p) => p.priority!);
  const floor = pins.length > 0 ? Math.min(...pins) : undefined;
  const seen = new Set<string>();
  for (const m of moves) {
    const refuse = (reason: string): void => void refused.push({ id: m.id, reason });
    const pack = judged.get(m.id);
    if (!pack) { refuse("unknown id: not a queued task in this pass"); continue; }
    if (seen.has(m.id)) { refuse("proposed twice"); continue; }
    if (m.priority < 0 || m.priority > 99 || !/^\d+(?:\.\d{1,2})?$/.test(String(m.priority))) { refuse(`priority ${m.priority} is outside [0, 99] or not a plain decimal`); continue; }
    if (m.evidence.length === 0) { refuse("cites no evidence"); continue; }
    const refs = new Set(pack.facts.map((f) => f.ref));
    const missing = m.evidence.filter((r) => !refs.has(r));
    if (missing.length > 0) { refuse(`cites evidence missing from the pack: ${missing.join(", ")}`); continue; }
    const o = m.expected_outcome;
    const ungrounded = [...o.unblocks_tasks.filter((d) => !pack.dependents.includes(d)), ...o.ends_incidents.filter((i) => !pack.incidents.includes(i)), ...o.unsticks_prs.filter((n) => !pack.prs.includes(n)).map(String)];
    if (ungrounded.length > 0) { refuse(`claims an outcome the pack does not support: ${ungrounded.join(", ")}`); continue; }
    // A refused row must not reserve the task and poison a later valid proposal in this answer.
    seen.add(m.id);
    if (pack.priority === m.priority) continue;
    const action: QueueJudgeAction = {
      class: pack.priority === null || m.priority < pack.priority ? "raise" : "lower", target: m.id, reason: m.reason, from: pack.priority, to: m.priority,
      evidence: m.evidence, signature: pack.signature, expectedCostOfDelay: m.expected_cost_of_delay, expectedOutcome: o, pinned: pack.pinned, heldBy: pack.heldBy,
    };
    // An operator's frame: a pin never moves to a larger number, and nothing is raised above the smallest pin.
    if ((pack.pinned && pack.priority !== null && m.priority > pack.priority) || (floor !== undefined && m.priority < floor && action.class === "raise")) escalate.push(action);
    else accepted.push(action);
  }
  return { accepted, refused, escalate };
}

// ── measurement: cadence, review cost, record ────────────────────────────────────────────────────────────────────

interface PrSample { url: string; openMs: number; shards: number }
const prNumber = (url: string): number | undefined => { const n = /\/pull\/(\d+)/.exec(url)?.[1]; return n === undefined ? undefined : Number(n); };

/** The merges of one repository beside the public one, by its `<owner>/<name>`. */
export interface OpsMergeHistory { repository: string; commits: ReadonlyArray<Pick<MainCommit, "at" | "subject">> }

export interface PrMeasure { prs: number; openToMergeMs: number | undefined; minutesPerShard: number | undefined }

/** Open-to-merge and review cost per shard for merged PRs: the minutes from open to the first PASS `review.posted`, per shard. */
export function measurePrs(samples: readonly PrSample[], rows: readonly Row[], history: readonly MainCommit[], ops?: OpsMergeHistory): PrMeasure {
  const mergesOf = (commits: OpsMergeHistory["commits"]): Map<number, number> =>
    new Map(commits.flatMap((c) => { const n = /\(#(\d+)\)$/.exec(c.subject)?.[1]; return n ? [[Number(n), Date.parse(c.at)] as const] : []; }));
  const merge = mergesOf(history), opsMerge = mergesOf(ops?.commits ?? []);
  const passes = rows.filter((r) => r.step === "review.posted" && r.state === "success" && typeof r.pr_url === "string" && Number.isFinite(tsMs(r)));
  const toMerge: number[] = [], perShard: number[] = [];
  let prs = 0;
  for (const s of samples) {
    const n = prNumber(s.url);
    const mergedAt = n === undefined ? undefined
      // A PR number names a merge only in its own repository.
      : ops !== undefined && s.url.includes(`/${ops.repository}/pull/`) ? opsMerge.get(n) : merge.get(n);
    if (mergedAt === undefined || s.shards < 1) continue;
    prs++;
    toMerge.push(Math.max(0, mergedAt - s.openMs));
    const first = passes.filter((r) => r.pr_url === s.url && tsMs(r) >= s.openMs).map(tsMs).sort((a, b) => a - b)[0];
    if (first !== undefined) perShard.push((first - s.openMs) / 60_000 / s.shards);
  }
  return { prs, openToMergeMs: medianMs(toMerge), minutesPerShard: medianMs(perShard) };
}

export function ownPrSamples(predictions: readonly Row[]): PrSample[] {
  const by = new Map<string, { open: number; tasks: Set<string> }>();
  for (const p of predictions) {
    if (typeof p.pr_url !== "string" || !Number.isFinite(tsMs(p))) continue;
    const g = by.get(p.pr_url) ?? { open: Infinity, tasks: new Set<string>() };
    g.open = Math.min(g.open, tsMs(p));
    g.tasks.add(String(p.task_id));
    by.set(p.pr_url, g);
  }
  return [...by].map(([url, g]) => ({ url, openMs: g.open, shards: g.tasks.size }));
}

export function backlogPrSamples(rows: readonly Row[]): PrSample[] {
  return rows.filter((r) => r.step === "backlog.scorecard" && typeof r.pr_url === "string" && typeof r.actions === "number" && Number.isFinite(tsMs(r)))
    .map((r) => ({ url: r.pr_url as string, openMs: tsMs(r), shards: r.actions as number }));
}

/** Distinct plan tasks that started per hour over the span the evidence covers. */
export function measuredStartsPerHour(rows: readonly Row[], nowMs: number): number | undefined {
  const starts = rows.filter((r) => r.step === "run.start" && typeof r.task_id === "string" && PLAN_TASK_ID.test(r.task_id) && Number.isFinite(tsMs(r)));
  if (starts.length === 0) return undefined;
  const first = Math.min(...starts.map(tsMs));
  const hours = Math.max(1, (nowMs - first) / HOUR_MS);
  return new Set(starts.map((r) => r.task_id)).size / hours;
}

export interface ClassRecordReport {
  class: QueueJudgeClass;
  alpha: number; beta: number; mean: number; priorMean: number;
  hits: number; misses: number; notRanking: number;
  /** Scored misses since the class's last hit. */
  missesSinceCredit: number;
  allowance: number;
  shadow: boolean;
}

/** The fleet's own prior for a garden class is Beta(3, 1): `initialGardenState`, never a number restated here. */
export function classRecords(stateDir: string, outcomes: readonly Row[]): ClassRecordReport[] {
  const state = readGardenState(gardenStatePath(stateDir, QUEUE_JUDGE_NAME), QUEUE_JUDGE_CLASSES);
  const prior = initialGardenState(QUEUE_JUDGE_CLASSES).classes;
  return QUEUE_JUDGE_CLASSES.map((c) => {
    const mine = [...outcomes].filter((o) => o.class === c).sort((a, b) => tsMs(a) - tsMs(b));
    const hits = mine.filter((o) => o.verdict === "hit").length;
    const misses = mine.filter((o) => o.verdict === "miss").length;
    const lastHit = mine.map((o) => o.verdict).lastIndexOf("hit");
    const missesSinceCredit = mine.slice(lastHit + 1).filter((o) => o.verdict === "miss").length;
    const { alpha, beta } = state.classes[c];
    const mean = alpha / (alpha + beta);
    const priorMean = prior[c].alpha / (prior[c].alpha + prior[c].beta);
    return { class: c, alpha, beta, mean, priorMean, hits, misses, notRanking: mine.filter((o) => o.verdict === "not_ranking").length, missesSinceCredit,
      allowance: Math.max(1, Math.floor(alpha / (beta + missesSinceCredit))),
      // A class with no evidence yet sits AT the prior and acts; it falls into shadow once its record has dropped to or below it.
      shadow: mean <= priorMean && (alpha !== prior[c].alpha || beta !== prior[c].beta) };
  });
}

export interface BoundReport {
  reviewMinutesPerShard: number | null;
  reviewCostSource: "own" | "backlog-prior" | "unmeasured";
  reviewPrs: number;
  windowMinutes: number | null;
  fit: number | null;
  startsPerHour: number | null;
  openToMergeMinutes: number | null;
  churnThreshold: number;
}

/** Cost, window and fit from the two PR measures. Without an own merged PR the backlog gardener's PRs are the prior. */
export function boundFrom(own: PrMeasure, backlog: PrMeasure, startsPerHour: number | undefined): BoundReport {
  const useOwn = own.minutesPerShard !== undefined;
  const cost = useOwn ? own : backlog;
  const openToMergeMs = own.openToMergeMs ?? backlog.openToMergeMs;
  const windowMinutes = openToMergeMs === undefined ? null : openToMergeMs / 60_000;
  const fit = cost.minutesPerShard !== undefined && windowMinutes !== null && cost.minutesPerShard > 0 ? Math.max(1, Math.floor(windowMinutes / cost.minutesPerShard)) : null;
  const predicted = startsPerHour !== undefined && openToMergeMs !== undefined ? startsPerHour * (openToMergeMs / HOUR_MS) : undefined;
  return {
    reviewMinutesPerShard: cost.minutesPerShard ?? null, reviewCostSource: cost.minutesPerShard === undefined ? "unmeasured" : useOwn ? "own" : "backlog-prior", reviewPrs: cost.prs,
    windowMinutes, fit, startsPerHour: startsPerHour ?? null, openToMergeMinutes: windowMinutes, churnThreshold: predicted === undefined ? 1 : Math.max(1, Math.ceil(predicted)),
  };
}

/** Rank by predicted change, take the smaller of the review-cost fit and the record's allowance, name the rest deferred. */
export function boundMoves(moves: readonly QueueJudgeAction[], bound: BoundReport, allowance: number): { selected: QueueJudgeAction[]; deferred: QueueJudgeAction[]; limit: number } {
  const ranked = [...moves].sort((a, b) => b.expectedCostOfDelay - a.expectedCostOfDelay || a.target.localeCompare(b.target));
  const limit = Math.min(bound.fit ?? Infinity, allowance);
  return { selected: ranked.slice(0, limit), deferred: ranked.slice(limit), limit };
}

// ── scoring ──────────────────────────────────────────────────────────────────────────────────────────────────────

export type OutcomeVerdict = "hit" | "miss" | "not_ranking";

export interface ScoredOutcome {
  task_id: string;
  prediction_ts: string;
  class: QueueJudgeClass;
  verdict: OutcomeVerdict;
  observed: Record<string, unknown>;
  holder?: string;
}

export interface ScoreContext {
  evidence: EvidenceIndex;
  now: Date;
  openIds: ReadonlySet<string>;
  incidents: readonly IncidentLifecycleRecord[];
  openPrs: ReadonlySet<number>;
  holderNow: (taskId: string) => string | undefined;
  churnSince: (sinceMs: number) => number;
}

/** One open prediction, scored once its task resolved or the queue turned over twice past its predicted start. */
export function scorePrediction(p: Row, ctx: ScoreContext): ScoredOutcome | undefined {
  const id = String(p.task_id), cls = p.class as QueueJudgeClass, predMs = tsMs(p);
  const startsWithin = typeof p.starts_within_hours === "number" ? p.starts_within_hours : 0;
  const deadline = predMs + startsWithin * HOUR_MS;
  const resolved = !ctx.openIds.has(id);
  const threshold = typeof p.churn_threshold === "number" ? p.churn_threshold : 1;
  const expired = ctx.now.getTime() > deadline && ctx.churnSince(predMs) >= 2 * threshold;
  if (!resolved && !expired) return undefined;
  const base = { task_id: id, prediction_ts: String(p.ts), class: cls };
  const holder = (typeof p.held_by === "string" ? p.held_by : undefined) ?? (resolved ? undefined : ctx.holderNow(id));
  const firstStart = (ctx.evidence.starts.get(id) ?? []).map(tsMs).filter((at) => at >= predMs).sort((a, b) => a - b)[0];
  if (holder !== undefined && (firstStart === undefined || cls === "lower")) return { ...base, verdict: "not_ranking", holder, observed: { held_by: holder, first_start: firstStart ?? null } };
  const o = (p.expected_outcome ?? {}) as Partial<ExpectedOutcome>;
  if (cls === "raise") {
    const startedInWindow = firstStart !== undefined && firstStart <= deadline;
    const dependentsStarted = (o.unblocks_tasks ?? []).filter((d) => firstStart !== undefined && (ctx.evidence.starts.get(d) ?? []).some((r) => tsMs(r) >= firstStart));
    const incidentsVerified = (o.ends_incidents ?? []).filter((f) => ctx.incidents.some((i) => i.fingerprint === f && i.status === "verified"));
    const prsUnstuck = (o.unsticks_prs ?? []).filter((n) => !ctx.openPrs.has(n) || !STUCK_DISPOSITION.test(String(ctx.evidence.openPrRows.get(n)?.disposition ?? "")));
    const claimsHold = dependentsStarted.length === (o.unblocks_tasks ?? []).length && incidentsVerified.length === (o.ends_incidents ?? []).length && prsUnstuck.length === (o.unsticks_prs ?? []).length;
    return { ...base, verdict: startedInWindow && claimsHold ? "hit" : "miss", observed: { first_start: firstStart ?? null, started_in_window: startedInWindow, deadline_ms: deadline, dependents_started: dependentsStarted, incidents_verified: incidentsVerified, prs_unstuck: prsUnstuck, resolved } };
  }
  const escalations = (ctx.evidence.escalations.get(id) ?? []).filter((r) => tsMs(r) > predMs).map((r) => String(r.issue_url));
  const stuck = (ctx.evidence.stuck.get(id) ?? []).filter((r) => tsMs(r) > predMs).map((r) => Number(r.pr_number));
  const incidents = ctx.incidents.filter((i) => i.title.includes(id) && i.firstSeenMs > predMs).map((i) => i.fingerprint);
  return { ...base, verdict: escalations.length + stuck.length + incidents.length === 0 ? "hit" : "miss", observed: { escalations, stuck_prs: stuck, incidents, resolved } };
}

const OWN_EFFECT_PREFIX = "queue-judge:effect:";

export const isQueueJudgeEffectId = (id: string): boolean => id.startsWith(OWN_EFFECT_PREFIX);

export const effectIdFor = (o: Pick<ScoredOutcome, "task_id" | "prediction_ts">): string => `${OWN_EFFECT_PREFIX}${o.task_id}:${o.prediction_ts}`;

/** Deliver a scored hit or miss to the class's Beta record through the gardener's effects file. The overseer
 *  owns sequenced receipts in that file; this producer's are unsequenced, so it never mixes into a sequenced prefix. */
export function deliverEffects(stateDir: string, outcomes: readonly ScoredOutcome[], at: string): { delivered: ScoredOutcome[]; deferred: ScoredOutcome[] } {
  const scoring = outcomes.filter((o) => o.verdict !== "not_ranking");
  if (scoring.length === 0) return { delivered: [...outcomes], deferred: [] };
  const path = gardenEffectsPath(stateDir, QUEUE_JUDGE_NAME);
  const existing = readGardenEffects(path);
  if (existing.some((e) => e.sequence !== undefined)) return { delivered: outcomes.filter((o) => o.verdict === "not_ranking"), deferred: scoring };
  const have = new Set(existing.map((e) => e.id));
  const added: GardenEffect[] = scoring.filter((o) => !have.has(effectIdFor(o))).map((o) => ({ id: effectIdFor(o), actionClass: o.class, verdict: o.verdict === "hit" ? "credit" : "debit", kind: "effect", at }));
  if (added.length > 0) writeGardenEffects(path, [...existing, ...added]);
  return { delivered: [...outcomes], deferred: [] };
}

// ── the ranking record and cadence ───────────────────────────────────────────────────────────────────────────────

export interface RankingRecord { at: string; credited: number; threshold: number; startsPerHour: number | null; openToMergeMinutes: number | null }

export function rankingPath(stateDir: string): string { return join(stateDir, "queue-judge-ranking.json"); }

export function readRanking(stateDir: string): RankingRecord | undefined {
  const path = rankingPath(stateDir);
  if (!existsSync(path)) return undefined;
  let parsed: Partial<RankingRecord>;
  try { parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RankingRecord>; }
  catch (e) { throw new Error(`queue judge: ranking record ${path} is unreadable: ${String((e as Error).message)}`, { cause: e }); }
  if (typeof parsed.credited !== "number" || typeof parsed.at !== "string" || typeof parsed.threshold !== "number") throw new Error(`queue judge: ranking record ${path} is malformed`);
  return parsed as RankingRecord;
}

export interface ChurnSince { atMs: number; credited?: number }

/** How many tasks the merge-credit store holds: its growth since a ranking counts the tasks that merged. */
export function creditedCount(stateDir: string): number {
  return Object.keys(loadCreditStore(join(stateDir, "merge-credit.json"))).length;
}

/**
 * Tasks the queue turned over since `since`, read from the checkout's files alone so the due probe never spawns:
 * shard files written after it (a task filed, retired or re-prioritized) plus the merge-credit store's growth.
 */
export function fsChurn(repoRoot: string, stateDir: string, since: ChurnSince | undefined): number {
  if (since === undefined) return 0;
  const dir = join(repoRoot, "plan", "tasks.d");
  const changed = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /\.ya?ml$/.test(e.name) && statSync(join(dir, e.name)).mtimeMs > since.atMs).length
    : 0;
  return changed + (since.credited === undefined ? 0 : Math.max(0, creditedCount(stateDir) - since.credited));
}

/** Task id → filing time from first-parent plan history (`ref`'s), the way dispatch dates a task. */
export async function gitFilingDates(repoRoot: string, ref = "HEAD"): Promise<Map<string, number>> {
  const out = await hostWorktreeGitAsync(repoRoot, ["log", "--first-parent", "--reverse", "--format=filing:%ct", "--no-renames", "-p", "--unified=0", ref, "--", "plan"], { maxBuffer: 1 << 27 });
  return filingDatesFromPlanHistory(out);
}

// ── prompt ───────────────────────────────────────────────────────────────────────────────────────────────────────

const packLine = (p: EvidencePack): string => JSON.stringify({
  id: p.id, title: p.title, priority: p.priority, pinned: p.pinned, facts: p.facts,
  allowed_outcomes: { unblocks_tasks: p.dependents, ends_incidents: p.incidents, unsticks_prs: p.prs },
});

/** Moves one answer may hold: an answer cut off at the reply limit is unreadable and ranks nothing, so each gets ample room. */
const MAX_MOVES_ASKED = Math.floor(OPENWEIGHT_MAX_COMPLETION_TOKENS / 400);

/** The packs one prompt can hold: those left out last pass first and longest-waiting first, then lowest priority number, stopping at the first that would pass the bound. */
export function fitJudgePrompt(packs: readonly EvidencePack[], records: readonly ClassRecordReport[], bound: BoundReport, maxChars: number, carried: ReadonlySet<string> = new Set()): { prompt: string; kept: EvidencePack[]; leftOut: EvidencePack[] } {
  const rank = (p: EvidencePack): number => p.priority ?? Number.POSITIVE_INFINITY;
  // The recorded order is the waiting order. Sorting those by priority again would leave the same lowest ones out every pass.
  const waiting = new Map([...carried].map((id, i) => [id, i]));
  const turn = (p: EvidencePack): number => waiting.get(p.id) ?? waiting.size;
  const byPriority = [...packs].sort((a, b) => turn(a) - turn(b) || rank(a) - rank(b));
  let chars = judgePrompt([], records, bound).length, n = 0;
  for (; n < byPriority.length; n++) {
    const next = chars + 1 + packLine(byPriority[n]!).length;
    if (next > maxChars) break;
    chars = next;
  }
  const keep = new Set(byPriority.slice(0, n));
  const kept = packs.filter((p) => keep.has(p));
  return { prompt: judgePrompt(kept, records, bound), kept, leftOut: byPriority.slice(n) };
}

/** The whole shape of an answer. Placeholders, never sample values a judge could copy as its estimate. */
const ANSWER_SHAPE = '{"moves":[{"id":"<task id>","priority":<number>,"reason":"<one line>","evidence":["<facts[].ref>"],"expected_cost_of_delay":<number, 0 or more>,"expected_outcome":{"starts_within":<your estimate in hours, a number above 0>,"unblocks_tasks":[],"ends_incidents":[],"unsticks_prs":[]}}]}';
/** The one sentence a retry replaces, so a retry keeps the same evidence and is never longer than the prompt it repeats. */
const START_WINDOW_INSTRUCTION = "In expected_outcome, give starts_within as a positive number of hours: your own estimate of how soon the task starts, as a plain number and never as text, null or 0. No task lists a value for it, so there is nothing to copy. A move that lacks it, or lacks any other key shown above, is refused.";
const malformedRetry = (fields: ReadonlySet<string>): string => `Retry: ${[...fields].join(", ")} did not have that shape.`;

export function judgePrompt(packs: readonly EvidencePack[], records: readonly ClassRecordReport[], bound: BoundReport): string {
  const record = records.map((r) => `${r.class}: ${r.hits} hit(s), ${r.misses} miss(es), ${r.notRanking} not_ranking; posterior mean ${r.mean.toFixed(2)} against the prior ${r.priorMean.toFixed(2)}; allowance ${r.allowance}${r.shadow ? "; in shadow (no PR opens until hits earn it back)" : ""}`).join("\n");
  return [
    "You re-rank a software fleet's queued tasks. `priority` is a number: a lower one dispatches sooner. Most of the queue shares a few plain priorities, so the number no longer orders anything.",
    "",
    `THE OPERATOR'S RULE, verbatim: ${COST_OF_DELAY_RULE}.`,
    "",
    `Propose at most ${MAX_MOVES_ASKED} moves, the ones where waiting costs most, at most one per listed task, and only where measured evidence shows the current priority misjudges what waiting costs. Cite at least one exact \`facts[].ref\` from that task. Skip tasks without citable evidence.`,
    "A priority an operator pinned (`pinned: true`) is never moved to a larger number: you may propose it and the operator is asked. You may raise it (a smaller number) like any task.",
    "Priority values are plain decimals in [0, 99] with at most two decimal places. A task held by something other than its rank (`held` in its facts) will not dispatch whatever its priority.",
    "",
    "YOUR OWN RECORD (your predictions are scored against outcomes; a raise is a hit when the task starts in its predicted window and the claimed dependents, incidents and PRs follow):",
    record,
    `Review cost: ${bound.reviewMinutesPerShard === null ? "unmeasured" : `${bound.reviewMinutesPerShard.toFixed(1)} min per shard (${bound.reviewCostSource})`}. Larger predicted changes are kept first when a pass must defer moves.`,
    "",
    'Answer with one JSON object containing a "moves" array. Use {"moves":[]} if no move is justified.',
    "A move id must be copied from the top-level id of a JSON object under QUEUED TASKS in this prompt. IDs mentioned only in facts or allowed_outcomes.unblocks_tasks are evidence, not move targets. Do not invent IDs or target tasks omitted from this prompt; if none of the listed tasks merits a move, return {\"moves\":[]}.",
    "Each move needs the task's exact string id, numeric priority, nonempty one-line reason, evidence array of ref strings, numeric expected_cost_of_delay (at least 0), and an expected_outcome object.",
    `For each of unblocks_tasks, ends_incidents, and unsticks_prs, look up the matching allowed_outcomes array in the JSON object whose top-level id equals the move id. Copy only justified elements, preserving their JSON types.`,
    "If an allowed_outcomes array is empty, the matching expected_outcome array must be empty. Also use [] if none of its elements is justified.",
    "Do not copy task IDs, incident fingerprints, or PR numbers from titles, facts, or other task packs into expected_outcome. Before returning a move, check each claimed value against its matching array on that move's task.",
    "",
    "QUEUED TASKS, one JSON object per line:",
    ...packs.map(packLine),
    // W1-T20449: last, after every task: with only the start window named and tens of thousands of tokens above it, the judge left it out.
    `END OF QUEUED TASKS. Every key of this shape is required in every move: ${ANSWER_SHAPE}`,
    START_WINDOW_INSTRUCTION,
  ].join("\n");
}

// ── inventory ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface QueueJudgeInventory {
  /** Why nothing was asked: an empty queue, or a queue that has not turned over its last ranked head. */
  skipped?: "empty-queue" | "not-due";
  open: number;
  asked: boolean;
  plan?: PlanInventory;
  /** Moves a PR may carry, by class (shadow classes hold none). */
  moves: QueueJudgeAction[];
  deferred: QueueJudgeAction[];
  shadowed: QueueJudgeAction[];
  escalated: string[];
  refused: MoveRefusal[];
  scored: ScoredOutcome[];
  bound?: BoundReport;
  records: ClassRecordReport[];
  signature: string;
}

/** Whether the queue turned over its last ranked head by what that ranking predicted; a first pass is due at once. */
function rankingDue(sources: QueueJudgeSources): boolean {
  const ranking = readRanking(sources.stateDir);
  return ranking === undefined || sources.churn({ atMs: Date.parse(ranking.at), credited: ranking.credited }) >= ranking.threshold;
}

const PACKS_PER_TURN = 10;

/**
 * W1-T17743: the ops records this pass may rank, task → its record path. Only this repository's, as the backlog gardener
 * reads them. An id the public plan also holds stays the public record's. A machine-authored record is left out: its risk
 * ruling pins the priority, so a re-rank would have to rewrite its ruling and `verify:` too. A record whose edit is
 * already on its way to ops main is left out until that landing settles.
 */
function rankableOpsRecords(plan: PlanInventory, staged: ReadonlySet<string>): Map<Task, string> {
  const ops = plan.ops;
  const out = new Map<Task, string>();
  if (ops === undefined) return out;
  const opsTasks = new Set(ops.tasks);
  const publicIds = new Set(plan.all.filter((t) => !opsTasks.has(t)).map((t) => t.id));
  for (const task of ops.tasks) {
    const rel = ops.shards.get(task.id);
    if (rel === undefined || staged.has(rel) || publicIds.has(task.id) || task.repo !== BACKLOG_OPS_REPO || task.author_class === "machine") continue;
    out.set(task, rel);
  }
  return out;
}

const emptyInventory = (skipped: NonNullable<QueueJudgeInventory["skipped"]>, open: number): QueueJudgeInventory =>
  ({ skipped, open, asked: false, moves: [], deferred: [], shadowed: [], escalated: [], refused: [], scored: [], records: [], signature: skipped });

export class QueueJudgeUnavailableError extends RmdError {
  constructor(readonly reason: string) {
    super("gardener", GENERIC_EXIT_CODE, `queue judge unavailable: ${reason}`, { reason });
    this.name = "QueueJudgeUnavailableError";
  }
}

function pinEscalation(a: QueueJudgeAction, floor: boolean): Escalation {
  return {
    class: "MANUAL",
    taskId: a.target,
    summary: `queue judge proposes priority ${String(a.from)} -> ${a.to} on ${a.target}, which ${floor ? "would sit more urgent than your smallest pin" : "you pinned"}`,
    detail: `The queue judge re-ranks by measured cost of delay and never moves an operator-pinned priority to a larger number, nor above your smallest pin. Nothing was written to the shard.\n\nReason: ${a.reason}\n\nEvidence it cited: ${a.evidence.join(", ")}\nExpected cost of delay: ${a.expectedCostOfDelay}\nExpected outcome: ${JSON.stringify(a.expectedOutcome)}`,
    options: [
      { label: "confirm", detail: `edit ${a.target}'s priority line to ${a.to} yourself, with your own \`# operator-YYYY-MM-DD:\` reason` },
      { label: "keep", detail: "leave the pin as it is; the judge will not propose this value again from the same evidence" },
    ],
    recommendation: "keep",
    headDedup: "independent",
  };
}

export async function queueJudgeInventory(sources: QueueJudgeSources, deps: Pick<GardenerDeps, "log" | "escalate" | "closeIssue">): Promise<QueueJudgeInventory> {
  const plan = sources.plan();
  if (plan.open.length === 0) return emptyInventory("empty-queue", 0);
  const now = sources.clock.date();
  if (!rankingDue(sources)) return emptyInventory("not-due", plan.open.length);

  const since = clockFromMillisFn(() => now.getTime() - EVIDENCE_WINDOW_MS).iso();
  const own = sources.ledger(OWN_STEPS);
  const recent = sources.ledger(EVIDENCE_STEPS, since);
  const openIds = new Set(plan.open.map((t) => t.id));
  const incidents = sources.incidents();
  const openPrs = sources.openPrNumbers();
  const inFlight = (sources.inFlight ?? ((r: readonly Row[]) => inFlightTasks(r, plan.all)))(recent);
  const holderNow = (id: string): string | undefined => { const t = plan.open.find((x) => x.id === id); return t ? heldBy(t, openIds, now, inFlight) : undefined; };
  const history = sources.history(since);
  const filed = await sources.filingDates();

  // 1. Score every open prediction first, so this pass's authority reflects its record.
  const predictions = own.filter((r) => r.step === QUEUE_JUDGE_PREDICTION_STEP && typeof r.task_id === "string");
  const priorOutcomes = own.filter((r) => r.step === QUEUE_JUDGE_OUTCOME_STEP);
  const scoredKeys = new Set(priorOutcomes.map((o) => `${String(o.task_id)}@${String(o.prediction_ts)}`));
  const evidence = evidenceIndex(recent, openPrs);
  const scoreCtx: ScoreContext = { evidence, now, openIds, incidents, openPrs, holderNow, churnSince: (sinceMs) => sources.churn({ atMs: sinceMs }) };
  const scored = predictions.filter((p) => !scoredKeys.has(`${String(p.task_id)}@${String(p.ts)}`))
    .flatMap((p) => { const s = scorePrediction(p, scoreCtx); return s ? [s] : []; });
  if (scored.length > 0) {
    const { delivered, deferred } = deliverEffects(sources.stateDir, scored, now.toISOString());
    for (const o of delivered) deps.log(QUEUE_JUDGE_OUTCOME_STEP, { ...o });
    if (deferred.length > 0) deps.log("queue_judge.scoring_deferred", { reason: "the gardener's effects file holds the overseer's sequenced receipts; these are scored once it is folded", tasks: deferred.map((d) => d.task_id) });
  }
  const outcomes = [...priorOutcomes, ...scored.map((o) => ({ ...o, ts: now.toISOString() }) as Row)];
  const records = classRecords(sources.stateDir, outcomes);

  // 2. Measure pace and size from its own record, with the backlog gardener's PRs as the prior until it has one.
  const ownMeasure = measurePrs(ownPrSamples(predictions), recent, history, await sources.opsHistory?.(since));
  const backlogMeasure = measurePrs(backlogPrSamples(recent), recent, history);
  const bound = boundFrom(ownMeasure, backlogMeasure, measuredStartsPerHour(recent, now.getTime()));

  // 3. One evidence pack per queued task, then ask the judge.
  const fanout = openDependentFanout(plan.all, openIds);
  const waitingOn = openDependents(plan.all, openIds);
  const escalations = openEscalations(recent);
  const medianWaitMs = measuredMedianWaitMs(recent, filed);
  const packs = new Map<string, EvidencePack>();
  const opsRecords = rankableOpsRecords(plan, sources.opsStaged?.() ?? new Set());
  const opsTasks = new Set(plan.ops?.tasks ?? []);
  let read = 0;
  for (const task of [...plan.open].sort((a, b) => a.id.localeCompare(b.id))) {
    const rel = opsTasks.has(task) ? opsRecords.get(task) : plan.shards.get(task.id);
    if (!rel) continue;
    // The machine-filing judge prices an unjudged machine task when it rules; ranking it first races that write.
    if (task.author_class === "machine" && task.risk_ruling === undefined) continue;
    // The ops catalog holds over a thousand queued records, and each pack reads its record's text: the loop gets its turn between.
    if (++read % PACKS_PER_TURN === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const text = opsRecords.has(task) ? plan.ops!.sources.get(rel)! : sources.readShard(rel);
    if (readShardPriority(text).unreadable) continue;
    packs.set(task.id, buildEvidencePack(task, text, waitingOn, openIds, fanout, { evidence, now, medianWaitMs, filed, incidents, escalations, inFlight }));
  }
  if (packs.size === 0) return { ...emptyInventory("empty-queue", plan.open.length), scored, records };

  const promptBound = queueJudgePromptBound(sources.promptWindow());
  const lastLeftOut = sources.ledger([PACKS_LEFT_OUT_STEP]).filter((r) => r.step === PACKS_LEFT_OUT_STEP && Array.isArray(r.task_ids))
    .reduce<Row | undefined>((a, r) => (a === undefined || String(r.ts) >= String(a.ts) ? r : a), undefined);
  const carried = new Set<string>(((lastLeftOut?.task_ids as unknown[] | undefined) ?? []).filter((x): x is string => typeof x === "string"));
  const fit = fitJudgePrompt([...packs.values()], records, bound, promptBound.maxChars, carried);
  deps.log(PROMPT_BOUND_STEP, { max_chars: promptBound.maxChars, window_tokens: promptBound.windowTokens, reply_reserve_tokens: OPENWEIGHT_MAX_COMPLETION_TOKENS,
    chars_per_token: QUEUE_JUDGE_CHARS_PER_TOKEN, source: promptBound.source, ...(promptBound.model ? { model: promptBound.model } : {}), ...(promptBound.reason ? { reason: promptBound.reason } : {}), prompt_chars: fit.prompt.length });
  if (fit.leftOut.length > 0) {
    deps.log(PACKS_LEFT_OUT_STEP, { left_out: fit.leftOut.length, kept: fit.kept.length, prompt_chars: fit.prompt.length, max_chars: promptBound.maxChars, task_ids: fit.leftOut.map((p) => p.id) });
  }
  if (fit.kept.length === 0) {
    deps.log(UNAVAILABLE_STEP, { reason: "no evidence pack fits the prompt bound", max_chars: promptBound.maxChars });
    throw new QueueJudgeUnavailableError("no evidence pack fits the prompt bound");
  }
  const judged = new Map(fit.kept.map((p) => [p.id, p]));
  const ask = async (prompt: string) => {
    let answer: string;
    try {
      answer = await sources.judgeText(prompt);
    } catch (e) {
      deps.log(UNAVAILABLE_STEP, { reason: `judge spawn failed: ${String((e as Error)?.message ?? e)}`, ...(e instanceof RmdError && e.name === "JudgeWorkerFailedError" ? { worker_subtype: e.details?.subtype } : {}) });
      throw new QueueJudgeUnavailableError(`judge spawn failed: ${String((e as Error)?.message ?? e)}`);
    }
    const reading = readQueueJudgeAnswer(answer);
    if (reading.shape !== undefined) {
      deps.log(UNAVAILABLE_STEP, { reason: "the judge's answer was not the strict JSON shape; nothing is written and it is asked again", shape: reading.shape, answer_chars: answer.length });
      throw new QueueJudgeUnavailableError("malformed judge answer");
    }
    const malformed = reading.malformedRows.map((r, i) => ({ id: r.id, reason: `malformed row ${r.index}: ${r.field}`, got: reading.malformedKinds[i] }));
    for (const r of malformed) deps.log("queue_judge.row_refused", { ...(r.id !== undefined ? { task_id: r.id } : {}), reason: r.reason, got: r.got });
    return { ...reading, malformed };
  };
  let reading = await ask(fit.prompt);
  if (reading.moves.length === 0 && reading.malformedRows.length > 0) {
    // One retry, naming every field that was wrong. Replace the instruction in place to keep the same evidence and stay within the prompt bound.
    reading = await ask(fit.prompt.replace(START_WINDOW_INSTRUCTION, malformedRetry(new Set(reading.malformedRows.map((r) => r.field)))));
  }
  const { moves: proposed, malformed } = reading;
  const checked = checkMoves(proposed, packs, judged);
  for (const r of checked.refused) deps.log("queue_judge.row_refused", { task_id: r.id, reason: r.reason });
  // Retry duplicate-only answers once; mixed validation failures keep their existing disposition.
  const duplicates = new Set(checked.refused.filter((r) => r.reason === "proposed twice").map((r) => r.id));
  if (duplicates.size > 0 && malformed.length === 0 && checked.refused.every((r) => r.reason === "proposed twice")) {
    const retryPacks = new Map([...judged].filter(([id]) => duplicates.has(id)));
    const retryPrompt = fit.prompt.split("\n").filter((line) => !line.startsWith('{"id":') || duplicates.has(JSON.parse(line).id)).join("\n")
      .replace(START_WINDOW_INSTRUCTION, "Retry: proposed twice; one move/task. starts_within: numeric hours > 0.");
    const retry = await ask(retryPrompt);
    const corrected = checkMoves(retry.moves, packs, retryPacks);
    for (const r of corrected.refused) deps.log("queue_judge.row_refused", { task_id: r.id, reason: r.reason });
    checked.accepted = [...checked.accepted.filter((a) => !duplicates.has(a.target)), ...corrected.accepted];
    checked.escalate = [...checked.escalate.filter((a) => !duplicates.has(a.target)), ...corrected.escalate];
    checked.refused.push(...corrected.refused);
    if (retry.moves.length + retry.malformed.length > 0 && corrected.accepted.length + corrected.escalate.length === 0 && corrected.refused.length === retry.moves.length) {
      deps.log(UNAVAILABLE_STEP, { reason: "every duplicate correction was refused" });
      throw new QueueJudgeUnavailableError("every duplicate correction was refused");
    }
  }
  if (proposed.length + malformed.length > 0 && checked.accepted.length + checked.escalate.length === 0 && checked.refused.length === proposed.length) {
    deps.log(UNAVAILABLE_STEP, { reason: `every proposed row was refused: ${[...malformed.map((r) => `${r.id ?? "?"}: ${r.reason}`), ...checked.refused.map((r) => `${r.id}: ${r.reason}`)].join("; ")}` });
    throw new QueueJudgeUnavailableError("every proposed row was refused");
  }

  // 4. A move already predicted from this value, still open, is not asked for again.
  const open = new Set(predictions.filter((p) => !scoredKeys.has(`${String(p.task_id)}@${String(p.ts)}`)).map((p) => `${String(p.task_id)}>${String(p.to)}`));
  const fresh = checked.accepted.filter((a) => !open.has(`${a.target}>${a.to}`));
  const byClass = new Map(records.map((r) => [r.class, r]));
  const moves: QueueJudgeAction[] = [], deferred: QueueJudgeAction[] = [], shadowed: QueueJudgeAction[] = [];
  for (const cls of QUEUE_JUDGE_CLASSES) {
    const record = byClass.get(cls)!;
    const ofClass = fresh.filter((a) => a.class === cls);
    if (record.shadow) { shadowed.push(...ofClass); continue; }
    const bounded = boundMoves(ofClass, bound, record.allowance);
    moves.push(...bounded.selected);
    deferred.push(...bounded.deferred);
  }
  for (const a of shadowed) deps.log(QUEUE_JUDGE_PREDICTION_STEP, predictionRow(a, bound, undefined, true));

  // 5a. An open floor escalation the corrected rule admits is closed by the judge that opened it.
  // The daemon wires the gardener's own `deps.closeIssue`; absent, the sources' lazy default (escalate.ts's port) closes it.
  const closeIssue = deps.closeIssue ?? sources.closeIssue;
  if (closeIssue) {
    for (const r of admittedFloorEscalations(own, packs)) {
      const url = String(r.issue_url);
      try {
        await closeIssue(url, `The queue judge's smallest-pin floor holds only a proposal that makes a task more urgent than it is; ${String(r.task_id)} ${String(r.from)} -> ${String(r.to)} lowers its urgency, so the judge now judges it as a lower. Closing automatically.`);
        deps.log(ESCALATION_CLOSED_STEP, { task_id: r.task_id, from: r.from, to: r.to, issue_url: url, reason: "the corrected floor rule admits a lower" });
      } catch (e) {
        deps.log(ESCALATION_CLOSE_FAILED_STEP, { task_id: r.task_id, issue_url: url, error: String((e as Error)?.message ?? e) });
      }
    }
  }

  // 5. A proposal to move a pinned priority to a larger number is ONE escalation, never a write.
  const escalated: string[] = [];
  const already = new Set(own.filter((r) => r.step === ESCALATED_STEP).map((r) => `${String(r.task_id)}>${String(r.to)}@${String(r.evidence_signature)}`));
  const pinFloor = [...packs.values()].filter((p) => p.pinned && p.priority !== null).map((p) => p.priority!);
  for (const a of checked.escalate) {
    if (already.has(`${a.target}>${a.to}@${a.signature}`) || records.find((r) => r.class === a.class)?.shadow) continue;
    const url = deps.escalate?.(pinEscalation(a, pinFloor.length > 0 && a.to < Math.min(...pinFloor)));
    deps.log(ESCALATED_STEP, { task_id: a.target, from: a.from, to: a.to, evidence_signature: a.signature, reason: a.reason, evidence: a.evidence, issue_url: url ?? null });
    escalated.push(a.target);
  }

  // 6. The queue's ranking now covers this head: the next pass is due once the queue turns over by what it predicted.
  writeAtomic(rankingPath(sources.stateDir), JSON.stringify({ at: now.toISOString(), credited: sources.credited(), threshold: bound.churnThreshold, startsPerHour: bound.startsPerHour, openToMergeMinutes: bound.openToMergeMinutes } satisfies RankingRecord, null, 2) + "\n");
  return { open: plan.open.length, asked: true, plan, moves, deferred, shadowed, escalated, refused: checked.refused, scored, bound, records, signature: evidenceHash(moves.map((m) => [m.target, m.to, m.signature])) };
}

function predictionRow(a: QueueJudgeAction, bound: BoundReport, prUrl: string | undefined, shadow: boolean): Record<string, unknown> {
  return {
    task_id: a.target, class: a.class, from: a.from, to: a.to, reason: a.reason, evidence: a.evidence, evidence_signature: a.signature,
    expected_cost_of_delay: a.expectedCostOfDelay, expected_outcome: a.expectedOutcome, starts_within_hours: a.expectedOutcome.starts_within,
    churn_threshold: bound.churnThreshold, held_by: a.heldBy ?? null, pr_url: prUrl ?? null, shadow,
  };
}

// ── write-back ───────────────────────────────────────────────────────────────────────────────────────────────────

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** W1-T13987: the shard already carries the action's priority and its exact marker, evidence included. */
export function isQueueJudgeNoop(shard: ShardPriority, action: Pick<QueueJudgeAction, "to" | "signature">): boolean {
  return shard.value === action.to && shard.marker === action.to && shard.markerEvidence === action.signature;
}

/**
 * One record's text with the action's priority line and the judge's marker beneath `status: queued`; undefined when the
 * record is no longer the one the inventory read. `noop` hears an edit that would only restamp the day.
 */
function queueJudgeEdit(text: string, action: QueueJudgeAction, now: Date, noop: () => void): string | undefined {
  const day = now.toISOString().slice(0, 10);
  const shard = readShardPriority(text);
  if (!/^ {2}status: queued[ \t]*$/m.test(text) || /^ {2}retirement:/m.test(text) || shard.unreadable) return undefined;
  // The shard moved since the inventory read it: that edit is authoritative, so nothing is written over it.
  if ((shard.value ?? null) !== action.from) return undefined;
  // W1-T13987: main already holds this priority under this exact marker, so the only change would be the day stamp:
  // the pass's proof passes at base and the filing is a no-op. A changed priority or new evidence still files.
  if (isQueueJudgeNoop(shard, action)) {
    noop();
    return undefined;
  }
  const reason = oneLine(action.reason);
  const comment = shard.operatorPin ? `${oneLine(shard.comment ?? "")} | queue-judge-${day}: ${reason}` : `queue-judge-${day}: ${reason}`;
  const priorityLine = `  priority: ${action.to}  # ${comment}`;
  let next = text.replace(/^ {2}# queue judge: .*\r?\n?/gm, "");
  next = shard.value === undefined ? next.replace(/^ {2}status: queued[ \t]*$/m, () => `${priorityLine}\n  status: queued`) : next.replace(PRIORITY_LINE, () => priorityLine);
  return next.replace(/^ {2}status: queued[ \t]*$/m, (line) => `${line}\n${markerLine(action)}`);
}

const markerLine = (a: Pick<QueueJudgeAction, "to" | "signature">): string => `  # queue judge: priority=${a.to} evidence=${a.signature}`;

/** Rewrite each action's shard: priority with its reason, the marker beneath `status: queued`, and the machine re-park. */
export function applyQueueJudgeActions(
  root: string, shards: ReadonlyMap<string, string>, actions: readonly QueueJudgeAction[], now: Date, read: (path: string) => string, write: (path: string, text: string) => void,
  noop?: (action: QueueJudgeAction, rel: string) => void,
): string[] {
  const paths: string[] = [];
  for (const action of actions) {
    const rel = shards.get(action.target);
    if (!rel) continue;
    const path = join(root, rel);
    const text = read(path);
    const edited = queueJudgeEdit(text, action, now, () => noop?.(action, rel));
    if (edited === undefined) continue;
    // `priority` sits inside a judged machine record's `risk_ruling` pin; the machine-filing judge re-rules it.
    const next = reparkStaleRuling(edited.replace(/^ {2}# backlog gardener: (?:band=|placed=).*\r?\n?/gm, ""), rel);
    if (next === text) continue;
    write(path, next);
    paths.push(rel);
  }
  return paths.sort();
}

const landedClaim = (a: QueueJudgeAction): string => `${a.target} carries the judged priority`;
const landedProof = (a: QueueJudgeAction, rel: string, now: Date): string =>
  `grep: ^  priority: ${escapeGrepLiteral(String(a.to))}  # .*queue-judge-${now.toISOString().slice(0, 10)}: in ${rel}`;

/**
 * W1-T17743: the ops plan landing's inputs for the ops records among `actions`, each edited on the bytes the catalog read
 * at its pin. Only the priority line and the judge's own marker line change: another gardener's marker stays, and no
 * ruling is re-parked.
 */
export function queueJudgeOpsLandingInputs(
  ops: PlanOpsCatalog, actions: readonly QueueJudgeAction[], now: Date, noop: (action: QueueJudgeAction, rel: string) => void = () => {},
): Array<{ action: QueueJudgeAction; input: TaskFileInput }> {
  return actions.flatMap((action) => {
    const rel = ops.shards.get(action.target);
    const text = rel === undefined ? undefined : ops.sources.get(rel);
    if (rel === undefined || text === undefined) return [];
    const content = queueJudgeEdit(text, action, now, () => noop(action, rel));
    return content === undefined ? [] : [{ action, input: { relPath: rel, content, ...(ops.blobs?.has(rel) ? { baseBlob: ops.blobs.get(rel)! } : {}), claim: landedClaim(action), proof: landedProof(action, rel, now) } }];
  });
}

// ── ops predictions ──────────────────────────────────────────────────────────────────────────────────────────────

/** An ops edit handed to the landing whose prediction is not ledgered yet: the landing's PR may open in a later call. */
interface UnlandedPrediction { path: string; marker: string; row: Record<string, unknown> }

const unlandedPath = (stateDir: string): string => join(stateDir, "queue-judge-ops-landing.json");
const readUnlanded = (stateDir: string): UnlandedPrediction[] =>
  existsSync(unlandedPath(stateDir)) ? JSON.parse(readFileSync(unlandedPath(stateDir), "utf8")) as UnlandedPrediction[] : [];
const writeUnlanded = (stateDir: string, rows: readonly UnlandedPrediction[]): void => void writeAtomic(unlandedPath(stateDir), JSON.stringify(rows, null, 2) + "\n");

/**
 * W1-T17743: ledger the prediction of each ops edit once its landing PR is known. The ops landing is one shared PR that
 * is sealed while open, so an edit can wait there for hours. An edit that left the queue unseen is judged by `ops`, the
 * catalog as now read: a record carrying the edit's marker landed (its PR is unknown), any other was refused, and a
 * refused edit made no prediction (`plan.ops_landing` names its reason).
 */
function settleOpsPredictions(stateDir: string, staged: ReturnType<typeof stagedTaskFiles>, log: GardenerDeps["log"], ops?: PlanOpsCatalog): void {
  const waiting = readUnlanded(stateDir);
  if (waiting.length === 0) return;
  const rest = waiting.filter((w) => {
    const queued = staged.find((f) => f.relPath === w.path);
    if (queued?.prUrl !== undefined) {
      log(QUEUE_JUDGE_PREDICTION_STEP, { ...w.row, pr_url: queued.prUrl });
      return false;
    }
    if (queued !== undefined || ops === undefined) return true;
    if (ops.sources.get(w.path)?.includes(w.marker)) log(QUEUE_JUDGE_PREDICTION_STEP, w.row);
    return false;
  });
  writeUnlanded(stateDir, rest);
}

const fmt = (n: number | null): string => (n === null ? "none" : String(n));

/** The spec's sources: production readers over `deps`, each replaceable by `overrides`. */
export function buildQueueJudgeSources(
  deps: GardenerDeps,
  overrides: Partial<QueueJudgeSources> = {},
  observeLedgerRead?: (stats: GardenLedgerReadStats) => void,
  opsRead: PlanOpsRead = { outcome: "off" },
): QueueJudgeSources {
  // The checkout an ops read answered from: its history dates the ops records and holds their landings' merges.
  const named = opsRead.outcome === "ok" ? planDestinationRepository(deps.stateDir) : undefined;
  const ops = opsRead.outcome === "ok" && named?.outcome === "named" ? { pin: opsRead.pin, dir: named.checkoutDir, repository: `${named.owner}/${named.repo}` } : undefined;
  const clock = overrides.clock ?? deps.clock ?? systemClock;
  const sources: QueueJudgeSources = {
    repoRoot: deps.repoRoot,
    stateDir: deps.stateDir,
    clock,
    plan: () => planInventory(deps.repoRoot, deps.stateDir, opsRead),
    readShard: (rel) => readFileSync(join(deps.repoRoot, rel), "utf8"),
    ledger: (steps, sinceIso) => {
      // The pass's three queries share one digest per rotation; each still applies its own window.
      const known = steps.every(step => QUEUE_JUDGE_LEDGER_STEPS.includes(step));
      const digests = gardenLedgerDigests(deps.stateDir, {
        reducerVersion: "1", holder: known ? "queue-judge" : "queue-judge-other",
        steps: known ? QUEUE_JUDGE_LEDGER_STEPS : steps,
      });
      const read = readLedgerUnionRecordsSync(deps.stateDir, {
        step: steps, sinceTs: sinceIso, refuseIncomplete: true, rotationRecords: digests.rotationRecords,
      }, digests.fs);
      const ledgerRead = digests.done();
      observeLedgerRead?.(ledgerRead);
      if (!read.ok) throw new Error(`queue judge: incomplete ledger union: ${read.unread.join(", ")}`);
      return read.rows;
    },
    incidents: () => {
      const read = readIncidentLifecycleStore(deps.stateDir);
      if (!read.ok) throw new Error(`queue judge: incident store is ${read.reason}`);
      return Object.values(read.store);
    },
    openPrNumbers: () => { throw new Error("the queue judge's open-PR read is not wired"); },
    // A record moved from the public plan keeps its first filing date.
    filingDates: async () => new Map([...(ops ? await gitFilingDates(ops.dir, ops.pin) : []), ...await gitFilingDates(deps.repoRoot)]),
    history: (since) => readMainHistory(deps.repoRoot, since),
    opsHistory: async (since) => ops && { repository: ops.repository, commits: (await hostWorktreeGitAsync(ops.dir,
      ["log", "--first-parent", ops.pin, `--since=${since}`, "--format=%cI%x09%s"], { maxBuffer: 1 << 27 })).split("\n").map((l) => ({ at: l.split("\t")[0]!, subject: l.slice(l.indexOf("\t") + 1) })) },
    churn: (since) => fsChurn(deps.repoRoot, deps.stateDir, since),
    credited: () => creditedCount(deps.stateDir),
    judgeText: () => Promise.reject(new Error("the queue judge's spawn is not wired")),
    promptWindow: () => ({ tokens: undefined, reason: "the queue judge's route window is not wired" }),
    // The escalation issues port's close (escalate.ts), resolved lazily so the owner/repo read happens only when an issue closes.
    closeIssue: async (url, comment) => {
      const [{ ghIssueGatewayAsync }, { resolveOwnerRepoAtAsync }] = await Promise.all([import("./escalate.js"), import("./owner-repo.js")]);
      const { owner, repo } = await resolveOwnerRepoAtAsync(deps.repoRoot);
      const issues = ghIssueGatewayAsync(owner, repo);
      if (!issues.closeWithComment) throw new Error("issue gateway cannot close issues");
      await issues.closeWithComment(url, comment);
    },
    ...overrides,
  };
  return sources;
}

/** W1-T17743: the plan gardener's ops catalog read and ops plan landing (W1-T14642), and that landing's queue. */
export type QueueJudgeOps = Pick<PlanGardenOps, "read" | "land"> & { staged?: () => ReturnType<typeof stagedTaskFiles> };

/**
 * W1-T17743: with `opsSeam`, a due pass reads the ops catalog once and ranks its records of this repository beside the
 * public ones; an ops re-rank lands through the seam, never in the public PR. While the catalog cannot be read, the pass
 * ranks nothing at all: a ranking of the public remainder would record the queue as judged.
 */
export function queueJudgeGardenSpec(
  deps: GardenerDeps,
  overrides: Partial<QueueJudgeSources> = {},
  opsSeam?: QueueJudgeOps,
): GardenSpec<QueueJudgeClass, QueueJudgeInventory, QueueJudgeAction, GardenCheckout> {
  let ledgerRead: GardenLedgerReadStats | undefined;
  // The ops catalog the pass's own inventory read: an ops edit is made on those bytes, so apply reads them from here.
  let readOps: PlanOpsCatalog | undefined;
  const staged = (): ReturnType<typeof stagedTaskFiles> => opsSeam?.staged?.() ?? [];
  const observe = (stats: GardenLedgerReadStats): void => {
    ledgerRead = {
      ledger_bytes_read: (ledgerRead?.ledger_bytes_read ?? 0) + stats.ledger_bytes_read,
      ledger_rotations_parsed: (ledgerRead?.ledger_rotations_parsed ?? 0) + stats.ledger_rotations_parsed,
    };
  };
  const sources = buildQueueJudgeSources(deps, overrides, observe);
  const clock = sources.clock;
  return {
    name: QUEUE_JUDGE_NAME,
    classes: QUEUE_JUDGE_CLASSES,
    review: { raise: "a priority is a judgement call.", lower: "a priority is a judgement call." },
    landingRefusal: backlogLandingGuard(deps),
    // Due once the queue has turned over its last ranked head by what that ranking predicted; a first pass is due at once.
    cheapFingerprint: () => {
      const ranking = readRanking(deps.stateDir);
      if (ranking === undefined) return "first";
      const changed = sources.churn({ atMs: Date.parse(ranking.at), credited: ranking.credited });
      return changed >= ranking.threshold ? `due:${changed}` : `quiet:${ranking.at}`;
    },
    inventory: () => { throw new Error("the queue judge asks its judge asynchronously: drive it with runGardenAsync"); },
    inventoryAsync: async () => {
      ledgerRead = undefined;
      readOps = undefined;
      // A pass that is not due asks nothing, so it does not read the ops catalog either.
      if (!opsSeam || !rankingDue(sources)) return queueJudgeInventory(sources, deps);
      let opsRead = await opsSeam.read();
      // Main can advance between the API pin and the checkout fetch. Get a fresh snapshot and pin once.
      if (opsRead.outcome === "unavailable" && opsRead.reason === "ops-checkout-unreadable") opsRead = await opsSeam.read();
      if (opsRead.outcome === "unavailable") {
        deps.log(UNAVAILABLE_STEP, { reason: `the ops catalog could not be read (${opsRead.reason}); nothing is ranked` });
        throw new QueueJudgeUnavailableError(`the ops catalog could not be read (${opsRead.reason})`);
      }
      if (opsRead.outcome === "ok") {
        readOps = opsRead;
        settleOpsPredictions(deps.stateDir, staged(), deps.log, opsRead);
      }
      return queueJudgeInventory(buildQueueJudgeSources(deps, { opsStaged: () => new Set(staged().map((f) => f.relPath)), ...overrides }, observe, opsRead), deps);
    },
    fingerprint: (i) => `${i.signature}:${i.moves.length}`,
    unfinished: (i) => i.moves.length > 0,
    candidates: (i) => i.moves,
    scorecard: (i, plan) => {
      const card = {
        open: i.open, asked: i.asked, skipped: i.skipped ?? null, moves: i.moves.length, shadowed: i.shadowed.map((a) => a.target), escalated: i.escalated,
        refused: i.refused.length, scored: i.scored.map((o) => `${o.task_id}:${o.verdict}`), acting: plan.acting,
        deferred: i.deferred.map((a) => ({ task_id: a.target, class: a.class, expected_cost_of_delay: a.expectedCostOfDelay })),
        bound: i.bound ?? null, records: i.records, ...ledgerRead,
      };
      if (i.asked) deps.log(QUEUE_JUDGE_SCORECARD_STEP, card);
      return card;
    },
    apply: (ws, plan, scorecard) => {
      const shards = planShards(ws.root);
      const now = clock.date();
      const noop = (a: QueueJudgeAction, rel: string): void =>
        deps.log(QUEUE_JUDGE_NOOP_STEP, { task_id: a.target, shard: rel, priority: a.to, evidence_signature: a.signature, reason: "origin/main's shard already carries this priority and its exact marker" });
      const paths = applyQueueJudgeActions(ws.root, shards, plan.actions, now, (p) => readFileSync(p, "utf8"), (p, t) => writeAtomic(p, t), noop);
      const landed = plan.actions.filter((a) => paths.includes(shards.get(a.target) ?? ""));
      // The predictions are ledgered once the PR has a URL, and the pass lands through `ws.land`, so name them there.
      const bound = scorecard.bound as BoundReport;
      // An ops record is not in this checkout: its edit lands through the ops plan landing, beside the public PR.
      const opsEdits = opsSeam && readOps ? queueJudgeOpsLandingInputs(readOps, plan.actions.filter((a) => !shards.has(a.target)), now, noop) : [];
      if (opsEdits.length > 0) {
        // Written before the landing starts, so a restart during it loses no prediction.
        const edited = new Set(opsEdits.map((e) => e.input.relPath));
        writeUnlanded(deps.stateDir, [...readUnlanded(deps.stateDir).filter((w) => !edited.has(w.path)),
          ...opsEdits.map(({ action, input }) => ({ path: input.relPath, marker: markerLine(action), row: predictionRow(action, bound, undefined, false) }))]);
        opsSeam!.land(opsEdits.map((e) => e.input), readOps!.pin);
      }
      if (paths.length === 0) return undefined;
      const record = (url: string | undefined): void => {
        if (url !== undefined) for (const a of landed) deps.log(QUEUE_JUDGE_PREDICTION_STEP, predictionRow(a, bound, url, false));
      };
      const land = ws.land.bind(ws);
      ws.land = ((opts: Parameters<GardenCheckout["land"]>[0]) => {
        const result = land(opts) as unknown;
        if (result !== null && typeof result === "object" && typeof (result as PromiseLike<unknown>).then === "function") return (result as Promise<string | undefined>).then((url) => { record(url); return url; });
        record(result as string | undefined);
        return result;
      }) as GardenCheckout["land"];
      return {
        paths,
        // W1-T12221: the judge matches its predictions on `pr_url`, so its land keeps its own PR.
        sealedLanding: false,
        title: `chore(plan): queue judge re-ranks ${landed.length} task(s) by measured cost of delay`,
        body: [
          "The queue judge (W1-T9925) re-ranks these queued tasks by measured cost of delay. Close this PR to decline them.", "",
          ...landed.map((a) => `- **${a.target}**: priority ${fmt(a.from)} -> ${a.to} (${a.class}). ${oneLine(a.reason)} Evidence: ${a.evidence.join(", ")}. Expected cost of delay: ${a.expectedCostOfDelay}. Expected outcome: ${JSON.stringify(a.expectedOutcome)}. Shard: \`${shards.get(a.target)}\`.`),
          "", "## Acceptance",
          ...landed.map((a) => `- claim: ${landedClaim(a)}\n  proof: ${landedProof(a, shards.get(a.target)!, now)}`),
        ].join("\n"),
      };
    },
  };
}

/**
 * W1-T17743: the daemon's queue-judge pass (run-task.ts): its spec over the plan gardener's production ops seam, as the
 * backlog pass builds its own, and the wait on the ops landings a pass started, whose predictions are ledgered then.
 */
export function productionQueueJudgeGarden(
  deps: GardenerDeps, ops: ProductionPlanGardenOpsOptions, overrides: Partial<QueueJudgeSources> = {},
): { spec: ReturnType<typeof queueJudgeGardenSpec>; settled: () => Promise<void> } {
  const seam = productionPlanGardenOps(ops);
  const staged = () => stagedTaskFiles(ops.stateRoot);
  return {
    spec: queueJudgeGardenSpec(deps, overrides, { read: seam.read, land: seam.land, staged }),
    settled: async () => { await seam.settled(); settleOpsPredictions(deps.stateDir, staged(), deps.log); },
  };
}
