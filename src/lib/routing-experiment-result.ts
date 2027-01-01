import { createHash } from "node:crypto";
import { join } from "node:path";
import { systemClock } from "./clock.js";
import { twoProportionSampleSize } from "./eval-card.js";
import { appendLedger } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { dailyPassCovered, noteDailyPass } from "./daily-pass.js";
import { ledgerLineDigests, readLedgerUnionRecords, type LedgerRotationLineStore } from "./ledger-union.js";
import { evaluateSolModelExperiment, experimentArmForTask, experimentTaskIdentity, firstSolModelTerminalResult, readSolModelExperiment, registerSolModelExperiment,
  requiredSolModelTasksPerArm, ROUTING_EXPERIMENTS, routingDayValid, solModelExperiment, type RoutingExperiment, type SolModelExperiment,
  type SolModelExperimentResult } from "./routing-experiments.js";

type Row = Record<string, unknown>;
type Pipeline = "build" | "fix" | "review";
type Metrics = { rate: number | null; medianCostUsd: number | null; medianDurationMs: number | null };
type Cluster = { task: string; outcomes: number[]; costs: number[]; durations: number[] };
export interface RoutingInterval {
  difference: number;
  lower: number;
  upper: number;
  confidence: number;
  method: "task-bootstrap";
}
/** Rates weight tasks equally; resource medians use each task's complete pipeline total. */
export interface RoutingPipelineResult extends Metrics {
  tasks: number;
  assignments: number;
  positive: number;
}
export interface RoutingExperimentResult {
  id: string;
  day: string;
  decision: RoutingExperiment["decision"];
  requiredTasksPerArm: number;
  status: "running" | "concluded" | "underpowered";
  conclusion: "winner" | "no-difference" | null;
  winner: string | null;
  assignments: number;
  assignmentsWithoutOutcome: number;
  crossoverShare: number | null;
  arms: Array<{ arm: string; tasks: number; pipelines: Record<Pipeline, RoutingPipelineResult> }>;
  /** Second arm minus first arm; a positive review rate difference means more failed reviews. */
  differences: Record<Pipeline, Record<keyof Metrics, RoutingInterval | null>>;
}
/** One measure by its name in a result: "build.rate", or a Sol trial measure such as "first_pass_success". */
export type LabelMeasures = Record<string, (RoutingInterval & { tasks: number }) | null>;
/** What a `routing.aa.result` row holds: the difference between two labels of one model and effort, per measure. */
export interface RoutingAaResult {
  trialId: string;
  week: string;
  day: string;
  provider: string;
  model: string;
  effort: string;
  window: RoutingWindow;
  /** The tasks each label was given; each measure counts the tasks it could use. */
  labels: Record<string, number>;
  measures: LabelMeasures;
}
/** W1-T12155: a result row's `noise_floor`: the newest floor of each measure, the row it came from, and what it did to the decision. */
export interface ExperimentNoiseFloor {
  /** Why the rule of W1-T12142 applied alone; null when each deciding measure has a floor. */
  reason: "no-noise-floor-row" | "deciding-measure-has-no-floor" | null;
  measures: Record<string, { noiseFloor: number; lower: number; upper: number; confidence: number; tasks: number;
    row: { run_id: string; ts: string } } | null>;
  /** The deciding measures whose difference is no larger than their floor. */
  inside: string[];
  /** The winner of the rule alone, when the floor withheld it. */
  withheldWinner: string | null;
}
export interface RoutingWindow { from: string; to: string }
export interface LabelledAssignment { task: string; arm: string; ts: string }
const pipelines: Pipeline[] = ["build", "fix", "review"];
const metrics: Array<keyof Metrics> = ["rate", "medianCostUsd", "medianDurationMs"];
const object = (value: unknown): Row => value !== null && typeof value === "object" ? value as Row : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";
const number = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);
const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
export function requiredRoutingTasksPerArm(experiment: RoutingExperiment | SolModelExperiment,
  pooled?: { successes: number; tasks: number }): number {
  if ("kind" in experiment) return requiredSolModelTasksPerArm(experiment, pooled);
  const d = experiment.decision;
  if (!d || !(d.minimumDifference > 0 && d.minimumDifference < 1) || !(d.power > 0.5 && d.power < 1)
    || !(d.confidence > 0.5 && d.confidence < 1) || !routingDayValid(d.stopOn) || d.stopOn < experiment.startedOn
    || !Number.isInteger(experiment.minTasksPerArm) || experiment.minTasksPerArm < 1) {
    throw new Error(`invalid routing experiment decision: ${experiment.id}`);
  }
  // Symmetric rates about 0.5 give the largest variance for the declared absolute difference.
  return Math.max(experiment.minTasksPerArm, Math.ceil(twoProportionSampleSize(
    (1 - d.minimumDifference) / 2, (1 + d.minimumDifference) / 2, 1 - d.confidence, d.power,
  )));
}

