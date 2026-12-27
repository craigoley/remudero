import { createHash } from "node:crypto";
import { join } from "node:path";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";

/**
 * lib/actions-minutes.ts (W1-T18358): what the private repositories spend on GitHub Actions, counted several times a day.
 *
 * GitHub's App permissions do not cover billing, so the spend is counted from workflow runs and their check runs and priced
 * from GitHub's published rates. The included amount is money, not minutes: a slim runner draws a third of a standard one.
 *
 * Each four-hour slice is read once, an hour after it ends. Then the pass does three things. A job that grew is handed to
 * triage as one incident for its repository, with what changed. The month is projected; over the included amount, the fleet
 * gathers machine notes longer ({@link machineNoteGatherMs}). When three days confirm it, one notice names the run-out day.
 * It never refuses or delays a build, never changes a budget, and stays silent about a repository it could not read.
 *
 * Known misses, both small: a re-run started after its slice was read, and a job still running then. On a full day the same
 * count came within 1% of the bill.
 */

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

export const ACTIONS_MINUTES_REPORT_STEP = "actions_minutes.report";
export const ACTIONS_MINUTES_GROWTH_STEP = "actions_minutes.job_grew";
export const ACTIONS_MINUTES_UNREAD_STEP = "actions_minutes.unread";
export const ACTIONS_MINUTES_NOTICE_STEP = "actions_minutes.notice";
export const ACTIONS_MINUTES_FAILED_STEP = "actions_minutes.failed";
export const ACTIONS_MINUTES_STATE_FILE = "actions-minutes.json";
/** The one fact other parts of the fleet read, kept apart so they never parse the counts. */
export const ACTIONS_MINUTES_VERDICT_FILE = "actions-minutes-verdict.json";

/** GitHub's rates in thousandths of a dollar a minute (docs.github.com actions-runner-pricing, read 2026-12-23). */
const STANDARD_RATE = 6;
const RATES: ReadonlyArray<readonly [RegExp, number]> = [
  [/^self-hosted$/i, 0], [/^ubuntu-slim$/i, 2], [/^ubuntu-.*-arm$/i, 5], [/^windows-/i, 10], [/^macos-/i, 62],
];
/** GitHub Enterprise Cloud's included compute usage: $300 a month, which is 50,000 standard minutes. */
export const INCLUDED_STANDARD_MINUTES = 50_000;
const INCLUDED = INCLUDED_STANDARD_MINUTES * STANDARD_RATE;

const SLICE_HOURS = 4;
const SETTLE_MS = HOUR_MS;
/** An older day is read whole while it is this small, else slice by slice. */
const WHOLE_DAY_RUNS_MAX = 300;
const RUN_SEARCH_LIMIT = 1000;
const SUITES_PER_READ = 50;
/** PRIMARY CONTROL of the first count of a month, which takes several passes. A short host starts only four or five
 *  passes a day, and one day of a busy month takes about 500 reads: at 200 a pass the count never caught up. */
export const ACTIONS_MINUTES_READS_PER_PASS_MAX = 1000;
/** Repositories read at the same time. Each read is its own process, so this bounds the pass's memory. */
export const ACTIONS_MINUTES_READ_WIDTH = 4;
/** Kept back from the counting, so that an incident found while a month is still being read can say what changed. */
const HISTORY_READS_SHARE = 0.05;
const BASELINE_DAYS = 7;
const BASELINE_MIN_DAYS = 5;
/** Per-job detail is kept this long; an older day keeps its total only, for the month. */
const DETAIL_DAYS = BASELINE_DAYS + 2;
const GROWTH_FACTOR = 2;
const GROWTH_MIN = 100 * STANDARD_RATE;
const FINDING_REPEAT_MS = 7 * DAY_MS;
const RATE_TTL_MS = DAY_MS;
/** The notice closes under this share of the included amount, so a projection near the line cannot flap. */
const RECOVERED_SHARE = 0.9;
/** W1-T18358: how long machine notes gather while the projected month is over, and how old a verdict may be. */
export const GATHER_LONGER_MS = 2 * HOUR_MS;
const VERDICT_MAX_AGE_MS = DAY_MS;

/** One job's spend in a slice: thousandths of a dollar, billed minutes, and job executions on any runner. `free`: its
 *  minutes on a runner that costs nothing. */
type JobSpend = [cost: number, minutes: number, runs: number, free: number];
/** `estimated`: the minutes priced from the runs around them, not from their own run. `allRunners`: `jobs` holds the
 *  minutes that ran free too, which a slice from an earlier version left out. */
interface Slice { repo: string; startMs: number; hours: number; cost: number; merged: number; estimated?: number; jobs?: Record<string, JobSpend>; allRunners?: true }
/** A job's rate at the times of the runs that were asked for it, oldest first, and when the last of them was asked. */
interface SeenRates { seen: Array<[runMs: number, rate: number]>; readMs: number }
interface MinutesState {
  slices: Slice[];
  /** What runs showed about their runner, by repository, workflow, version of the workflow files and job. */
  runners: Record<string, SeenRates>;
  handedOff: Record<string, number>;
  lastPassMs?: number;
  lastSettledMs?: number;
  backlog?: boolean;
  notice?: { month: string; url: string };
}

