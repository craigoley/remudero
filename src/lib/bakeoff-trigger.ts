import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { createProposalShardReader, parseProposalRegistryResult, proposalShardDir, updateProposalRegistry, type Proposal } from "./inbox.js";
import {
  BAKEOFF_CANDIDATES, BAKEOFF_CASH_RESERVED_STEP, bakeoffHasNoCashReservation, renderBakeoff, type BakeoffCandidate, type BakeoffRow,
} from "./inbox-bakeoff.js";
import { CASH_RESPONSES_DEPLOYMENTS } from "./cash-responses.js";
import { invoiceLeadEligibility, readNewestInvoiceVerdictsAsync } from "./cash-invoice-reconcile.js";
import { ledgerLivePath, readLedgerUnionRecords, readLedgerUnionRecordsSync } from "./ledger-grep.js";
import { appendLedger } from "./ledger.js";
import { isFoundryClaudeDeployment, OPENWEIGHT_PRICES, OPENWEIGHT_REASONING_EFFORTS, withCashReservationObserver } from "./worker-provider.js";
import { systemClock, type Clock } from "./clock.js";
import { JUDGE_REPLAY_STALE_DAYS, judgeReplayPoolRefusal, readJudgeShadowPoolRecord, recordJudgeReplayFigures, type JudgeReplayFigures } from "./judge-shadow.js";
import { JUDGE_REPLAY_ANSWERED_STEP, JUDGE_REPLAY_FINISHED_STEP, JUDGE_REPLAY_SENDER, type JudgeReplayFinishedRow } from "./judge-replay-batch.js";
import { KNOWLEDGE_MEASURED_STEP } from "./knowledge-gaps.js";

/** W1-T12422: a decision model is billed `decisions` and keyed `decisions:<candidate>`, apart from `cash:<deployment>`. */
export interface DeployedModel {
  model: string;
  billing: BakeoffCandidate["billing"] | "decisions";
  efforts: readonly string[];
  readinessDigest?: string;
}

/** W1-T12422: one direct judge replay of one model, and the shadow roles whose pool its figures decide. */
export interface JudgeReplayOutcome {
  roles: readonly string[];
  row: Pick<JudgeReplayFinishedRow, "corpus" | "outcome" | "reason" | "sent" | "rejected" | "median_case_settled_usd" | "settled_usd">;
}

/** A replay stopped by a 429 or a budget refusal bought no trial: the model stays untrialed and is tried on a later pass. */
const RETRIED_STOPS: ReadonlySet<string> = new Set(["rate-limited", "budget-refused"]);
export interface DeploymentBakeoffCandidate extends BakeoffCandidate {
  /** The deployment's pinned thinking level; the incumbent may omit it for legacy mounts. */
  effort?: string;
}
const key = (model: DeployedModel): string => `${model.billing}:${model.model}`;

export function findUntrialedModels(deployed: readonly DeployedModel[], trialed: readonly string[], digests: Readonly<Record<string, string>> = {}): DeployedModel[] {
  const seen = new Set<string>();
  const measured = new Set(trialed);
  return deployed.filter((model) => {
    const id = key(model);
    if (seen.has(id)) return false;
    seen.add(id);
    return !measured.has(id) || !!(model.readinessDigest && digests[id] !== undefined && digests[id] !== model.readinessDigest);
  });
}

export function deploymentCandidates(models: readonly DeployedModel[], incumbent: DeploymentBakeoffCandidate): DeploymentBakeoffCandidate[] {
  // A decision model answers typed questions only: it has no inbox-draft arm.
  return [incumbent, ...models.filter((model): model is DeployedModel & { billing: BakeoffCandidate["billing"] } => model.billing !== "decisions").flatMap((model) => {
    // Responses and Foundry Claude send effort natively; a chat deployment with no effort row drops reasoning_effort
    // at transport, so its effort arms would only repeat thinking off.
    const native = CASH_RESPONSES_DEPLOYMENTS[model.model] !== undefined || isFoundryClaudeDeployment(model.model);
    const efforts = model.billing !== "cash" ? model.efforts : OPENWEIGHT_REASONING_EFFORTS[model.model] ?? (native ? model.efforts : []);
    const arms: Array<string | undefined> = model.billing === "cash" ? [undefined, ...new Set(efforts)] : [...new Set(efforts)];
    return arms.map((effort) => ({
      id: `${key(model)}:${effort ?? "off"}`, label: `${model.billing} ${model.model} (${effort ?? "thinking off"})`,
      model: model.model, billing: model.billing, ...(effort === undefined ? {} : { effort }), tools: true,
    }));
  })];
}

interface TrialClaimCheckpoint {
  id: string;
  trialed: boolean;
  digest?: string;
  replayedAt?: string;
}

interface PendingTrial {
  id: string;
  models: string[];
  proposal?: Proposal;
  recovery?: {
    inboxKeys: string[];
    judgeKeys: string[];
    previousInbox?: TrialClaimCheckpoint[];
    previousJudges?: TrialClaimCheckpoint[];
    since: string;
    cashReservationObserved: boolean;
  };
}

