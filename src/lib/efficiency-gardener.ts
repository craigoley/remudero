import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { stringify } from "yaml";
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import { acquireDrainLock, DrainLockError } from "./drain-lock.js";
import { RmdError } from "./errors.js";
import { isRecyclePauseDetail } from "./fleet-control.js";
import { writeAtomic } from "./fs-race-safe.js";
import { efficiencyReceipts } from "./garden-registry.js";
import { GARDEN_LEDGER_BUCKET_MS as HOUR_MS, landedPrUrl, prepareGardenTaskIds, recordGardenMintTimeout, releaseGardenTaskIds, type GardenTaskIdMinter, type GardenWorkspacePort } from "./gardener.js";
import { slug as kebabSlug } from "./feedback-docket.js";
import { median, NEAR_PASSES, SAMPLE_RETENTION_MS, SIGNAL_SIGMAS, theilSen, type Point } from "./host-resource-gardener.js";
import { ledgerRowsFor } from "./ledger-union.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { renderRuledShard, type MachineJudgement } from "./machine-filing-judge.js";
import { costPriority, machineShardLandingRefusal, machineShardLintRefusal, machineShardRisk } from "./machine-filing.js";
import { loadPlanFromYaml, type Plan, type Task } from "./plan.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { taskRulingPin } from "./task-linter.js";

const BASELINE_HOURS = 48;
const WORKER_MINUTE_MS = 60_000;
const OFF = "EFFICIENCY_OFF";

const REVIEW_STEPS = ["review.reviewer", "review.reviewer.rerun", "review.posted", "review.semantic_incomplete"] as const;
const RECYCLE_STEPS = ["daemon.pause", "daemon.admission_held"] as const;
const SOURCE_STEPS = [...REVIEW_STEPS, "fix.done", "daemon.loop_stall_profile", "garden.lifecycle", ...RECYCLE_STEPS, "daemon.tick"] as const;

type Row = Record<string, unknown>;
interface SourceReading { key: string; ms: number; at: number; steps: readonly string[] }
interface SourceHistory { steps: readonly string[]; samples: Point[]; filed?: string }
interface ReviewHead { head: string; at: number }
interface EfficiencyState {
  end: number;
  sources: Record<string, SourceHistory>;
  reviewHeads: Record<string, ReviewHead>;
}

export interface EfficiencyFinding {
  source: string;
  origin: string;
  minutesPerHour: number;
  baseline: number;
  noise: number;
  steps: readonly string[];
  since: string;
  through: string;
}

export interface EfficiencyPorts {
  stateDir: string;
  log: (step: string, fields: Record<string, unknown>) => void;
  planOrigins: () => ReadonlyMap<string, string> | Promise<ReadonlyMap<string, string>>;
  file: (finding: EfficiencyFinding) => string | undefined | Promise<string | undefined>;
  clock?: Pick<Clock, "now">;
  rows?: typeof ledgerRowsFor;
}

const timeOf = (row: Row): number => Date.parse(typeof row.ts === "string" ? row.ts : "");
const stringOf = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const duration = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
const hour = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;
const iso = (ms: number): string => clockFromMillisFn(() => ms).iso();

function directReading(row: Row, at: number): SourceReading | undefined {
  const step = row.step;
  if (step === "fix.done" && typeof row.subtype === "string" && row.subtype !== "success") {
    return { key: `fix:${kebabSlug(row.subtype)}`, ms: duration(row.worker_duration_ms) || duration(row.elapsed_ms), at, steps: [step] };
  }
  if (step === "garden.lifecycle" && ["completed", "failed", "cancelled"].includes(String(row.phase)) && typeof row.name === "string") {
    return { key: `garden:${kebabSlug(row.name)}`, ms: duration(row.executionMs), at, steps: [step] };
  }
  if (step === "daemon.loop_stall_profile" && Array.isArray(row.top_frames)) {
    const top = row.top_frames[0] as Row | undefined;
    const frame = stringOf(top?.module) ?? stringOf(top?.url);
    const site = frame === undefined ? "unknown" : basename(frame);
    return { key: `stall:${kebabSlug(site)}:${kebabSlug(stringOf(top?.function) ?? "anonymous")}`,
      ms: duration(top?.self_ms), at, steps: [step] };
  }
  return undefined;
}