function summarize(clusters: Cluster[]): Metrics {
  return {
    rate: clusters.length ? sum(clusters.map(c => sum(c.outcomes) / c.outcomes.length)) / clusters.length : null,
    medianCostUsd: median(clusters.flatMap(c => c.costs.length === c.outcomes.length ? [sum(c.costs)] : [])),
    medianDurationMs: median(clusters.flatMap(c => c.durations.length === c.outcomes.length ? [sum(c.durations)] : [])),
  };
}

function differences(a: Cluster[], b: Cluster[], seed: string, confidence: number): Record<keyof Metrics, RoutingInterval | null> {
  const result: Record<keyof Metrics, RoutingInterval | null> = { rate: null, medianCostUsd: null, medianDurationMs: null };
  if (!a.length || !b.length) return result;
  let state = createHash("sha256").update(seed).digest().readUInt32LE(0);
  const draw = (n: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 0x100000000 * n);
  };
  const sample = (clusters: Cluster[]) => summarize(clusters.map(() => clusters[draw(clusters.length)]!));
  const points = [summarize(a), summarize(b)];
  const samples: Record<keyof Metrics, number[]> = { rate: [], medianCostUsd: [], medianDurationMs: [] };
  for (let n = 0; n < 2000; n++) {
    const left = sample(a), right = sample(b);
    for (const metric of metrics) {
      if (left[metric] !== null && right[metric] !== null) samples[metric].push(right[metric]! - left[metric]!);
    }
  }
  for (const metric of metrics) {
    const values = samples[metric].sort((x, y) => x - y);
    const left = points[0]![metric], right = points[1]![metric];
    if (left === null || right === null || !values.length) continue;
    const tail = (1 - confidence) / 2;
    result[metric] = { difference: right - left,
      lower: values[Math.floor(tail * (values.length - 1))]!, upper: values[Math.ceil((1 - tail) * (values.length - 1))]!,
      confidence, method: "task-bootstrap" };
  }
  return result;
}

function terminal(row: Row): { pipeline: Pipeline; positive: number } | undefined {
  if (row.step === "verdict.merged" || (row.step === "verdict" && row.verdict === "merged")) return { pipeline: "build", positive: 1 };
  if (row.step === "verdict" && ["failed", "refused", "abandoned", "no_pr"].includes(text(row.verdict))) return { pipeline: "build", positive: 0 };
  if (row.step === "fix.done") return { pipeline: "fix", positive: row.subtype === "success"
    && typeof row.pushed_head_sha === "string" && row.pushed_head_sha.length > 0
    && row.fix_outcome !== "NEEDS_DESIGN" && row.fix_outcome !== "NEEDS_SCOPE" ? 1 : 0 };
  if (row.step === "review.posted" && ["success", "failure"].includes(text(row.state))) {
    return { pipeline: "review", positive: row.state === "failure" ? 1 : 0 };
  }
  return undefined;
}

function terminalAssignmentId(row: Row): string {
  return text(row.selection_assignment_id) || text(object(row.evaluator_provenance).selectionAssignmentId);
}

