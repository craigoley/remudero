/**
 * THE TESTS A BUILD IS MOST LIKELY TO BREAK, RUN BEFORE ITS PULL REQUEST OPENS.
 *
 * On 2026-12-25, 13 of 55 pull requests were red on their first CI run. Most broke an older test, and the others broke a
 * repository rule. The older test shared rare words with the diff each time, also when it imported nothing from the
 * changed file. So the plan holds the diff's own tests, the test files that share the rarest words with it, and every rule suite.
 * A test that walks all of `src/` can break without a word in common, so those that lately failed on several branches run too,
 * and one that failed on a single branch runs when it reads a changed file as text.
 *
 * A failure is judged as `attributeFailure` (coverage-narrow.ts) judges one: run again alone at the head, then at the merge
 * base. What cannot be judged is said, and is never a pass. scripts/nearby-suites.mjs is the edge: git, files, processes.
 * The builder's host reads the reports back with `readSuiteReport`, and preopen-gate.ts hands the build's failures to its worker.
 */
// @ts-expect-error Repository script ports have no emitted declarations.
import { balanceFilesByDuration, medianMeasuredDurationMs, weightedDurationMs } from "../../scripts/test-tier-manifest.mjs";

export const NEARBY_TEST_FILE = /^test\/.*\.test\.ts$/;
const WORD = /[A-Za-z_][A-Za-z0-9_]{5,}/g;

/** PRIMARY CONTROL: a word in this share of the test files, or more, says nothing about which of them a change breaks. */
export const COMMON_WORD_SHARE = 0.05;
/** PRIMARY CONTROL: how far down the ranking a test is still worth its time. The tests CI found stood at places 1 to 20. */
export const RANKED_SUITES = 24;
/** PRIMARY CONTROL: a suite that failed on one branch may say more about that branch than about the suite. */
export const REPEATED_RED_BRANCHES = 2;
/**
 * PRIMARY CONTROL: the recorded test time the ranked suites may add, and the recently red ones as much again. Each has its
 * own allowance, so a longer list of another kind never pushes them out without a word.
 */
export const RANKED_BUDGET_MS = 300_000;
/** PRIMARY CONTROL: the longest a ranked or recently red suite may take alone. A longer one would set when the whole part ends. */
export const RANKED_LONGEST_MS = 120_000;
/** Four processes on a hosted runner work off the recorded times as fast as three would alone: 1,014 s took 356 s. */
export const EFFECTIVE_WORKERS = 3;
export interface PartLimits { lastStartMs: number; endMs: number }
/**
 * BACKSTOP: a part starts no further suite after `lastStartMs`, and ends by `endMs`, reruns included, so that its report is
 * written before the workflow's step is cut off. A plan should be done well before either.
 */
export const HOSTED_LIMITS: PartLimits = { lastStartMs: 240_000, endMs: 540_000 };

/** The words of a `git diff -U0`: those of the added and removed lines, and of the function git names in each hunk header. */
export function diffWords(diff: string): Set<string> {
  const words = new Set<string>();
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@ ")) inHunk = true;
    if (!inHunk) continue;
    for (const word of (line.startsWith("@@ ") ? line.slice(line.indexOf("@@", 2) + 2) : line).match(WORD) ?? []) words.add(word);
  }
  return words;
}

/**
 * The test files that share words with the diff, the best first. A shared word counts for ln(files / files that hold it).
 * One text is held at a time, and of each file only the words it shares.
 */
export function rankByWords(words: ReadonlySet<string>, texts: Iterable<readonly [suite: string, text: string]>): string[] {
  const shared = new Map<string, Set<string>>();
  const holders = new Map<string, number>();
  let files = 0;
  for (const [suite, text] of texts) {
    files += 1;
    const found = new Set<string>();
    for (const [word] of text.matchAll(WORD)) if (words.has(word)) found.add(word);
    for (const word of found) holders.set(word, (holders.get(word) ?? 0) + 1);
    if (found.size > 0) shared.set(suite, found);
  }
  const score = (found: Set<string>): number => [...found].map((word) => holders.get(word)!)
    .filter((held) => held < files * COMMON_WORD_SHARE).reduce((sum, held) => sum + Math.log(files / held), 0);
  return [...shared].map(([suite, found]) => ({ suite, score: score(found) })).filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || (a.suite < b.suite ? -1 : 1)).map((row) => row.suite);
}

/** The suites of scripts/recent-red-suites.json that failed on several branches, the most often first. The test gardener keeps the list. */
export function repeatedReds({ suites }: { suites: Record<string, number> }): string[] {
  return Object.entries(suites).filter(([, branches]) => branches >= REPEATED_RED_BRANCHES)
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([suite]) => suite);
}

