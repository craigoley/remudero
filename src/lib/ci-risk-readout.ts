import { CI_RISK_SCORED_STEP } from "./ci-risk.js";
import { type Clock, fixedClock, systemClock } from "./clock.js";
import { unknownArgError } from "./cli-args.js";
import { ghJsonAsync } from "./github-transport.js";
import { openLedgerUnion } from "./ledger-union.js";

/**
 * W1-T16040: scores W1-T16022's advisory `ci_risk.scored` rows against what CI then did. Each head's newest scored
 * row is joined to the conclusion of that head's first CI workflow run that passed or failed. It writes no ledger row of its own
 * (the dispatcher's cli.invoked row is every verb's) and nothing gates, routes or reviews on it.
 */

/** What CI did at one head: its first deciding run's result, still running, or no deciding run at all. */
export type CiRiskCiReading = { state: "passed" } | { state: "failed"; conclusion: "failure" } | { state: "running" } | { state: "none" };
export type CiRiskCiReader = (headSha: string) => Promise<CiRiskCiReading>;

interface CiRun { status?: string; conclusion?: string | null; created_at?: string; run_attempt?: number }

/** The reading of one head's CI workflow runs, on the label the W1-T16022 history table was fitted on: the earliest
 *  run that is still going or that ended `success` or `failure` decides. A cancelled, skipped or timed-out run is
 *  passed over, as the fitting set passed it over. */
export function ciRiskReadingOf(runs: readonly CiRun[]): CiRiskCiReading {
  const first = [...runs].filter((run) => run.status !== "completed" || run.conclusion === "success" || run.conclusion === "failure")
    .sort((a, b) => Date.parse(a.created_at ?? "") - Date.parse(b.created_at ?? "") || (a.run_attempt ?? 1) - (b.run_attempt ?? 1))[0];
  if (first === undefined) return { state: "none" };
  if (first.status !== "completed") return { state: "running" };
  return first.conclusion === "success" ? { state: "passed" } : { state: "failed", conclusion: "failure" };
}

/** Reads one head's `ci.yml` runs from GitHub, ten per page as run listings here require (W1-T15950). */
export function ciRiskCiReader(owner: string, repo: string,
  readJson: (args: string[]) => Promise<unknown> = ghJsonAsync): CiRiskCiReader {
  return async (headSha) => {
    const runs: CiRun[] = [];
    for (let page = 1; ; page += 1) {
      const body = await readJson(["api", `repos/${owner}/${repo}/actions/workflows/ci.yml/runs?head_sha=${headSha}&per_page=10&page=${page}`]) as
        { total_count?: number; workflow_runs?: CiRun[] } | null;
      if (!body || !Array.isArray(body.workflow_runs)) throw new Error(`ci-risk-readout: GitHub returned no CI run list for ${headSha}`);
      runs.push(...body.workflow_runs);
      if (body.workflow_runs.length < 10 || runs.length >= (body.total_count ?? 0)) break;
    }
    return ciRiskReadingOf(runs);
  };
}

const DAY_MS = 86_400_000;
/** GitHub serves at most 1,000 results of a filtered run listing: ten pages of 100. */
const LISTING_PAGES = 10;

/** Reads CI for many heads at once: every `pull_request` run of `ci.yml` created from `sinceMs`'s UTC day to
 *  `nowMs`'s, one listing per day, grouped by head sha. A readout over hundreds of heads then makes a few reads a
 *  day instead of one or more per head. A head the listing does not hold, a head with a run on a day whose listing
 *  reached GitHub's 1,000-result cap, and every head when the listing itself fails are read on their own by
 *  {@link ciRiskCiReader}, so no head is labelled from a partial list of its runs. */
export function ciRiskListedCiReader(owner: string, repo: string, sinceMs: number, nowMs: number,
  readJson: (args: string[]) => Promise<unknown> = ghJsonAsync): CiRiskCiReader {
  const single = ciRiskCiReader(owner, repo, readJson);
  let listed: Promise<{ byHead: Map<string, CiRun[]>; partial: Set<string> } | undefined> | undefined;
  const list = async () => {
    const byHead = new Map<string, CiRun[]>();
    const partial = new Set<string>();
    for (let day = Math.floor(sinceMs / DAY_MS) * DAY_MS; day <= nowMs; day += DAY_MS) {
      const date = fixedClock(day).iso().slice(0, 10);
      const heads = new Set<string>();
      let capped = true;
      for (let page = 1; page <= LISTING_PAGES; page += 1) {
        const body = await readJson(["api", `repos/${owner}/${repo}/actions/workflows/ci.yml/runs?event=pull_request&created=${date}&per_page=100&page=${page}`]) as
          { workflow_runs?: Array<CiRun & { head_sha?: string }> } | null;
        if (!body || !Array.isArray(body.workflow_runs)) throw new Error(`ci-risk-readout: GitHub returned no CI run list for ${date}`);
        for (const run of body.workflow_runs) {
          if (typeof run.head_sha !== "string") continue;
          heads.add(run.head_sha);
          byHead.set(run.head_sha, [...(byHead.get(run.head_sha) ?? []), run]);
        }
        if (body.workflow_runs.length < 100) { capped = false; break; }
      }
      if (capped) for (const head of heads) partial.add(head);
    }
    return { byHead, partial };
  };
  return async (headSha) => {
    listed ??= list().catch(() => {
      // Not an erasure: a failed listing sends every head to its own read, which reports its own failure.
      return undefined;
    });
    const index = await listed;
    const runs = index === undefined || index.partial.has(headSha) ? undefined : index.byHead.get(headSha);
    return runs === undefined ? await single(headSha) : ciRiskReadingOf(runs);
  };
}

