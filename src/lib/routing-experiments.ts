import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type WorkerProviderId } from "./config.js";
import { fixedClock, systemClock } from "./clock.js";
import { normalQuantile, twoProportionSampleSize } from "./eval-card.js";
import { writeAtomic } from "./fs-race-safe.js";
import { isMergedLedgerRow } from "./ledger-carry.js";
import { readLedgerUnionRecords } from "./ledger-union.js";
import { seededRandom, seedOf } from "./knowledge-value.js";
import { wilsonInterval } from "./model-drift.js";
import { mergeCashRequestEfforts, summarizeCashRequestEfforts, type CashRequestEffortEvidence } from "./cash-request-effort.js";

export interface RoutingDrawKey {
  unit: "spawn" | "task";
  taskId: string;
  attempt: string;
  point: string;
}

export interface RoutingDrawSeed extends RoutingDrawKey {
  order?: readonly WorkerProviderId[];
}

export function routingDrawSeed(key: RoutingDrawKey): number {
  return seedOf(["routing-draw/v1", key.unit, key.taskId, key.attempt, key.point].join("\u0000"));
}

export function routingDrawValue(key: RoutingDrawKey): { value: number; seed: string } {
  const seed = routingDrawSeed(key);
  return { value: seededRandom(seed)(), seed: seed.toString(16).padStart(8, "0") };
}

/**
 * Live routing experiments (operator ruling 2026-09-24, DECISIONS.md). An assignment joins an
 * experiment only when the auction could genuinely have picked EITHER arm: both providers were
 * eligible and the codex arm was serving the experiment's model. Headroom still weighs the served
 * provider; the task alone fixes the assigned arm (W1-T4617), so a retry never re-randomises it.
 */
export interface RoutingExperiment {
  id: string;
  capability: string;
  effort: string;
  /** provider -> arm label. */
  arms: Partial<Record<WorkerProviderId, string>>;
  /** Concrete Claude treatment. An alias changing models starts another experiment epoch. */
  claudeModel: RegExp;
  codexModel: RegExp;
  startedOn: string;
  revisitOn: string;
  /** Daily review starts at revisitOn; sample sufficiency remains a separate condition. */
  reviewCadence?: "daily";
  /** Fewer tasks than this in either arm is reported as an insufficient sample, never a verdict. */
  minTasksPerArm: number;
  decision: { minimumDifference: number; power: number; confidence: number; stopOn: string };
}

function solVsSonnetEpochs(arm: string, codexModel: RegExp, startedOn: string): RoutingExperiment[] {
  return ["claude-sonnet-5-5", "claude-sonnet-5"].map((model) => ({
    id: `${arm}-vs-${model === "claude-sonnet-5-5" ? "sonnet55" : "sonnet5"}`,
    capability: "balanced", effort: "high",
    arms: { claude: "sonnet", codex: arm },
    claudeModel: new RegExp(`^${model}$`), codexModel,
    startedOn, revisitOn: startedOn, reviewCadence: "daily" as const, minTasksPerArm: 20,
    decision: { minimumDifference: 0.1, power: 0.8, confidence: 0.95, stopOn: "2026-12-10" },
  }));
}

export const ROUTING_EXPERIMENTS: readonly RoutingExperiment[] = [
  {
    id: "sol-vs-sonnet",
    capability: "balanced",
    effort: "high",
    arms: { claude: "sonnet", codex: "sol" },
    claudeModel: /^claude-sonnet-5$/,
    codexModel: /^gpt-6-sol$/,
    startedOn: "2026-09-24",
    revisitOn: "2026-10-08",
    // W1-T3570's admission bar for a cash lane, reused so both trials read against one standard.
    minTasksPerArm: 20,
    decision: { minimumDifference: 0.1, power: 0.8, confidence: 0.95, stopOn: "2026-12-10" },
  },
  {
    id: "sol-vs-sonnet55",
    capability: "balanced",
    effort: "high",
    arms: { claude: "sonnet", codex: "sol" },
    claudeModel: /^claude-sonnet-5-5$/,
    codexModel: /^gpt-6-sol$/,
    startedOn: "2026-09-29",
    revisitOn: "2026-10-13",
    minTasksPerArm: 20,
    decision: { minimumDifference: 0.1, power: 0.8, confidence: 0.95, stopOn: "2026-12-10" },
  },
  // Each concrete Sol starts its own epoch against both Sonnets, read against one standard (W1-T13445).
  ...solVsSonnetEpochs("sol61", /^gpt-6\.1-sol$/, "2026-10-02"),
  ...solVsSonnetEpochs("sol62", /^gpt-6\.2-sol$/, "2026-11-17"),
  ...["low", "medium", "high"].map((effort) => ({
    id: `haiku55-vs-luna6-${effort}`, capability: "economy", effort,
    arms: { claude: "haiku55", codex: "luna6" },
    claudeModel: /^claude-haiku-5-5$/, codexModel: /^gpt-6-luna$/,
    startedOn: "2026-10-07", revisitOn: "2026-10-07", reviewCadence: "daily" as const,
    minTasksPerArm: 20,
    decision: { minimumDifference: 0.1, power: 0.8, confidence: 0.95, stopOn: "2026-12-10" },
  })),
];

type CodexArm = "control" | "paid";

export const CODEX_BALANCED_TRIAL_VERSION = "codex-balanced-trial-v1";
export const CODEX_BALANCED_TREATMENT_MODEL = "gpt-6.1-terra";
export const CODEX_BALANCED_ASSIGNMENT_METHOD = "sha256(benchmark-aa-allocation-v1, seed, taskId) parity";
const TRIAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** PRIMARY CONTROL: the v1 A/A receipt validity window used by the paid-pilot receipt validator. */
const CODEX_AA_RECEIPT_MAX_AGE_MS = 24 * 3_600_000;
export const hashCodexBalancedTrial = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The routing fields in the immutable registration written by benchmark-aa balanced. */
interface CodexTrialRegistration {
  version: typeof CODEX_BALANCED_TRIAL_VERSION;
  trialId: string;
  lead: string;
  digest: string;
  registeredAt: string;
  cash: { windowMs: number; subscriptionUsd: number };
  assignment: { unit: "task"; method: typeof CODEX_BALANCED_ASSIGNMENT_METHOD; allocation: Record<CodexArm, number> };
  aa: { receipt: { version: string; trialId: string; asOf: string; verdict: string; reportHash: string;
    stackHash: string; allocationReceiptHash: string } };
  pilotRequest: { pilotId: string; approval: { reference: string }; design: string; paired: unknown; reviewerReplay?: unknown;
    assignmentSeed: string; arms: Record<CodexArm, { provider: string; model: string; effort: string }>;
    population: { taskId: string }[] };
}