/** In the order in which they are run, so that a part that runs out of time has reached the likeliest failures. */
const SOURCES = ["own", "ranked", "recent", "reader", "rule"] as const;
export type SuiteSource = (typeof SOURCES)[number];
export interface PlannedSuite { suite: string; source: SuiteSource; ms: number; at_base: boolean }
export interface SuitePlan {
  head_sha: string; base_sha: string; part: string;
  /** How long this part's suites should take on a hosted runner. */
  predicted_ms: number;
  suites: PlannedSuite[];
  /** Ranked, recently red or reading suites that did not fit {@link RANKED_BUDGET_MS}, in any part. */
  left_out: string[];
}

export interface PlanInput {
  head_sha: string; base_sha: string;
  /** `k/n`, both from 1. */
  part: string;
  own: readonly string[]; ranked: readonly string[]; recent: readonly string[]; rule: readonly string[];
  /** Suites that lately failed, on however few branches, and read a changed file's text (source-text-readers.ts), in any order. */
  readers?: readonly string[];
  /** The test files of the merge base. */
  atBase: ReadonlySet<string>;
  /** scripts/test-tier-manifest.json, as the harness has it. */
  manifest: { files: Record<string, number> };
}

/** The wall time of jobs started in this order on {@link EFFECTIVE_WORKERS} workers. */
export function predictedWallMs(jobs: readonly number[]): number {
  const free = new Array<number>(EFFECTIVE_WORKERS).fill(0);
  for (const ms of jobs) free[free.indexOf(Math.min(...free))]! += ms;
  return Math.max(...free);
}

/** One part of the plan. Each part works out the same whole plan by itself, so the parts need not talk to each other. */
export function planSuites(input: PlanInput): SuitePlan {
  const { manifest, atBase, part } = input;
  const [index = 0, parts = 0] = (/^([1-9]\d?)\/([1-9]\d?)$/.exec(part)?.slice(1) ?? []).map(Number);
  if (index < 1 || index > parts) throw new Error(`"${part}" is not a part such as 1/3`);
  const median = medianMeasuredDurationMs(manifest);
  const weight = (suite: string): number => weightedDurationMs(suite, manifest, median);
  // The first list that holds a suite names its source.
  const source = new Map<string, SuiteSource>(input.own.map((suite) => [suite, "own"]));
  const left_out: string[] = [];
  const rules = new Set(input.rule);
  // Nothing ranks the readers, so the quickest go first: that reads the most of the diff in the time there is.
  const readers = [...input.readers ?? []].sort((a, b) => weight(a) - weight(b) || (a < b ? -1 : 1));
  for (const [kind, list, places] of [["ranked", input.ranked, RANKED_SUITES], ["recent", input.recent, RANKED_SUITES], ["reader", readers, Infinity]] as const) {
    let spent = 0;
    // A rule suite runs in any case, so it takes none of the readers' time.
    for (const suite of list.filter((listed) => !source.has(listed) && !(kind === "reader" && rules.has(listed))).slice(0, places)) {
      if (weight(suite) > RANKED_LONGEST_MS || spent + weight(suite) > RANKED_BUDGET_MS) {
        left_out.push(suite);
        continue;
      }
      spent += weight(suite);
      source.set(suite, kind);
    }
  }
  for (const suite of input.rule) if (!source.has(suite)) source.set(suite, "rule");
  const mine = balanceFilesByDuration([...source.keys()], manifest, parts)[index - 1] as string[];
  // Within each source the longest come first, which ends a part soonest.
  const suites = mine.map((suite) => ({ suite, source: source.get(suite)!, ms: Math.round(weight(suite)), at_base: atBase.has(suite) }))
    .sort((a, b) => SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source) || b.ms - a.ms);
  return { head_sha: input.head_sha, base_sha: input.base_sha, part, predicted_ms: predictedWallMs(suites.map(({ ms }) => ms)), suites,
    left_out: [...new Set(left_out)].filter((suite) => !source.has(suite)) };
}

/** What a suite's own process came back with. */
export interface SuiteChild { status: number | null; output: string; signal?: string | null; error?: Error }
export type SuiteRun = { result: "pass" } | { result: "fail"; titles: string[] } | { result: "unfinished"; reason: string };