export interface CiRiskReadoutCounts { heads: number; scored: number; passed: number; failed: number; running: number; noRun: number; unreadable: number; unreadErrors: number }
export interface CiRiskMetrics { auc: number; aucLow: number; aucHigh: number; topDecileHeads: number; topDecileFailRate: number; baseRate: number; brier: number }
export type CiRiskReadout =
  | { status: "measured"; counts: CiRiskReadoutCounts; metrics: CiRiskMetrics; models: string[] }
  | { status: "insufficient"; counts: CiRiskReadoutCounts; reason: string; models: string[] };

/** The fewest heads in each class the readout measures; below it, any AUC is noise. */
export const CI_RISK_READOUT_MIN_PER_CLASS = 20;
const BOOTSTRAP_DRAWS = 1000;

/** Area under the ROC curve from ranks, ties sharing their average rank; `y` is 1 for a failed head. */
export function ciRiskAuc(scores: readonly number[], y: readonly number[]): number {
  const order = scores.map((score, i) => ({ score, fail: y[i]! })).sort((a, b) => a.score - b.score);
  let positives = 0;
  let rankSum = 0;
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j < order.length && order[j]!.score === order[i]!.score) j += 1;
    const rank = (i + 1 + j) / 2;
    for (let k = i; k < j; k += 1) if (order[k]!.fail === 1) { positives += 1; rankSum += rank; }
    i = j;
  }
  const negatives = order.length - positives;
  return (rankSum - positives * (positives + 1) / 2) / (positives * negatives);
}

/** A small seeded generator, so one ledger always gives the same interval. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** AUC with a seeded 1,000-draw bootstrap interval, the top score decile's failure rate beside the base rate, and
 *  the Brier score. */
export function ciRiskMetrics(scores: readonly number[], y: readonly number[], seed = 16040): CiRiskMetrics {
  const n = scores.length;
  const random = mulberry32(seed);
  const draws: number[] = [];
  for (let d = 0; d < BOOTSTRAP_DRAWS; d += 1) {
    const s: number[] = [];
    const t: number[] = [];
    for (let i = 0; i < n; i += 1) { const k = Math.floor(random() * n); s.push(scores[k]!); t.push(y[k]!); }
    const fails = t.reduce((sum, v) => sum + v, 0);
    if (fails > 0 && fails < n) draws.push(ciRiskAuc(s, t));
  }
  draws.sort((a, b) => a - b);
  const top = scores.map((score, i) => ({ score, fail: y[i]! })).sort((a, b) => b.score - a.score).slice(0, Math.ceil(n / 10));
  return {
    auc: ciRiskAuc(scores, y),
    aucLow: draws[Math.floor(draws.length * 0.025)] ?? Number.NaN,
    aucHigh: draws[Math.min(draws.length - 1, Math.floor(draws.length * 0.975))] ?? Number.NaN,
    topDecileHeads: top.length,
    topDecileFailRate: top.reduce((sum, row) => sum + row.fail, 0) / top.length,
    baseRate: y.reduce((sum, v) => sum + v, 0) / n,
    brier: scores.reduce((sum, score, i) => sum + (score - y[i]!) ** 2, 0) / n,
  };
}

/** Joins each head's newest scored row to its CI reading and measures the scored, finished heads. A head with only
 *  `diff_unreadable` rows, a head CI is still running, a head with no run and a head whose read failed are counted
 *  apart and never labelled. */