interface MinutesVerdict { atMs: number; over: boolean }

/** The notice as lib/escalate.ts takes it. Its own type, since an import from there would close a module cycle. */
export interface ActionsMinutesNotice {
  class: "MANUAL"; taskId: string; summary: string; detail: string; recommendation: string; consequence: string; headDedup: "independent";
  options: Array<{ label: string; detail: string; kind: { type: "operator-only" } }>;
}

export interface ActionsMinutesPorts {
  stateDir: string;
  clock?: Clock;
  log: (step: string, extra?: Record<string, unknown>) => void;
  readJson: (args: string[]) => Promise<unknown>;
  /** Hands one growth incident to triage, which drafts the task for the repository it names. */
  handoff: (h: { id: string; raw: string; origin: string }) => void;
  openIncidentOrigins: () => ReadonlySet<string>;
  escalate: (e: ActionsMinutesNotice) => string;
  closeIssue: (url: string, comment: string) => unknown;
  readsPerPass?: number;
}

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const list = (value: unknown, what: string): Record<string, unknown>[] => {
  if (!Array.isArray(value)) throw new Error(`actions-minutes: GitHub returned no ${what}`);
  return value.map(object);
};
const isoOf = (ms: number): string => fixedClock(ms).iso().replace(/\.\d+Z$/, "Z");
const dayOf = (ms: number): string => isoOf(ms).slice(0, 10);
const dayStart = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;
const monthStart = (ms: number): number => Date.parse(`${isoOf(ms).slice(0, 7)}-01T00:00:00Z`);
/** The run's workflow file. A workflow from another ref is listed as `path@ref`; one of GitHub's own has no file. */
const workflowPath = (run: Record<string, unknown>): string => String(run.path).replace(/@.*$/, "");
const nextMonthStart = (ms: number): number => monthStart(monthStart(ms) + 32 * DAY_MS);
const settledEnd = (nowMs: number): number => Math.floor((nowMs - SETTLE_MS) / (SLICE_HOURS * HOUR_MS)) * SLICE_HOURS * HOUR_MS;
const endOf = (s: Slice): number => s.startMs + s.hours * HOUR_MS;
const standard = (cost: number): number => Math.round(cost / STANDARD_RATE);
const minutesText = (cost: number): string => standard(cost).toLocaleString("en-US");
const errorText = (e: unknown): string => String((e as Error)?.message ?? e);

function readState(stateDir: string): MinutesState {
  const raw = readFileIfExists(join(stateDir, ACTIONS_MINUTES_STATE_FILE));
  const read = raw === undefined ? {} : JSON.parse(raw) as Partial<MinutesState>;
  // A count from before runners were observed priced our own machine as GitHub's, so it starts over. Job detail without
  // the free minutes would make a job that comes back from our own machine look new, so those days are read once more.
  const slices = read.runners === undefined ? [] : (read.slices ?? []).filter((s) => s.jobs === undefined || s.allRunners === true);
  return { ...read, slices, runners: read.runners ?? {}, handedOff: read.handedOff ?? {} };
}

/** Whether a slice settled since the last pass, or an hour passed with days still unread. */
export function actionsMinutesDue(stateDir: string, clock: Clock = systemClock): boolean {
  let state: MinutesState;
  try {
    state = readState(stateDir);
  } catch (e) {
    void e; // the pass reads the file again, names the damage and starts over
    return true;
  }
  return state.lastSettledMs !== settledEnd(clock.now()) ||
    (state.backlog === true && clock.now() - (state.lastPassMs ?? 0) >= HOUR_MS);
}

/** How long a machine-written note may gather before it lands: `normalMs`, or {@link GATHER_LONGER_MS} while the
 *  projected month is over the included amount. No verdict, a damaged one or an old one changes nothing. */
export function machineNoteGatherMs(stateDir: string, normalMs: number, nowMs: number): number {
  let verdict: Partial<MinutesVerdict>;
  try {
    verdict = object(JSON.parse(readFileIfExists(join(stateDir, ACTIONS_MINUTES_VERDICT_FILE)) ?? "{}"));
  } catch (e) {
    void e; // a damaged watch must never hold a note back
    return normalMs;
  }
  return verdict.over === true && typeof verdict.atMs === "number" && nowMs - verdict.atMs <= VERDICT_MAX_AGE_MS ? Math.max(normalMs, GATHER_LONGER_MS) : normalMs;
}

/** The rate a job is billed at. A runner of our own can carry any label, so its group tells it from GitHub's: a standard
 *  hosted runner is in "GitHub Actions" and a larger one in "Default Larger Runners". Unknown is priced as standard Linux. */
export function runnerRate(labels: readonly string[], group?: unknown): number {
  for (const [label, rate] of RATES) if (labels.some((l) => label.test(l))) return rate;
  const own = typeof group === "string" && group !== "" && group !== "GitHub Actions" && !/larger runners/i.test(group);
  return own && !labels.some((l) => /^ubuntu-/i.test(l)) ? 0 : STANDARD_RATE;
}