function readTrialJson<T extends object = Row>(path: string): T | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as T : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function readCodexBalancedTrialProtocols(stateDir: string): CodexTrialRegistration[] {
  let entries: string[];
  try { entries = readdirSync(stateDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const protocols: CodexTrialRegistration[] = [];
  for (const name of entries) {
    if (!name.startsWith(CODEX_BALANCED_TRIAL_VERSION + ".") || !name.endsWith(".json")) continue;
    const trialId = name.slice(CODEX_BALANCED_TRIAL_VERSION.length + 1, -5);
    if (!TRIAL_ID.test(trialId)) continue;
    const protocol = readTrialJson<CodexTrialRegistration>(join(stateDir, name));
    if (!protocol) continue;
    const { digest, ...body } = protocol;
    const request = protocol.pilotRequest;
    const control = request?.arms?.control;
    const paid = request?.arms?.paid;
    if (digest !== hashCodexBalancedTrial(body) || protocol.version !== CODEX_BALANCED_TRIAL_VERSION || protocol.trialId !== trialId
      || typeof protocol.lead !== "string" || !protocol.lead.endsWith("-sol")
      || typeof protocol.cash?.windowMs !== "number" || !Number.isFinite(protocol.cash.windowMs)
      || protocol.cash.windowMs <= 0 || protocol.cash.subscriptionUsd !== 0
      || protocol.assignment?.unit !== "task" || protocol.assignment.method !== CODEX_BALANCED_ASSIGNMENT_METHOD
      || protocol.assignment.allocation?.control !== 0.5 || protocol.assignment.allocation.paid !== 0.5
      || request?.pilotId !== trialId || request.approval?.reference !== "#7418" || request.design !== "unpaired"
      || request.paired !== null || request.reviewerReplay !== undefined
      || typeof request.assignmentSeed !== "string" || request.assignmentSeed === "" || !Array.isArray(request.population)
      || control?.provider !== "codex" || control.model !== protocol.lead || !["low", "medium"].includes(control.effort)
      || paid?.provider !== "codex" || paid.model !== CODEX_BALANCED_TREATMENT_MODEL || paid.effort !== control.effort) continue;
    protocols.push(protocol);
  }
  return protocols;
}

function guardrailPath(stateDir: string, digest: string): string {
  return join(stateDir, CODEX_BALANCED_TRIAL_VERSION + "." + digest + ".guardrail");
}

function codexBalancedTrialActive(stateDir: string, protocol: CodexTrialRegistration, now: number): boolean {
  const start = Date.parse(protocol.registeredAt);
  if (!(now >= start && now < start + protocol.cash.windowMs)
    || lstatSync(guardrailPath(stateDir, protocol.digest), { throwIfNoEntry: false }) !== undefined) return false;
  const cited = protocol.aa?.receipt;
  if (typeof cited?.trialId !== "string" || !TRIAL_ID.test(cited.trialId)) return false;
  const age = now - Date.parse(cited.asOf);
  if (!(age >= 0 && age <= CODEX_AA_RECEIPT_MAX_AGE_MS)) return false;
  const report = readTrialJson(join(stateDir, "benchmark-aa-prospective", cited.trialId,
    "calibration-receipt." + cited.trialId + ".json"));
  if (!report) return false;
  const { receipt, ...body } = report;
  const observed = receipt as (Partial<typeof cited> & { state?: string; winnerDeclared?: boolean }) | undefined;
  return body.version === "benchmark-aa-v1" && observed?.version === "benchmark-aa-receipt-v1"
    && cited.version === observed.version && observed.trialId === cited.trialId && observed.asOf === cited.asOf
    && observed.state === "observed" && observed.verdict === "no-integrity-concern-detected" && observed.verdict === cited.verdict
    && observed.winnerDeclared === false && observed.reportHash === cited.reportHash && observed.reportHash === hashCodexBalancedTrial(body)
    && observed.stackHash === cited.stackHash && observed.allocationReceiptHash === cited.allocationReceiptHash;
}

export function latchCodexBalancedGuardrail(stateDir: string, digest: string, reason: string): void {
  try { writeFileSync(guardrailPath(stateDir, digest), reason + "\n", { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export interface CodexRoutingExperiment {
  id: string;
  kind: "codex-vs-codex";
  capability: "balanced";
  effort: string;
  arms: Record<CodexArm, { provider: "codex"; model: RegExp; modelId: string }>;
  seed: string;
  allocation: CodexTrialRegistration["assignment"]["allocation"];
}

export function codexRoutingExperiment(protocol: CodexTrialRegistration): CodexRoutingExperiment {
  const pin = (id: CodexArm) => {
    const { model } = protocol.pilotRequest.arms[id];
    const escaped = model.replace(/[$.*+?^{}()|[\]\\]/g, "\\$&");
    return { provider: "codex" as const, model: new RegExp("^" + escaped + "$"), modelId: model };
  };
  return {
    id: `codex-balanced:${protocol.trialId}:${protocol.digest}`, kind: "codex-vs-codex",
    capability: "balanced", effort: protocol.pilotRequest.arms.control.effort,
    arms: { control: pin("control"), paid: pin("paid") },
    seed: protocol.pilotRequest.assignmentSeed, allocation: protocol.assignment.allocation,
  };
}

export const SOL_MODEL_TRIAL_ID = "sol62-vs-sol61";
const SOL_MODEL_TRIAL_TASK = "W1-T13447";
const SOL_MODEL_TRIAL_HORIZON_DAYS = 90;
const SOL_MODEL_CAPABILITIES: readonly string[] = ["balanced", "frontier"];
const SOL_MODEL_EFFORTS: readonly string[] = ["low", "medium", "high"];
export const SOL_MODEL_ARMS = {
  sol62: { provider: "codex", model: /^gpt-6\.2-sol$/, modelId: "gpt-6.2-sol" },
  sol61: { provider: "codex", model: /^gpt-6\.1-sol$/, modelId: "gpt-6.1-sol" },
} as const;
export type SolModelArm = keyof typeof SOL_MODEL_ARMS;
export interface SolModelExperiment {
  id: typeof SOL_MODEL_TRIAL_ID;
  kind: CodexRoutingExperiment["kind"];
  arms: typeof SOL_MODEL_ARMS;
  startedOn: string;
  decision: RoutingExperiment["decision"];
}

export function routingDayValid(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day))
    && fixedClock(Date.parse(day)).iso().slice(0, 10) === day;
}

export function solModelExperiment(startedOn: string): SolModelExperiment {
  if (!routingDayValid(startedOn)) throw new Error(`invalid ${SOL_MODEL_TRIAL_ID} start day: ${startedOn}`);
  const stopOn = fixedClock(Date.parse(startedOn) + SOL_MODEL_TRIAL_HORIZON_DAYS * 86_400_000).iso().slice(0, 10);
  return { id: SOL_MODEL_TRIAL_ID, kind: "codex-vs-codex", arms: SOL_MODEL_ARMS, startedOn,
    decision: { minimumDifference: 0.1, power: 0.8, confidence: 0.95, stopOn } };
}

const solModelRegistrationPath = (stateDir: string) => join(stateDir, `${SOL_MODEL_TRIAL_ID}.registration.json`);

export function readSolModelExperiment(stateDir: string): SolModelExperiment | undefined {
  const registration = readTrialJson(solModelRegistrationPath(stateDir));
  const startedOn = registration?.startedOn;
  return registration?.id === SOL_MODEL_TRIAL_ID && typeof startedOn === "string" && routingDayValid(startedOn)
    ? solModelExperiment(startedOn) : undefined;
}

/** The cadence joins the filed task's PR to a GitHub terminal observation, even when the sweep itself owns the row. */
export function registerSolModelExperiment(stateDir: string, rows: readonly Row[], today: string): SolModelExperiment | undefined {
  const registered = readSolModelExperiment(stateDir);
  if (registered) return registered;
  const pulls = new Set(rows.filter(row => row.task_id === SOL_MODEL_TRIAL_TASK
    && (row.step === "pr.opened" || row.step === "verdict.merged")).map(row => str(row.pr_url)).filter(Boolean));
  const first = rows.flatMap(row => {
    if (row.step !== "pr.terminal" || row.state !== "merged" || !pulls.has(str(row.pr_url))) return [];
    const at = Date.parse(str(row.merged_at) ?? "");
    return Number.isFinite(at) ? [fixedClock(at).iso().slice(0, 10)] : [];
  }).sort()[0];
  if (!first || first > today) return undefined;
  writeAtomic(solModelRegistrationPath(stateDir), JSON.stringify({ id: SOL_MODEL_TRIAL_ID, startedOn: first }) + "\n");
  return solModelExperiment(first);
}

/** `fixLearnerReread`: the fix learner's own Codex re-read, never the operator's console preference (W1-T13447 review). */
export type SolModelExclusion = "genericUnit" | "terraProtocol" | "terraProtocolUnreadable" | "economy"
  | "cash" | "claude" | "outsideSolSeat" | "operatorPreference" | "switchback" | "fixLearnerReread";
/** Every reason is counted; the learner's re-read appears only once one happened, since the stand-aside makes it rare. */
export type SolModelExclusionCounts = Record<Exclude<SolModelExclusion, "fixLearnerReread">, number> & { fixLearnerReread?: number };

export function solModelSeatExclusion(input: {
  stateDir: string; taskId?: string; capability?: string; effort?: string; currentSol?: string; nowMs: number;
}): SolModelExclusion | undefined {
  if (input.capability === "economy") return "economy";
  if (!SOL_MODEL_CAPABILITIES.includes(input.capability ?? "") || !SOL_MODEL_EFFORTS.includes(input.effort ?? "")) return "outsideSolSeat";
  if (!experimentTaskIdentity(input.taskId)) return "genericUnit";
  if (input.capability !== "balanced" || input.effort === "high") return undefined;
  try {
    return readCodexBalancedTrialProtocols(input.stateDir).some(protocol =>
      protocol.lead === input.currentSol && protocol.pilotRequest.arms.control.effort === input.effort
      && codexBalancedTrialActive(input.stateDir, protocol, input.nowMs)) ? "terraProtocol" : undefined;
  } catch (error) {
    console.error("codex balanced trial state unreadable", (error as NodeJS.ErrnoException).code ?? "unknown");
    return "terraProtocolUnreadable";
  }
}

export interface CodexExperimentAssignment {
  id: string;
  trialId: string;
  protocolDigest: string;
  unit: "task";
  assignedArm: CodexArm;
  assignedProbability: number;
  assignedModel: string;
  seed: string;
}

export interface SolModelAssignment {
  id: typeof SOL_MODEL_TRIAL_ID;
  unit: "task";
  assignedArm: SolModelArm;
  assignedProbability: number;
  assignedModel: string;
  seed: string;
}

/** What the Codex model selection decided for the Sol trial; the spawn writes it to the ledger once. */
export type SolModelTrialDecision =
  | { experimentId: typeof SOL_MODEL_TRIAL_ID; excluded: SolModelExclusion }
  | { experimentId: typeof SOL_MODEL_TRIAL_ID; taskId: string; assignment: SolModelAssignment; considered: string[];
    requestedCrossover: boolean };

export function codexExperimentArmForTask(input: {
  stateDir: string; taskId: string; provider: string; capability?: string; effort?: string;
  model?: string; currentSol?: string; nowMs?: number;
}): CodexExperimentAssignment | undefined {
  const taskId = experimentTaskIdentity(input.taskId);
  if (input.provider !== "codex" || input.capability !== "balanced" || !["low", "medium"].includes(input.effort ?? "")
    || taskId === undefined || input.currentSol === undefined || input.model !== input.currentSol) return undefined;
  let matches: CodexTrialRegistration[];
  try {
    const now = input.nowMs ?? systemClock.now();
    matches = readCodexBalancedTrialProtocols(input.stateDir).filter(protocol =>
      protocol.pilotRequest.arms.control.effort === input.effort
      && protocol.lead === input.currentSol
      && protocol.pilotRequest.population.some(task => task?.taskId === taskId)
      && codexBalancedTrialActive(input.stateDir, protocol, now));
  } catch (error) {
    // Stand down on unreadable registration or guardrail state. The ordinary Codex selection still serves.
    console.error("codex balanced trial state unreadable", (error as NodeJS.ErrnoException).code ?? "unknown");
    return undefined;
  }
  if (matches.length !== 1) return undefined;
  const protocol = matches[0]!;
  const experiment = codexRoutingExperiment(protocol);
  const { arm, probability } = experimentArmForTask(experiment, taskId);
  return { id: experiment.id, trialId: protocol.trialId, protocolDigest: protocol.digest, unit: "task",
    assignedArm: arm, assignedProbability: probability, assignedModel: experiment.arms[arm].modelId, seed: experiment.seed };
}

type CodexAssignmentIdentity = { runId?: string; taskId: string; assignmentId: string; requestedModel?: string };

export function intentionToTreatRow(
  identity: CodexAssignmentIdentity, assignment: CodexExperimentAssignment | SolModelAssignment, receipt?: {
    servedModel: string | null; servedModelReason?: string; servedModelSource?: string;
    costUsd?: number; success: boolean; guardrail?: string;
  },
) {
  return {
    run_id: identity.runId ?? "unattributed", task_id: identity.taskId,
    assignment_id: identity.assignmentId, experiment: assignment, requested_model: identity.requestedModel,
    ...(receipt && {
      served_model: receipt.servedModel, served_model_reason: receipt.servedModelReason, served_model_source: receipt.servedModelSource,
      billing_mode: "subscription", observed_cost_usd: receipt.costUsd ?? null, success: receipt.success,
      crossover: receipt.servedModel === null ? null : receipt.servedModel !== assignment.assignedModel,
      guardrail: receipt.guardrail,
    }),
  };
}

/**
 * W1-T12150: an effort experiment, beside the provider shape: one provider, one model, two efforts, one type of work. The
 * model is the CURRENT Sol, the first Sol of the Codex balanced high row the caller read from the loaded mounts table, never
 * a version literal; its id names that Sol, so a new Sol starts a new epoch and no arm mixes two Sol versions.
 */
export interface EffortExperiment {
  id: string;
  kind: "effort";
  provider: "codex" | "claude";
  model: string;
  capability: "balanced" | "frontier";
  /** The types of work that join. */
  works: readonly string[];
  /** The effort a mount gives the work that joins; the other arm is the effort it is compared with. */
  mountEffort: "high";
  /** arm label -> the effort the arm runs at. */
  arms: { medium: "medium"; high: "high" };
  startedOn: string;
  minTasksPerArm: number;
  decision: RoutingExperiment["decision"];
}

export const SOL_EFFORT_EXPERIMENT = "sol-effort-medium-vs-high";

/** The effort experiment on `currentSol`, or undefined when no Sol was read (an unreadable table assigns nothing). */
export function solEffortExperiment(currentSol: string | undefined): EffortExperiment | undefined {
  if (currentSol === undefined || !currentSol.endsWith("-sol")) return undefined;
  return {
    id: `${SOL_EFFORT_EXPERIMENT}:${currentSol}`, kind: "effort", provider: "codex", model: currentSol,
    capability: "balanced", works: ["build"], mountEffort: "high", arms: { medium: "medium", high: "high" },
    startedOn: "2026-12-30", minTasksPerArm: 20,
    // W1-T12142's decision rule, read against the same standard as every other live experiment.
    decision: { minimumDifference: 0.1, power: 0.8, confidence: 0.95, stopOn: "2027-03-30" },
  };
}

export const OPUS_EFFORT_EXPERIMENT = "opus-effort-medium-vs-high";
/** The Opus seats of W1-T5450. The caller names the seat a spawn fills as its `work`. */
export const OPUS_EFFORT_SEATS = ["retro", "design-implement", "judge", "step_up"] as const;
/** Mirrors `DEFAULT_MIN_SAMPLE_N` of mount-recommender.ts, which imports this module. */
const OPUS_EFFORT_MIN_TASKS_PER_ARM = 30;

/**
 * W1-T5450: the Opus seats at medium against high effort, on `currentOpus`, the Opus the loaded mounts table serves them.
 * No spawn draws this arm yet: the Claude path of `spawnWorker` does not call {@link effortExperimentArmForTask}.
 */
export function opusEffortExperiment(currentOpus: string | undefined): EffortExperiment | undefined {
  if (currentOpus === undefined || !currentOpus.startsWith("claude-opus-")) return undefined;
  return {
    id: `${OPUS_EFFORT_EXPERIMENT}:${currentOpus}`, kind: "effort", provider: "claude", model: currentOpus,
    capability: "frontier", works: OPUS_EFFORT_SEATS, mountEffort: "high", arms: { medium: "medium", high: "high" },
    startedOn: "2027-01-02", minTasksPerArm: OPUS_EFFORT_MIN_TASKS_PER_ARM,
    decision: { minimumDifference: 0.1, power: 0.8, confidence: 0.95, stopOn: "2027-04-02" },
  };
}

/** The effort arm one assignment ran under: recorded on its worker.assignment row. */
export interface EffortExperimentAssignment {
  id: string;
  unit: "task";
  model: string;
  mountEffort: string;
  /** The Opus seat that joined, so pooled arms can be audited seat by seat. */
  seat?: string;
  assignedArm: keyof EffortExperiment["arms"];
  assignedEffort: string;
  assignedProbability: number;
  seed: string;
}

/**
 * The effort arm of one assignment, or undefined when it is outside the experiment: a provider other than the experiment's
 * another model, capability, mount effort or type of work, or a generic unit. The draw has its own
 * point, keyed on the task and the experiment alone, so it neither depends on the provider draw nor changes on a retry.
 */
export function effortExperimentArmForTask(experiment: EffortExperiment | undefined, input: {
  taskId?: string; provider: WorkerProviderId; model?: string; capability?: string; effort?: string; work: string;
}): EffortExperimentAssignment | undefined {
  const taskId = experimentTaskIdentity(input.taskId);
  if (!experiment || taskId === undefined || input.provider !== experiment.provider || input.model !== experiment.model
    || input.capability !== experiment.capability || input.effort !== experiment.mountEffort || !experiment.works.includes(input.work)) return undefined;
  const { arm, probability } = experimentArmForTask(experiment, taskId);
  return { id: experiment.id, unit: "task", model: experiment.model, mountEffort: experiment.mountEffort, assignedArm: arm,
    assignedEffort: experiment.arms[arm], assignedProbability: probability,
    seed: routingDrawValue(experimentDrawSeed(experiment, taskId)).seed,
    ...(experiment.provider === "claude" && { seat: input.work }) };
}

/** A generic lane label cannot be the randomization unit for independent work. */
export function experimentTaskIdentity(taskId: string | undefined): string | undefined {
  return taskId && /^(?:W\d+-T\d+|PR-\d+|RETRO-\d+|T\d+)$/.test(taskId) ? taskId : undefined;
}

export interface ExperimentCandidate {
  provider: WorkerProviderId;
  model?: string;
  eligible: boolean;
}

export function routingExperimentFor(
  input: { capability?: string; effort?: string; considered: readonly ExperimentCandidate[] },
  experiments: readonly RoutingExperiment[] = ROUTING_EXPERIMENTS,
): string | undefined {
  return experiments.find((experiment) => {
    if (experiment.capability !== input.capability || experiment.effort !== input.effort) return false;
    return (Object.keys(experiment.arms) as WorkerProviderId[]).every((provider) => {
      const entry = input.considered.find((candidate) => candidate.provider === provider);
      if (entry === undefined || !entry.eligible) return false;
      return provider === "claude" ? experiment.claudeModel.test(entry.model ?? "")
        : provider !== "codex" || experiment.codexModel.test(entry.model ?? "");
    });
  })?.id;
}

/**
 * W1-T4617: THE EXPERIMENT'S UNIT IS THE TASK. Keying the arm on the spawn let every retry and fix
 * rung re-randomise it, and 26 of 56 tagged tasks (46%) landed in both arms. The auction draw an
 * experiment joins is keyed on `(task, experiment)` alone and walks the arms in declared order, so
 * every attempt of a task reads the same value: the SAME weights still decide the served provider
 * (no share moves), while the assigned arm below is a pure function of the task.
 */
export function experimentDrawSeed(
  experiment: RoutingExperiment | CodexRoutingExperiment | SolModelExperiment | EffortExperiment, taskId: string,
): RoutingDrawSeed {
  return {
    unit: "task",
    taskId,
    attempt: "every-attempt",
    point: `experiment:${experiment.id}`,
    order: "kind" in experiment ? ["provider" in experiment ? experiment.provider : "codex"] : Object.keys(experiment.arms) as WorkerProviderId[],
  };
}

/** Intention to treat: the arm the task was assigned, the arm this decision served, and whether they differ. */
export interface ExperimentIntentionToTreat {
  id: string;
  unit: "task";
  assignedArm: string;
  /** Each arm's assignment probability: the arms split the task-keyed value equally. */
  assignedProbability: number;
  servedArm: string;
  crossover: boolean;
}

/** The arm a task is assigned: its task-keyed draw split equally across the declared arms. */
export function experimentArmForTask(experiment: RoutingExperiment, taskId: string): { arm: string; probability: number };
export function experimentArmForTask(experiment: CodexRoutingExperiment, taskId: string): { arm: CodexArm; probability: number };
export function experimentArmForTask(experiment: SolModelExperiment, taskId: string): { arm: SolModelArm; probability: number };
export function experimentArmForTask(experiment: EffortExperiment, taskId: string): { arm: keyof EffortExperiment["arms"]; probability: number };
export function experimentArmForTask(
  experiment: RoutingExperiment | CodexRoutingExperiment | SolModelExperiment | EffortExperiment, taskId: string,
): { arm: string; probability: number } {
  const seed = experimentDrawSeed(experiment, taskId);
  if ("allocation" in experiment) {
    // Use the registration's benchmark A/B parity draw, including its arm order.
    const parity = createHash("sha256").update(["benchmark-aa-allocation-v1", experiment.seed, seed.taskId].join("\0"))
      .digest().readUInt32BE(0) % 2;
    const arm = parity === 0 ? "paid" : "control";
    return { arm, probability: experiment.allocation[arm] };
  }
  const arms = "kind" in experiment ? Object.keys(experiment.arms) : Object.values(experiment.arms) as string[];
  const { value } = routingDrawValue(seed);
  return { arm: arms[Math.min(arms.length - 1, Math.floor(value * arms.length))]!, probability: 1 / arms.length };
}

/** The ITT record for one tagged decision, or undefined when the id names no live experiment. */
export function experimentIntentionToTreat(
  experimentId: string,
  taskId: string,
  served: WorkerProviderId,
  experiments: readonly RoutingExperiment[] = ROUTING_EXPERIMENTS,
): ExperimentIntentionToTreat | undefined {
  const experiment = experiments.find((candidate) => candidate.id === experimentId);
  if (!experiment) return undefined;
  const assigned = experimentArmForTask(experiment, taskId);
  const servedArm = experiment.arms[served] ?? served;
  return {
    id: experiment.id,
    unit: "task",
    assignedArm: assigned.arm,
    assignedProbability: assigned.probability,
    servedArm,
    crossover: servedArm !== assigned.arm,
  };
}

export interface ExperimentArmReport {
  arm: string;
  provider: WorkerProviderId;
  tasks: number;
  infrastructureAttempts: number;
  infrastructureOnlyTasks: number;
  merged: number;
  mergeRate: number | null;
  meanFixDispatches: number | null;
  medianWorkerMinutes: number | null;
  meanTokens: number | null;
  meanCashCostUsd: number | null;
  meanNotionalCostUsd: number | null;
  costMissingAssignments: number;
  nonStarterAssignments: number;
  requestEffortEvidence: ReturnType<typeof summarizeCashRequestEfforts>;
  receiptCoverage: {
    assignments: number;
    terminalAssignments: number;
    costKnownAssignments: number;
    servedModelKnownAssignments: number;
    outcomeKnownAssignments: number;
  };
}

export interface ExperimentReport {
  id: string;
  startedOn: string;
  revisitOn: string;
  revisitDue: boolean;
  reviewCadence: "daily" | "scheduled";
  nextReviewOn: string;
  assignments: number;
  excludedAssignments: { genericUnit: number; changedTreatment: number; unverifiedTreatment: number };
  /** Tasks whose tagged assignments landed in BOTH arms; counted under their first arm. */
  mixedTasks: number;
  /** W1-T4617: tasks served an arm other than the one they were assigned at least once. */
  crossoverTasks: number;
  sufficient: boolean;
  arms: ExperimentArmReport[];
}

type Row = Record<string, unknown>;

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const cost = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const mean = (values: number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function tokenTotal(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const tokens = value as Row;
  if (num(tokens.input) === undefined && num(tokens.output) === undefined) return undefined;
  return (num(tokens.input) ?? 0) + (num(tokens.output) ?? 0);
}

/** One pass over ledger rows: tagged assignments, their receipts, fix dispatches and merges per task. */
export function evaluateRoutingExperiment(
  rows: Iterable<Row>, experiment: RoutingExperiment, today: string,
  classifyAttempt: RoutingAbCommandOpts["classifyAttempt"],
): ExperimentReport {
  const firstArm = new Map<string, { arm: string; provider: WorkerProviderId; ts: string }>();
  const armsSeen = new Map<string, Set<string>>();
  const crossed = new Set<string>();
  const assignmentTask = new Map<string, string>();
  const receipts = new Map<string, { attribution?: ReturnType<RoutingAbCommandOpts["classifyAttempt"]>; minutes?: number; tokens?: number; cost?: number; notionalCost?: number | null; billingMode?: "api" | "subscription"; attempted?: true; servedModel?: string; success?: boolean; requestEfforts?: CashRequestEffortEvidence }>();
  const excludedAssignments = { genericUnit: 0, changedTreatment: 0, unverifiedTreatment: 0 };
  const merges: Array<{ task: string; ts: string }> = [];
  const fixes: Array<{ task: string; ts: string }> = [];
  for (const row of rows) {
    const step = str(row.step);
    const task = str(row.task_id);
    const ts = str(row.ts) ?? "";
    if (step === "worker.assignment" && task) {
      const assignment = row.worker_assignment as Row | undefined;
      const routing = assignment?.routing as Row | undefined;
      const decision = routing?.decision as Row | undefined;
      if (decision?.ab !== experiment.id) continue;
      if (experimentTaskIdentity(task) === undefined) { excludedAssignments.genericUnit += 1; continue; }
      const considered = Array.isArray(decision.considered) ? decision.considered as Row[] : [];
      const claudeCandidate = considered.find((candidate) => candidate.provider === "claude");
      const candidateModel = str(claudeCandidate?.model);
      if (candidateModel === undefined) { excludedAssignments.unverifiedTreatment += 1; continue; }
      if (!experiment.claudeModel.test(candidateModel)) {
        excludedAssignments.changedTreatment += 1;
        continue;
      }
      const provider = str((assignment?.selected as Row | undefined)?.provider) as WorkerProviderId | undefined;
      const itt = routing?.experiment as Row | undefined;
      // A row carrying its intention-to-treat record counts under its ASSIGNED arm; an older row, its served one.
      const arm = str(itt?.assignedArm) ?? (provider ? experiment.arms[provider] : undefined);
      if (!provider || !arm) continue;
      if (itt?.crossover === true) crossed.add(task);
      const id = str(assignment?.id);
      if (id) assignmentTask.set(id, task);
      const seen = armsSeen.get(task) ?? new Set<string>();
      seen.add(arm);
      armsSeen.set(task, seen);
      const first = firstArm.get(task);
      if (!first || ts < first.ts) firstArm.set(task, { arm, provider, ts });
    } else if (step === "verdict.merged" && task) {
      merges.push({ task, ts });
    } else if (step === "fix.dispatch" && task) {
      fixes.push({ task, ts });
    }
    const receiptId = str(row.selection_assignment_id);
    if (receiptId && (step === "worker.attempt" || step === "verdict" || step?.endsWith(".done"))) {
      const prior = receipts.get(receiptId) ?? {};
      const duration = num(row.worker_duration_ms);
      receipts.set(receiptId, {
        ...prior,
        ...(step === "worker.attempt" ? { attempted: true as const, attribution: classifyAttempt(row) } : {}),
        ...(duration !== undefined ? { minutes: duration / 60_000 } : {}),
        ...(tokenTotal(row.tokens) !== undefined ? { tokens: tokenTotal(row.tokens) } : {}),
        ...(cost(row.total_cost_usd) !== undefined ? { cost: cost(row.total_cost_usd) }
          : cost(row.cost_usd) !== undefined ? { cost: cost(row.cost_usd) } : {}),
        ...(Object.hasOwn(row, "notional_cost_usd") ? { notionalCost: cost(row.notional_cost_usd) ?? null } : {}),
        ...(row.billing_mode === "api" || row.billing_mode === "subscription" ? { billingMode: row.billing_mode } : {}),
        ...(str(row.served_model)?.trim() ? { servedModel: str(row.served_model) } : {}),
        ...(typeof row.success === "boolean" ? { success: row.success } : {}),
        ...(Object.hasOwn(row, "request_efforts") ? { requestEfforts: mergeCashRequestEfforts(prior.requestEfforts, row.request_efforts) } : {}),
      });
    }
  }
  const taskAssignments = new Map<string, string[]>();
  for (const [id, task] of assignmentTask) {
    const ids = taskAssignments.get(task) ?? [];
    ids.push(id);
    taskAssignments.set(task, ids);
  }
  const infrastructureOnly = new Set([...taskAssignments].filter(([, ids]) =>
    ids.every(id => receipts.get(id)?.attribution?.outcome === "infrastructure")).map(([task]) => task));
  const arms = (Object.entries(experiment.arms) as Array<[WorkerProviderId, string]>).map(([provider, arm]): ExperimentArmReport => {
    const assignedTasks = [...firstArm.entries()].filter(([, first]) => first.arm === arm);
    const tasks = assignedTasks.filter(([task]) => !infrastructureOnly.has(task));
    const since = new Map(tasks.map(([task, first]) => [task, first.ts]));
    const merged = new Set(merges.filter((merge) => since.has(merge.task) && merge.ts >= since.get(merge.task)!).map((merge) => merge.task));
    const fixCounts = tasks.map(([task, first]) => fixes.filter((fix) => fix.task === task && fix.ts >= first.ts).length);
    const armAssignments = [...assignmentTask.entries()]
      .filter(([, task]) => firstArm.get(task)?.arm === arm)
      .map(([id]) => receipts.get(id));
    const allReceipts = armAssignments
      .filter((receipt): receipt is NonNullable<typeof receipt> => receipt !== undefined);
    const armReceipts = allReceipts.filter(receipt => receipt.attribution?.outcome !== "infrastructure");
    const priced = (receipt: NonNullable<typeof armAssignments[number]>) => receipt.billingMode === "subscription"
      ? receipt.notionalCost === null ? undefined : receipt.notionalCost ?? receipt.cost : receipt.cost;
    return {
      arm,
      provider,
      tasks: tasks.length,
      infrastructureAttempts: allReceipts.length - armReceipts.length,
      infrastructureOnlyTasks: assignedTasks.length - tasks.length,
      merged: merged.size,
      mergeRate: tasks.length === 0 ? null : merged.size / tasks.length,
      meanFixDispatches: mean(fixCounts),
      medianWorkerMinutes: median(armReceipts.flatMap((receipt) => (receipt.minutes === undefined ? [] : [receipt.minutes]))),
      meanTokens: mean(armReceipts.flatMap((receipt) => (receipt.tokens === undefined ? [] : [receipt.tokens]))),
      meanCashCostUsd: mean(armReceipts.flatMap((receipt) => (receipt.cost === undefined || receipt.billingMode !== "api" ? [] : [receipt.cost]))),
      meanNotionalCostUsd: mean(armReceipts.flatMap((receipt) => (priced(receipt) === undefined || receipt.billingMode !== "subscription" ? [] : [priced(receipt)!]))),
      costMissingAssignments: armAssignments.filter((receipt) => receipt === undefined || priced(receipt) === undefined || receipt.billingMode === undefined).length,
      nonStarterAssignments: armAssignments.filter((receipt) => receipt?.attempted !== true).length,
      requestEffortEvidence: summarizeCashRequestEfforts(armAssignments.map(receipt => receipt?.requestEfforts)),
      receiptCoverage: {
        assignments: armAssignments.length,
        terminalAssignments: allReceipts.length,
        costKnownAssignments: allReceipts.filter((receipt) => priced(receipt) !== undefined && receipt.billingMode !== undefined).length,
        servedModelKnownAssignments: allReceipts.filter((receipt) => receipt.servedModel !== undefined).length,
        outcomeKnownAssignments: allReceipts.filter((receipt) => receipt.success !== undefined).length,
      },
    };
  });
  return {
    id: experiment.id,
    startedOn: experiment.startedOn,
    revisitOn: experiment.revisitOn,
    revisitDue: today >= experiment.revisitOn,
    reviewCadence: experiment.reviewCadence ?? "scheduled",
    nextReviewOn: experiment.reviewCadence === "daily" && today >= experiment.revisitOn
      ? fixedClock(Date.parse(`${today}T00:00:00Z`) + 86_400_000).iso().slice(0, 10)
      : experiment.revisitOn,
    assignments: assignmentTask.size,
    excludedAssignments,
    mixedTasks: [...armsSeen.values()].filter((seen) => seen.size > 1).length,
    crossoverTasks: crossed.size,
    sufficient: arms.every((arm) => arm.tasks >= experiment.minTasksPerArm),
    arms,
  };
}

export interface RoutingAbCommandOpts {
  classifyAttempt: (row: Readonly<Row>) => { outcome: string; signal: string };
  stateDir?: string;
  readRows?: (stateDir: string) => Promise<Row[]>;
  today?: string;
  print?: (line: string) => void;
}

function codexExperimentReports(rows: readonly Row[]) {
  const epochs = new Map<string, { assignments: Map<string, Row>; receipts: Map<string, Row> }>();
  for (const row of rows) {
    const isAssignment = row.step === "codex_experiment.assignment";
    if (!isAssignment && row.step !== "codex_experiment.receipt") continue;
    const id = str((row.experiment as Partial<CodexExperimentAssignment> | undefined)?.id);
    const assignmentId = str(row.assignment_id);
    if (!id || id === SOL_MODEL_TRIAL_ID || !assignmentId) continue;
    const epoch = epochs.get(id) ?? { assignments: new Map<string, Row>(), receipts: new Map<string, Row>() };
    (isAssignment ? epoch.assignments : epoch.receipts).set(assignmentId, row);
    epochs.set(id, epoch);
  }
  return [...epochs.entries()].map(([id, { assignments, receipts }]) => {
    const firstByTask = new Map<string, Row>();
    for (const row of assignments.values()) {
      const task = str(row.task_id);
      if (task && (!firstByTask.has(task) || String(row.ts) < String(firstByTask.get(task)?.ts))) firstByTask.set(task, row);
    }
    const merged = new Set(rows.filter(row => row.step === "verdict.merged" && firstByTask.has(String(row.task_id))
      && String(row.ts) >= String(firstByTask.get(String(row.task_id))?.ts)).map(row => row.task_id));
    const arms = (["control", "paid"] as const).map(arm => {
      const tasks = [...firstByTask.entries()].filter(([, row]) => (row.experiment as CodexExperimentAssignment).assignedArm === arm);
      return { arm, model: (tasks[0]?.[1].experiment as CodexExperimentAssignment | undefined)?.assignedModel ?? null,
        tasks: tasks.length, merged: tasks.filter(([task]) => merged.has(task)).length };
    });
    const matched = [...assignments.keys()].map(id => receipts.get(id));
    return { id, assignments: assignments.size, arms,
      crossovers: matched.filter(receipt => receipt?.crossover === true).length,
      missingServedModel: matched.filter(receipt => str(receipt?.served_model) === undefined).length,
      guardrails: [...new Set(matched.flatMap(receipt => str(receipt?.guardrail) ?? []))],
    };
  });
}

/** W1-T12150: each effort epoch's arms. A task counts once, under the arm of its first assignment that recorded one. */
export function effortExperimentReports(rows: readonly Row[]) {
  const epochs = new Map<string, { assignments: number; first: Map<string, { ts: string; arm: string; model?: string }> }>();
  for (const row of rows) {
    if (row.step !== "worker.assignment") continue;
    const task = experimentTaskIdentity(str(row.task_id));
    const effort = record(record(record(row.worker_assignment).routing).effort_experiment);
    const id = str(effort.id), arm = str(effort.assignedArm);
    if (!task || !id || !arm) continue;
    const epoch = epochs.get(id) ?? { assignments: 0, first: new Map() };
    epoch.assignments += 1;
    const ts = str(row.ts) ?? "";
    const prior = epoch.first.get(task);
    if (!prior || ts < prior.ts) epoch.first.set(task, { ts, arm, model: str(effort.model) });
    epochs.set(id, epoch);
  }
  return [...epochs.entries()].map(([id, { assignments, first }]) => {
    const merged = new Set(rows.filter(row => row.step === "verdict.merged" && first.has(String(row.task_id))
      && String(row.ts) >= first.get(String(row.task_id))!.ts).map(row => String(row.task_id)));
    const arms = ["medium", "high"].map(arm => {
      const tasks = [...first.entries()].filter(([, entry]) => entry.arm === arm);
      return { arm, tasks: tasks.length, merged: tasks.filter(([task]) => merged.has(task)).length };
    });
    // W1-T5450: an Opus epoch states its sample floor, so a thin cell never reads as a measurement.
    const floor = id.startsWith(`${OPUS_EFFORT_EXPERIMENT}:`)
      ? { minTasksPerArm: OPUS_EFFORT_MIN_TASKS_PER_ARM, sufficient: arms.every(arm => arm.tasks >= OPUS_EFFORT_MIN_TASKS_PER_ARM) }
      : undefined;
    return { id, model: [...first.values()][0]?.model ?? null, assignments, arms, ...floor };
  });
}

export function requiredSolModelTasksPerArm(experiment: SolModelExperiment, pooled = { successes: 0, tasks: 0 }): number {
  const { minimumDifference, power, confidence } = experiment.decision;
  const alpha = 1 - confidence;
  const halfDifference = minimumDifference / 2;
  const interval = pooled.tasks === 0 ? { lower: 0, upper: 1 }
    : wilsonInterval(pooled.successes, pooled.tasks, normalQuantile(1 - alpha / 2));
  const centre = Math.max(halfDifference, interval.lower, Math.min(0.5, interval.upper));
  const rate = Math.min(1 - halfDifference, centre);
  return Math.ceil(twoProportionSampleSize(rate - halfDifference, rate + halfDifference, alpha, power));
}

const solMetrics = ["first_pass_success", "repair_rounds_mean", "merged"] as const;
type SolMetric = typeof solMetrics[number];
type SolOutcomes = Record<SolMetric, number>;
type SolInterval = { lower: number; upper: number; confidence: number; method: "task-bootstrap" };
type SolDifferences = Record<SolMetric, (SolInterval & { difference: number }) | null>;
type SolArmResult = { arm: SolModelArm; model: string; tasks: number; in_flight: number; first_pass_success: number | null;
  repair_rounds_mean: number | null; merged: number; merge_rate: number | null; intervals: Record<SolMetric, SolInterval | null> };
export interface SolModelExperimentResult {
  id: typeof SOL_MODEL_TRIAL_ID;
  kind: "codex-vs-codex";
  startedOn: string;
  day: string;
  status: "running" | "concluded" | "underpowered";
  conclusion: "winner" | "no-difference" | null;
  winner: SolModelArm | null;
  decision: SolModelExperiment["decision"];
  requiredTasksPerArm: number;
  pooledFirstPass: { successes: number; tasks: number };
  arms: SolArmResult[];
  differences: SolDifferences;
  excludedAssignments: SolModelExclusionCounts;
  /** Assigned tasks with no settled outcome yet (no merge, a pull request still open, or a build still running or retried): never scored. */
  inFlightTasks: number;
  providerCrossTab: Array<{ epoch: string; providerArm: string; modelArm: SolModelArm; tasks: number }>;
  /** W1-T13447 review: the Sol arm sets the Codex model the provider auction keys its epoch on, so this is not a two-by-two. */
  providerCrossTabScope: typeof SOL_PROVIDER_CROSS_TAB_SCOPE;
  effortCrossTab: Array<{ effort: string; modelArm: SolModelArm; tasks: number }>;
  assignments: number;
  crossovers: number;
  assignmentsWithoutReceipt: number;
  missingServedModel: number;
}

const SOL_PROVIDER_CROSS_TAB_SCOPE = "one-sided: the assigned Sol picks which Sol-vs-Sonnet epoch a task can enter, "
  + "so each epoch holds mostly one Sol arm; read each cell as a count, never as arms compared within one epoch";
const record = (value: unknown): Row => value && typeof value === "object" ? value as Row : {};
const solArms = Object.keys(SOL_MODEL_ARMS) as SolModelArm[];

function solBootstrap(groups: SolOutcomes[][], confidence: number, seed: string) {
  const rng = seededRandom(seedOf(seed));
  const measurements = () => ({ first_pass_success: [], repair_rounds_mean: [], merged: [] } as Record<SolMetric, number[]>);
  const samples = solArms.map(measurements);
  const differences = measurements();
  const resamples = groups.some(group => group.length) ? 2000 : 0;
  for (let i = 0; i < resamples; i += 1) {
    const means = groups.map(group => {
      const totals: SolOutcomes = { first_pass_success: 0, repair_rounds_mean: 0, merged: 0 };
      for (let j = 0; j < group.length; j += 1) {
        const task = group[Math.floor(rng() * group.length)]!;
        for (const metric of solMetrics) totals[metric] += task[metric];
      }
      return totals;
    });
    for (const metric of solMetrics) {
      const first = means[0]![metric] / groups[0]!.length;
      const second = means[1]![metric] / groups[1]!.length;
      if (groups[0]!.length) samples[0]![metric].push(first);
      if (groups[1]!.length) samples[1]![metric].push(second);
      if (groups[0]!.length && groups[1]!.length) differences[metric].push(second - first);
    }
  }
  const intervals = (byMetric: Record<SolMetric, number[]>) => Object.fromEntries(solMetrics.map(metric => {
    const values = byMetric[metric].sort((a, b) => a - b);
    const tail = (1 - confidence) / 2;
    return [metric, values.length ? { lower: values[Math.floor(tail * (values.length - 1))]!,
      upper: values[Math.ceil((1 - tail) * (values.length - 1))]!, confidence, method: "task-bootstrap" } : null];
  })) as Record<SolMetric, SolInterval | null>;
  return { arms: samples.map(intervals), differences: intervals(differences) };
}

/** The first terminal snapshot fixes the analytical window for the CLI and controlled release. */
export function firstSolModelTerminalResult(rows: readonly Row[], throughDay: string): SolModelExperimentResult | undefined {
  return rows.filter(row => row.step === "routing.experiment.result" && row.experiment_id === SOL_MODEL_TRIAL_ID
    && typeof row.day === "string" && routingDayValid(row.day) && row.day <= throughDay)
    .map(row => record(row.result).day === row.day ? row.result as SolModelExperimentResult : undefined)
    .filter((result): result is SolModelExperimentResult => result?.id === SOL_MODEL_TRIAL_ID
      && routingDayValid(result.startedOn) && result.startedOn <= result.day
      && Number.isSafeInteger(result.requiredTasksPerArm) && result.requiredTasksPerArm > 0
      && (result.status === "concluded" || result.status === "underpowered"))
    .sort((a, b) => a.day.localeCompare(b.day))[0];
}

export function evaluateSolModelExperiment(rows: readonly Row[], experiment: SolModelExperiment, today: string): SolModelExperimentResult {
  const start = Date.parse(experiment.startedOn);
  const end = Date.parse(today < experiment.decision.stopOn ? today : experiment.decision.stopOn) + 86_400_000;
  const within = (at: number) => at >= start && at < end;
  const stamp = (row: Row) => Date.parse(str(row.ts) ?? "");
  const ordered = rows.filter(row => within(stamp(row))).sort((a, b) => stamp(a) - stamp(b));
  const first = new Map<string, { arm: SolModelArm; at: number; rounds: Set<string>; mergedAt?: number; pulls: Set<string>; ended?: boolean }>();
  const lastVerdict = new Map<string, { at: number; verdict: unknown }>();
  const lastStart = new Map<string, number>();
  const assignments = new Map<string, { task: string; requestedCrossover: boolean }>();
  const receipts = new Map<string, Row>();
  const providerArms = new Map<string, { epoch: string; providerArm: string; modelArm: SolModelArm; tasks: number }>();
  const effortArms = new Map<string, { effort: string; modelArm: SolModelArm; tasks: number }>();
  const providerTasks = new Set<string>();
  const effortTasks = new Set<string>();
  const prTasks = new Map<string, string>();
  const excludedAssignments: SolModelExclusionCounts = { genericUnit: 0, terraProtocol: 0, terraProtocolUnreadable: 0,
    economy: 0, cash: 0, claude: 0, outsideSolSeat: 0, operatorPreference: 0, switchback: 0 };
  for (const row of ordered) {
    const task = experimentTaskIdentity(str(row.task_id));
    const id = str(row.assignment_id);
    const itt = record(row.experiment);
    const url = str(row.pr_url);
    if (url && task && (row.step === "pr.opened" || row.step === "verdict.merged")) prTasks.set(url, task);
    if (task && row.step === "verdict") lastVerdict.set(task, { at: stamp(row), verdict: row.verdict });
    if (task && row.step === "run.start") lastStart.set(task, stamp(row));
    if (row.step === "codex_experiment.excluded" && row.experiment_id === experiment.id && row.reason === "fixLearnerReread") {
      excludedAssignments.fixLearnerReread = (excludedAssignments.fixLearnerReread ?? 0) + 1;
    } else if (row.step === "codex_experiment.excluded" && row.experiment_id === experiment.id && typeof row.reason === "string"
      && Object.hasOwn(excludedAssignments, row.reason)) excludedAssignments[row.reason as Exclude<SolModelExclusion, "fixLearnerReread">] += 1;
    if (itt.id !== experiment.id || !id || !task) continue;
    if (row.step === "codex_experiment.receipt") receipts.set(id, row);
    if (row.step !== "codex_experiment.assignment" || assignments.has(id)) continue;
    const { arm, probability } = experimentArmForTask(experiment, task);
    if (itt.assignedArm !== arm || itt.assignedProbability !== probability) continue;
    assignments.set(id, { task, requestedCrossover: row.requested_crossover === true });
    if (!first.has(task)) first.set(task, { arm, at: stamp(row), rounds: new Set(), pulls: new Set() });
    const effort = str(row.effort);
    const unit = JSON.stringify([task, effort]);
    if (effort && !effortTasks.has(unit)) {
      effortTasks.add(unit);
      const key = JSON.stringify([effort, arm]);
      const cell = effortArms.get(key) ?? { effort, modelArm: arm, tasks: 0 };
      cell.tasks += 1;
      effortArms.set(key, cell);
    }
  }
  for (const [url, taskId] of prTasks) first.get(taskId)?.pulls.add(url);
  const closed = new Set<string>();
  for (const row of rows) {
    if (row.step === "pr.terminal" && row.state === "closed" && str(row.pr_url)) {
      const task = first.get(prTasks.get(str(row.pr_url)!) ?? "");
      const at = str(row.closed_at) ? Date.parse(str(row.closed_at)!) : stamp(row);
      if (task && within(at) && at >= task.at) closed.add(str(row.pr_url)!);
    }
    if (!isMergedLedgerRow(row)) continue;
    const task = first.get(prTasks.get(str(row.pr_url) ?? "") ?? str(row.task_id) ?? "");
    const at = str(row.merged_at) ? Date.parse(str(row.merged_at)!) : stamp(row);
    if (task && within(at) && at >= task.at && (task.mergedAt === undefined || at < task.mergedAt)) task.mergedAt = at;
  }
  // W1-T13447 review: a task is scored only once its outcome is settled: merged, every pull request it opened closed
  // unmerged, or its latest build ended no_pr or failed with no retry started since and no pull request open. One still
  // in flight is neither a success nor a failure yet, so it is counted apart and sizes nothing.
  for (const [taskId, task] of first) {
    const verdict = lastVerdict.get(taskId);
    task.ended = verdict !== undefined && verdict.at >= task.at && (verdict.verdict === "no_pr" || verdict.verdict === "failed")
      && (lastStart.get(taskId) ?? -Infinity) <= verdict.at && [...task.pulls].every(url => closed.has(url));
  }
  const settled = (task: { mergedAt?: number; pulls: Set<string>; ended?: boolean }) => task.mergedAt !== undefined
    || task.ended === true || (task.pulls.size > 0 && [...task.pulls].every(url => closed.has(url)));
  for (const row of ordered) {
    const assignment = record(row.worker_assignment);
    const provider = record(assignment.selected).provider;
    const providerItt = record(record(assignment.routing).experiment);
    const taskId = str(row.task_id) ?? "";
    const task = first.get(taskId);
    if (row.step === "worker.assignment") {
      if (provider === "cash" || provider === "openweight") excludedAssignments.cash += 1;
      if (provider === "claude") excludedAssignments.claude += 1;
      const epoch = str(providerItt.id), providerArm = str(providerItt.assignedArm);
      if (task && epoch && providerArm && ROUTING_EXPERIMENTS.some(entry =>
        entry.id === epoch && entry.arms.claude === "sonnet" && Object.values(entry.arms).includes(providerArm))) {
        const unit = JSON.stringify([taskId, epoch]);
        if (providerTasks.has(unit)) continue;
        providerTasks.add(unit);
        const key = JSON.stringify([epoch, providerArm, task.arm]);
        const cell = providerArms.get(key) ?? { epoch, providerArm, modelArm: task.arm, tasks: 0 };
        cell.tasks += 1;
        providerArms.set(key, cell);
      }
    }
    if (!task || stamp(row) < task.at
      || (row.step !== "fix.dispatch" && row.step !== "fix.retrigger") || row.kind === "proof_amendment") continue;
    task.rounds.add(str(row.round_id) ?? JSON.stringify(row));
  }
  const taskOutcomes = [...first.entries()].sort(([a], [b]) => a.localeCompare(b)).filter(([, task]) => settled(task)).map(([, task]) => ({ arm: task.arm,
    metrics: { first_pass_success: Number(task.mergedAt !== undefined && task.rounds.size === 0),
      repair_rounds_mean: task.rounds.size, merged: Number(task.mergedAt !== undefined) } }));
  const pooledFirstPass = { successes: taskOutcomes.reduce((n, task) => n + task.metrics.first_pass_success, 0), tasks: taskOutcomes.length };
  const requiredTasksPerArm = requiredSolModelTasksPerArm(experiment, pooledFirstPass);
  const groups = solArms.map(arm => taskOutcomes.filter(task => task.arm === arm).map(task => task.metrics));
  const intervals = solBootstrap(groups, experiment.decision.confidence, experiment.id);
  const arms = solArms.map((arm, index): SolArmResult => {
    const group = groups[index]!;
    return { arm, model: experiment.arms[arm].modelId, tasks: group.length,
      in_flight: [...first.values()].filter(task => task.arm === arm && !settled(task)).length,
      first_pass_success: mean(group.map(task => task.first_pass_success)), repair_rounds_mean: mean(group.map(task => task.repair_rounds_mean)),
      merged: group.reduce((n, task) => n + task.merged, 0), merge_rate: mean(group.map(task => task.merged)), intervals: intervals.arms[index]! };
  });
  const differences = Object.fromEntries(solMetrics.map(metric => {
    const interval = intervals.differences[metric];
    const key = metric === "merged" ? "merge_rate" : metric;
    return [metric, interval ? { ...interval, difference: arms[1]![key]! - arms[0]![key]! } : null];
  })) as SolDifferences;
  const sufficient = arms.every(arm => arm.tasks >= requiredTasksPerArm);
  const primary = differences.first_pass_success;
  const winner = sufficient && primary ? primary.lower > 0 ? solArms[1]! : primary.upper < 0 ? solArms[0]! : null : null;
  let assignmentsWithoutReceipt = 0;
  let missingServedModel = 0;
  let crossovers = 0;
  for (const [id, assignment] of assignments) {
    const receipt = receipts.get(id);
    if (receipt === undefined) assignmentsWithoutReceipt += 1;
    else if ((str(receipt.served_model) ?? "").trim() === "") missingServedModel += 1;
    if (assignment.requestedCrossover || receipt?.crossover === true) crossovers += 1;
  }
  return { id: experiment.id, kind: experiment.kind, startedOn: experiment.startedOn, day: today, decision: experiment.decision,
    status: sufficient ? "concluded" : today >= experiment.decision.stopOn ? "underpowered" : "running",
    conclusion: sufficient ? winner ? "winner" : "no-difference" : null, winner, requiredTasksPerArm, pooledFirstPass,
    arms, differences, excludedAssignments, inFlightTasks: [...first.values()].filter(task => !settled(task)).length, providerCrossTab: [...providerArms.values()],
    providerCrossTabScope: SOL_PROVIDER_CROSS_TAB_SCOPE, effortCrossTab: [...effortArms.values()],
    assignments: assignments.size, crossovers, assignmentsWithoutReceipt, missingServedModel };
}

/** `rmd routing-ab [--json]`: every live experiment's arms, read over the whole ledger union. */
export async function routingAbCommand(rest: string[], opts: RoutingAbCommandOpts): Promise<number> {
  const print = opts.print ?? ((line: string) => console.log(line));
  const unknown = rest.filter((arg) => arg !== "--json");
  if (unknown.length > 0) {
    print(`usage: rmd routing-ab [--json] (unknown: ${unknown.join(" ")})`);
    return 2;
  }
  const stateDir = opts.stateDir ?? join(loadConfig().root, "state");
  const rows = await (opts.readRows ?? ((dir: string) => readLedgerUnionRecords(dir)))(stateDir);
  const today = opts.today ?? systemClock.iso().slice(0, 10);
  const reports = ROUTING_EXPERIMENTS.map((experiment) => evaluateRoutingExperiment(rows, experiment, today, opts.classifyAttempt));
  const codexReports = codexExperimentReports(rows);
  const effortReports = effortExperimentReports(rows);
  const solExperiment = readSolModelExperiment(stateDir);
  const solReport = firstSolModelTerminalResult(rows, today) ?? (solExperiment && today >= solExperiment.startedOn
    ? evaluateSolModelExperiment(rows, solExperiment, today) : undefined);
  if (rest.includes("--json")) {
    const models = solReport ? [...codexReports, solReport] : codexReports;
    print(JSON.stringify({ stateDir, rowsRead: rows.length, reports, ...(models.length > 0 && { codexReports: models }),
      ...(effortReports.length > 0 && { effortReports }) }));
    return 0;
  }
  print(`state dir: ${stateDir} (${rows.length} ledger rows read)`);
  for (const report of reports) {
    const status = report.sufficient ? "measured" : "insufficient sample";
    print(`${report.id}: ${status}; ${report.assignments} assignments, ${report.mixedTasks} tasks in both arms, ${report.crossoverTasks} crossover tasks; ${report.excludedAssignments.genericUnit} generic units, ${report.excludedAssignments.changedTreatment} changed treatments and ${report.excludedAssignments.unverifiedTreatment} unverified treatments excluded; revisit ${report.revisitOn}${report.revisitDue ? " (DUE)" : ""}`);
    if (report.reviewCadence === "daily") print(`  daily provisional review; next ${report.nextReviewOn}; minimum sample and matched-cohort review required before a routing conclusion`);
    for (const arm of report.arms) {
      print(
        `  ${arm.arm} (${arm.provider}): ${arm.tasks} tasks, ${arm.merged} merged (${fmt(arm.mergeRate, 100, "%")}), ` +
          `${fmt(arm.meanFixDispatches)} fix dispatches/task, ${fmt(arm.medianWorkerMinutes)} min median, ` +
          `${fmt(arm.meanTokens, 1, "", 0)} tokens, $${fmt(arm.meanCashCostUsd, 1, "", 2)} cash, ` +
          `$${fmt(arm.meanNotionalCostUsd, 1, "", 2)} notional (${arm.costMissingAssignments} cost missing, ` +
          `${arm.nonStarterAssignments} without attempt receipt); ` +
          `${arm.infrastructureAttempts} infrastructure attempts, ${arm.infrastructureOnlyTasks} infrastructure-only tasks excluded`,
      );
    }
  }
  for (const report of codexReports) {
    print(`${report.id}: ${report.assignments} assignments, ${report.crossovers} crossovers, ${report.missingServedModel} without served-model evidence`);
    for (const arm of report.arms) print(`  ${arm.arm} (${arm.model ?? "unobserved"}): ${arm.tasks} tasks, ${arm.merged} merged`);
    if (report.guardrails.length > 0) print(`  guardrails fired: ${report.guardrails.join(", ")}`);
  }
  for (const report of effortReports) {
    print(`${report.id}: ${report.assignments} assignments on ${report.model ?? "an unrecorded model"}`);
    if (report.minTasksPerArm !== undefined) {
      print(`  ${report.sufficient ? "measured" : "insufficient sample"}: ${report.minTasksPerArm} tasks needed per arm`);
    }
    for (const arm of report.arms) print(`  ${arm.arm} effort: ${arm.tasks} tasks, ${arm.merged} merged`);
  }
  if (solReport) {
    print(`${solReport.id}: ${solReport.status}; ${solReport.requiredTasksPerArm} tasks needed per arm; ` +
      `${solReport.inFlightTasks ?? 0} tasks in flight, unscored; ` +
      `${solReport.crossovers} crossovers, ${solReport.assignmentsWithoutReceipt} without a transport receipt, ` +
      `${solReport.missingServedModel} receipts with an unreadable served model`);
    for (const arm of solReport.arms) print(`  ${arm.arm} (${arm.model}): ${arm.tasks} tasks, ${arm.merged} merged, ` +
      `${fmt(arm.first_pass_success, 100, "%")} first-pass success, ${fmt(arm.repair_rounds_mean)} repair rounds/task`);
    for (const metric of solMetrics) {
      const interval = solReport.differences[metric];
      const label = metric === "merged" ? "merge_rate" : metric;
      print(`  ${label} difference (sol61 minus sol62): ${interval ?
        `${fmt(interval.difference, 1, "", 3)} [${fmt(interval.lower, 1, "", 3)}, ${fmt(interval.upper, 1, "", 3)}] ` +
        `(${interval.confidence * 100}% task bootstrap)` : "n/a"}`);
    }
    print(`  exclusions: ${Object.entries(solReport.excludedAssignments).map(([reason, count]) => `${reason} ${count}`).join(", ")}`);
    print(`  provider cross-tab, ${solReport.providerCrossTabScope}`);
    for (const cell of solReport.providerCrossTab) print(`  ${cell.epoch} ${cell.providerArm} × ${cell.modelArm}: ${cell.tasks} tasks`);
    for (const cell of solReport.effortCrossTab) print(`  ${cell.effort} × ${cell.modelArm}: ${cell.tasks} tasks`);
  }
  return 0;
}

function fmt(value: number | null, scale = 1, suffix = "", digits = 1): string {
  return value === null ? "n/a" : `${(value * scale).toFixed(digits)}${suffix}`;
}