export async function ciRiskReadout(rows: readonly Record<string, unknown>[], readCi: CiRiskCiReader): Promise<CiRiskReadout> {
  const newest = new Map<string, Record<string, unknown>>();
  const unreadableHeads = new Set<string>();
  for (const row of rows) {
    const head = row.head_sha;
    if (typeof head !== "string") continue;
    if (row.outcome === "diff_unreadable") { unreadableHeads.add(head); continue; }
    if (row.outcome !== "scored" || typeof row.score !== "number") continue;
    const held = newest.get(head);
    if (held === undefined || String(row.ts ?? "") >= String(held.ts ?? "")) newest.set(head, row);
  }
  const counts: CiRiskReadoutCounts = { heads: 0, scored: newest.size, passed: 0, failed: 0, running: 0, noRun: 0, unreadable: 0, unreadErrors: 0 };
  for (const head of unreadableHeads) if (!newest.has(head)) counts.unreadable += 1;
  counts.heads = counts.scored + counts.unreadable;
  const scores: number[] = [];
  const y: number[] = [];
  const models = new Set<string>();
  for (const [head, row] of newest) {
    let reading: CiRiskCiReading;
    try {
      reading = await readCi(head);
    } catch {
      // Not an erasure: a head whose CI cannot be read is counted in unreadErrors and given no label.
      counts.unreadErrors += 1;
      continue;
    }
    if (reading.state === "running") { counts.running += 1; continue; }
    if (reading.state === "none") { counts.noRun += 1; continue; }
    if (reading.state === "passed") counts.passed += 1; else counts.failed += 1;
    scores.push(row.score as number);
    y.push(reading.state === "failed" ? 1 : 0);
    if (typeof row.model === "string") models.add(row.model);
  }
  const modelList = [...models].sort();
  if (counts.failed < CI_RISK_READOUT_MIN_PER_CLASS || counts.passed < CI_RISK_READOUT_MIN_PER_CLASS) {
    return { status: "insufficient", counts, models: modelList,
      reason: `needs at least ${CI_RISK_READOUT_MIN_PER_CLASS} failed and ${CI_RISK_READOUT_MIN_PER_CLASS} passed heads; has ${counts.failed} failed and ${counts.passed} passed` };
  }
  return { status: "measured", counts, metrics: ciRiskMetrics(scores, y), models: modelList };
}

/** Every `ci_risk.scored` row in the ledger union of `stateDir`, optionally from `sinceMs` on. */
export async function readCiRiskRows(stateDir: string, sinceMs?: number): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for await (const row of openLedgerUnion(stateDir, { step: [CI_RISK_SCORED_STEP], dedupe: false })) {
    if (sinceMs !== undefined && !(Date.parse(String(row.ts ?? "")) >= sinceMs)) continue;
    rows.push(row);
  }
  return rows;
}

/** The lines `rmd ci-risk-readout` prints. */
export function ciRiskReadoutLines(readout: CiRiskReadout): string[] {
  const c = readout.counts;
  const lines = [`rmd ci-risk-readout: ${c.heads} heads (${c.scored} scored, ${c.unreadable} diff unreadable);`
    + ` CI passed ${c.passed}, failed ${c.failed}, running ${c.running}, no run ${c.noRun}, unreadable ${c.unreadErrors}`,
  `models: ${readout.models.length === 0 ? "none" : readout.models.join(", ")}`];
  if (readout.status === "insufficient") return [...lines, `insufficient: ${readout.reason}`];
  const m = readout.metrics;
  const f = (value: number) => value.toFixed(3);
  return [...lines, `AUC ${f(m.auc)} (95% bootstrap ${f(m.aucLow)}-${f(m.aucHigh)})`,
    `top decile (${m.topDecileHeads} heads) failure rate ${f(m.topDecileFailRate)} vs base rate ${f(m.baseRate)}`,
    `Brier ${f(m.brier)}`];
}

/** `rmd ci-risk-readout [--since <iso>] [--json]` (wired in run-task.ts). Exit 0 printed, 1 no instance config, 2 bad
 *  usage. It writes nothing of its own; the dispatcher's one cli.invoked row per invocation is every verb's. */
export async function ciRiskReadoutCommand(rest: string[], opts: {
  resolveStateDir: () => string | undefined; syntax: string; resolveSelf: () => { owner: string; repo: string };
  readCi?: CiRiskCiReader; out?: (line: string) => void; clock?: Clock;
}): Promise<number> {
  const badArg = unknownArgError("ci-risk-readout", rest, ["--since"], ["--json"]);
  const sinceAt = rest.indexOf("--since");
  const sinceMs = sinceAt === -1 ? undefined : Date.parse(rest[sinceAt + 1] ?? "");
  if (badArg || (sinceMs !== undefined && !Number.isFinite(sinceMs))) {
    console.error(badArg ?? "rmd ci-risk-readout: --since needs an ISO date");
    console.error(`usage: ${opts.syntax}`);
    return 2;
  }
  const out = opts.out ?? ((line: string) => console.log(line));
  const stateDir = opts.resolveStateDir();
  if (stateDir === undefined) {
    console.error("rmd ci-risk-readout: no instance config on this host, so no ledger to read");
    return 1;
  }
  const rows = await readCiRiskRows(stateDir, sinceMs);
  // The listing starts a day before the oldest scored row, so a head's runs from just before its scoring are held.
  const oldest = rows.reduce((min, row) => Math.min(min, Date.parse(String(row.ts ?? "")) || min), Number.POSITIVE_INFINITY);
  const now = (opts.clock ?? systemClock).now();
  const readCi = opts.readCi ?? ((self) => ciRiskListedCiReader(self.owner, self.repo, Math.min(oldest, now) - DAY_MS, now))(opts.resolveSelf());
  const readout = await ciRiskReadout(rows, readCi);
  if (rest.includes("--json")) out(JSON.stringify(readout));
  else for (const line of ciRiskReadoutLines(readout)) out(line);
  return 0;
}