interface ReviewAttempt {
  pr?: string;
  head?: string;
  at: number;
  ms: number;
  retryMs: number;
  withheld: boolean;
  posted: boolean;
}

function reviewReadings(rows: readonly Row[], heads: Record<string, ReviewHead>, start: number, end: number): SourceReading[] {
  const attempts = new Map<string, ReviewAttempt>();
  for (const row of rows) {
    if (!REVIEW_STEPS.some(step => row.step === step)) continue;
    const run = stringOf(row.run_id);
    if (run === undefined) continue;
    const attempt = attempts.get(run) ?? { at: 0, ms: 0, retryMs: 0, withheld: false, posted: false };
    attempt.pr ??= stringOf(row.pr_url);
    attempt.head ??= stringOf(row.head_sha);
    attempt.at = Math.max(attempt.at, timeOf(row));
    if (row.step === "review.reviewer") attempt.ms += duration(row.worker_duration_ms);
    if (row.step === "review.reviewer.rerun") attempt.retryMs += duration(row.worker_duration_ms);
    if (row.step === "review.semantic_incomplete") attempt.withheld = true;
    if (row.step === "review.posted") {
      attempt.posted = true;
      attempt.withheld ||= Array.isArray(row.proof_exec) && row.proof_exec.includes("inconclusive_load");
    }
    attempts.set(run, attempt);
  }
  const readings: SourceReading[] = [];
  for (const attempt of [...attempts.values()].sort((a, b) => a.at - b.at)) {
    const { pr, head, at, ms, retryMs, withheld, posted } = attempt;
    if (!withheld && !posted) continue;
    const previous = pr === undefined ? undefined : heads[pr];
    const repeat = head !== undefined && previous?.head === head && previous.at < at;
    const wastedMs = retryMs + (withheld || repeat ? ms : 0);
    if (at >= start && wastedMs > 0) {
      readings.push({ key: "review:repeat-or-withheld", ms: wastedMs, at, steps: REVIEW_STEPS });
    }
    if (pr !== undefined && head !== undefined && at > (previous?.at ?? 0)) heads[pr] = { head, at };
  }
  for (const [pr, entry] of Object.entries(heads)) {
    if (entry.at < end - BASELINE_HOURS * HOUR_MS) delete heads[pr];
  }
  return readings;
}

/** Count only time bracketed by observations of the same pause episode with an admission hold. */
function recycleReadings(rows: readonly Row[]): SourceReading[] {
  const paused = new Map<string, { episode: string; at: number; held: boolean }>();
  const readings: SourceReading[] = [];
  for (const row of rows) {
    const run = stringOf(row.run_id);
    if (!run) continue;
    const prior = paused.get(run);
    if (row.step === "daemon.admission_held" && prior && row.control === "PAUSE" && isRecyclePauseDetail(stringOf(row.detail))) {
      prior.held = true;
    }
    if (row.step !== "daemon.pause") continue;
    const episode = stringOf(row.drain_episode);
    if (!episode || !isRecyclePauseDetail(stringOf(row.detail))) {
      paused.delete(run);
      continue;
    }
    const at = timeOf(row);
    if (prior?.episode === episode && prior.held) {
      for (let from = prior.at; from < at; ) {
        const to = Math.min(at, hour(from) + HOUR_MS);
        readings.push({ key: "recycle:pause", ms: to - from, at: from, steps: RECYCLE_STEPS });
        from = to;
      }
    }
    paused.set(run, { episode, at, held: false });
  }
  return readings;
}