/** BACKSTOP: what a report keeps of a file with very many failing tests, or of a very long title. */
const MAX_TITLES = 20;
const MAX_TITLE_LENGTH = 200;
/** PRIMARY CONTROL: the lines kept of each failing test. The message comes first, and a whole file it compared can follow. */
const LINES_PER_FAILURE = 12;

/** Node's own list of the failing tests, at the end of what it printed. */
const failingRows = (output: string): string[] => output.slice(Math.max(0, output.lastIndexOf("✖ failing tests:"))).split("\n");

/** Each failing test with the start of its error. */
export function failureText(output: string): string {
  let kept = 0;
  return failingRows(output).filter((row) => {
    if (/^(?:test at |✖ )/.test(row)) kept = 0;
    kept += 1;
    return kept <= LINES_PER_FAILURE;
  }).join("\n");
}

/** A run counts only when node's own summary agrees with its exit status: a wrapper or a loader that fails exits 1 as well. */
export function readSuiteRun({ status, output, signal, error }: SuiteChild): SuiteRun {
  const failed = /^ℹ fail (\d+)$/m.exec(output)?.[1];
  if (status === 0 && failed === "0") return { result: "pass" };
  if (status === 1 && failed !== undefined && failed !== "0") {
    const titles = failingRows(output).flatMap((row) => /^✖ (.+) \([\d.]+ms\)$/.exec(row)?.[1]?.slice(0, MAX_TITLE_LENGTH) ?? []);
    return { result: "fail", titles: [...new Set(titles)].slice(0, MAX_TITLES) };
  }
  if (error !== undefined) return { result: "unfinished", reason: `did not start: ${error.message.slice(0, MAX_TITLE_LENGTH)}` };
  return { result: "unfinished", reason: status === 124 || status === 137 ? "ran out of time" : `ended with ${status ?? signal} and no test summary` };
}

export interface FailingSuite {
  suite: string; source: SuiteSource;
  /** What says that the failure is the build's: the suite passed at the merge base, or is not in it. */
  base: "passed" | "absent";
  titles: string[];
  /** Each failing test's title and the start of its error, from the run alone, bounded and redacted. */
  detail: string;
}

/** One part's report. A reader takes `result` alone as the answer: `pass` is written only when every planned suite was judged. */
export interface SuiteReport {
  version: 1; gate_id: string; head_sha: string; base_sha: string; part: string;
  result: "pass" | "fail" | "incomplete";
  /** Why nothing, or not everything, was measured. */
  reason?: string;
  run: string[]; not_reached: string[]; left_out: string[];
  failing: FailingSuite[];
  main_failing: Array<{ suite: string; titles: string[] }>;
  /** Suites that failed once and passed alone: shown, and nobody's failure. */
  passed_alone: string[];
  unjudged: Array<{ suite: string; reason: string }>;
  predicted_ms: number; run_ms: number; judge_ms: number;
}

/** BACKSTOP: what a report may hold when it is read back. The workflow uploads none over 1 MiB, and a plan holds a few hundred suites. */
const MAX_REPORT_CHARS = 1024 * 1024;
const MAX_REPORT_SUITES = 1_000;
const MAX_SUITE_LENGTH = 255;

/**
 * A part's report as it came back from GitHub, checked field by field because the host did not write it. Throws the reason
 * when it is for another gate, head or part, or is not a report. Only what is checked here is returned.
 */
export function readSuiteReport(
  text: string, expected: Pick<SuiteReport, "gate_id" | "head_sha" | "part">,
): Pick<SuiteReport, "failing" | "main_failing" | "unjudged" | "reason"> {
  if (text.length > MAX_REPORT_CHARS) throw new Error(`its report is ${text.length} characters`);
  const report = JSON.parse(text) as Partial<SuiteReport> | null;
  if (report?.version !== 1) throw new Error("its report has another format");
  for (const key of ["gate_id", "head_sha", "part"] as const) {
    if (report[key] !== expected[key]) throw new Error(`its report has ${key} ${String(report[key]).slice(0, 60)}`);
  }
  const short = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_TITLE_LENGTH * 2;
  const suite = (value: unknown): boolean => typeof value === "string" && value.length <= MAX_SUITE_LENGTH && NEARBY_TEST_FILE.test(value);
  const titles = (value: unknown): boolean => Array.isArray(value) && value.length <= MAX_TITLES && value.every(short);
  const listed = <T extends { suite: string }>(rows: T[] | undefined, holds: (row: T) => boolean): rows is T[] =>
    Array.isArray(rows) && rows.length <= MAX_REPORT_SUITES && rows.every((row) => suite(row?.suite) && holds(row));
  const { result, failing, main_failing, unjudged, reason } = report;
  if (!["pass", "fail", "incomplete"].includes(String(result)) || typeof (reason ?? "") !== "string"
    || !listed(failing, (row) => ["passed", "absent"].includes(row.base) && titles(row.titles) && typeof row.detail === "string")
    || !listed(main_failing, (row) => titles(row.titles)) || !listed(unjudged, (row) => short(row.reason))) {
    throw new Error("its report is malformed");
  }
  return { failing, main_failing, unjudged, ...(reason ? { reason: reason.slice(0, MAX_TITLE_LENGTH) } : {}) };
}