/** Whole minutes one job attempt is billed for: rounded up, and nothing for a skipped or unfinished one. */
export function billedMinutes(job: { conclusion?: unknown; startedAt?: unknown; completedAt?: unknown }): number {
  if (typeof job.conclusion !== "string" || job.conclusion.toLowerCase() === "skipped") return 0;
  const ms = Date.parse(String(job.completedAt)) - Date.parse(String(job.startedAt));
  return Number.isFinite(ms) ? Math.max(1, Math.ceil(ms / MIN_MS)) : 0;
}

/** Thrown once a pass has used its reads; known by identity, since it carries nothing else. */
const READS_SPENT = new Error("the pass's read bound is spent");

/** One pass's GitHub reads, counted; the pass stops at its bound and leaves the rest for the next one. */
class MinutesReader {
  #left: number;
  readonly #historyReads: number;
  /** The version of each run's workflow file in its own commit. */
  readonly #versions = new WeakMap<Record<string, unknown>, string>();
  /** The runs that named their runners themselves. */
  readonly #asked = new WeakSet<Record<string, unknown>>();
  constructor(private readonly ports: ActionsMinutesPorts, private readonly state: MinutesState, private readonly nowMs: number) {
    this.#left = ports.readsPerPass ?? ACTIONS_MINUTES_READS_PER_PASS_MAX;
    this.#historyReads = Math.floor(this.#left * HISTORY_READS_SHARE);
  }