function sourceSignal(samples: readonly Point[]): { baseline: number; noise: number; sustained: boolean } | undefined {
  if (samples.length <= BASELINE_HOURS) return undefined;
  const recent = samples.slice(BASELINE_HOURS);
  const first = samples[0]!.x;
  const history = samples.slice(0, BASELINE_HOURS).map(p => ({ x: (p.x - first) / HOUR_MS, y: p.y }));
  const fit = theilSen(history);
  if (!fit) return undefined;
  const predict = (x: number) => fit.intercept + fit.slope * x;
  const noise = 1.4826 * median(history.map(p => Math.abs(p.y - predict(p.x))));
  const baselineAt = (p: Point) => Math.max(0, predict((p.x - first) / HOUR_MS));
  const sustained = recent.length === NEAR_PASSES &&
    recent.at(-1)!.x - recent[0]!.x === (NEAR_PASSES - 1) * HOUR_MS &&
    recent.every(p => p.y > baselineAt(p) + SIGNAL_SIGMAS * noise);
  return { baseline: baselineAt(recent.at(-1)!), noise, sustained };
}

function fileBytes(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

async function readPass(ports: EfficiencyPorts, start: number, recover: boolean) {
  const liveBytes = fileBytes(join(ports.stateDir, LEDGER_FILENAME));
  const steps = recover ? [...SOURCE_STEPS, "efficiency.sample", "efficiency.filed"] : SOURCE_STEPS;
  const result = await (ports.rows ?? ledgerRowsFor)(ports.stateDir, { steps, since: iso(start) }, { refuseIncomplete: true });
  // Source sizes account for the live snapshot and compressed archives opened for the keyed query.
  const bytes = liveBytes + result.archivesOpened.reduce((sum, path) => sum + fileBytes(path), 0);
  return { result, bytes };
}

async function measurePass(ports: EfficiencyPorts): Promise<void> {
  const end = hour((ports.clock ?? systemClock).now());
  const statePath = join(ports.stateDir, "efficiency-state.json");
  const seeded = existsSync(statePath);
  const state: EfficiencyState = seeded ? JSON.parse(readFileSync(statePath, "utf8"))
    : { end: end - (BASELINE_HOURS + 1) * HOUR_MS, sources: {}, reviewHeads: {} };
  if (end <= state.end) return;
  const persist = () => writeAtomic(statePath, JSON.stringify(state) + "\n");
  const latest = end - HOUR_MS;
  const start = seeded ? latest : state.end;
  const { result, bytes } = await readPass(ports, start - HOUR_MS, !seeded);
  if (!result.ok) {
    ports.log("efficiency.declined", { reason: "ledger read incomplete", unread: result.unread.length, failed: true });
    return;
  }
  const rows = result.rows.filter(row => {
    const at = timeOf(row);
    return at >= start - HOUR_MS && at < end;
  }).sort((a, b) => timeOf(a) - timeOf(b));
  const observed = new Set(rows.filter(row => row.step === "daemon.tick").map(row => hour(timeOf(row))));
  const readings = rows.flatMap(row => directReading(row, timeOf(row)) ?? []);
  readings.push(...reviewReadings(rows, state.reviewHeads, start, end));
  readings.push(...recycleReadings(rows));
  const totals = new Map<string, Map<number, number>>();
  for (const reading of readings) {
    if (reading.ms <= 0 || reading.at < start) continue;
    state.sources[reading.key] ??= { steps: reading.steps, samples: [] };
    const source = totals.get(reading.key) ?? new Map<number, number>();
    const bucket = hour(reading.at);
    observed.add(bucket);
    source.set(bucket, (source.get(bucket) ?? 0) + reading.ms / WORKER_MINUTE_MS);
    totals.set(reading.key, source);
  }
  if (!seeded) {
    const receipts = efficiencyReceipts(result.rows);
    for (const sample of receipts.samples) {
      if (sample.at < start || sample.at >= end || hour(sample.at) !== sample.at) continue;
      state.sources[sample.source] ??= { samples: [], steps: sample.steps };
      observed.add(sample.at);
      const source = totals.get(sample.source) ?? new Map<number, number>();
      source.set(sample.at, sample.minutes);
      totals.set(sample.source, source);
    }
    for (const [key, filing] of receipts.filed) {
      const history = state.sources[key] ??= { samples: [], steps: [] };
      history.filed = filing;
    }
  }
  const measured = [...observed].filter(bucket => bucket >= start).sort((a, b) => a - b);
  const filings: EfficiencyFinding[] = [];
  for (const [source, history] of Object.entries(state.sources)) {
    history.samples = [...history.samples, ...measured.map(x => ({ x, y: totals.get(source)?.get(x) ?? 0 }))]
      .filter(p => p.x >= end - SAMPLE_RETENTION_MS)
      .slice(-(BASELINE_HOURS + NEAR_PASSES));
    if (measured.at(-1) !== latest) continue;
    const minutes = history.samples.at(-1)!.y;
    const signal = sourceSignal(history.samples);
    ports.log("efficiency.sample", { source, waste_minutes: minutes, minutes_per_hour: minutes, since: iso(latest),
      through: iso(end), steps: history.steps, ledger_bytes_read: bytes, ...(signal ?? {}) });
    if (history.filed === undefined && signal?.sustained) {
      filings.push({ source, origin: `efficiency:${source}`, minutesPerHour: minutes, baseline: signal.baseline, noise: signal.noise,
        steps: history.steps, since: iso(latest), through: iso(end) });
    }
  }
  state.end = end;
  persist();
  if (!filings.length) return;
  const open = await ports.planOrigins();
  for (const finding of filings) {
    if (existsSync(join(ports.stateDir, OFF))) {
      ports.log("efficiency.declined", { reason: OFF });
      return;
    }
    const task = open.get(finding.origin);
    if (task !== undefined) {
      ports.log("efficiency.declined", { source: finding.source, origin: finding.origin, task, reason: "open task carries this origin" });
      continue;
    }
    let filed: string | undefined;
    try {
      filed = await ports.file(finding);
    } catch (error) {
      ports.log("efficiency.declined", { source: finding.source, origin: finding.origin, reason: String(error), failed: true });
      continue;
    }
    if (filed === undefined) {
      if (existsSync(join(ports.stateDir, OFF))) {
        ports.log("efficiency.declined", { reason: OFF });
        return;
      }
      ports.log("efficiency.declined", { source: finding.source, origin: finding.origin, reason: "machine filing did not land" });
      continue;
    }
    state.sources[finding.source]!.filed = filed;
    persist();
    ports.log("efficiency.filed", { ...finding, filing: filed });
  }
}

/** Owns only the observation state; all task writes go through the machine filing port. */
export async function runEfficiencyGardener(ports: EfficiencyPorts): Promise<void> {
  if (existsSync(join(ports.stateDir, OFF))) {
    ports.log("efficiency.declined", { reason: OFF });
    return;
  }
  try {
    const lock = acquireDrainLock(join(ports.stateDir, "efficiency-state.lock"));
    try {
      await measurePass(ports);
    } finally {
      lock.release();
    }
  } catch (error) {
    const busy = error instanceof DrainLockError;
    ports.log("efficiency.declined", { reason: busy ? "another efficiency pass is running" : String(error), failed: !busy });
  }
}

type Judge = (task: Task, catalog: Plan) => Promise<MachineJudgement>;

/** The draft was read and turned down, by the judge or by a check of its text: the same draft meets the same answer.
 *  Every other failure of a filing says nothing about the draft. */
export class DraftRefusedError extends RmdError {
  constructor(message: string) {
    super("gardener", 1, message);
  }
}

/** One record a garden drafted from what it measured, before its verification is judged. */
export interface MeasuredShard {
  /** The shard's file name after its id, and the id's own record fields. */
  slug: string;
  record: (taskId: string, shard: string) => Record<string, unknown>;
  title: string;
  body: string;
  proof: string;
}

/** Judge the proposal before requesting auto verification, then give only its shard to the plan landing. */
export function fileMeasuredShardVia(openWorkspace: GardenWorkspacePort, mint: GardenTaskIdMinter, judge: Judge,
  log: EfficiencyPorts["log"], stateDir: string, source: string): (draft: (root: string) => MeasuredShard) => Promise<string | undefined> {
  return async draftIn => {
    const ws = await openWorkspace();
    try {
      const [taskId] = await prepareGardenTaskIds(ws, 1, mint, Boolean(mint.async));
      if (taskId === undefined) throw new Error(`${source} filing reserved no task id`);
      const measured = draftIn(ws.root);
      const path = join(resolveRepoLayout(ws.root).planDir, "tasks.d", `${taskId}-${measured.slug}.yaml`);
      const shard = relative(ws.root, path);
      const record = measured.record(taskId, shard);
      const draft = stringify([{ id: taskId, repo: "remudero", depends_on: [], type: "implement", verify: "human",
        risk: machineShardRisk(record.files as string[]), status: "queued", attempts: 0, author_class: "machine", ...record }], { lineWidth: 0 });
      const draftRefusal = machineShardLintRefusal(draft, shard);
      if (draftRefusal) throw new DraftRefusedError(draftRefusal);
      const catalog = loadPlanFromYaml(draft, shard);
      const task = catalog.byId.get(taskId)!;
      const judged = await judge(task, catalog);
      if (judged.kind !== "ruled" || judged.ruling.action !== "proceed") {
        throw judged.kind === "unavailable" ? new Error(judged.reason) : new DraftRefusedError(judged.ruling.reasons.join(", "));
      }
      const ruled = renderRuledShard(draft, shard, taskRulingPin({ ...task, verify: "auto" }), judged.ruling);
      if ("refused" in ruled) throw new DraftRefusedError(ruled.refused);
      if (existsSync(join(stateDir, OFF))) return undefined;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, ruled.contents);
      const refused = machineShardLandingRefusal(ws.root, [shard]);
      if (refused !== undefined) throw new DraftRefusedError(refused);
      return landedPrUrl(await ws.land({
        paths: [shard], title: measured.title,
        body: [measured.body, "", "## Acceptance", `- claim: the ${source} observation is filed under its source origin`,
          `  proof: grep: ${measured.proof} in ${shard}`].join("\n"),
      }), `${source} gardener`);
    } catch (error) {
      recordGardenMintTimeout(error, "efficiency", (step, fields = {}) => log(step, fields));
      throw error;
    } finally {
      await releaseGardenTaskIds(ws, `${source} observation did not open a filing`, Boolean(mint.async));
      await ws.dispose();
    }
  };
}