export function emptyReport(gateId: string, plan: Omit<SuitePlan, "suites">, reason: string): SuiteReport {
  return { version: 1, gate_id: gateId, head_sha: plan.head_sha, base_sha: plan.base_sha, part: plan.part, result: "incomplete", reason,
    run: [], not_reached: [], left_out: plan.left_out, failing: [], main_failing: [], passed_alone: [], unjudged: [],
    predicted_ms: plan.predicted_ms, run_ms: 0, judge_ms: 0 };
}

export interface SuitePorts {
  now(): number;
  /** Hands each suite to `run`, in this order and several at a time. */
  pool(suites: string[], run: (suite: string) => Promise<SuiteChild>): Promise<unknown>;
  /** One suite in a process of its own, ended after `limitMs`. */
  runSuite(suite: string, at: "head" | "base", limitMs: number): Promise<SuiteChild>;
  /** The end of a failure's text, bounded and redacted. */
  tail(text: string): string;
  save(report: SuiteReport): void;
}

/** Run a part's plan and judge what failed. The report is saved as it grows, so a part that is cut off leaves one that says so. */
export async function runPlan(gateId: string, plan: SuitePlan, ports: SuitePorts, { lastStartMs, endMs } = HOSTED_LIMITS): Promise<SuiteReport> {
  const from = ports.now();
  const left = (): number => from + endMs - ports.now();
  const report = emptyReport(gateId, plan, "the run did not end");
  ports.save(report);
  const failed = new Set<string>();
  await ports.pool(plan.suites.map(({ suite }) => suite), async (suite) => {
    if (ports.now() - from >= lastStartMs) {
      report.not_reached.push(suite);
      return { status: 0, output: "not reached: the part ran out of time" };
    }
    const child = await ports.runSuite(suite, "head", left());
    report.run.push(suite);
    const ran = readSuiteRun(child);
    if (ran.result === "fail") failed.add(suite);
    if (ran.result === "unfinished") report.unjudged.push({ suite, reason: ran.reason });
    ports.save(report);
    return child;
  });
  report.run_ms = ports.now() - from;
  ports.save(report);

  for (const planned of plan.suites.filter(({ suite }) => failed.has(suite))) {
    await attributeSuite(planned, report, ports, left);
    report.judge_ms = ports.now() - from - report.run_ms;
    ports.save(report);
  }
  const partial = report.not_reached.length + report.unjudged.length > 0;
  report.result = report.failing.length > 0 ? "fail" : partial ? "incomplete" : "pass";
  if (partial) report.reason = `${report.not_reached.length} suites were not reached and ${report.unjudged.length} could not be judged`;
  else delete report.reason;
  ports.save(report);
  return report;
}

/** Whose failure one suite's is. Main's own is never the build's, and a run that cannot finish says nothing. */
async function attributeSuite({ suite, source, at_base }: PlannedSuite, report: SuiteReport, ports: SuitePorts, left: () => number): Promise<void> {
  const run = async (at: "head" | "base"): Promise<{ ran: SuiteRun; output: string }> => {
    if (left() <= 0) return { ran: { result: "unfinished", reason: "was not run: the part ran out of time" }, output: "" };
    const child = await ports.runSuite(suite, at, left());
    return { ran: readSuiteRun(child), output: child.output };
  };
  const { ran: again, output } = await run("head");
  if (again.result === "pass") {
    report.passed_alone.push(suite);
    return;
  }
  if (again.result === "unfinished") {
    report.unjudged.push({ suite, reason: `failed, and its second run ${again.reason}` });
    return;
  }
  const base = at_base ? (await run("base")).ran : undefined;
  if (base?.result === "fail") report.main_failing.push({ suite, titles: base.titles });
  else if (base?.result === "unfinished") report.unjudged.push({ suite, reason: `failed twice, and at the merge base ${base.reason}` });
  else report.failing.push({ suite, source, base: base === undefined ? "absent" : "passed", titles: again.titles, detail: ports.tail(failureText(output)) });
}