  async read(args: string[]): Promise<Record<string, unknown>> {
    return object(await this.#counted(args, this.#historyReads));
  }

  /** The one place that calls GitHub, so no read escapes the bound. `keep` reads are left for a later stage. */
  async #counted(args: string[], keep: number): Promise<unknown> {
    if (this.#left <= keep) throw READS_SPENT;
    this.#left--;
    return this.ports.readJson(args);
  }

  async privateRepositories(): Promise<string[]> {
    const names: string[] = [];
    let seen = 0;
    for (let page = 1; ; page++) {
      const body = await this.read(["api", `installation/repositories?per_page=100&page=${page}`]);
      const rows = list(body.repositories, "repository list");
      seen += rows.length;
      names.push(...rows.filter((r) => r.private === true).map((r) => String(r.full_name)));
      if (rows.length === 0 || seen >= Number(body.total_count)) return names.sort();
    }
  }

  /** Every run created in [fromMs, toMs); a window over GitHub's search limit is read in halves. */
  async runs(repo: string, fromMs: number, toMs: number, wholeMax = Infinity): Promise<Record<string, unknown>[] | "too-many"> {
    const window = `${isoOf(fromMs)}..${isoOf(toMs - 1000)}`;
    const page = (n: number) => this.read(["api", `repos/${repo}/actions/runs?created=${window}&per_page=100&page=${n}`]);
    const first = await page(1);
    const total = Number(first.total_count);
    const found = list(first.workflow_runs, "workflow runs");
    if (!Number.isFinite(total)) throw new Error("actions-minutes: GitHub returned no run count");
    if (total > wholeMax) return "too-many";
    if (total > RUN_SEARCH_LIMIT && toMs - fromMs > MIN_MS) {
      const middle = fromMs + Math.ceil((toMs - fromMs) / 2 / 1000) * 1000;
      return [...await this.runs(repo, fromMs, middle) as Record<string, unknown>[], ...await this.runs(repo, middle, toMs) as Record<string, unknown>[]];
    }
    for (let n = 2; found.length < total; n++) {
      const more = list((await page(n)).workflow_runs, "workflow runs");
      if (more.length === 0) throw new Error(`actions-minutes: ${found.length} of ${total} workflow runs were returned`);
      found.push(...more);
    }
    return found;
  }

  /** Every attempt's jobs by check suite. A suite that is missing or longer than a page is read through the jobs list.
   *  `object` answers null for a commit without the file, where `file` fails the whole query. */
  async jobs(repo: string, runs: readonly Record<string, unknown>[]): Promise<Map<Record<string, unknown>, Record<string, unknown>[]>> {
    const out = new Map<Record<string, unknown>, Record<string, unknown>[]>();
    const [owner, name] = repo.split("/");
    for (let at = 0; at < runs.length; at += SUITES_PER_READ) {
      const batch = runs.slice(at, at + SUITES_PER_READ);
      const ids = JSON.stringify(batch.map((r) => String(r.check_suite_node_id)));
      const fileOf = (run: Record<string, unknown>) => `${String(run.head_sha)}:${workflowPath(run)}`;
      const files = [...new Set(batch.filter((r) => workflowPath(r).startsWith(".github/")).map(fileOf))];
      const body = await this.read(["api", "graphql", "-f", `query=query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){id ` +
        `${files.map((file, i) => `f${i}:object(expression:${JSON.stringify(file)}){oid}`).join(" ")}} ` +
        `nodes(ids:${ids}){... on CheckSuite{id ` +
        "checkRuns(first:100,filterBy:{checkType:ALL}){pageInfo{hasNextPage} nodes{name conclusion startedAt completedAt}}}}}"]);
      const data = object(body.data);
      const versions = object(data.repository);
      const suites = new Map(list(data.nodes, "check suites").map((s) => [s.id, s]));
      for (const run of batch) {
        this.#versions.set(run, String(object(versions[`f${files.indexOf(fileOf(run))}`]).oid));
        const checks = object(object(suites.get(run.check_suite_node_id)).checkRuns);
        const whole = object(checks.pageInfo).hasNextPage === false;
        out.set(run, whole ? list(checks.nodes, "check runs") : await this.runJobs(repo, run));
      }
    }
    return out;
  }

  async runJobs(repo: string, run: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    const found: Record<string, unknown>[] = [];
    for (let page = 1; ; page++) {
      const body = await this.read(["api", `repos/${repo}/actions/runs/${String(run.id)}/jobs?filter=all&per_page=100&page=${page}`]);
      const rows = list(body.jobs, "jobs");
      found.push(...rows.map((j) => ({ ...j, startedAt: j.started_at, completedAt: j.completed_at })));
      if (rows.length === 0 || found.length >= Number(body.total_count)) return found;
    }
  }

  #seen(repo: string, run: Record<string, unknown>, name: string): SeenRates {
    return this.state.runners[[repo, String(run.path), this.#versions.get(run), name].join("\t")] ??= { seen: [], readMs: this.nowMs };
  }

  /** Asks one run for its jobs' runners. A check run that is no job of its run costs nothing: a step wrote it. */
  async #lookAt(repo: string, run: Record<string, unknown>, name: string): Promise<void> {
    const rates = new Map([[name, 0]]);
    for (const job of await this.runJobs(repo, run)) {
      // Skipped, or cancelled while it waited: it never got a runner, so it names none.
      if (String(job.conclusion).toLowerCase() === "skipped" || job.runner_group_name === null || job.runner_group_name === "") continue;
      rates.set(String(job.name), runnerRate(Array.isArray(job.labels) ? job.labels.map(String) : [], job.runner_group_name));
    }
    this.#asked.add(run);
    const runMs = Date.parse(String(run.created_at));
    for (const [job, rate] of rates) {
      const known = this.#seen(repo, run, job);
      known.readMs = this.nowMs;
      known.seen = [...known.seen.filter(([ms]) => ms !== runMs), [runMs, rate] as [number, number]].sort((a, b) => a[0] - b[0])
        // Only the ends of a stretch at one rate say anything.
        .filter(([, r], i, all) => i === 0 || i === all.length - 1 || all[i - 1]![1] !== r || all[i + 1]![1] !== r);
    }
  }

  /** The job's rate in each of these runs. A repository variable can move a job to another runner at any time, with no
   *  change to a file. So a run is priced without asking only between two runs seen at one rate; otherwise the first,
   *  the last and then the middle run is asked, which finds the change. */
  async rates(repo: string, name: string, runs: readonly Record<string, unknown>[]): Promise<Map<Record<string, unknown>, number>> {
    const out = new Map<Record<string, unknown>, number>();
    const at = (run: Record<string, unknown>) => Date.parse(String(run.created_at));
    let open = [...runs].sort((a, b) => at(a) - at(b));
    for (;;) {
      const { seen } = this.#seen(repo, open[0]!, name);
      const before = (ms: number) => seen.findLast(([t]) => t <= ms);
      const after = (ms: number) => seen.find(([t]) => t >= ms);
      open = open.filter((run) => {
        const from = before(at(run));
        if (from === undefined || from[1] !== after(at(run))?.[1]) return true;
        out.set(run, from[1]);
        return false;
      });
      if (open.length === 0) return out;
      const ask = before(at(open[0]!)) === undefined ? open[0]! : after(at(open.at(-1)!)) === undefined ? open.at(-1)! : open[open.length >> 1]!;
      await this.#lookAt(repo, ask, name);
    }
  }

  async slice(repo: string, startMs: number, hours: number): Promise<Slice | "too-many"> {
    const toMs = startMs + hours * HOUR_MS;
    const all = await this.runs(repo, startMs, toMs, hours > SLICE_HOURS ? WHOLE_DAY_RUNS_MAX : Infinity);
    if (all === "too-many") return all;
    // Dependabot's own update runs are free on standard runners.
    const runs = all.filter((r) => !String(r.path).startsWith("dynamic/dependabot/"));
    const jobs: Record<string, JobSpend> = {};
    let cost = 0;
    let estimated = 0;
    const timed = new Map<string, { name: string; checks: Array<[run: Record<string, unknown>, minutes: number]> }>();
    for (const [run, checks] of await this.jobs(repo, runs)) {
      for (const check of checks) {
        const minutes = billedMinutes(check);
        if (minutes === 0) continue;
        const name = String(check.name);
        const key = [String(run.path), this.#versions.get(run), name].join("\t");
        if (!timed.has(key)) timed.set(key, { name, checks: [] });
        timed.get(key)!.checks.push([run, minutes]);
      }
    }
    for (const { name, checks } of timed.values()) {
      const rates = await this.rates(repo, name, [...new Set(checks.map(([run]) => run))]);
      for (const [run, minutes] of checks) {
        const rate = rates.get(run)!;
        if (!this.#asked.has(run)) estimated += minutes;
        // One matrix is one job: "test (3, 16)" and "test (4, 16)" grow together.
        const key = [workflowPath(run), String(run.event), name.replace(/ \([^()]*\)$/, "")].join("\t");
        const job = jobs[key] ??= [0, 0, 0, 0];
        job[2]++;
        job[rate === 0 ? 3 : 1]! += minutes;
        job[0] += minutes * rate;
        cost += minutes * rate;
      }
    }
    const merged = object(object((await this.read(["api", "graphql", "-f",
      `query=query{search(type:ISSUE,first:1,query:"repo:${repo} is:pr is:merged merged:${isoOf(startMs)}..${isoOf(toMs - 1000)}"){issueCount}}`])).data).search);
    if (typeof merged.issueCount !== "number") throw new Error("actions-minutes: GitHub returned no merge count");
    return { repo, startMs, hours, cost, merged: merged.issueCount, estimated, jobs, allRunners: true };
  }

  /** The newest commits to a workflow file since `sinceMs`, or why they are not known. */
  async workflowCommits(repo: string, path: string, sinceMs: number): Promise<string> {
    if (!path.startsWith(".github/")) return "GitHub runs this workflow itself, so it has no file here.";
    try {
      const rows = await this.#counted(["api", `repos/${repo}/commits?path=${encodeURIComponent(path)}&since=${isoOf(sinceMs)}&per_page=3`], 0);
      const commits = list(rows, "commits").map((c) => `${String(c.sha).slice(0, 9)} ${String(object(c.commit).message).split("\n")[0]}`);
      return commits.length === 0 ? "The workflow file did not change." : `The workflow file changed: ${commits.join("; ")}.`;
    } catch (e) {
      // The incident says that the history is unknown, never that the file did not change.
      return `The workflow file's history could not be read (${errorText(e)}).`;
    }
  }
}

type Slot = [repo: string, startMs: number, hours: number];
const newestFirst = (a: Slot, b: Slot): number => b[1] - a[1] || a[0].localeCompare(b[0]);

/** The slots still to read, newest first: four-hour slices for two days, whole days before that. */
function unreadSlots(slices: readonly Slice[], repos: readonly string[], fromMs: number, toMs: number): Slot[] {
  const wholeBefore = dayStart(toMs) - DAY_MS;
  const slots: Slot[] = [];
  for (const repo of repos) {
    const mine = slices.filter((s) => s.repo === repo);
    const read = (startMs: number) => mine.some((s) => s.startMs <= startMs && startMs < endOf(s));
    for (let day = dayStart(toMs); day >= fromMs; day -= DAY_MS) {
      const starts = Array.from({ length: 24 / SLICE_HOURS }, (_, i) => day + i * SLICE_HOURS * HOUR_MS).filter((s) => s < toMs);
      const missing = starts.filter((s) => !read(s));
      if (day < wholeBefore && missing.length === starts.length) slots.push([repo, day, 24]);
      else slots.push(...missing.map((s): Slot => [repo, s, SLICE_HOURS]));
    }
  }
  return slots.sort(newestFirst);
}

const within = (slices: readonly Slice[], repo: string, fromMs: number, toMs: number): Slice[] =>
  slices.filter((s) => s.repo === repo && s.startMs >= fromMs && endOf(s) <= toMs);
const hoursOf = (slices: readonly Slice[]): number => slices.reduce((sum, s) => sum + s.hours, 0);
const costOf = (slices: readonly Slice[]): number => slices.reduce((sum, s) => sum + s.cost, 0);

interface Volume { merged: number; jobs: Record<string, JobSpend> }
function volumeOf(slices: readonly Slice[]): Volume {
  const out: Volume = { merged: 0, jobs: {} };
  for (const slice of slices) {
    out.merged += slice.merged;
    for (const [key, spend] of Object.entries(slice.jobs ?? {})) {
      const job = out.jobs[key] ??= [0, 0, 0, 0];
      spend.forEach((n, i) => { job[i]! += n; });
    }
  }
  return out;
}
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface JobGrowth {
  repo: string; workflow: string; event: string; job: string;
  /** The last 24 hours against the seven-day median at this many merged pull requests. */
  cost: number; expected: number;
  minutes: number; runs: number; usualMinutes: number; usualRuns: number; merged: number; usualMerged: number; baselineDays: number;
}

/** The jobs of `repo` whose last 24 hours cost twice their usual share and at least 100 standard minutes more. All but
 *  scheduled jobs run because pull requests do, so their usual share is per merged pull request. */
export function jobGrowth(slices: readonly Slice[], repo: string, endMs: number): JobGrowth[] | "unread" {
  const current = within(slices, repo, endMs - DAY_MS, endMs);
  if (hoursOf(current) !== 24) return "unread";
  const days: Volume[] = [];
  for (let day = dayStart(endMs - DAY_MS) - DAY_MS, i = 0; i < BASELINE_DAYS; day -= DAY_MS, i++) {
    const read = within(slices, repo, day, day + DAY_MS);
    if (hoursOf(read) === 24 && read.every((s) => s.jobs !== undefined)) days.push(volumeOf(read));
  }
  if (days.length < BASELINE_MIN_DAYS) return "unread";
  const now = volumeOf(current);
  const found: JobGrowth[] = [];
  for (const [key, [cost, minutes, runs, free]] of Object.entries(now.jobs)) {
    const [workflow, event, job] = key.split("\t") as [string, string, string];
    const share = (d: Volume) => event === "schedule" ? 1 : Math.max(1, d.merged);
    // Minutes that ran free are priced as today's: a job that comes back from our own machine costs again, but it did not grow.
    const rate = minutes === 0 ? 0 : cost / minutes;
    const expected = median(days.map((d) => ((d.jobs[key]?.[0] ?? 0) + (d.jobs[key]?.[3] ?? 0) * rate) / share(d))) * share(now);
    if (cost < expected * GROWTH_FACTOR || cost - expected < GROWTH_MIN) continue;
    found.push({ repo, workflow, event, job, cost, expected, minutes: minutes + free, runs, merged: now.merged,
      usualMinutes: median(days.map((d) => (d.jobs[key]?.[1] ?? 0) + (d.jobs[key]?.[3] ?? 0))), usualRuns: median(days.map((d) => d.jobs[key]?.[2] ?? 0)),
      usualMerged: median(days.map((d) => d.merged)), baselineDays: days.length });
  }
  return found.sort((a, b) => (b.cost - b.expected) - (a.cost - a.expected));
}

export interface MonthProjection {
  month: string; used: number; projected: number; paceDay: number; paceThreeDays?: number; over: boolean;
  /** Over at the three-day pace too, or already spent: one busy day never earns the notice. */
  confirmed: boolean; recovered: boolean; runOutDay?: string;
}

/** The day on which `counted`, oldest first, used up the included amount. */
function dayUsedUp(counted: readonly Slice[]): string {
  let left = INCLUDED;
  return dayOf(counted.find((s) => (left -= s.cost) <= 0)!.startMs);
}

/** The month at the last day's pace. A repository read in part counts at the pace of the hours that were read. */
export function projectMonth(slices: readonly Slice[], repos: readonly string[], endMs: number): MonthProjection {
  const monthMs = monthStart(endMs - 1);
  const daysLeft = (nextMonthStart(monthMs) - endMs) / DAY_MS;
  const counted = slices.filter((s) => s.startMs >= monthMs && endOf(s) <= endMs).sort((a, b) => a.startMs - b.startMs);
  const used = costOf(counted);
  const pace = (days: number) => {
    const reads = repos.map((repo) => within(slices, repo, endMs - days * DAY_MS, endMs));
    return { cost: reads.reduce((sum, r) => sum + (r.length === 0 ? 0 : costOf(r) / hoursOf(r) * 24), 0),
      complete: reads.length > 0 && reads.every((r) => hoursOf(r) >= days * 24 - SLICE_HOURS) };
  };
  const day = pace(1).cost;
  const three = pace(3);
  const projected = used + day * daysLeft;
  const projectedThree = three.complete ? used + three.cost * daysLeft : undefined;
  const over = projected > INCLUDED;
  const confirmed = used >= INCLUDED || (over && projectedThree !== undefined && projectedThree > INCLUDED);
  return { month: isoOf(monthMs).slice(0, 7), used, projected, paceDay: day, ...(three.complete ? { paceThreeDays: three.cost } : {}), over, confirmed,
    recovered: projected < INCLUDED * RECOVERED_SHARE && projectedThree !== undefined && projectedThree < INCLUDED * RECOVERED_SHARE,
    ...(used >= INCLUDED ? { runOutDay: dayUsedUp(counted) } : over ? { runOutDay: dayOf(endMs + (INCLUDED - used) / day * DAY_MS) } : {}) };
}

const jobLabel = (g: JobGrowth): string => `${g.job} in ${g.workflow} (${g.event})`;

async function handOffGrowth(ports: ActionsMinutesPorts, reader: MinutesReader, state: MinutesState, found: readonly JobGrowth[], nowMs: number, endMs: number): Promise<void> {
  const repo = found[0]!.repo;
  const row = { repository: repo, jobs: found.map((g) => ({ workflow: g.workflow, event: g.event, job: g.job,
    standard_minutes: standard(g.cost), usual: standard(g.expected), runs: g.runs, usual_runs: g.usualRuns })) };
  const fingerprint = createHash("sha256").update(`actions-minutes:${repo}`).digest("hex");
  const origin = `incident#${fingerprint}`;
  const last = state.handedOff[repo];
  if (ports.openIncidentOrigins().has(origin) || (last !== undefined && nowMs - last < FINDING_REPEAT_MS)) {
    ports.log(ACTIONS_MINUTES_GROWTH_STEP, { ...row, outcome: "already-open" });
    return;
  }
  const lines: string[] = [];
  const changes = new Map<string, string>();
  for (const g of found) {
    const change = changes.get(g.workflow) ?? await reader.workflowCommits(repo, g.workflow, endMs - 2 * DAY_MS);
    changes.set(g.workflow, change);
    lines.push(`- ${jobLabel(g)}: ${standard(g.cost)} standard minutes in 24 hours; ${standard(g.expected)} is usual for ${g.merged} merged pull requests. ` +
      `Runs ${g.runs} (usual ${g.usualRuns}), minutes on any runner ${g.minutes} (usual ${g.usualMinutes}), merged pull requests ${g.merged} (usual ${g.usualMerged}). ${change}`);
  }
  ports.handoff({ origin, id: `actions-minutes-${fingerprint.slice(0, 12)}-${dayOf(nowMs).replaceAll("-", "")}`, raw: [
    `actions-minutes: ${repo} spends more GitHub Actions minutes than usual`, "",
    `Repository: ${repo}. The task for the fix belongs to this repository.`,
    `Measured over the 24 hours to ${isoOf(endMs)} against the median of the last ${found[0]!.baselineDays} days read:`, ...lines, "",
    "Find what changed, then make the job run less often, run shorter, or run on the slim runner. Keep every check and what it " +
      "decides, and add no limit that refuses or delays a pull request. If the extra minutes are wanted, close this and say why.",
  ].join("\n") });
  state.handedOff[repo] = nowMs;
  ports.log(ACTIONS_MINUTES_GROWTH_STEP, { ...row, outcome: "handed-off" });
}

function spendNotice(p: MonthProjection, repos: ReadonlyArray<{ repo: string; cost: number }>, jobs: ReadonlyArray<{ repo: string; key: string; cost: number }>): ActionsMinutesNotice {
  const spent = p.used >= INCLUDED;
  const extra = Math.round((p.projected - INCLUDED) / 1000);
  return {
    class: "MANUAL",
    taskId: `actions-minutes-${p.month}`,
    summary: spent ? `The included GitHub Actions minutes for ${p.month} ran out on ${p.runOutDay}`
      : `The included GitHub Actions minutes run out on ${p.runOutDay}`,
    detail: [
      `The private repositories have used ${minutesText(p.used)} of ${minutesText(INCLUDED)} included standard minutes in ${p.month}, counted from workflow runs.`,
      `The last 24 hours used ${minutesText(p.paceDay)}. At that pace the month ends about $${extra} over the included amount.`,
      "", "Most used in the last 24 hours:",
      ...repos.slice(0, 5).map((r) => `- ${r.repo}: ${minutesText(r.cost)}`),
      "", "Largest jobs:",
      ...jobs.slice(0, 5).map((j) => { const [workflow, event, job] = j.key.split("\t"); return `- ${j.repo}: ${job} in ${workflow} (${event}), ${minutesText(j.cost)}`; }),
      "", "The fleet already gathers its own notes into fewer pull requests, and hands every job that grew to triage. It delays no build and changes no budget.",
      "This is the only notice for this episode. It closes by itself when the month is back under the included amount.",
    ].join("\n"),
    options: [{ label: "check-budget", detail: "Check that the GitHub Actions budget covers the extra amount.", kind: { type: "operator-only" } }],
    recommendation: "check-budget",
    consequence: "When the budget is used up, GitHub stops every private job until the next billing month.",
    headDedup: "independent",
  };
}

async function settleNotice(ports: ActionsMinutesPorts, state: MinutesState, p: MonthProjection, counting: boolean, notice: () => ActionsMinutesNotice): Promise<void> {
  // An empty address is a notice that was never posted, kept by a version that took it for one.
  if (state.notice?.url === "") delete state.notice;
  const open = state.notice;
  // Days still to be counted would move the total and the run-out day, so the notice neither opens nor closes on them.
  if (open !== undefined && (open.month !== p.month || (p.recovered && !counting))) {
    await ports.closeIssue(open.url, open.month !== p.month ? "A new billing month started."
      : `The projected month is ${minutesText(p.projected)} standard minutes, back under the included ${minutesText(INCLUDED)}.`);
    delete state.notice;
    ports.log(ACTIONS_MINUTES_NOTICE_STEP, { outcome: "closed", month: open.month, issue_url: open.url });
  }
  if (state.notice !== undefined || !p.confirmed || counting) return;
  const url = ports.escalate(notice());
  if (url === "") {
    // The open notices could not be read, so nothing was posted. The next pass raises it.
    ports.log(ACTIONS_MINUTES_NOTICE_STEP, { outcome: "undelivered", month: p.month, run_out_day: p.runOutDay ?? null });
    return;
  }
  state.notice = { month: p.month, url };
  ports.log(ACTIONS_MINUTES_NOTICE_STEP, { outcome: "raised", month: p.month, issue_url: url, run_out_day: p.runOutDay ?? null });
}

/** Reads what settled since the last pass, then reports, hands off growth and settles the notice. */
export async function runActionsMinutesPass(ports: ActionsMinutesPorts): Promise<void> {
  const nowMs = (ports.clock ?? systemClock).now();
  const endMs = settledEnd(nowMs);
  let state: MinutesState;
  try {
    state = readState(ports.stateDir);
  } catch (e) {
    ports.log(ACTIONS_MINUTES_FAILED_STEP, { stage: "state", error: errorText(e) });
    state = { slices: [], runners: {}, handedOff: {} };
  }
  const save = () => writeAtomic(join(ports.stateDir, ACTIONS_MINUTES_STATE_FILE), JSON.stringify(state) + "\n");
  const reader = new MinutesReader(ports, state, nowMs);
  const repos = await reader.privateRepositories();
  const detailFrom = dayStart(endMs) - DETAIL_DAYS * DAY_MS;
  const keepFrom = Math.min(monthStart(endMs - 1), detailFrom);
  state.slices = state.slices.filter((s) => repos.includes(s.repo) && s.startMs >= keepFrom);

  let queue = unreadSlots(state.slices, repos, keepFrom, endMs);
  const unread = new Map<string, string>();
  let spent = false;
  const readSlot = async ([repo, startMs, hours]: Slot): Promise<Slot[]> => {
    let slice: Slice | "too-many";
    try {
      slice = await reader.slice(repo, startMs, hours);
    } catch (e) {
      if (e === READS_SPENT) spent = true;
      else {
        unread.set(repo, errorText(e));
        ports.log(ACTIONS_MINUTES_UNREAD_STEP, { repository: repo, from: isoOf(startMs), hours, error: errorText(e) });
      }
      return [];
    }
    if (slice === "too-many") return Array.from({ length: hours / SLICE_HOURS }, (_, i): Slot => [repo, startMs + i * SLICE_HOURS * HOUR_MS, SLICE_HOURS]);
    state.slices.push(slice);
    // At once, so a restart loses only the slots still being read, and the next pass goes on from there.
    save();
    return [];
  };
  while (!spent && queue.length > 0) {
    // One slot of each repository at a time, since a repository's runs teach the next slot its runners.
    const together: Slot[] = [];
    for (const slot of queue) {
      if (together.length === ACTIONS_MINUTES_READ_WIDTH || slot[1] !== queue[0]![1]) break;
      together.push(slot);
    }
    const split = (await Promise.all(together.map(readSlot))).flat();
    queue = [...split, ...queue.slice(together.length)].filter(([repo]) => !unread.has(repo)).sort(newestFirst);
  }
  for (const slice of state.slices) if (slice.startMs < detailFrom) delete slice.jobs;
  for (const [key, { readMs }] of Object.entries(state.runners)) if (nowMs - readMs >= RATE_TTL_MS) delete state.runners[key];
  const left = unreadSlots(state.slices, repos, keepFrom, endMs);
  // Days still to be counted are missing from every total. A repository that cannot be read is named instead.
  const counting = left.some(([repo]) => !unread.has(repo));
  state.backlog = left.length > 0;
  // Written only now: a pass that is cut off leaves the old times, so the next one does not wait its hour.
  state.lastPassMs = nowMs;
  state.lastSettledMs = endMs;
  const projection = projectMonth(state.slices, repos, endMs);
  const verdict: MinutesVerdict = { atMs: nowMs, over: projection.over };
  writeAtomic(join(ports.stateDir, ACTIONS_MINUTES_VERDICT_FILE), JSON.stringify(verdict) + "\n");
  save();

  const day = repos.map((repo) => ({ repo, slices: within(state.slices, repo, endMs - DAY_MS, endMs) }));
  const byRepo = day.map(({ repo, slices }) => ({ repo, cost: costOf(slices) })).sort((a, b) => b.cost - a.cost);
  const byJob = day.flatMap(({ repo, slices }) => Object.entries(volumeOf(slices).jobs).map(([key, [cost]]) => ({ repo, key, cost }))).filter((j) => j.cost > 0).sort((a, b) => b.cost - a.cost);
  ports.log(ACTIONS_MINUTES_REPORT_STEP, {
    outcome: projection.over ? "over" : counting ? "counting" : "within", to: isoOf(endMs), month: projection.month, included: INCLUDED_STANDARD_MINUTES,
    
    used: standard(projection.used), estimated_minutes: state.slices.filter((s) => s.startMs >= monthStart(endMs - 1)).reduce((sum, s) => sum + (s.estimated ?? 0), 0),
    projected: counting ? null : standard(projection.projected), last_24h: standard(projection.paceDay),
    three_day_pace: projection.paceThreeDays === undefined ? null : standard(projection.paceThreeDays), run_out_day: counting ? null : projection.runOutDay ?? null,
    repositories: byRepo.map((r) => ({ repository: r.repo, last_24h: standard(r.cost) })),
    jobs: byJob.slice(0, 10).map((j) => ({ repository: j.repo, job: j.key.replaceAll("\t", " | "), last_24h: standard(j.cost) })),
    unread_repositories: [...unread.keys()], unread_slots: left.length,
  });
  for (const repo of repos) {
    const found = unread.has(repo) ? "unread" : jobGrowth(state.slices, repo, endMs);
    if (found !== "unread" && found.length > 0) await handOffGrowth(ports, reader, state, found, nowMs, endMs);
  }
  save();
  await settleNotice(ports, state, projection, counting, () => spendNotice(projection, byRepo, byJob));
  save();
}