/** The rows of `window`, both days included, in time order. */
export function rowsInWindow(input: Iterable<Row>, window: RoutingWindow): Row[] {
  return [...input].filter(row => {
    const at = Date.parse(text(row.ts));
    return Number.isFinite(at) && at >= Date.parse(window.from) && at < Date.parse(window.to) + 86400000;
  }).sort((a, b) => text(a.ts).localeCompare(text(b.ts)) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/** Each label's build, fix and review outcomes, joined to `assignments` by assignment id. `rows` are in time order. */
export function compareLabels(rows: readonly Row[], assignments: ReadonlyMap<string, LabelledAssignment>, labels: readonly string[],
  seed: string, confidence: number): Pick<RoutingExperimentResult, "arms" | "differences"> & { outcomes: number; measures: LabelMeasures } {
  const prAssignments = new Map<string, string>();
  for (const row of rows) {
    if (row.step !== "pr.opened") continue;
    const prUrl = text(row.pr_url), assignmentId = text(row.head_assignment);
    if (prUrl && assignmentId) prAssignments.set(prUrl, assignmentId);
  }
  const outcomes = new Map<string, { pipeline: Pipeline; positive: number; row: Row }>();
  const receipts = new Map<string, Row>();
  for (const row of rows) {
    let id = terminalAssignmentId(row);
    let assignment = assignments.get(id);
    // Sweep merge credit is task-level by design. Resolve its exact producer from the PR head
    // provenance recorded when that PR opened; an explicit but unmatched assignment stays refused.
    if (!id && row.step === "verdict.merged") {
      id = prAssignments.get(text(row.pr_url)) ?? "";
      assignment = assignments.get(id);
    }
    if (!assignment || row.task_id !== assignment.task || text(row.ts) < assignment.ts) continue;
    if (["worker.attempt", "worker.done", "verdict", "fix.done", "review.posted", "verdict.merged"].includes(text(row.step))) {
      const prior = receipts.get(id) ?? {};
      receipts.set(id, { ...prior, ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) });
    }
    const end = terminal(row);
    if (end) outcomes.set(id, { ...end, row });
  }
  const clusters = labels.map(() => Object.fromEntries(pipelines.map(p => [p, new Map<string, Cluster>()])) as Record<Pipeline, Map<string, Cluster>>);
  for (const [id, end] of outcomes) {
    const assignment = assignments.get(id)!;
    const group = clusters[labels.indexOf(assignment.arm)]![end.pipeline];
    const cluster = group.get(assignment.task) ?? { task: assignment.task, outcomes: [], costs: [], durations: [] };
    cluster.outcomes.push(end.positive);
    const receipt = receipts.get(id)!;
    const cost = receipt.billing_mode === "subscription" ? number(receipt.notional_cost_usd)
      : number(receipt.total_cost_usd) ?? number(receipt.cost_usd);
    const duration = number(receipt.worker_duration_ms) ?? number(receipt.duration_ms);
    if (cost !== undefined) cluster.costs.push(cost);
    if (duration !== undefined) cluster.durations.push(duration);
    group.set(assignment.task, cluster);
  }
  const arms = labels.map((arm, index) => ({ arm,
    tasks: new Set([...assignments.values()].filter(a => a.arm === arm).map(a => a.task)).size,
    pipelines: Object.fromEntries(pipelines.map(p => {
      const group = [...clusters[index]![p].values()].sort((a, b) => a.task.localeCompare(b.task));
      return [p, { ...summarize(group),
        tasks: group.length, assignments: sum(group.map(c => c.outcomes.length)), positive: sum(group.map(c => sum(c.outcomes))) }];
    })) as Record<Pipeline, RoutingPipelineResult>,
  }));
  const diffs = Object.fromEntries(pipelines.map(p => [p, differences(
    [...clusters[0]![p].values()].sort((a, b) => a.task.localeCompare(b.task)),
    [...clusters[1]![p].values()].sort((a, b) => a.task.localeCompare(b.task)), `${seed}:${p}`, confidence,
  )])) as RoutingExperimentResult["differences"];
  const measures = Object.fromEntries(pipelines.flatMap(p => metrics.map(metric => {
    const interval = diffs[p][metric];
    const values = (c: Cluster) => metric === "rate" ? c.outcomes : metric === "medianCostUsd" ? c.costs : c.durations;
    const tasks = sum(clusters.map(byPipeline => [...byPipeline[p].values()].filter(c => values(c).length === c.outcomes.length).length));
    return [`${p}.${metric}`, interval && { ...interval, tasks }];
  })));
  return { arms, differences: diffs, outcomes: outcomes.size, measures };
}

/** The Sol trial's measures for the same labels. Its own evaluator reads one task at a time, so it alone decides which
 *  task is settled, merged or repaired; `rows` may hold rows outside the window, as they may there. */
export function compareSolMeasures(rows: readonly Row[], assignments: Iterable<LabelledAssignment>, labels: readonly string[],
  window: RoutingWindow, seed: string, confidence: number): LabelMeasures {
  const trial = solModelExperiment(window.from);
  const experiment: SolModelExperiment = { ...trial, decision: { ...trial.decision, stopOn: window.to } };
  const first = new Map<string, LabelledAssignment>();
  for (const assignment of assignments) {
    const prior = first.get(assignment.task);
    if (!prior || assignment.ts < prior.ts) first.set(assignment.task, assignment);
  }
  const prTasks = new Map<string, string>();
  for (const row of rows) {
    if ((row.step === "pr.opened" || row.step === "verdict.merged") && text(row.pr_url) && experimentTaskIdentity(text(row.task_id))) {
      prTasks.set(text(row.pr_url), text(row.task_id));
    }
  }
  const byTask = new Map([...first.keys()].map(task => [task, [] as Row[]]));
  for (const row of rows) {
    if (text(row.step).startsWith("codex_experiment.")) continue;
    for (const task of new Set([text(row.task_id), prTasks.get(text(row.pr_url)) ?? ""])) byTask.get(task)?.push(row);
  }
  const groups = labels.map(() => ({ first_pass_success: [], repair_rounds_mean: [], merged: [] }) as Record<string, Cluster[]>);
  for (const [task, { arm, ts }] of [...first].sort(([a], [b]) => a.localeCompare(b))) {
    const drawn = experimentArmForTask(experiment, task);
    const start: Row = { ts, task_id: task, step: "codex_experiment.assignment", assignment_id: task,
      experiment: { id: experiment.id, assignedArm: drawn.arm, assignedProbability: drawn.probability } };
    const settled = evaluateSolModelExperiment([start, ...byTask.get(task)!], experiment, window.to).arms.find(entry => entry.tasks === 1);
    if (!settled) continue;
    const values = { first_pass_success: settled.first_pass_success!, repair_rounds_mean: settled.repair_rounds_mean!, merged: settled.merged };
    for (const [measure, value] of Object.entries(values)) {
      groups[labels.indexOf(arm)]![measure]!.push({ task, outcomes: [value], costs: [], durations: [] });
    }
  }
  return Object.fromEntries(Object.keys(groups[0]!).map(measure => {
    const [a, b] = groups.map(group => group[measure]!);
    const interval = differences(a!, b!, `${seed}:${measure}`, confidence).rate;
    return [measure, interval && { ...interval, tasks: a!.length + b!.length }];
  }));
}

/** Quotes the newest floor of each measure. A difference no larger than its floor is one that chance and the pipeline
 *  produce between two halves of one model, so no row names a winner inside the floor it quotes. `withheldBefore` is the
 *  winner that the row of a repeated terminal result withheld. */
export function withNoiseFloor<T extends RoutingExperimentResult | SolModelExperimentResult>(result: T, rows: readonly Row[],
  withheldBefore: string | null = null): { result: T; noiseFloor: ExperimentNoiseFloor } {
  const floors = rows.filter(row => row.step === "routing.aa.result" && text(row.day) <= result.day)
    .sort((a, b) => text(b.day).localeCompare(text(a.day)) || text(b.ts).localeCompare(text(a.ts)));
  const compared: Record<string, number | null> = "kind" in result
    ? Object.fromEntries(Object.entries(result.differences).map(([measure, interval]) => [measure, interval?.difference ?? null]))
    : Object.fromEntries(pipelines.flatMap(p => metrics.map(metric => [`${p}.${metric}`, result.differences[p][metric]?.difference ?? null])));
  const deciding = "kind" in result ? ["first_pass_success"]
    : pipelines.filter(p => result.arms.some(arm => arm.pipelines[p].tasks > 0)).map(p => `${p}.rate`);
  const measures: ExperimentNoiseFloor["measures"] = Object.fromEntries(Object.keys(compared).map(measure => {
    for (const row of floors) {
      const found = (object(row.result) as Partial<RoutingAaResult>).measures?.[measure];
      if (found) return [measure, { noiseFloor: Math.abs(found.difference), lower: found.lower, upper: found.upper,
        confidence: found.confidence, tasks: found.tasks, row: { run_id: text(row.run_id), ts: text(row.ts) } }];
    }
    return [measure, null];
  }));
  const inside = deciding.filter(measure => measures[measure] && compared[measure] !== null
    && Math.abs(compared[measure]!) <= measures[measure]!.noiseFloor);
  const withheld = inside.length > 0 && result.winner !== null;
  return { result: withheld ? { ...result, winner: null, conclusion: "no-difference" } : result, noiseFloor: {
    reason: floors.length === 0 ? "no-noise-floor-row" : deciding.some(measure => !measures[measure]) ? "deciding-measure-has-no-floor" : null,
    measures, inside, withheldWinner: withheld ? result.winner : withheldBefore } };
}

/** ITT estimates: each task has equal weight; retries remain inside its bootstrap cluster. */
export function evaluateRoutingExperimentResult(input: Iterable<Row>, experiment: RoutingExperiment, today: string): RoutingExperimentResult {
  const requiredTasksPerArm = requiredRoutingTasksPerArm(experiment);
  if (!routingDayValid(today)) throw new Error(`invalid routing result day: ${today}`);
  const labels = Object.values(experiment.arms) as string[];
  if (labels.length !== 2 || labels[0] === labels[1]) throw new Error("routing result requires two distinct arms");
  const rows = rowsInWindow(input, { from: experiment.startedOn, to: today < experiment.decision.stopOn ? today : experiment.decision.stopOn });
  const assignments = new Map<string, { task: string; arm: string; served: string; ts: string }>();
  for (const row of rows) {
    const assignment = object(row.worker_assignment), routing = object(assignment.routing);
    const task = text(row.task_id), id = text(assignment.id);
    if (row.step !== "worker.assignment" || object(routing.decision).ab !== experiment.id || !id || !experimentTaskIdentity(task)) continue;
    const provider = text(object(assignment.selected).provider) as keyof RoutingExperiment["arms"];
    assignments.set(id, { task, arm: experimentArmForTask(experiment, task).arm,
      served: experiment.arms[provider] ?? provider, ts: text(row.ts) });
  }
  const { arms, differences: diffs, outcomes } = compareLabels(rows, assignments, labels, experiment.id, experiment.decision.confidence);
  const active = pipelines.filter(p => arms.some(arm => arm.pipelines[p].tasks > 0));
  const sufficient = active.length > 0 && active.every(p => arms.every(arm => arm.pipelines[p].tasks >= requiredTasksPerArm));
  const winners = active.map(p => {
    const interval = diffs[p].rate;
    if (!interval) return null;
    const direction = p === "review" ? -1 : 1;
    if (interval.lower > 0 && interval.difference >= experiment.decision.minimumDifference) return direction === 1 ? labels[1]! : labels[0]!;
    if (interval.upper < 0 && interval.difference <= -experiment.decision.minimumDifference) return direction === 1 ? labels[0]! : labels[1]!;
    return null;
  });
  const winner = sufficient && winners.every(w => w !== null && w === winners[0]) ? winners[0]! : null;
  return { id: experiment.id, day: today, decision: { ...experiment.decision }, requiredTasksPerArm,
    status: sufficient ? "concluded" : today >= experiment.decision.stopOn ? "underpowered" : "running",
    conclusion: sufficient ? winner ? "winner" : "no-difference" : null, winner,
    assignments: assignments.size, assignmentsWithoutOutcome: assignments.size - outcomes,
    crossoverShare: assignments.size ? [...assignments.values()].filter(a => a.arm !== a.served).length / assignments.size : null,
    arms, differences: diffs };
}

const ROUTING_RESULT_STEPS = ["worker.assignment", "worker.attempt", "worker.done", "verdict", "verdict.merged", "fix.done", "review.posted", "pr.opened", "routing.experiment.result", "routing.aa.result"];
// run.start: the Sol trial keeps a no_pr or failed build open while a retry has started since (as routing-ab does).
const SOL_TRIAL_STEPS = ["pr.terminal", "fix.dispatch", "fix.retrigger", "run.start", "codex_experiment.assignment", "codex_experiment.receipt", "codex_experiment.excluded"];

/** W1-T19333: the log lines the day's routing results and routing policy estimates read, kept per archive and shared by both. Each
 *  day's first pass streamed every archive twice for them, 40 minutes of the run of 2026-12-27. */
export function routingLedgerLines(stateDir: string): LedgerRotationLineStore {
  return ledgerLineDigests(stateDir, { holder: "routing-results", version: "1", steps: [...ROUTING_RESULT_STEPS, ...SOL_TRIAL_STEPS, "routing.policy.estimate"] });
}

/** The days that the results of `today` read: from the first start to the last stop of the experiments that have started. */
export function routingResultWindow(stateDir: string, today: string, experiments?: readonly RoutingExperiment[]): RoutingWindow | undefined {
  const sol = experiments ? undefined : readSolModelExperiment(stateDir);
  const started = [...(experiments ?? ROUTING_EXPERIMENTS), ...(sol ? [sol] : [])].filter(experiment => experiment.startedOn <= today);
  if (started.length === 0) return undefined;
  const stop = started.map(experiment => experiment.decision.stopOn).sort().at(-1)!;
  return { from: started.map(experiment => experiment.startedOn).sort()[0]!, to: today < stop ? today : stop };
}

/** One UTC-day snapshot per experiment. A terminal result keeps its measurements on later days and is held against the newest noise floor. */
export function recordRoutingExperimentResults(opts: {
  stateDir: string; today?: string; experiments: readonly RoutingExperiment[];
}): Promise<RoutingExperimentResult[]>;
export function recordRoutingExperimentResults(opts: {
  stateDir: string; today?: string; experiments?: readonly RoutingExperiment[];
}): Promise<Array<RoutingExperimentResult | SolModelExperimentResult>>;
export async function recordRoutingExperimentResults(opts: {
  stateDir: string; today?: string; experiments?: readonly RoutingExperiment[];
}): Promise<Array<RoutingExperimentResult | SolModelExperimentResult>> {
  const today = opts.today ?? systemClock.iso().slice(0, 10);
  if (!routingDayValid(today)) throw new Error(`invalid routing result day: ${today}`);
  // The Sol trial is registered from the history, so until it is registered every pass reads the history.
  const due = (sol: SolModelExperiment | undefined): string[] => [...(opts.experiments ?? ROUTING_EXPERIMENTS), ...(sol ? [sol] : [])]
    .filter(experiment => today >= experiment.startedOn).map(experiment => experiment.id);
  const registered = opts.experiments ? undefined : readSolModelExperiment(opts.stateDir);
  if ((opts.experiments || registered) && dailyPassCovered(opts.stateDir, "routing.experiment.result", today, due(registered))) return [];
  const steps = opts.experiments ? ROUTING_RESULT_STEPS : [...ROUTING_RESULT_STEPS, ...SOL_TRIAL_STEPS];
  // The day's model trial results are recorded right after this pass, so a refusal here costs them too. An archive that compaction
  // merges away during the read is no refusal: the reader lists the files again. A file that cannot be read still is.
  const unread: string[] = [];
  const rows: Row[] = await readLedgerUnionRecords(opts.stateDir, { step: steps, rotationLines: routingLedgerLines(opts.stateDir), onUnreadArchive: (path) => unread.push(path),
    onUnreadLive: (path) => unread.push(path), onUnreadDirectory: (path) => unread.push(path) });
  if (unread.length > 0) throw new Error(`routing result ledger unreadable: ${unread.join(", ")}`);
  const recorded: Array<RoutingExperimentResult | SolModelExperimentResult> = [];
  const append = (measured: RoutingExperimentResult | SolModelExperimentResult, terminalDay?: string): void => {
    const first = terminalDay === undefined ? undefined : rows.find(row =>
      row.step === "routing.experiment.result" && row.experiment_id === measured.id && row.day === terminalDay);
    const { result, noiseFloor } = withNoiseFloor(measured, rows, text(object(first?.noise_floor).withheldWinner) || null);
    appendLedger(join(opts.stateDir, LEDGER_FILENAME), { run_id: `ROUTING-RESULT-${result.id}-${today}`,
      task_id: result.id, step: "routing.experiment.result", experiment_id: result.id, day: today, result, noise_floor: noiseFloor });
    recorded.push(result);
  };
  for (const experiment of opts.experiments ?? ROUTING_EXPERIMENTS) {
    if (today < experiment.startedOn) continue;
    const prior = rows.filter(row => row.step === "routing.experiment.result" && row.experiment_id === experiment.id
      && text(row.day) <= today).sort((a, b) => text(a.day).localeCompare(text(b.day)));
    if (prior.some(row => row.day === today)) continue;
    const terminal = prior.map(row => row.result as RoutingExperimentResult).find(result => result.status !== "running");
    const result = terminal ? { ...terminal, day: today } : evaluateRoutingExperimentResult(rows, experiment, today);
    append(result, terminal?.day);
  }
  if (!opts.experiments) {
    const solExperiment = registerSolModelExperiment(opts.stateDir, rows, today);
    if (solExperiment && today >= solExperiment.startedOn && !rows.some(row =>
      row.step === "routing.experiment.result" && row.experiment_id === solExperiment.id && row.day === today)) {
      const terminal = firstSolModelTerminalResult(rows, today);
      append(terminal ? { ...terminal, day: today } : evaluateSolModelExperiment(rows, solExperiment, today), terminal?.day);
    }
  }
  noteDailyPass(opts.stateDir, "routing.experiment.result", today, due(opts.experiments ? undefined : readSolModelExperiment(opts.stateDir)));
  return recorded;
}