export function fileEfficiencyVia(openWorkspace: GardenWorkspacePort, mint: GardenTaskIdMinter, judge: Judge,
  log: EfficiencyPorts["log"], stateDir: string): EfficiencyPorts["file"] {
  const file = fileMeasuredShardVia(openWorkspace, mint, judge, log, stateDir, "efficiency");
  return finding => {
    const rationale = `${finding.source} used ${finding.minutesPerHour.toFixed(2)} minutes per hour against a fitted ` +
      `baseline of ${finding.baseline.toFixed(2)} with noise of ${finding.noise.toFixed(2)} across ${NEAR_PASSES} elevated passes. ` +
      `Latest hour: ${finding.since} to ${finding.through}. Ledger steps: ${finding.steps.join(", ")}.`;
    return file(() => ({
      slug: "efficiency-observation", title: `chore(plan): record excess ${finding.source} waste`, body: rationale, proof: finding.origin,
      record: (taskId, shard) => ({
        title: `Measure and propose a remedy for ${finding.source} waste`, priority: costPriority(finding.minutesPerHour), origin: finding.origin,
        files: [shard], acceptance: [{
          claim: "Record the excess's attribution and one bounded remedy in this task's observation note",
          proof: `grep: efficiency-observation\\.${taskId} in ${shard}`,
        }],
        design: "Use the cited ledger steps to attribute the excess and record one bounded remedy in the task note under the marker matched by the acceptance proof.\n" +
          "NO-INVARIANTS: This task records evidence and a proposal in its own note without applying the remedy.",
        rationale,
      }),
    }));
  };
}