interface TrialState {
  trialed: string[]; readinessDigests?: Record<string, string>; pending?: PendingTrial;
  /** True once old draft claims have been reconciled; until then, lists interrupted claims to preserve. */
  draftFleetRefusalReconciliation?: true | string[];
  /** W1-T12422: the models whose direct judge replay ran, and the readiness digest it ran at. */
  judgeTrialed?: string[]; judgeDigests?: Record<string, string>;
  /** W1-T14841: when each model's judge replay was last started, so stale figures buy one replay per bound, not one per pass. */
  judgeReplayedAt?: Record<string, string>;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validPendingTrial(pending: PendingTrial): boolean {
  if (typeof pending.id !== "string" || !stringArray(pending.models)) return false;
  if (pending.proposal && (pending.proposal.id !== pending.id || typeof pending.proposal.summary !== "string")) return false;
  const recovery = pending.recovery;
  if (recovery === undefined) return true;
  if (recovery === null || !stringArray(recovery.inboxKeys) || !stringArray(recovery.judgeKeys)
    || typeof recovery.since !== "string" || !Number.isFinite(Date.parse(recovery.since))
    || typeof recovery.cashReservationObserved !== "boolean") return false;
  return validClaimCheckpoints(recovery.previousInbox, recovery.inboxKeys)
    && validClaimCheckpoints(recovery.previousJudges, recovery.judgeKeys);
}

function validClaimCheckpoints(previous: unknown, keys: readonly string[]): boolean {
  return previous === undefined || (Array.isArray(previous) && previous.length === keys.length
    && previous.every((row, index) => row !== null && typeof row === "object"
      && row.id === keys[index] && typeof row.trialed === "boolean"
      && (row.digest === undefined || typeof row.digest === "string")
      && (row.replayedAt === undefined || typeof row.replayedAt === "string")));
}

export function readBakeoffTrialState(stateDir: string): TrialState {
  let raw: string;
  try { raw = readFileSync(join(stateDir, "bakeoff-trialed.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { trialed: [] };
    throw error;
  }
  const state = JSON.parse(raw) as TrialState;
  if (!stringArray(state.trialed) ||
    (state.draftFleetRefusalReconciliation !== undefined && state.draftFleetRefusalReconciliation !== true &&
      !stringArray(state.draftFleetRefusalReconciliation)) ||
    (state.readinessDigests !== undefined && (state.readinessDigests === null || typeof state.readinessDigests !== "object" ||
      Array.isArray(state.readinessDigests) || Object.values(state.readinessDigests).some((digest) => typeof digest !== "string"))) ||
    (state.judgeTrialed !== undefined && !stringArray(state.judgeTrialed)) ||
    (state.judgeDigests !== undefined && (state.judgeDigests === null || typeof state.judgeDigests !== "object" || Array.isArray(state.judgeDigests) ||
      Object.values(state.judgeDigests).some((digest) => typeof digest !== "string"))) ||
    (state.judgeReplayedAt !== undefined && (state.judgeReplayedAt === null || typeof state.judgeReplayedAt !== "object" ||
      Array.isArray(state.judgeReplayedAt) || Object.values(state.judgeReplayedAt).some((at) => typeof at !== "string"))) ||
    (state.pending && !validPendingTrial(state.pending))) {
    throw new Error("bake-off trial history is unreadable; refusing to spend");
  }
  return state;
}

export interface MeasurementCadenceCompletion {
  runId: string;
  pid: number;
  attempt: number;
  startedAt: string;
  reportedAt: string;
}

export interface DeploymentBakeoffInput {
  stateDir: string;
  deployed: readonly DeployedModel[];
  incumbent: DeploymentBakeoffCandidate;
  replay?: (candidates: readonly DeploymentBakeoffCandidate[]) => Promise<BakeoffRow[]>;
  readCadenceCompletions?: (stateDir: string) => Promise<readonly MeasurementCadenceCompletion[]>;
  /** W1-T12422: the direct judge replay of one cash deployment or decision model, for each `shadow: auto` role. */
  judgeReplay?: (model: DeployedModel) => Promise<JudgeReplayOutcome[]>;
  /** W1-T14841: what the judge replay is keyed on beside each model's readiness digest (judge-shadow.ts judgeReplayKey):
   *  the `shadow: auto` roles and the decision reader revision. A change replays every judge-trialed model once. */
  judgeReplayKey?: string;
  /** W1-T14841: the `shadow: auto` roles. A trialed model whose pool figures for one are older than
   *  JUDGE_REPLAY_STALE_DAYS is replayed once more. */
  judgeReplayRoles?: readonly string[];
  /** The clock, for a test; production reads the system clock. */
  clock?: Pick<Clock, "now" | "iso">;
}

const DAY_MS = 86_400_000;

/** W1-T14841: the model as the judge replay keys it: its readiness digest joined with the replay key. */
function judgeKeyed(model: DeployedModel, replayKey: string | undefined): DeployedModel {
  if (replayKey === undefined || model.readinessDigest === undefined) return model;
  return { ...model, readinessDigest: createHash("sha256").update(`${model.readinessDigest}\u0000${replayKey}`).digest("hex") };
}

/** W1-T14841: a judge-trialed model is stale when its pool figures for an auto role are older than the bound and its
 *  last replay started before the bound too. An unreadable pool record names no model stale. */
function staleJudgeModels(models: readonly DeployedModel[], input: DeploymentBakeoffInput, state: TrialState, nowMs: number): DeployedModel[] {
  const roles = input.judgeReplayRoles ?? [];
  if (roles.length === 0) return [];
  let record;
  try { record = readJudgeShadowPoolRecord(input.stateDir); }
  catch (error) {
    process.stderr.write(`bake-off: the judge pool record is unreadable, so no model is replayed as stale: ${error instanceof Error ? error.message : String(error)}\n`);
    return [];
  }
  const bound = nowMs - JUDGE_REPLAY_STALE_DAYS * DAY_MS;
  return models.filter((model) => {
    const id = key(model);
    if (!(state.judgeTrialed ?? []).includes(id)) return false;
    const started = state.judgeReplayedAt?.[id];
    if (started !== undefined && Date.parse(started) > bound) return false;
    return roles.some((role) => {
      const figures = record.replays[role]?.[id];
      return figures !== undefined && Date.parse(figures.finishedAt) <= bound;
    });
  });
}

/** W1-T12422: the replay figures one finished replay stores for the pool. */
function replayFigures(row: JudgeReplayOutcome["row"], finishedAt: string): JudgeReplayFigures {
  return { corpus: row.corpus, sent: row.sent, rejected: row.rejected, medianCaseUsd: row.median_case_settled_usd, finishedAt };
}

/** W1-T12422: the proposal's table of judge replay figures, one line per model and corpus, naming each pool refusal. */
export function renderJudgeReplays(outcomes: ReadonlyArray<{ key: string; outcome: JudgeReplayOutcome }>): string {
  if (outcomes.length === 0) return "";
  const lines = outcomes.map(({ key: id, outcome: { roles, row } }) => {
    const refusal = judgeReplayPoolRefusal(replayFigures(row, ""));
    const share = row.sent === 0 ? "-" : `${((row.rejected / row.sent) * 100).toFixed(1)}%`;
    const median = row.median_case_settled_usd === null ? "-" : `$${row.median_case_settled_usd.toFixed(4)}`;
    const verdict = row.outcome !== "finished" ? `not trialed: ${row.outcome}${row.reason ? ` (${row.reason})` : ""}`
      : refusal === undefined ? "joins the pool" : `stays out: ${refusal}`;
    return `| ${id} | ${roles.join(", ")} | ${row.corpus} | ${row.sent} | ${share} | ${median} | ${verdict} |`;
  });
  return ["Judge replays (W1-T12421's direct lane) for the `shadow: auto` roles:", "",
    "| Model | Roles | Corpus | Cases sent | Rejected | Median $ per case | Pool |", "| --- | --- | --- | --- | --- | --- | --- |", ...lines].join("\n");
}

function zeroSpendFleetRefusal(row: { billing?: unknown; status?: unknown; refusal?: unknown; cashUsd?: unknown; cashHeldUsd?: unknown }): boolean {
  // Older bake-off rows included held reservations in cashUsd.
  return row.billing === "cash" && row.status === "partial" && row.refusal === "fleet"
    && row.cashUsd === 0 && (row.cashHeldUsd === undefined || row.cashHeldUsd === 0);
}

interface RecordedBakeoffReplay {
  key: string;
  runId: string;
  startedAt?: number;
  firstRow: number;
  zeroSpendFleetRefused: boolean;
  claimLaunchedAt?: number;
  claudeApiEnabled?: boolean;
  draftIncomplete?: boolean;
}

function ledgerRowTime(row: Record<string, unknown>): number {
  return Date.parse(typeof row.ts === "string" ? row.ts : "");
}

function nativeBakeoffRunStart(runId: unknown): number | undefined {
  // Native IDs carry the start even when an overlapping replay writes its rows late.
  const start = typeof runId === "string" ? Number(runId.match(/^BAKEOFF-(\d+)$/)?.[1]) : Number.NaN;
  return Number.isSafeInteger(start) ? start : undefined;
}

function bakeoffRunStart(row: Record<string, unknown>): number {
  return nativeBakeoffRunStart(row.run_id) ?? ledgerRowTime(row);
}

function ledgerProducer(host: unknown, pid: unknown): [string, number] | undefined {
  return typeof host === "string" && host.trim() !== "" && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
    ? [host, pid] : undefined;
}

function bakeoffProducerRun(row: Record<string, unknown>): string | undefined {
  const { run_id } = row;
  const producer = ledgerProducer(row.host, row.actor_pid);
  return typeof run_id === "string" && run_id.trim() !== "" && producer !== undefined
    ? JSON.stringify([run_id, ...producer]) : undefined;
}

function isBakeoffWorktree(row: Record<string, unknown>): boolean {
  return row.step === "worktree.add" && (row.task_id === "inbox-bakeoff" || row.lane === "inbox-bakeoff"
    || (typeof row.run_id === "string" && row.run_id.startsWith("BAKEOFF-")));
}

function nativeBakeoffWorktreeStart(row: Record<string, unknown>): number | undefined {
  if (row.step !== "worktree.add" || row.task_id !== "inbox-bakeoff" || row.lane !== "inbox-bakeoff") return undefined;
  return nativeBakeoffRunStart(row.run_id);
}

function legacyManualBakeoffWorktree(
  worktree: Record<string, unknown>,
  startedAt: number,
  rows: readonly Record<string, unknown>[],
): boolean {
  if (worktree.actor !== "unknown") return false;
  const worktreeAt = ledgerRowTime(worktree);
  if (!Number.isFinite(worktreeAt) || worktreeAt < startedAt) return false;
  const sameProducer = (row: Record<string, unknown>): boolean => row.host === worktree.host && row.actor_pid === worktree.actor_pid;
  const invocations = rows.filter((row) => row.step === "cli.invoked" && sameProducer(row))
    .map((row) => ({ row, at: ledgerRowTime(row) }));
  if (invocations.some(({ at }) => !Number.isFinite(at))) return false;
  const latest = invocations.filter(({ at }) => at <= worktreeAt).sort((a, b) => b.at - a.at)[0];
  if (latest === undefined) return false;
  const { row: invocation, at: invokedAt } = latest;
  const cliStart = typeof invocation.run_id === "string" ? Number(invocation.run_id.match(/^CLI-(\d+)$/)?.[1]) : Number.NaN;
  const argv = invocation.argv_shape;
  const sampleArgs = stringArray(argv) && (argv.length === 0 || (argv.length === 2 && argv[0] === "--sample" && argv[1] === "<arg>"));
  if (invocation.task_id !== "CLI" || invocation.actor !== "unknown" || invocation.verb !== "inbox-bakeoff"
    || !sampleArgs || !Number.isSafeInteger(cliStart) || cliStart > invokedAt || invokedAt > startedAt || invokedAt >= worktreeAt) return false;
  // The CLI opens one worktree. Producer changes and a second worktree leave the old receipt ambiguous.
  return rows.every((row) => {
    if (row === invocation || row === worktree || row.host !== worktree.host) return true;
    const child = row.step === "measurement_cadence.child";
    const ownsChildPid = child && (row.pid === worktree.actor_pid || row.previous_pid === worktree.actor_pid);
    const unknownBoot = row.step === "daemon.boot" && ledgerProducer(row.host, row.actor_pid) === undefined;
    const unknownChild = child && row.outcome !== "adopted" && ledgerProducer(row.host, row.pid) === undefined
      && ledgerProducer(row.host, row.previous_pid) === undefined;
    const boundary = unknownBoot || unknownChild
      || (sameProducer(row) && (row.step === "daemon.boot" || child || row.step === "cli.invoked" || isBakeoffWorktree(row)));
    if (!ownsChildPid && !boundary) return true;
    const at = ledgerRowTime(row);
    return Number.isFinite(at) && (at > worktreeAt || (!ownsChildPid && at < cliStart));
  });
}

function possibleCadenceWorktrees(rows: readonly Record<string, unknown>[]) {
  const provenManualRuns = new Set<string>();
  for (const row of rows) {
    // Only the manual command uses the preset IDs without an explicit model field.
    if (row.step !== "inbox.bakeoff" || row.model !== undefined
      || !BAKEOFF_CANDIDATES.some((candidate) => candidate.id === row.candidate && candidate.billing === row.billing)) continue;
    const producerRun = bakeoffProducerRun(row);
    if (producerRun !== undefined) provenManualRuns.add(producerRun);
  }
  return rows.filter(isBakeoffWorktree).flatMap((row) => {
    const producerRun = bakeoffProducerRun(row);
    if (producerRun !== undefined) {
      const nativeStart = nativeBakeoffWorktreeStart(row);
      if (nativeStart !== undefined && row.bakeoff_mode === "manual") return [];
      if (row.bakeoff_mode === undefined && (provenManualRuns.has(producerRun) || (nativeStart !== undefined
        && (row.actor === "operator_human" || row.actor === "operator_ai" || legacyManualBakeoffWorktree(row, nativeStart, rows))))) return [];
    }
    return [{ producerRun, startedAt: bakeoffRunStart(row) }];
  });
}

function isMeasurementChildLaunch(row: Record<string, unknown>): boolean {
  return row.step === "measurement_cadence.child" && row.task_id === "DAEMON" && row.lane === "daemon" && row.actor === "daemon"
    && (row.outcome === "started" || row.outcome === "restarted")
    && typeof row.run_id === "string" && /^MEASUREMENT-CADENCE-CHILD-\d+$/.test(row.run_id);
}

function measurementChildSurvived(
  launch: Record<string, unknown>,
  launchAt: number,
  receiptAt: number,
  boundaries: readonly Record<string, unknown>[],
  adoptions: readonly Record<string, unknown>[],
  reportedAt?: number,
): boolean {
  const transitions = boundaries.filter((row) => row !== launch).map((row) => ({ row, at: ledgerRowTime(row) }));
  if (transitions.some(({ at }) => !Number.isFinite(at))) return false;
  const afterLaunch = transitions.filter(({ at }) => at >= launchAt).sort((a, b) => a.at - b.at);
  // A post-report phase can bridge parent boots while the original child epoch remains uninterrupted.
  const finishedInEpoch = reportedAt !== undefined && reportedAt >= receiptAt
    && !afterLaunch.some(({ row, at }) => at <= reportedAt && row.step !== "daemon.boot");
  return afterLaunch.every(({ row, at }, index) => {
    if (at > receiptAt) return true;
    if (row.step !== "daemon.boot" || row.task_id !== "DAEMON" || row.lane !== "daemon" || row.actor !== "daemon"
      || ledgerProducer(row.host, row.actor_pid) === undefined || row.actor_pid === launch.pid
      || typeof launch.attempt !== "number" || !Number.isSafeInteger(launch.attempt) || launch.attempt < 1) return false;
    // The child may finish judging during startup sweeps, before its new parent can adopt it.
    const until = afterLaunch[index + 1]?.at ?? Number.POSITIVE_INFINITY;
    const receipts = adoptions.filter((receipt) => {
      const adoptedAt = ledgerRowTime(receipt);
      return receipt.actor_pid === row.actor_pid && adoptedAt > at && adoptedAt < until;
    });
    if (receipts.length === 0) return finishedInEpoch;
    return receipts.every((receipt) => receipt.task_id === "DAEMON" && receipt.lane === "daemon"
      && receipt.actor === "daemon" && receipt.run_id === launch.run_id && receipt.pid === launch.pid && receipt.attempt === launch.attempt);
  });
}

/** The parent passes its boot config and environment to the one-shot cadence child. */
function legacyCadenceBootBilling(
  launch: Record<string, unknown>,
  launchAt: number,
  boundaries: readonly Record<string, unknown>[],
): "api" | "subscription" | undefined {
  if (ledgerProducer(launch.host, launch.actor_pid) === undefined) return undefined;
  const boots = boundaries.filter((row) => row.step === "daemon.boot" && row.actor_pid === launch.actor_pid);
  if (boots.some((row) => !Number.isFinite(ledgerRowTime(row)))) return undefined;
  const latestAt = Math.max(...boots.map(ledgerRowTime).filter((at) => at <= launchAt));
  const latest = boots.filter((row) => ledgerRowTime(row) === latestAt);
  if (latest.length !== 1 || latest[0].actor !== "daemon" || latest[0].task_id !== "DAEMON" || latest[0].lane !== "daemon") return undefined;
  const mode = latest[0].billing_mode;
  return mode === "api" || mode === "subscription" ? mode : undefined;
}

function legacyCadenceReplayEvidence(
  rows: readonly Record<string, unknown>[],
  lastScores: ReadonlyMap<string, number>,
  completions: readonly MeasurementCadenceCompletion[],
) {
  const processHistory = new Map<string, { host: string; rows: Record<string, unknown>[] }>();
  const hostHistory = new Map<string, { boundaries: Record<string, unknown>[]; adoptions: Record<string, unknown>[] }>();
  for (const row of rows) {
    if ((row.step === "daemon.boot" || row.step === "measurement_cadence.child") && typeof row.host === "string") {
      const evidence = hostHistory.get(row.host) ?? { boundaries: [], adoptions: [] };
      if (row.step === "measurement_cadence.child" && row.outcome === "adopted") evidence.adoptions.push(row);
      else evidence.boundaries.push(row);
      hostHistory.set(row.host, evidence);
    }
    const producer = ledgerProducer(row.host, row.step === "measurement_cadence.child" ? row.pid : row.actor_pid);
    if (producer === undefined) continue;
    const key = JSON.stringify(producer);
    const history = processHistory.get(key) ?? { host: producer[0], rows: [] };
    history.rows.push(row);
    processHistory.set(key, history);
  }
  const completedRuns = new Set<string>();
  const completedCadences = new Set<string>();
  const cashExposure = new Map<string, string>();
  const claudeApiEnabled = new Set<string>();
  const draftClaimLaunches = new Map<string, number>();
  for (const { host, rows: history } of processHistory.values()) {
    const launches = history.filter(isMeasurementChildLaunch);
    if (launches.length === 0) continue;
    const judges = history.filter((row) => row.actor === "daemon" && row.task_id === JUDGE_REPLAY_SENDER && row.lane === "direct"
      && ((row.step === JUDGE_REPLAY_ANSWERED_STEP && typeof row.model === "string")
        || (row.step === JUDGE_REPLAY_FINISHED_STEP && typeof row.candidate === "string")));
    const measurements = history.filter((row) => row.step === KNOWLEDGE_MEASURED_STEP && row.actor === "daemon"
      && row.task_id === "knowledge-measurement" && row.lane === "measurement-cadence");
    const claudeScores = history.filter((row) => row.step === "inbox.bakeoff" && row.actor === "daemon"
      && row.task_id === "inbox-bakeoff" && row.lane === "inbox-bakeoff" && row.billing === "subscription"
      && typeof row.proposals === "number" && row.proposals > 0 && typeof row.syntheses === "number"
      && typeof row.candidate === "string" && (row.candidate === "incumbent" || row.candidate.startsWith("subscription:")));
    const worktrees = history.filter(isBakeoffWorktree);
    const { boundaries, adoptions } = hostHistory.get(host) ?? { boundaries: [], adoptions: [] };
    const localCompletions = host === hostname() ? completions : [];
    for (const worktree of worktrees) {
      const producerRun = bakeoffProducerRun(worktree);
      if (producerRun === undefined || worktree.actor !== "daemon" || typeof worktree.run_id !== "string"
        || !/^BAKEOFF-\d+$/.test(worktree.run_id)) continue;
      const scoreAt = lastScores.get(producerRun);
      const worktreeAt = ledgerRowTime(worktree);
      const started = bakeoffRunStart(worktree);
      if (!Number.isFinite(worktreeAt) || worktreeAt < started || scoreAt === undefined || !Number.isFinite(scoreAt) || scoreAt < worktreeAt) continue;
      const launchAt = Math.max(...launches.map(ledgerRowTime).filter((at) => Number.isFinite(at) && at <= started));
      const matchingLaunches = launches.filter((row) => ledgerRowTime(row) === launchAt);
      if (matchingLaunches.length !== 1) continue;
      const launch = matchingLaunches[0];
      const completion = localCompletions.find(({ runId, pid, attempt, startedAt }) => runId === launch.run_id
        && pid === launch.pid && attempt === launch.attempt && Date.parse(startedAt) <= launchAt);
      const reportedAt = completion && Date.parse(completion.reportedAt);
      const withinReplay = (receiptAt: number): boolean =>
        measurementChildSurvived(launch, launchAt, receiptAt, boundaries, adoptions, reportedAt) && worktrees.every((row) => {
          if (bakeoffProducerRun(row) === producerRun) return true;
          const at = ledgerRowTime(row);
          return Number.isFinite(at) && (at < launchAt || at > receiptAt);
        });
      const cadenceWorktree = nativeBakeoffWorktreeStart(worktree) !== undefined
        && (worktree.bakeoff_mode === undefined || worktree.bakeoff_mode === "cadence");
      if (cadenceWorktree && withinReplay(scoreAt)) {
        draftClaimLaunches.set(producerRun, launchAt);
        if (worktree.bakeoff_mode === undefined) {
          const mode = legacyCadenceBootBilling(launch, launchAt, boundaries);
          if (mode === "api") claudeApiEnabled.add(producerRun);
          // Legacy subscription scores also included API-key workers. Without proof that the
          // parent ran subscription-only, a Claude score from this child can hide paid usage.
          if (mode !== "subscription" && claudeScores.some((row) => {
            const at = ledgerRowTime(row);
            return bakeoffProducerRun(row) === producerRun && at >= worktreeAt && withinReplay(at);
          })) cashExposure.set(producerRun, worktree.run_id);
        }
      }
      const linkedJudges = judges.filter((judge) => {
        const judgeStart = typeof judge.run_id === "string"
          ? Number(judge.run_id.match(/^judge-replay-(\d+)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)?.[1]) : Number.NaN;
        const judgeAt = ledgerRowTime(judge);
        return judgeStart >= scoreAt && judgeAt >= judgeStart && withinReplay(judgeAt);
      });
      // The one-shot child writes this measurement only after the bake-off returns.
      const latestTrialAt = Math.max(scoreAt, ...linkedJudges.map(ledgerRowTime));
      const returned = cadenceWorktree && measurements.some((measurement) => {
        const measured = typeof measurement.run_id === "string"
          ? Number(measurement.run_id.match(/^KNOWLEDGE-MEASUREMENT-(\d+)$/)?.[1]) : Number.NaN;
        const receiptAt = ledgerRowTime(measurement);
        return measured >= latestTrialAt && receiptAt >= measured && withinReplay(receiptAt);
      });
      if (returned) completedCadences.add(producerRun);
      if (!returned && linkedJudges.length === 0) continue;
      completedRuns.add(producerRun);
      // Individual answers report settled spend. The corpus finish also reports unresolved holds.
      if (linkedJudges.some((judge) => (typeof judge.settled_usd === "number" && judge.settled_usd > 0)
        || (judge.step === JUDGE_REPLAY_FINISHED_STEP && typeof judge.held_usd === "number" && judge.held_usd > 0))) {
        cashExposure.set(producerRun, worktree.run_id);
      }
    }
  }
  return { completedRuns, completedCadences, cashExposure, draftClaimLaunches, claudeApiEnabled };
}

function scoredCashCadenceProgress(
  rows: readonly Record<string, unknown>[],
  incumbent: DeploymentBakeoffCandidate,
  completions: readonly MeasurementCadenceCompletion[],
) {
  // Cadence scores cash challengers in price-table order, then subscription challengers, one arm at a time.
  const models = Object.keys(OPENWEIGHT_PRICES);
  const order = new Map(models.map((model, index) => [`cash:${model}`, index]));
  const expectedArms = new Map<string, string[]>();
  const cadenceEfforts = ["low", "medium", "high"];
  const cashEfforts = ["off", ...cadenceEfforts];
  const deployed = models.map((model) => ({
    model, billing: "cash" as const, efforts: cadenceEfforts.filter((effort) => CASH_RESPONSES_DEPLOYMENTS[model]?.includes(effort) ?? true),
  }));
  for (const candidate of deploymentCandidates(deployed, incumbent).slice(1)) {
    const id = `cash:${candidate.model}`;
    const arms = expectedArms.get(id) ?? [];
    arms.push(candidate.id);
    expectedArms.set(id, arms);
  }
  const byRun = new Map<string, { lastDeployment: number; scores: Set<string> }>();
  const lastScores = new Map<string, number>();
  for (const row of rows) {
    if (row.step !== "inbox.bakeoff" || (row.billing !== "cash" && row.billing !== "subscription")
      || typeof row.model !== "string" || typeof row.candidate !== "string") continue;
    const id = `${row.billing}:${row.model}`;
    const efforts = row.billing === "cash" ? cashEfforts : cadenceEfforts;
    if (!efforts.some((effort) => row.candidate === `${id}:${effort}`)) continue;
    const producerRun = bakeoffProducerRun(row);
    if (producerRun === undefined) continue;
    // A retired challenger can still place its child's judge after the draft.
    if (row.actor === "daemon" && row.task_id === "inbox-bakeoff" && row.lane === "inbox-bakeoff" && row.model.trim() !== "") {
      lastScores.set(producerRun, Math.max(lastScores.get(producerRun) ?? 0, ledgerRowTime(row)));
    }
    const position = row.billing === "cash" ? order.get(id) : models.length;
    if (position === undefined) continue;
    const run = byRun.get(producerRun) ?? { lastDeployment: position, scores: new Set<string>() };
    run.lastDeployment = Math.max(run.lastDeployment, position);
    run.scores.add(row.candidate);
    byRun.set(producerRun, run);
  }
  const { completedRuns, completedCadences, cashExposure, draftClaimLaunches, claudeApiEnabled } =
    legacyCadenceReplayEvidence(rows, lastScores, completions);
  const passedDeployment = (producerRun: string, id: string): boolean => {
    if (completedRuns.has(producerRun)) return true;
    const run = byRun.get(producerRun);
    const position = order.get(id);
    if (!run || position === undefined) return false;
    const arms = expectedArms.get(id);
    return run.lastDeployment > position || (arms !== undefined && arms.every((arm) => run.scores.has(arm)));
  };
  return { passedDeployment, completedRuns, completedCadences, cashExposure, draftClaimLaunches, claudeApiEnabled };
}

/** Rebuild from the latest identified replay per deployment. An unidentified legacy row can
 * still seed a measured model, but cannot tie a refusal to another arm. */
function draftHistoryFromBakeoffRows(
  rows: readonly Record<string, unknown>[],
  keys: readonly string[],
  cadenceIncumbent?: DeploymentBakeoffCandidate,
  completions: readonly MeasurementCadenceCompletion[] = [],
): {
  measured: Set<string>;
  fleetRefused: Map<string, RecordedBakeoffReplay>;
  fleetRefusedWithCashExposure: Set<string>;
  passedDeployment?: (producerRun: string, id: string) => boolean;
} {
  const measured = new Set<string>();
  const fleetRefused = new Map<string, RecordedBakeoffReplay>();
  const fleetRefusedWithCashExposure = new Set<string>();
  const exposedRuns = new Set<string>();
  const exposedNativeIds = new Set<string>();
  // Legacy candidate names use a hyphen between the deployment and the effort.
  const longestKeysFirst = [...keys].sort((a, b) => b.length - a.length);
  const replaysByModel = new Map<string, Map<string, RecordedBakeoffReplay>>();
  for (const [index, row] of rows.entries()) {
    if (row.step !== "inbox.bakeoff" || row.status === "capacity_shortfall"
      || (row.billing !== "cash" && row.billing !== "subscription")) continue;
    const runId = typeof row.run_id === "string" && row.run_id.trim() !== "" ? row.run_id : undefined;
    const producerRun = cadenceIncumbent !== undefined ? bakeoffProducerRun(row) : undefined;
    if (cadenceIncumbent !== undefined && runId !== undefined && row.billing === "cash" && ((typeof row.cashUsd === "number" && row.cashUsd > 0)
      || (typeof row.cashHeldUsd === "number" && row.cashHeldUsd > 0))) {
      if (nativeBakeoffRunStart(runId) !== undefined) {
        exposedNativeIds.add(runId);
        exposedRuns.add(producerRun ?? runId);
      } else if (producerRun !== undefined) exposedRuns.add(producerRun);
    }
    const refused = zeroSpendFleetRefusal(row);
    const candidate = typeof row.candidate === "string" ? row.candidate : "";
    const id = typeof row.model === "string" ? `${row.billing}:${row.model}` : longestKeysFirst.find((id) => {
      const legacy = id.replace(":", "-");
      return id.startsWith(`${row.billing}:`) && (candidate === id || candidate.startsWith(`${id}:`)
        || candidate === legacy || candidate.startsWith(`${legacy}-`));
    });
    // Only cadence challenger IDs can explain the readiness claim in an existing state file.
    if (id === undefined || (cadenceIncumbent !== undefined && !candidate.startsWith(`${id}:`))) continue;
    if (!refused) measured.add(id);

    if (runId === undefined) continue;
    const timestamp = bakeoffRunStart(row);
    const replayKey = producerRun ?? runId;
    const replays = replaysByModel.get(id) ?? new Map<string, RecordedBakeoffReplay>();
    replaysByModel.set(id, replays);
    const replay: RecordedBakeoffReplay = replays.get(replayKey) ?? { key: replayKey, runId, firstRow: index, zeroSpendFleetRefused: false };
    if (Number.isFinite(timestamp)) replay.startedAt = Math.min(replay.startedAt ?? timestamp, timestamp);
    replay.zeroSpendFleetRefused ||= refused;
    replays.set(replayKey, replay);
  }
  const worktrees = cadenceIncumbent !== undefined ? possibleCadenceWorktrees(rows) : [];
  const progress = cadenceIncumbent !== undefined ? scoredCashCadenceProgress(rows, cadenceIncumbent, completions) : undefined;
  if (progress) for (const [producerRun, runId] of progress.cashExposure) {
    exposedRuns.add(producerRun);
    exposedNativeIds.add(runId);
  }
  for (const [id, replays] of replaysByModel) {
    const recorded = [...replays.values()];
    const dated = recorded.every((replay) => replay.startedAt !== undefined);
    recorded.sort((a, b) => {
      const startOrder = dated ? (a.startedAt ?? 0) - (b.startedAt ?? 0) : 0;
      return startOrder || a.firstRow - b.firstRow;
    });
    const latest = recorded.at(-1);
    if (latest?.zeroSpendFleetRefused !== true) continue;
    // A worktree can have sent a draft before its model's final score. Only scored progress settles it.
    const unresolved = worktrees.some(({ producerRun, startedAt }) => {
      if (producerRun !== undefined && progress?.passedDeployment(producerRun, id) === true) return false;
      return !Number.isFinite(startedAt) || latest.startedAt === undefined || startedAt >= latest.startedAt;
    });
    if (unresolved) continue;
    const completed = progress?.completedCadences.has(latest.key) === true;
    const claimLaunchedAt = completed ? undefined : progress?.draftClaimLaunches.get(latest.key);
    fleetRefused.set(id, { ...latest, claimLaunchedAt,
      draftIncomplete: claimLaunchedAt !== undefined && progress?.completedRuns.has(latest.key) === false,
      claudeApiEnabled: !completed && progress?.claudeApiEnabled.has(latest.key) === true });
    // A native ID can still match a paid row when either side lost its producer stamp.
    if (!completed && (exposedRuns.has(latest.key) || exposedRuns.has(latest.runId)
      || (latest.key === latest.runId && exposedNativeIds.has(latest.runId)))) fleetRefusedWithCashExposure.add(id);
    measured.delete(id);
  }
  return { measured, fleetRefused, fleetRefusedWithCashExposure, passedDeployment: progress?.passedDeployment };
}

async function readAuditedBakeoffLedger(
  stateDir: string,
  step: string | readonly string[],
  where?: (row: Record<string, unknown>) => boolean,
) {
  const unread = new Set<string>();
  const markUnread = (path: string): void => { unread.add(path); };
  const rows = await readLedgerUnionRecords(stateDir, {
    step, where, onUnreadDirectory: markUnread, onUnreadArchive: markUnread, onUnreadLive: markUnread,
    onMalformedRow: ({ path }) => markUnread(path),
  });
  return { rows, unread };
}

async function addLegacyBakeoffInvocations(stateDir: string, rows: Record<string, unknown>[]): Promise<void> {
  const producers = new Set<string>();
  for (const row of rows) {
    if (row.actor !== "unknown" || row.bakeoff_mode !== undefined || nativeBakeoffWorktreeStart(row) === undefined) continue;
    const producer = ledgerProducer(row.host, row.actor_pid);
    if (producer !== undefined) producers.add(JSON.stringify(producer));
  }
  if (producers.size === 0) return;
  const history = await readAuditedBakeoffLedger(stateDir, "cli.invoked", (row) => {
    const producer = ledgerProducer(row.host, row.actor_pid);
    return producer !== undefined && producers.has(JSON.stringify(producer));
  });
  if (history.unread.size === 0) for (const row of history.rows) rows.push(row);
}

const INTERRUPTED_BAKEOFF_PREFIX = "Deployment bake-off interrupted for ";
const INTERRUPTED_BAKEOFF_SUFFIX = ". No completed table is available. Re-run manually to measure it; routing is unchanged.";

async function publishedInterruptedBakeoffClaims(stateDir: string): Promise<Set<string>[] | undefined> {
  const registryPath = join(stateDir, "inbox-proposals.json");
  let raw: string | undefined;
  try { raw = await readFile(registryPath, "utf8"); }
  catch (error) {
    // A shard-only registry can lack its blob. Other read faults keep mixed-spend claims protected.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  const blob = parseProposalRegistryResult(raw);
  if (blob.kind === "fault" || raw === "") return undefined;
  const byId = new Map<string, Proposal>();
  if (blob.kind === "ok") for (const proposal of blob.proposals) {
    if (typeof proposal?.id !== "string" || typeof proposal.summary !== "string") return undefined;
    byId.set(proposal.id, proposal);
  }
  try {
    const shards = await createProposalShardReader(proposalShardDir(registryPath)).refresh();
    for (const { proposal } of shards.values()) byId.set(proposal.id, proposal);
  } catch (error) {
    const kind = error instanceof Error ? error.name : "unknown error";
    process.stderr.write(`bake-off: proposal shards are unreadable (${kind}). Keeping cash-exposed claims.\n`);
    return undefined;
  }
  const cards: Set<string>[] = [];
  for (const { id, summary } of byId.values()) {
    if (typeof summary !== "string") return undefined;
    if (!/^bakeoff:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
      || !summary.startsWith(INTERRUPTED_BAKEOFF_PREFIX) || !summary.endsWith(INTERRUPTED_BAKEOFF_SUFFIX)) continue;
    const claims = summary.slice(INTERRUPTED_BAKEOFF_PREFIX.length, -INTERRUPTED_BAKEOFF_SUFFIX.length);
    cards.push(new Set(claims.split(", ")));
  }
  return cards;
}

function unclaim(keys: readonly string[], trialed: readonly string[], digests?: Record<string, string>): string[] {
  const removed = new Set(keys);
  if (digests !== undefined) for (const id of removed) delete digests[id];
  return trialed.filter((id) => !removed.has(id));
}

function checkpointClaims(
  keys: readonly string[],
  trialed: readonly string[],
  digests: Readonly<Record<string, string>>,
  replayedAt?: Readonly<Record<string, string>>,
): TrialClaimCheckpoint[] {
  const measured = new Set(trialed);
  return keys.map((id) => ({ id, trialed: measured.has(id), digest: digests[id], replayedAt: replayedAt?.[id] }));
}

function restoreClaims(
  previous: readonly TrialClaimCheckpoint[],
  trialedKeys: readonly string[],
  digests: Record<string, string>,
  replayedAt?: Record<string, string>,
): string[] {
  const trialed = new Set(trialedKeys);
  for (const checkpoint of previous) {
    const { id, digest, replayedAt: started } = checkpoint;
    if (checkpoint.trialed) trialed.add(id);
    else trialed.delete(id);
    if (digest === undefined) delete digests[id];
    else digests[id] = digest;
    if (replayedAt !== undefined) {
      if (started === undefined) delete replayedAt[id];
      else replayedAt[id] = started;
    }
  }
  return [...trialed];
}

/** Claim first and persist possible spend before any paid request can be sent. */
export async function runDeploymentBakeoff(input: DeploymentBakeoffInput): Promise<Proposal[]> {
  let lock;
  try { lock = acquireDrainLock(join(input.stateDir, "bakeoff-trialed.lock")); }
  catch (error) {
    // A named lock-contention result means another sweep owns this trial; skip without spending.
    if (error instanceof DrainLockError) return [];
    throw error;
  }
  try {
    const path = join(input.stateDir, "bakeoff-trialed.json");
    const missing = !existsSync(path);
    const state = readBakeoffTrialState(input.stateDir);
    const save = () => writeAtomic(path, JSON.stringify(state));
    const publish = (): Proposal => {
      const pending = state.pending!;
      const proposal = pending.proposal ?? { id: pending.id,
        summary: `${INTERRUPTED_BAKEOFF_PREFIX}${pending.models.join(", ")}${INTERRUPTED_BAKEOFF_SUFFIX}`,
        evidenceAnchors: [] };
      // An interrupted run may have spent after the last refusal. Legacy pending lists combine both lanes.
      const reconciliation = state.draftFleetRefusalReconciliation;
      const protectedDrafts = reconciliation === true ? [] : (pending.recovery?.inboxKeys ?? pending.models)
        .filter((id) => id.startsWith("cash:") && state.trialed.includes(id));
      if (protectedDrafts.length > 0) {
        state.draftFleetRefusalReconciliation = [...new Set([...(Array.isArray(reconciliation) ? reconciliation : []), ...protectedDrafts])];
      }
      // Persist the decision and any exclusion before Inbox publication can fail or be interrupted.
      if (!pending.proposal || protectedDrafts.length > 0) {
        pending.proposal = proposal;
        save();
      }
      updateProposalRegistry(join(input.stateDir, "inbox-proposals.json"), (current) =>
        current.some((p) => p.id === proposal.id) ? null : [...current, proposal]);
      delete state.pending;
      save();
      return proposal;
    };
    if (state.pending) {
      const { recovery, proposal, id } = state.pending;
      if (!recovery || proposal || recovery.cashReservationObserved) return [publish()];
      const { inboxKeys, judgeKeys, previousInbox, previousJudges } = recovery;
      // A pre-checkpoint claim can have overwritten either lane's last completed digest.
      if ((inboxKeys.length > 0 && previousInbox === undefined) ||
        (judgeKeys.length > 0 && previousJudges === undefined) ||
        !(await bakeoffHasNoCashReservation(input.stateDir, id, recovery.since))) return [publish()];
      if (previousInbox && previousInbox.length > 0) {
        state.trialed = restoreClaims(previousInbox, state.trialed, state.readinessDigests ??= {});
      }
      if (previousJudges && previousJudges.length > 0) {
        state.judgeTrialed = restoreClaims(previousJudges, state.judgeTrialed ?? [],
          state.judgeDigests ??= {}, state.judgeReplayedAt ??= {});
      }
      delete state.pending;
      save();
      return [];
    }
    if (!input.replay && !input.judgeReplay) return [];
    const reconciliation = state.draftFleetRefusalReconciliation;
    if (missing) {
      const history = readLedgerUnionRecordsSync(input.stateDir, { step: "inbox.bakeoff", refuseIncomplete: true });
      if (!history.ok) throw new Error(`bake-off ledger history is unreadable; refusing to spend: ${history.unread.join(", ")}`);
      state.trialed = [...draftHistoryFromBakeoffRows(history.rows, input.deployed.map(key)).measured];
      state.draftFleetRefusalReconciliation = true;
    } else if (input.replay && reconciliation !== true) {
      if (state.trialed.some((id) => id.startsWith("cash:"))) {
        const { rows, unread } = await readAuditedBakeoffLedger(input.stateDir,
          ["inbox.bakeoff", "worktree.add", "measurement_cadence.child", "daemon.boot", JUDGE_REPLAY_ANSWERED_STEP, JUDGE_REPLAY_FINISHED_STEP, KNOWLEDGE_MEASURED_STEP]);
        if (unread.size > 0) throw new Error(`bake-off ledger history is unreadable; refusing to spend: ${[...unread].join(", ")}`);
        await addLegacyBakeoffInvocations(input.stateDir, rows);
        const completions = await input.readCadenceCompletions?.(input.stateDir);
        const history = draftHistoryFromBakeoffRows(rows, [...new Set([...state.trialed, ...input.deployed.map(key)])], input.incumbent, completions);
        const protectedDrafts = new Set(reconciliation);
        const subscriptionClaims = state.trialed.filter((id) => id.startsWith("subscription:"));
        const heldJudges = new Set(state.judgeTrialed);
        const judgeKeys = new Set([...heldJudges, ...Object.keys(state.judgeReplayedAt ?? {})]);
        const judgeClaims = [...judgeKeys].map((id) => ({
          id, held: heldJudges.has(id), at: Date.parse(state.judgeReplayedAt?.[id] ?? ""),
        }));
        const possiblyExposed = [...history.fleetRefused].flatMap(([id, replay]) => {
          const exposed = history.fleetRefusedWithCashExposure.has(id);
          const launchedAt = replay.claimLaunchedAt;
          // A later replay can overwrite the judge stamp or drop membership. A held key can lack a readable stamp.
          const judges = launchedAt === undefined ? [] : judgeClaims.filter(({ at, held }) => Number.isFinite(at) ? at >= launchedAt : held);
          const claudeClaims = replay.claudeApiEnabled ? subscriptionClaims : [];
          return exposed || judges.length > 0 || claudeClaims.length > 0 || replay.draftIncomplete
            ? [{ id, exposed, judges, claudeClaims, replay }] : [];
        });
        if (possiblyExposed.length > 0) {
          const interrupted = await publishedInterruptedBakeoffClaims(input.stateDir);
          for (const { id, exposed, judges, claudeClaims, replay } of possiblyExposed) {
            // The same card can name a cash draft that reached transport before its next score.
            if (interrupted === undefined || interrupted.some((claims) => claims.has(id)
              && (exposed || judges.some((judge) => claims.has(judge.id)) || claudeClaims.some((claim) => claims.has(claim))
                || (replay.draftIncomplete && [...claims].some((claim) => claim !== id && /^cash:\S+$/.test(claim)
                  && history.passedDeployment?.(replay.key, claim) === false))))) protectedDrafts.add(id);
          }
        }
        const retry = state.trialed.filter((id) => history.fleetRefused.has(id) && !protectedDrafts.has(id));
        state.trialed = unclaim(retry, state.trialed, state.readinessDigests);
      }
      state.draftFleetRefusalReconciliation = true;
    }
    state.trialed = [...new Set(state.trialed)];
    state.readinessDigests ??= {};
    for (const model of input.deployed) {
      if (state.trialed.includes(key(model)) && model.readinessDigest && state.readinessDigests[key(model)] === undefined)
        state.readinessDigests[key(model)] = model.readinessDigest;
    }
    // W1-T12422: a decision model gets the judge replay only; a cash deployment gets both; Foundry Claude neither.
    const models = input.replay ? findUntrialedModels(input.deployed.filter((model) => model.billing !== "decisions"), state.trialed, state.readinessDigests) : [];
    state.judgeTrialed ??= [];
    state.judgeDigests ??= {};
    const judgeable = input.deployed.filter((model) => model.billing !== "subscription" && !isFoundryClaudeDeployment(model.model))
      .map((model) => judgeKeyed(model, input.judgeReplayKey));
    const clock = input.clock ?? systemClock;
    const nowMs = clock.now();
    const untrialed = input.judgeReplay ? findUntrialedModels(judgeable, state.judgeTrialed, state.judgeDigests) : [];
    const judged = input.judgeReplay ? [...untrialed, ...staleJudgeModels(judgeable, input, state, nowMs)
      .filter((model) => !untrialed.some((u) => key(u) === key(model)))] : [];
    if (models.length === 0 && judged.length === 0) {
      save();
      return [];
    }
    const ids = models.map(key);
    const judgedIds = judged.map(key);
    const previousInbox = checkpointClaims(ids, state.trialed, state.readinessDigests);
    const previousJudges = checkpointClaims(judgedIds, state.judgeTrialed, state.judgeDigests, state.judgeReplayedAt);
    const startedAt = clock.iso();
    if (judgedIds.length > 0) {
      state.judgeReplayedAt ??= {};
      for (const id of judgedIds) state.judgeReplayedAt[id] = startedAt;
    }
    const id = `bakeoff:${randomUUID()}`;
    state.trialed = [...new Set([...state.trialed, ...ids])];
    for (const model of models) if (model.readinessDigest) state.readinessDigests[key(model)] = model.readinessDigest;
    state.judgeTrialed = [...new Set([...state.judgeTrialed, ...judgedIds])];
    for (const model of judged) if (model.readinessDigest) state.judgeDigests[key(model)] = model.readinessDigest;
    const recovery = { inboxKeys: ids, judgeKeys: judgedIds, previousInbox, previousJudges, since: startedAt, cashReservationObserved: false };
    state.pending = { id, models: [...new Set([...ids, ...judgedIds])], recovery };
    save();
    let fenceWritten = false;
    const recordReservation = (requestId: string): void => {
      if (fenceWritten) return;
      // The state fence outlives rotation. Write it before the ledger and before the provider can be called.
      recovery.cashReservationObserved = true;
      save();
      appendLedger(ledgerLivePath(input.stateDir), {
        step: BAKEOFF_CASH_RESERVED_STEP, run_id: id, task_id: "inbox-bakeoff", request_id: requestId,
      });
      fenceWritten = true;
    };
    let skippedDrafts: string[] = [];
    const skippedJudges: string[] = [];
    let summary: string;
    try {
      const candidates = deploymentCandidates(models, input.incumbent);
      const replay = input.replay;
      const rows = models.length > 0 && replay
        ? await withCashReservationObserver(recordReservation, () => replay(candidates))
        : [];
      // A zero-spend fleet refusal leaves that deployment eligible even if another effort ran.
      const rowsByCandidate = new Map(rows.map((row) => [row.candidate, row]));
      skippedDrafts = models.filter((model) => {
        const arms = candidates.filter((c) => c.id.startsWith(`${key(model)}:`)).map((c) => rowsByCandidate.get(c.id));
        return arms.some((row) => row !== undefined && zeroSpendFleetRefusal(row))
          || (arms.length > 0 && arms.every((row) => row?.status === "capacity_shortfall"));
      }).map(key);
      // W1-T10858: an open-weight arm is marked not eligible to lead until Azure's bill reconciles with its list price.
      const eligibility = models.length === 0 ? "" : invoiceLeadEligibility(rows, await readNewestInvoiceVerdictsAsync(input.stateDir));
      // W1-T12422: one replay at a time; a 429 or a budget stop leaves the model untrialed for a later pass.
      const replays: Array<{ key: string; outcome: JudgeReplayOutcome }> = [];
      for (const model of judged) {
        const outcomes = await withCashReservationObserver(recordReservation, () => input.judgeReplay!(model));
        for (const outcome of outcomes) {
          replays.push({ key: key(model), outcome });
          if (outcome.row.outcome === "finished") {
            for (const role of outcome.roles) recordJudgeReplayFigures(input.stateDir, role, key(model), replayFigures(outcome.row, systemClock.iso()));
          }
        }
        if (outcomes.some((o) => o.row.outcome === "stopped" && RETRIED_STOPS.has(o.row.reason ?? ""))) {
          skippedJudges.push(key(model));
        }
      }
      const inbox = models.length === 0 ? "" : `${renderBakeoff(rows)}${eligibility ? `\n\n${eligibility}` : ""}`;
      const judgeTable = renderJudgeReplays(replays);
      summary = `Deployment bake-off for ${[...new Set([...ids, ...judgedIds])].join(", ")}. Compare the new models and thinking levels with the incumbent; the operator picks. Routing is unchanged.\n\n${[inbox, judgeTable].filter(Boolean).join("\n\n")}`;
    } catch (error) {
      // Preserve the provider or replay failure verbatim in the operator-facing proposal.
      summary = `Deployment bake-off failed for ${ids.join(", ")}: ${String(error)}. No completed table is available. Re-run manually to measure it; routing is unchanged.`;
    }
    // A later reservation can save the in-progress claim. Settle skips with the terminal proposal.
    state.trialed = unclaim(skippedDrafts, state.trialed, state.readinessDigests);
    state.judgeTrialed = unclaim(skippedJudges, state.judgeTrialed, state.judgeDigests);
    state.pending.proposal = { id, summary, evidenceAnchors: [] };
    save();
    return [publish()];
  } finally { lock.release(); }
}
