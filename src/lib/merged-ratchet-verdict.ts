/**
 * W1-T9962 — A CEILING IS JUDGED ON THE TREE THAT WILL LAND, AGAINST THE MAIN IT LANDS ON.
 *
 * Each PR's ratchet gates ran on its own base. On 2026-10-16 #12428, #12388 and #12437 each passed
 * comment-load that way, and together took src/run-task.ts to 18,253 comment lines over a recorded
 * 18,250. #12388 had lowered the row on a stale base, so main's own row was lowered under it.
 *
 * {@link judgeMergedRatchets} is pure over two readers: the merge-tree of (main tip, PR head) and
 * main's tip. It counts with each gate's own counter (the scripts/ modules imported below), never a
 * copy, and names every gate it does not count. W1-T12509: every recorded-count gate whose counter
 * reads text is counted, not only clock-signature; W1-T12526 adds learnings-budget, affected-reach and
 * house-layout. A gate whose scope and baseline the merge does not land holds the same blobs on both
 * trees, so its two counts are equal and it is counted without a read.
 * {@link readMergedRatchetInputsSteps} is the I/O: merge-tree and blob reads in the managed clone,
 * no worktree, no npm and no CI run. W1-T12717: a gate CI runs as a signal is not counted, and
 * {@link ratchetUpdateWithheld} names a held verdict an update-branch cannot cure.
 */
import { readFileSync } from "node:fs";
import { RATCHET_SOURCE_RE, WRITE_ONLY_LEDGER_BASELINE } from "./baseline-self-serve.js";
import { step, type Steps } from "./git-push.js";
import { singlePrRestArgs } from "./open-prs-rest.js";
import { onlyWriteOnlyBaselineRefreshes, WRITE_ONLY_LEDGER_GATE_SCRIPT, type PlanSafetyGit, type PlanSafetyGitResult } from "./plan-pr-merge-safety.js";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { MEASURED_ROOTS } from "../../scripts/comment-load-ratchet.mjs";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { DEFAULT_BASELINE_RELATIVE_PATH as CLOCK_BASELINE, readBaseline as readClockBaseline, scanClockSignaturesFromText } from "../../scripts/clock-signature-ratchet.mjs";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { CI_READS_BASELINE as SOURCE_SIZE_CI_READS_BASELINE, DEFAULT_BASELINE_RELATIVE_PATH as SOURCE_SIZE_BASELINE, ceilingFor, countLines, readBaseline as readSourceSizeBaseline } from "../../scripts/source-size-ratchet.mjs";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { FIXTURE_COPY_CENSUS_FILENAME, FIXTURE_COPY_EXCLUDED_DIR, FIXTURE_COPY_SIGNATURES, countFixtureCopiesInTexts } from "../../scripts/fixture-copy-census.mjs";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { DEPS_INTERFACE_BASELINE, DEPS_INTERFACE_CEILING_KEYS, depsInterfaceCounts } from "../../scripts/deps-interface-census.mjs";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { evaluateRatchet as evaluateClaudeMdCap, foldDebtCeiling } from "../../scripts/claude-md-budget-ratchet.mjs";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { computeActiveChars, corpusFromTexts, evaluateRatchet as evaluateLearningsCap, shardPathsInListing } from "../../scripts/learnings-budget-ratchet.mjs";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { REACH_BASELINE, REACH_CODE_RE, REACH_FIELDS, changesReach, measureReach } from "../../scripts/affected-reach-count.mjs";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { HOUSE_LITERALS, houseLiteralCounts, qualifiedRunTaskLayoutSplit } from "../../scripts/house-layout-census.mjs";

export type MergedRatchetVerdictName = "clean" | "crossing" | "stale-lowering" | "unread";

/** The gates this judge has a counter for. W1-T12717: it counts only those CI runs against the same baseline. */
export const RATCHET_COUNTER_GATES = ["clock-signature", "source-size", "fixture-copy", "deps-interface", "claude-md-budget",
  "learnings-budget", "affected-reach", "house-layout"] as const;

export type CountedRatchetGate = (typeof RATCHET_COUNTER_GATES)[number];

/** W1-T12717 — each gate's own script says whether CI's run of it reads the baseline this judge reads.
 *  A gate whose script exports CI_READS_BASELINE false is a CI signal: a held merge or an update-branch
 *  on it can never be cured, because CI never refuses its growth. */
const CI_READS_BASELINE: Partial<Record<CountedRatchetGate, { readsBaseline: boolean; script: string }>> = {
  "source-size": { readsBaseline: SOURCE_SIZE_CI_READS_BASELINE as boolean, script: "scripts/source-size-ratchet.mjs" },
};

export const COUNTED_RATCHET_GATES: readonly CountedRatchetGate[] = RATCHET_COUNTER_GATES.filter((g) => CI_READS_BASELINE[g]?.readsBaseline !== false);

/** One count over its ceiling on the merged tree. `prCeiling` is the row as the merge lands it. */
export interface MergedRatchetRow {
  gate: "comment-load" | CountedRatchetGate;
  path: string;
  field?: string;
  verdict: "crossing" | "stale-lowering";
  merged: number;
  mainCeiling: number;
  prCeiling: number;
  /** stale-lowering: the merged count (what the shrink-record writes there); crossing: the gate's printed record value. */
  rederived: number;
  /** W1-T12717: the merged count minus main's count, which an update-branch cannot remove. */
  prAdds: number;
}

/** A gate this judge does not count, and why: never read as clean. */
export interface UncountedRatchetGate {
  gate: string;
  class: "run-derived" | "advisory" | "ci-signal";
  reason?: string;
}

export const UNCOUNTED_RATCHET_GATES: readonly UncountedRatchetGate[] = [
  { gate: "comment-load", class: "advisory" },
  { gate: "coverage", class: "run-derived" },
  { gate: "mutation", class: "run-derived" },
  ...RATCHET_COUNTER_GATES.filter((g) => !COUNTED_RATCHET_GATES.includes(g)).map((gate): UncountedRatchetGate =>
    ({ gate, class: "ci-signal", reason: `CI runs it as a signal that never reads its baseline (${CI_READS_BASELINE[gate]!.script} exports CI_READS_BASELINE false)` })),
];

export interface MergedRatchetJudgement {
  verdict: MergedRatchetVerdictName;
  rows: MergedRatchetRow[];
  counted: string[];
  uncounted: UncountedRatchetGate[];
  mainSha?: string;
  headSha?: string;
  /** Why the verdict is unread, or why nothing was counted (`behind_by 0`). */
  reason?: string;
  elapsedMs?: number;
}

/** How many rows a `sweep.ratchet_judge.decided` row lists; `rows_count` carries the rest. */
export const RATCHET_JUDGE_ROWS_SHOWN = 10;

/** The ledger step of one judgement the arm path or the armed re-judge consulted. */
export const RATCHET_JUDGE_DECIDED_STEP = "sweep.ratchet_judge.decided";

/** The `sweep.ratchet_judge.decided` fields one judgement contributes, beside the caller's PR identity and remedy. */
export function ratchetJudgeLedgerFields(j: MergedRatchetJudgement, updateWithheld?: RatchetUpdateWithheld): Record<string, unknown> {
  return {
    verdict: j.verdict,
    ...(j.mainSha !== undefined ? { main_sha: j.mainSha } : {}),
    ...(j.headSha !== undefined ? { head_sha: j.headSha } : {}),
    counted_gates: j.counted,
    uncounted_gates: j.uncounted.map((u) => `${u.gate}:${u.class}`),
    rows: j.rows.slice(0, RATCHET_JUDGE_ROWS_SHOWN),
    rows_count: j.rows.length,
    ...(j.rows.length > 0 ? { crossing_keys: ratchetCrossingKeys(j) } : {}),
    ...(updateWithheld !== undefined ? { update_withheld: updateWithheld } : {}),
    ...(j.reason !== undefined ? { reason: j.reason } : {}),
    ...(j.elapsedMs !== undefined ? { elapsed_ms: j.elapsedMs } : {}),
  };
}

function crossingKey(r: MergedRatchetRow): string {
  return `${r.verdict}:${r.gate}:${r.path}${r.field ? `#${r.field}` : ""}:+${r.prAdds}`;
}

/** W1-T12717 — one key per held row: the gate, path, field and the count the pull request adds. */
export function ratchetCrossingKeys(j: Pick<MergedRatchetJudgement, "rows">): string[] {
  return j.rows.map(crossingKey);
}

/** Why an update-branch is not the answer to a held verdict: `pr-diff`, the merge adds to a count main already
 *  carries over its ceiling; `repeat`, an earlier update already answered the same crossing for this PR. */
export type RatchetUpdateWithheld = "pr-diff" | "repeat";

/**
 * W1-T12717 — an update-branch lands the same merged tree, so it cures a held row only by letting CI count
 * it once. A row whose main is already over its ceiling is the PR's own diff, and a key an earlier update
 * answered was not cured by it: neither is updated again. Undefined: some held row may still be cured.
 */
export function ratchetUpdateWithheld(j: MergedRatchetJudgement, prNumber: number | undefined,
  ledgerLines: readonly Record<string, unknown>[]): RatchetUpdateWithheld | undefined {
  if (!ratchetVerdictHolds(j) || j.rows.length === 0) return undefined;
  const ownDiff = (r: MergedRatchetRow) => r.merged - r.prAdds > r.mainCeiling;
  const curable = j.rows.filter((r) => !ownDiff(r));
  if (curable.length === 0) return "pr-diff";
  const answered = new Set<string>();
  for (const l of ledgerLines) {
    if (l.step !== RATCHET_JUDGE_DECIDED_STEP || l.remedy !== "update-branch" || l.outcome === "direct-merge-update-failed") continue;
    if (prNumber === undefined || Number(l.pr_number) !== prNumber || !Array.isArray(l.crossing_keys)) continue;
    for (const k of l.crossing_keys) answered.add(String(k));
  }
  return curable.every((r) => answered.has(crossingKey(r))) ? "repeat" : undefined;
}

/** W1-T12717 — the field the arm path's hold evidence carries when it withheld the update. */
export interface RatchetUpdateWithheldEvidence {
  updateWithheld?: RatchetUpdateWithheld;
}

/**
 * The arm path's answer to a held verdict when it must not update the branch, with the line it says: retry-later when
 * this head was already refreshed for a ratchet collision (W1-T9962), fix-lane when the update is withheld (W1-T12717).
 * Undefined: update the branch once.
 */
export function ratchetUpdateRefusal(j: MergedRatchetJudgement, prUrl: string, head: string | undefined, prNumber: number | undefined,
  ledgerLines: readonly Record<string, unknown>[]): { say: string; evidence: { remedy: "retry-later" | "fix-lane" } & RatchetUpdateWithheldEvidence } | undefined {
  if (head !== undefined && ledgerLines.some((l) => l.step === "automerge.direct_merge_updated" &&
      l.reason === "ratchet_collision" && l.pr_url === prUrl && l.prior_head_sha === head)) {
    return { say: `automerge.direct_merge_preflight_refused (W1-T9962): head ${head} was already refreshed for a ${j.verdict} — awaiting its new head: ${prUrl}`,
      evidence: { remedy: "retry-later" } };
  }
  const withheld = ratchetUpdateWithheld(j, prNumber, ledgerLines);
  if (withheld === undefined) return undefined;
  const why = withheld === "pr-diff" ? "comes from the PR's own diff on a count main already carries over its ceiling" : "was already answered by an update-branch that did not cure it";
  return { say: `automerge.direct_merge_preflight_refused (W1-T12717): ${j.verdict} ${why}: ${describeRatchetRows(j)} — not updated; handed to the fix lane, neither armed nor merged: ${prUrl}`,
    evidence: { remedy: "fix-lane", updateWithheld: withheld } };
}

/**
 * The armed re-judge's remedy when it does not update the branch: proceed (nothing held), retry-later (this head was
 * already updated, W1-T9962), unwired, or fix-lane with update_withheld (W1-T12717). Undefined: update the branch once.
 */
export function armedRejudgeHold(j: MergedRatchetJudgement, pr: { prNumber: number; headSha: string },
  ledgerLines: readonly Record<string, unknown>[], wired: boolean): { update_withheld?: RatchetUpdateWithheld; remedy: string } | undefined {
  if (!ratchetVerdictHolds(j)) return { remedy: "proceed" };
  if (ledgerLines.some((l) => (l.step === "sweep.update_branch.attempted" || l.step === "sweep.ci_timeout_refresh.attempted") &&
    l.pr_number === pr.prNumber && l.head_sha === pr.headSha)) return { remedy: "retry-later" };
  if (!wired) return { remedy: "unwired" };
  const withheld = ratchetUpdateWithheld(j, pr.prNumber, ledgerLines);
  return withheld === undefined ? undefined : { update_withheld: withheld, remedy: "fix-lane" };
}

/** One fix-lane hand-off the sweep's mergeable disposition dispatches: the extra fields of its code_scanning.fix_dispatch
 *  row (none for a ratchet crossing, whose disposed row carries it), its disposed fields and its evidence. */
export interface SweepFixRoute {
  what: string;
  reason: string;
  dispatchRow?: Record<string, unknown>;
  disposed: Record<string, unknown>;
  ciFailures: { name: string; logTail: string }[];
}

/** W1-T12717 — the fix worker's finding: each held row with main's count, the PR's merged count and what the PR adds. */
function ratchetCrossingFixCiFailures(rows: readonly MergedRatchetRow[], withheld: string): SweepFixRoute["ciFailures"] {
  return [{ name: "ratchet-judge", logTail: [
    `The merge-time ratchet judge held this pull request (${withheld}): the tree it would land crosses a ceiling CI enforces,`,
    "and an update-branch cannot cure it, because merging main never removes this pull request's own growth.",
    ...rows.map((r) => `${r.gate} ${r.path}${r.field ? `#${r.field}` : ""}: main's count ${r.merged - r.prAdds} (ceiling ${r.mainCeiling}), ` +
      `this pull request's merged count ${r.merged}, prAdds ${r.prAdds}`),
    "Shrink this pull request's own growth on these paths, or propose the acceptance or scope change it needs. Do not edit a baseline value.",
  ].join("\n") }];
}

/** W1-T12717 — the newest judge row at this head that withheld an update hands its crossing to the PR's fix lane, once per head. */
export function withheldRatchetFixRoute(pr: { prNumber: number; headSha: string }, lines: readonly Record<string, unknown>[]): SweepFixRoute | undefined {
  const row = lines.findLast((l) => l.step === RATCHET_JUDGE_DECIDED_STEP && Number(l.pr_number) === pr.prNumber && l.head_sha === pr.headSha);
  if (row === undefined || typeof row.update_withheld !== "string") return undefined;
  if (lines.some((l) => l.step === "sweep.disposed" && l.pr_number === pr.prNumber && l.head_sha === pr.headSha && l.ratchet_fix_preparing === true)) return undefined;
  const rows = Array.isArray(row.rows) ? (row.rows as MergedRatchetRow[]) : [];
  return { what: "the merge-time ratchet judge held a crossing", reason: `update-branch withheld: ${row.update_withheld}`,
    disposed: { ratchet_fix_preparing: true, ratchet_fix_reason: row.update_withheld, ratchet_crossing_keys: row.crossing_keys },
    ciFailures: ratchetCrossingFixCiFailures(rows, row.update_withheld) };
}

/** One line naming each held row, for the `say` beside a refresh. */
export function describeRatchetRows(j: MergedRatchetJudgement): string {
  return j.rows.map((r) => `${r.gate} ${r.path}${r.field ? `#${r.field}` : ""} ${r.merged} > ${r.prCeiling} (main ${r.mainCeiling}, rederived ${r.rederived})`).join("; ");
}

/** Each read path's text on the two trees (null: absent). */
export interface MergedRatchetBlobs {
  merged: Map<string, string | null>;
  main: Map<string, string | null>;
  /** The paths read once, at main, because both trees hold one blob: some 8,000 files, as git printed them. Whoever
   *  counts them decodes them, never the daemon's loop. */
  printed: Array<{ paths: string[]; bytes: Uint8Array }>;
}

/** The two readers over {@link MergedRatchetBlobs}: a path outside the read set throws, which the judge rules unread. So
 *  does a printed batch that git cut short or that names no blob, for every path it was asked for. */
export function mergedRatchetReaders(blobs: MergedRatchetBlobs): Pick<TreeInputs, "readMerged" | "readMain"> {
  const batchOf = new Map(blobs.printed.flatMap((batch) => batch.paths.map((path) => [path, batch] as const)));
  const decoded = new Map<Uint8Array, Map<string, string | null>>();
  const printedText = (path: string): string | null | undefined => {
    const batch = batchOf.get(path);
    if (batch === undefined) return undefined;
    let texts = decoded.get(batch.bytes);
    if (texts === undefined) decoded.set(batch.bytes, texts = parseBlobBatchAllowingMissing(batch.bytes, batch.paths));
    return texts.get(path)!;
  };
  const reader = (own: Map<string, string | null>) => (path: string): string | null => {
    if (own.has(path)) return own.get(path)!;
    const text = printedText(path);
    if (text !== undefined) return text;
    throw new Error(`${path} was not in the read set`);
  };
  return { readMerged: reader(blobs.merged), readMain: reader(blobs.main) };
}

/** The fixture-copy census's facts by text, as countFixtureCopiesInTexts asks for them. */
export interface FixtureCopyFacts { get(text: string): unknown; set(text: string, facts: unknown): unknown }

/** What the merge-tree read hands the judge: the two trees as readers, or why it could not. */
export type MergedRatchetInputs =
  | {
      mainSha: string;
      headSha: string;
      changed: string[];
      measuredFiles: string[];
      readMerged: (path: string) => string | null;
      readMain: (path: string) => string | null;
      /** The paths whose blob differs between main's tip and the merged tree. Absent: `changed`. */
      landing?: string[];
      /** The merged tree's files in the population gates' scope; both readers serve each one. */
      populationFiles?: string[];
      /** Why the population could not be read: each population gate the merge touches is then unread. */
      populationUnread?: string;
      /** The merged tree's code files the affected-reach census reads, listed only when the merge moves its graph. */
      reachFiles?: string[];
      /** Why that code tree could not be read: the affected-reach gate is then unread. */
      reachUnread?: string;
      /** W1-T13326: the blobs behind the two readers, as plain data a worker thread can be sent. */
      blobs?: MergedRatchetBlobs;
      /** W1-T19059: what earlier judgements found in each test file's text. Absent: this judgement keeps its own. */
      copyFacts?: FixtureCopyFacts;
    }
  | { upToDate: true; mainSha: string; headSha: string }
  | { error: string; mainSha?: string; headSha?: string };

type TreeInputs = Extract<MergedRatchetInputs, { changed: string[] }>;

/** The clock-signature census's own scope: a src TypeScript file. */
export const CLOCK_SCOPE_RE = /^src\/.+\.ts$/;
const CLOCK_FIELDS = ["legacy", "dateNow", "newDate"] as const;
const CLAUDE_MD = "CLAUDE.md";
const CLAUDE_MD_BASELINE = "scripts/claude-md-budget-baseline.json";
const FIXTURE_COPY_BASELINE = "scripts/fixture-copy-baseline.json";
const LEARNINGS_BASELINE = "scripts/learnings-budget-baseline.json";
const PACKAGE_JSON = "package.json";
/** The most listed blob bytes one `git cat-file --batch` call reads: under the 64 MiB stdout cap of one git call.
 *  W1-T12792: it bounds each call, not the population, which is read in parts. */
const POPULATION_BYTES_BOUND = 48 * 1024 * 1024;

/** The fixture-copy census's own population: every test/**\/*.test.ts but test/fixtures/** and the census suite. */
function isFixtureCopyPath(path: string): boolean {
  return path.startsWith("test/") && path.endsWith(".test.ts") && !path.startsWith(`test/${FIXTURE_COPY_EXCLUDED_DIR}/`) &&
    path.slice(path.lastIndexOf("/") + 1) !== FIXTURE_COPY_CENSUS_FILENAME;
}

const isShardPath = (path: string): boolean => (shardPathsInListing([path]) as string[]).length === 1;
const landsLearnings = (landing: readonly string[]): boolean => landing.some(isShardPath) || landing.includes(LEARNINGS_BASELINE);
const POPULATION_ROOTS = ["src", "test", "learnings"] as const;
type PopulationRoot = (typeof POPULATION_ROOTS)[number];

/** The population roots a landing diff makes the judge count: src for deps-interface and house-layout,
 *  test for fixture-copy, learnings for learnings-budget. */
function populationRoots(landing: readonly string[]): PopulationRoot[] {
  const roots: PopulationRoot[] = [];
  if (landing.some((p) => CLOCK_SCOPE_RE.test(p)) || landing.includes(DEPS_INTERFACE_BASELINE)) roots.push("src");
  if (landing.some(isFixtureCopyPath) || landing.includes(FIXTURE_COPY_BASELINE)) roots.push("test");
  if (landsLearnings(landing)) roots.push("learnings");
  return roots;
}

/** Whether the merge can move the affected-reach counts: a landed path changes the import graph
 *  (scripts/affected-reach-count.mjs's own test), or the merge lands the baseline. Otherwise the merged graph is main's. */
function reachMoves(landing: readonly string[], readMerged: (p: string) => string | null, readMain: (p: string) => string | null): boolean {
  return landing.includes(REACH_BASELINE) || landing.some((p) => changesReach(p, readMain(p), readMerged(p)) as boolean);
}

/** One count's verdict. Over the merged row but within main's: the PR's row was lowered on a stale
 *  base. Over main's too: a crossing, unless main already carried it and this merge grew nothing. */
function judgeCount(merged: number, prCeiling: number, mainCount: number, mainCeiling: number): MergedRatchetRow["verdict"] | undefined {
  if (merged <= prCeiling) return undefined;
  if (merged <= mainCeiling) return "stale-lowering";
  if (mainCount > mainCeiling && merged <= mainCount) return undefined;
  return "crossing";
}

function baselineOf<T>(text: string | null, parse: (t: string, p: string) => T, path: string): T | Record<string, never> {
  return text === null ? {} : parse(text, path);
}

const parseJson = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>;

function landingOf(input: TreeInputs): string[] {
  return input.landing ?? input.changed;
}

function clockRows(input: TreeInputs): MergedRatchetRow[] {
  type ClockRow = Partial<Record<(typeof CLOCK_FIELDS)[number], number>>;
  const merged = baselineOf(input.readMerged(CLOCK_BASELINE), readClockBaseline, CLOCK_BASELINE) as Record<string, ClockRow>;
  const main = baselineOf(input.readMain(CLOCK_BASELINE), readClockBaseline, CLOCK_BASELINE) as Record<string, ClockRow>;
  const paths = new Set(input.changed.filter((p) => CLOCK_SCOPE_RE.test(p)));
  if (input.changed.includes(CLOCK_BASELINE)) for (const key of Object.keys(merged)) if (key !== "_comment") paths.add(key);
  const scan = (text: string | null): Record<string, number> => (text === null ? { legacy: 0, dateNow: 0, newDate: 0 } : scanClockSignaturesFromText(text));
  const rows: MergedRatchetRow[] = [];
  for (const path of [...paths].sort()) {
    const text = input.readMerged(path);
    if (text === null) continue;
    const counts = scan(text);
    const mainCounts = scan(input.readMain(path));
    for (const field of CLOCK_FIELDS) {
      const prCeiling = merged[path]?.[field] ?? 0;
      const mainCeiling = main[path]?.[field] ?? 0;
      const verdict = judgeCount(counts[field]!, prCeiling, mainCounts[field]!, mainCeiling);
      if (verdict) rows.push({ gate: "clock-signature", path, field, verdict, merged: counts[field]!, mainCeiling, prCeiling, rederived: counts[field]!, prAdds: counts[field]! - mainCounts[field]! });
    }
  }
  return rows;
}

/** Per-file line ceilings (scripts/source-size-ratchet.mjs): each src file the merge lands, and every row when it lands the baseline. */
function sourceSizeRows(input: TreeInputs): MergedRatchetRow[] {
  const landing = landingOf(input);
  const merged = baselineOf(input.readMerged(SOURCE_SIZE_BASELINE), readSourceSizeBaseline, SOURCE_SIZE_BASELINE) as Record<string, number>;
  const main = baselineOf(input.readMain(SOURCE_SIZE_BASELINE), readSourceSizeBaseline, SOURCE_SIZE_BASELINE) as Record<string, number>;
  const paths = new Set(landing.filter((p) => CLOCK_SCOPE_RE.test(p)));
  if (landing.includes(SOURCE_SIZE_BASELINE)) for (const key of Object.keys(merged)) paths.add(key);
  const rows: MergedRatchetRow[] = [];
  for (const path of [...paths].sort()) {
    const prCeiling = merged[path];
    const text = input.readMerged(path);
    // A file with no row is new to the gate, which records it at its bucket: nothing to cross.
    if (prCeiling === undefined || text === null) continue;
    const lines: number = countLines(text);
    const mainText = input.readMain(path);
    const mainLines: number = mainText === null ? 0 : countLines(mainText);
    const mainCeiling = main[path] ?? (ceilingFor(mainLines) as number);
    const verdict = judgeCount(lines, prCeiling, mainLines, mainCeiling);
    if (verdict) rows.push({ gate: "source-size", path, verdict, merged: lines, mainCeiling, prCeiling, rederived: ceilingFor(lines) as number, prAdds: lines - mainLines });
  }
  return rows;
}

/** Both trees' texts over one population scope. Main's set is the merged listing with each landed path read at main instead.
 *  With no population listing, `measuredFiles` (the merged tree's listing of MEASURED_ROOTS) lists a scope under one of those roots. */
function populationTexts(input: TreeInputs, root: PopulationRoot, inScope: (path: string) => boolean): { merged: Map<string, string>; main: Map<string, string> } | { reason: string } {
  if (input.populationUnread !== undefined) return { reason: `the tree could not be read: ${input.populationUnread}` };
  const listing = input.populationFiles ?? ((MEASURED_ROOTS as string[]).includes(root) ? input.measuredFiles : undefined);
  if (listing === undefined) return { reason: `the tree could not be read: no listing of ${root}/ was read` };
  const merged = new Map<string, string>();
  const main = new Map<string, string>();
  for (const path of new Set([...listing, ...landingOf(input)])) {
    if (!inScope(path)) continue;
    const m = input.readMerged(path);
    if (m !== null) merged.set(path, m);
    const b = input.readMain(path);
    if (b !== null) main.set(path, b);
  }
  return { merged, main };
}

/** One row per recorded field whose merged count crosses: `counts` are the gate's own counter's output on each tree. */
function recordedFieldRows(gate: CountedRatchetGate, baselinePath: string, input: TreeInputs, fields: ReadonlyArray<[count: string, key: string]>,
  merged: Record<string, number>, main: Record<string, number>): MergedRatchetRow[] {
  const prBaseline = baselineOf(input.readMerged(baselinePath), parseJson, baselinePath) as Record<string, unknown>;
  const mainBaseline = baselineOf(input.readMain(baselinePath), parseJson, baselinePath) as Record<string, unknown>;
  const rows: MergedRatchetRow[] = [];
  for (const [count, key] of fields) {
    const prCeiling = typeof prBaseline[key] === "number" ? (prBaseline[key] as number) : undefined;
    if (prCeiling === undefined) continue;
    const mainCeiling = typeof mainBaseline[key] === "number" ? (mainBaseline[key] as number) : Infinity;
    const verdict = judgeCount(merged[count]!, prCeiling, main[count]!, mainCeiling);
    if (verdict) rows.push({ gate, path: baselinePath, field: key, verdict, merged: merged[count]!, mainCeiling, prCeiling, rederived: merged[count]!, prAdds: merged[count]! - main[count]! });
  }
  return rows;
}

type GateResult = MergedRatchetRow[] | { reason: string };

function fixtureCopyRows(input: TreeInputs): GateResult {
  const landing = landingOf(input);
  if (!landing.some(isFixtureCopyPath) && !landing.includes(FIXTURE_COPY_BASELINE)) return [];
  const texts = populationTexts(input, "test", isFixtureCopyPath);
  if ("reason" in texts) return texts;
  // W1-T18525: one map for both trees, which hold the same text for every file the merge leaves alone.
  const known = (input.copyFacts ?? new Map()) as Map<unknown, never>;
  const count = (m: Map<string, string>) => countFixtureCopiesInTexts([...m].map(([p, t]) => [p.slice("test/".length), t]), known) as Record<string, number>;
  const fields = (FIXTURE_COPY_SIGNATURES as string[]).map((s): [string, string] => [s, s]);
  return recordedFieldRows("fixture-copy", FIXTURE_COPY_BASELINE, input, fields, count(texts.merged), count(texts.main));
}

function depsInterfaceRows(input: TreeInputs): GateResult {
  const landing = landingOf(input);
  if (!landing.some((p) => CLOCK_SCOPE_RE.test(p)) && !landing.includes(DEPS_INTERFACE_BASELINE)) return [];
  const texts = populationTexts(input, "src", (p) => CLOCK_SCOPE_RE.test(p));
  if ("reason" in texts) return texts;
  const fields = Object.entries(DEPS_INTERFACE_CEILING_KEYS as Record<string, string>);
  const count = (m: Map<string, string>) => depsInterfaceCounts(m.values()) as Record<string, number>;
  return recordedFieldRows("deps-interface", DEPS_INTERFACE_BASELINE, input, fields, count(texts.merged), count(texts.main));
}

/** The byte count past which scripts/claude-md-budget-ratchet.mjs stops a change rather than filing a fold: the fold-debt ceiling, never under the cap. */
function claudeMdStopsPast(baseline: Record<string, unknown>): number | undefined {
  evaluateClaudeMdCap(0, baseline); // the gate's own check of its cap: a cap that is not a number throws
  if (typeof baseline.capBytes !== "number") return undefined;
  const fold = foldDebtCeiling(baseline) as number | null;
  return Math.max(baseline.capBytes, fold ?? baseline.capBytes);
}

function claudeMdRows(input: TreeInputs): MergedRatchetRow[] {
  const landing = landingOf(input);
  if (!landing.includes(CLAUDE_MD) && !landing.includes(CLAUDE_MD_BASELINE)) return [];
  const prCeiling = claudeMdStopsPast(baselineOf(input.readMerged(CLAUDE_MD_BASELINE), parseJson, CLAUDE_MD_BASELINE));
  const text = input.readMerged(CLAUDE_MD);
  if (prCeiling === undefined || text === null) return [];
  const bytes = Buffer.byteLength(text, "utf8");
  const mainText = input.readMain(CLAUDE_MD);
  const mainBytes = mainText === null ? 0 : Buffer.byteLength(mainText, "utf8");
  const mainCeiling = claudeMdStopsPast(baselineOf(input.readMain(CLAUDE_MD_BASELINE), parseJson, CLAUDE_MD_BASELINE)) ?? Infinity;
  const verdict = judgeCount(bytes, prCeiling, mainBytes, mainCeiling);
  return verdict ? [{ gate: "claude-md-budget", path: CLAUDE_MD, verdict, merged: bytes, mainCeiling, prCeiling, rederived: bytes, prAdds: bytes - mainBytes }] : [];
}

/** The blocking threshold of scripts/learnings-budget-ratchet.mjs: the hard cap. Its own check refuses a cap that is not a number. */
function learningsStopsPast(baseline: Record<string, unknown>): number | undefined {
  evaluateLearningsCap(0, baseline);
  return typeof baseline.hardCapChars === "number" ? baseline.hardCapChars : undefined;
}

/** The active corpus's injectable chars on each tree, summed by the ratchet's own parse and sum. */
function learningsRows(input: TreeInputs): GateResult {
  if (!landsLearnings(landingOf(input))) return [];
  const prCeiling = learningsStopsPast(baselineOf(input.readMerged(LEARNINGS_BASELINE), parseJson, LEARNINGS_BASELINE));
  const mainCeiling = learningsStopsPast(baselineOf(input.readMain(LEARNINGS_BASELINE), parseJson, LEARNINGS_BASELINE)) ?? Infinity;
  if (prCeiling === undefined) return [];
  const texts = populationTexts(input, "learnings", isShardPath);
  if ("reason" in texts) return texts;
  const chars = (m: Map<string, string>) => (computeActiveChars(corpusFromTexts(m)) as { chars: number }).chars;
  const merged = chars(texts.merged);
  const mainChars = chars(texts.main);
  const verdict = judgeCount(merged, prCeiling, mainChars, mainCeiling);
  return verdict ? [{ gate: "learnings-budget", path: LEARNINGS_BASELINE, field: "hardCapChars", verdict, merged, mainCeiling, prCeiling, rederived: merged, prAdds: merged - mainChars }] : [];
}

/** The tree's own package.json `imports` map, which the reach graph resolves `#` specifiers through. */
function packageImportsOf(text: string | null): Record<string, unknown> {
  const imports = text === null ? undefined : (parseJson(text).imports as Record<string, unknown> | undefined);
  return imports ?? {};
}

/** The affected-reach counts (scripts/affected-reach-count.mjs) on the merged tree against its baseline.
 *  Main's graph is measured only when the merged count is past both ceilings. */
function reachRows(input: TreeInputs): GateResult {
  const landing = landingOf(input);
  if (!reachMoves(landing, input.readMerged, input.readMain)) return [];
  const prBaseline = baselineOf(input.readMerged(REACH_BASELINE), parseJson, REACH_BASELINE) as Record<string, unknown>;
  const mainBaseline = baselineOf(input.readMain(REACH_BASELINE), parseJson, REACH_BASELINE) as Record<string, unknown>;
  const fields = (REACH_FIELDS as string[]).filter((f) => typeof prBaseline[f] === "number");
  if (fields.length === 0) return [];
  if (input.reachUnread !== undefined) return { reason: `the code tree could not be read: ${input.reachUnread}` };
  if (input.reachFiles === undefined) return { reason: "the code tree could not be read: no listing of src/, scripts/, bin/ and test/ was read" };
  const tree = (read: (p: string) => string | null) => {
    const files = new Map<string, string>();
    for (const path of new Set([...input.reachFiles!, ...landing])) {
      if (!REACH_CODE_RE.test(path)) continue;
      const text = read(path);
      if (text !== null) files.set(path, text);
    }
    return files;
  };
  type Counts = Record<string, number>;
  const merged = measureReach(tree(input.readMerged), packageImportsOf(input.readMerged(PACKAGE_JSON))) as Counts;
  let main: Counts | undefined;
  const mainCount = (f: string) => (main ??= measureReach(tree(input.readMain), packageImportsOf(input.readMain(PACKAGE_JSON))) as Counts)[f]!;
  const rows: MergedRatchetRow[] = [];
  for (const field of fields) {
    const prCeiling = prBaseline[field] as number;
    const mainCeiling = typeof mainBaseline[field] === "number" ? (mainBaseline[field] as number) : Infinity;
    const count = merged[field]!;
    const mainAt = count > prCeiling && count > mainCeiling ? mainCount(field) : count;
    const verdict = judgeCount(count, prCeiling, mainAt, mainCeiling);
    if (verdict) rows.push({ gate: "affected-reach", path: REACH_BASELINE, field, verdict, merged: count, mainCeiling, prCeiling, rederived: count, prAdds: count - mainAt });
  }
  return rows;
}

/** scripts/house-layout-census.mjs's literal counts over every src file, the merged tree against main's tip,
 *  as the gate judges a branch against its merge base. The gate records no number: main's count is the ceiling. */
function houseLayoutRows(input: TreeInputs): GateResult {
  if (!landingOf(input).some((p) => CLOCK_SCOPE_RE.test(p))) return [];
  const texts = populationTexts(input, "src", (p) => CLOCK_SCOPE_RE.test(p));
  if ("reason" in texts) return texts;
  const merged = houseLiteralCounts(texts.merged.values()) as Record<string, number>;
  const main = houseLiteralCounts(texts.main.values()) as Record<string, number>;
  const split = qualifiedRunTaskLayoutSplit(texts.main, texts.merged) as Record<string, number>;
  const rows: MergedRatchetRow[] = [];
  for (const literal of HOUSE_LITERALS as string[]) {
    const count = merged[literal]! - (split[literal] ?? 0);
    const verdict = judgeCount(count, main[literal]!, main[literal]!, main[literal]!);
    if (verdict) rows.push({ gate: "house-layout", path: "src", field: literal, verdict, merged: count, mainCeiling: main[literal]!, prCeiling: main[literal]!, rederived: count, prAdds: count - main[literal]! });
  }
  return rows;
}

const GATE_ROWS: Record<CountedRatchetGate, (input: TreeInputs) => GateResult> = {
  "clock-signature": clockRows,
  "source-size": sourceSizeRows,
  "fixture-copy": fixtureCopyRows,
  "deps-interface": depsInterfaceRows,
  "claude-md-budget": claudeMdRows,
  "learnings-budget": learningsRows,
  "affected-reach": reachRows,
  "house-layout": houseLayoutRows,
};

/** The ONE verdict the arm, the direct merge and the armed re-judge consult. A read or counter that
 *  fails is `unread` for that gate, never `clean`: a crossing elsewhere still holds, and otherwise the
 *  caller proceeds as before with the reason on its row. */
export function judgeMergedRatchets(input: MergedRatchetInputs): MergedRatchetJudgement {
  const shas = { ...(input.mainSha !== undefined ? { mainSha: input.mainSha } : {}), ...(input.headSha !== undefined ? { headSha: input.headSha } : {}) };
  const base = { counted: [] as string[], uncounted: [...UNCOUNTED_RATCHET_GATES], ...shas };
  if ("error" in input) return { verdict: "unread", rows: [], ...base, reason: input.error };
  if ("upToDate" in input) return { verdict: "clean", rows: [], ...base, reason: "behind_by 0: the merged tree is the head its CI counted" };
  const rows: MergedRatchetRow[] = [];
  const counted: string[] = [];
  const unread: string[] = [];
  for (const gate of COUNTED_RATCHET_GATES) {
    let result: GateResult;
    try {
      result = GATE_ROWS[gate](input);
    } catch (e) {
      result = { reason: `a ratchet counter threw: ${String((e as Error)?.message ?? e)}` };
    }
    if ("reason" in result) unread.push(`${gate}: ${result.reason}`);
    else { rows.push(...result); counted.push(gate); }
  }
  const verdict = rows.some((r) => r.verdict === "crossing") ? "crossing" : rows.length > 0 ? "stale-lowering" : unread.length > 0 ? "unread" : "clean";
  return { verdict, rows, ...base, counted, ...(unread.length > 0 ? { reason: unread.join("; ") } : {}) };
}

/** Whether a verdict holds the arm or the merge and asks for a refresh. */
export function ratchetVerdictHolds(judgement: Pick<MergedRatchetJudgement, "verdict"> | undefined): boolean {
  return judgement?.verdict === "crossing" || judgement?.verdict === "stale-lowering";
}

/** The baselines whose rows name paths: when one changes, every path it names is read on both trees.
 *  Clock-signature reads its rows when either side changed it; source-size only when the merge lands it. */
const PATH_KEYED_BASELINES = [CLOCK_BASELINE, ...(COUNTED_RATCHET_GATES.includes("source-size") ? [SOURCE_SIZE_BASELINE] : [])] as string[];
const SINGLE_FILE_READS = [FIXTURE_COPY_BASELINE, DEPS_INTERFACE_BASELINE, CLAUDE_MD, CLAUDE_MD_BASELINE, LEARNINGS_BASELINE, REACH_BASELINE as string, PACKAGE_JSON];

/** The paths the judge will read on either tree, so the I/O reads them in one batch per tree.
 *  `baselines` holds each path-keyed baseline's text on the two trees. */
export function mergedRatchetReadSet(changed: readonly string[], baselines: ReadonlyMap<string, ReadonlyArray<string | null>>,
  landing: readonly string[] = changed): string[] {
  const paths = new Set([...changed, ...PATH_KEYED_BASELINES, ...SINGLE_FILE_READS]);
  for (const [baseline, texts] of baselines) {
    if (!(baseline === CLOCK_BASELINE ? changed : landing).includes(baseline)) continue;
    // A baseline that does not parse throws here, and the read that called this rules it unread.
    for (const text of texts) if (text !== null) for (const key of Object.keys(JSON.parse(text) as object)) if (key !== "_comment") paths.add(key);
  }
  return [...paths].sort();
}

/** W1-T17828 — one batch that asks for each listed file by its blob id. Asked as `<rev>:<path>`, git walks the file's
 *  directory tree again for every line, which took 15 s for the src and test population and 1 s by id. `%(rest)` carries
 *  `<rev>:<path>` beside the id, so the request still names the file. */
const BLOB_ID_BATCH = "--batch=%(objectname) %(objecttype) %(objectsize) %(rest)";
const blobIdRequest = (rev: string, paths: readonly string[], ids: ReadonlyMap<string, string>): string =>
  paths.map((p) => `${ids.get(p) ?? `${rev}:${p}`} ${rev}:${p}\n`).join("");

/** `git cat-file --batch` framing, where `<input> missing` is a path absent from that tree. */
export function parseBlobBatchAllowingMissing(raw: string | Uint8Array, paths: readonly string[]): Map<string, string | null> {
  const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const out = new Map<string, string | null>();
  let off = 0;
  for (const path of paths) {
    const nl = buf.indexOf(0x0a, off);
    if (nl < 0) throw new Error(`git cat-file --batch output ended before ${path}`);
    const fields = buf.toString("utf8", off, nl).split(" ");
    off = nl + 1;
    if (fields[fields.length - 1] === "missing") { out.set(path, null); continue; }
    const size = Number(fields[2]);
    if (fields[1] !== "blob" || !Number.isInteger(size) || off + size > buf.length) throw new Error(`git cat-file --batch could not read ${path}`);
    out.set(path, buf.toString("utf8", off, off + size));
    off += size + 1;
  }
  return out;
}

const inPopulation = (path: string): boolean => CLOCK_SCOPE_RE.test(path) || isFixtureCopyPath(path) || isShardPath(path);
const inReachTree = (path: string): boolean => REACH_CODE_RE.test(path) as boolean;

/** W1-T13708 — each counted gate's reads on either tree, from its own scope and baseline constants. A Record, so a gate
 *  added to RATCHET_COUNTER_GATES names its reads before a verdict can carry past it. */
const GATE_READS: Record<CountedRatchetGate, (path: string) => boolean> = {
  "clock-signature": (p) => CLOCK_SCOPE_RE.test(p) || p === CLOCK_BASELINE,
  "source-size": (p) => CLOCK_SCOPE_RE.test(p) || p === SOURCE_SIZE_BASELINE,
  "fixture-copy": (p) => isFixtureCopyPath(p) || p === FIXTURE_COPY_BASELINE,
  "deps-interface": (p) => CLOCK_SCOPE_RE.test(p) || p === DEPS_INTERFACE_BASELINE,
  "claude-md-budget": (p) => p === CLAUDE_MD || p === CLAUDE_MD_BASELINE,
  "learnings-budget": (p) => isShardPath(p) || p === LEARNINGS_BASELINE,
  "affected-reach": (p) => inReachTree(p) || p === REACH_BASELINE || p === PACKAGE_JSON,
  "house-layout": (p) => CLOCK_SCOPE_RE.test(p),
};

/** W1-T13708 — whether the judge could read any of these paths on either tree: under a measured or population root, in
 *  the reach code tree, a single-file read, a path-keyed baseline, or a counted gate's own read. A gate with no declared
 *  reads, and a path the check cannot place (""), count as read. */
export function ratchetReadsAnyPath(paths: readonly string[]): boolean {
  const roots: readonly string[] = [...(MEASURED_ROOTS as string[]), ...POPULATION_ROOTS];
  return paths.some((p) => p === "" || roots.some((r) => p.startsWith(`${r}/`)) || inReachTree(p) || SINGLE_FILE_READS.includes(p) ||
    PATH_KEYED_BASELINES.includes(p) || COUNTED_RATCHET_GATES.some((g) => (GATE_READS[g] as ((path: string) => boolean) | undefined)?.(p) ?? true));
}

/** W1-T13708 — the paths main changed from `fromSha` to `toSha`, renames as a delete and an add. Undefined when either is
 *  not a commit in the clone, `fromSha` is not an ancestor of `toSha`, or git fails. */
export function* mainChangedPathsSteps(run: PlanSafetyGit, fromSha: string, toSha: string): Steps<string[] | undefined> {
  const sha = /^[0-9a-f]{40,64}$/;
  if (!sha.test(fromSha) || !sha.test(toSha)) return undefined;
  const ancestor = yield* git(run, ["merge-base", "--is-ancestor", fromSha, toSha]);
  if (ancestor.status !== 0) return undefined;
  const diff = yield* git(run, ["diff", "--name-only", "--no-renames", "-z", fromSha, toSha]);
  return diff.status === 0 ? diff.stdout.split("\0").filter((p) => p !== "") : undefined;
}

/** `git ls-tree -r -l -z` rows in one scope: regular blobs only, as the census walks see them, with each one's size and id. */
function parsePopulationListing(raw: string, inScope: (path: string) => boolean): { paths: string[]; bytes: number; sizes: Map<string, number>; ids: Map<string, string> } | { error: string } {
  const paths: string[] = [];
  const sizes = new Map<string, number>();
  const ids = new Map<string, string>();
  let bytes = 0;
  for (const record of raw.split("\0")) {
    if (record === "") continue;
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)\t(.+)$/s.exec(record);
    if (!m) return { error: `git ls-tree -l printed a row it could not parse: ${record.slice(0, 120)}` };
    const [, mode, type, id, size, path] = m as unknown as [string, string, string, string, string, string];
    if (type !== "blob" || mode === "120000" || !inScope(path)) continue;
    paths.push(path);
    sizes.set(path, Number(size));
    ids.set(path, id);
    bytes += Number(size);
  }
  return { paths, bytes, sizes, ids };
}

/** W1-T12792 — `paths` in listing order, cut into parts whose listed sizes add up to at most the bound of one call.
 *  A blob past the bound on its own cannot be read by any call: it is named instead. */
function populationParts(paths: readonly string[], sizes: ReadonlyMap<string, number>): string[][] | { oversized: string } {
  const parts: string[][] = [];
  let part: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const size = sizes.get(path) ?? 0;
    if (size > POPULATION_BYTES_BOUND) return { oversized: `${path} is ${size} bytes, past the ${POPULATION_BYTES_BOUND}-byte bound of one read` };
    if (part.length > 0 && bytes + size > POPULATION_BYTES_BOUND) { parts.push(part); part = []; bytes = 0; }
    part.push(path);
    bytes += size;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}

function* git(run: PlanSafetyGit, args: readonly string[], stdin?: string, as?: "bytes"): Steps<PlanSafetyGitResult> {
  return yield* step(() => run(args, stdin, as));
}

function failed(verb: string, res: PlanSafetyGitResult): string {
  return `${verb} exited ${res.status === null ? `null${res.signal ? ` (${res.signal})` : ""}` : res.status}${res.stderr ? `: ${res.stderr}` : ""}`;
}

/** The judge's inputs for one PR: main and refs/pull/N/head as origin names them, brought into the clone without a local
 *  branch, merge-tree'd, and the measured paths either side changed since the merge base. */
export function* readMergedRatchetInputsSteps(
  target: { owner: string; repo: string; prNumber: number },
  rest: (args: string[]) => unknown,
  run: PlanSafetyGit,
): Steps<MergedRatchetInputs> {
  try {
    // No managed clone, nothing to merge in: named before any REST read is spent on this PR.
    const clone = yield* git(run, ["rev-parse", "--git-dir"]);
    if (clone.status !== 0) return { error: failed("no managed clone: git rev-parse --git-dir", clone) };
    const pr = (yield* step(() => rest(singlePrRestArgs(target.owner, target.repo, target.prNumber)))) as { base?: { ref?: unknown } } | undefined;
    const baseRef = pr?.base?.ref;
    if (typeof baseRef !== "string") return { error: "the pull read named no base ref" };
    const tips = yield* originTipsSteps(run, baseRef, target.prNumber);
    if ("error" in tips) return { error: tips.error };
    const missing = yield* tipsInCloneSteps(run, tips, baseRef, target.prNumber);
    if (missing !== undefined) return { error: missing };
    const { mainSha, headSha } = tips;
    const mergeBase = yield* git(run, ["merge-base", mainSha, headSha]);
    if (mergeBase.status !== 0) return { error: failed("git merge-base", mergeBase), mainSha, headSha };
    const mb = mergeBase.stdout.trim();
    if (mb === mainSha) return { upToDate: true, mainSha, headSha };
    const merged = yield* git(run, ["merge-tree", "--write-tree", "--no-messages", mainSha, headSha]);
    // A conflict is GitHub's mergeability to refuse (a dirty PR is never armed), not a count to read.
    if (merged.status === 1) return { error: "git merge-tree reported a conflict: left to GitHub's mergeability", mainSha, headSha };
    const tree = merged.stdout.split("\n")[0]?.trim() ?? "";
    if (merged.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) return { error: failed("git merge-tree", merged), mainSha, headSha };
    const changed = new Set<string>();
    const landing = new Set<string>();
    for (const [from, to] of [[mainSha, tree], [mb, mainSha]] as const) {
      const diff = yield* git(run, ["diff", "--name-only", "--no-renames", from, to]);
      if (diff.status !== 0) return { error: failed("git diff --name-only", diff), mainSha, headSha };
      for (const p of diff.stdout.split("\n")) if (p.trim()) { changed.add(p.trim()); if (from === mainSha) landing.add(p.trim()); }
    }
    const listing = yield* git(run, ["ls-tree", "-r", "--name-only", tree, "--", ...MEASURED_ROOTS]);
    if (listing.status !== 0) return { error: failed("git ls-tree", listing), mainSha, headSha };
    const measuredFiles = listing.stdout.split("\n").filter(Boolean);
    const readBatch = function* (rev: string, paths: readonly string[]): Steps<Map<string, string | null>> {
      const res = yield* git(run, ["cat-file", "--batch"], paths.map((p) => `${rev}:${p}`).join("\n") + "\n");
      if (res.status !== 0) throw new Error(failed("git cat-file --batch", res));
      return parseBlobBatchAllowingMissing(res.stdout, paths);
    };
    // The ids are the merged tree's: a path outside the read set is unchanged by the merge, so main holds the same blob.
    // W1-T12792: one call per part; a failed part is the reason, and `printed` then holds no path of the scope.
    const printed: MergedRatchetBlobs["printed"] = [];
    const readParts = function* (rev: string, parts: readonly string[][], ids: ReadonlyMap<string, string>): Steps<string | undefined> {
      const got: typeof printed = [];
      for (const [i, part] of parts.entries()) {
        const res = yield* git(run, ["cat-file", BLOB_ID_BATCH], blobIdRequest(rev, part, ids), "bytes");
        if (res.status !== 0) return `part ${i + 1} of ${parts.length}: ${failed("git cat-file --batch", res)}`;
        got.push({ paths: part, bytes: res.bytes ?? Buffer.from(res.stdout, "utf8") });
      }
      printed.push(...got);
      return undefined;
    };
    const mergedKeyed = yield* readBatch(tree, PATH_KEYED_BASELINES);
    const mainKeyed = yield* readBatch(mainSha, PATH_KEYED_BASELINES);
    const baselines = new Map(PATH_KEYED_BASELINES.map((p) => [p, [mergedKeyed.get(p) ?? null, mainKeyed.get(p) ?? null]] as const));
    const paths = mergedRatchetReadSet([...changed], baselines, [...landing]);
    // The population gates read every file in their scope, but only when the merge lands one: an
    // unchanged file is the same blob on both trees, so it is read once, at main.
    let population: { populationFiles: string[] } | { populationUnread: string } | Record<string, never> = {};
    let mainOnly: string[][] = [];
    let populationIds: ReadonlyMap<string, string> = new Map();
    const roots = populationRoots([...landing]);
    const scope = `the ${roots.join(" and ")} population`;
    if (roots.length > 0) {
      const sized = yield* git(run, ["ls-tree", "-r", "-l", "-z", tree, "--", ...roots]);
      const parsed = sized.status === 0 ? parsePopulationListing(sized.stdout, inPopulation) : { error: failed("git ls-tree -l", sized) };
      const parts = "error" in parsed ? undefined : populationParts(parsed.paths, parsed.sizes);
      if ("error" in parsed) population = { populationUnread: parsed.error };
      else if (!Array.isArray(parts)) population = { populationUnread: `${scope} file ${parts!.oversized}` };
      else {
        population = { populationFiles: parsed.paths };
        populationIds = parsed.ids;
        const readSet = new Set(paths);
        mainOnly = parts.map((part) => part.filter((p) => !readSet.has(p))).filter((part) => part.length > 0);
      }
    }
    const mergedBlobs = yield* readBatch(tree, paths);
    const mainBlobs = yield* readBatch(mainSha, paths);
    const partFailed = yield* readParts(mainSha, mainOnly, populationIds);
    if (partFailed !== undefined) population = { populationUnread: `${scope}, ${partFailed}` };
    // The reach graph reads the whole code tree, so it is listed only when the merge moves the graph.
    let reach: { reachFiles: string[] } | { reachUnread: string } | Record<string, never> = {};
    const landed = mergedRatchetReaders({ merged: mergedBlobs, main: mainBlobs, printed: [] });
    if (reachMoves([...landing], landed.readMerged, landed.readMain)) {
      const sized = yield* git(run, ["ls-tree", "-r", "-l", "-z", tree, "--", "src", "scripts", "bin", "test"]);
      const parsed = sized.status === 0 ? parsePopulationListing(sized.stdout, inReachTree) : { error: failed("git ls-tree -l", sized) };
      const parts = "error" in parsed ? undefined : populationParts(parsed.paths, parsed.sizes);
      if ("error" in parsed) reach = { reachUnread: parsed.error };
      else if (!Array.isArray(parts)) reach = { reachUnread: `the code tree file ${parts!.oversized}` };
      else {
        const readAlready = new Set([...mainBlobs.keys(), ...printed.flatMap((batch) => batch.paths)]);
        const extra = parts.map((part) => part.filter((p) => !readAlready.has(p))).filter((part) => part.length > 0);
        const extraFailed = yield* readParts(mainSha, extra, parsed.ids);
        reach = extraFailed === undefined ? { reachFiles: parsed.paths } : { reachUnread: `the code tree, ${extraFailed}` };
      }
    }
    const blobs: MergedRatchetBlobs = { merged: mergedBlobs, main: mainBlobs, printed };
    return { mainSha, headSha, changed: [...changed].sort(), measuredFiles, ...mergedRatchetReaders(blobs),
      landing: [...landing].sort(), ...population, ...reach, blobs };
  } catch (e) {
    // the failure is the reading: the judge rules it unread, and the arm proceeds as before with it named.
    return { error: String((e as Error)?.message ?? e) };
  }
}

/** W1-T15505 — the write-only ledger step gate's answer for the merge of one exact head with one exact main tip. Only
 *  `pass` lets a PR go on without a branch update; `cannot-run` names why there is no answer. */
export interface WriteOnlyBaselineJudgement {
  verdict: "pass" | "refused" | "cannot-run";
  mainSha?: string;
  headSha?: string;
  /** refused: the gate's own lists that were not empty. */
  refusedSteps?: Record<string, string[]>;
  reason?: string;
  elapsedMs?: number;
  /** W1-T17751: cannot-run only because main moved during the gate, twice. It says nothing against the merge, so the caller
   *  asks again on a later pass instead of updating the branch. */
  mainOutran?: true;
}

/** What the gate reads, as plain data for a worker thread: the merged tree's src/, its baseline and main's. */
export interface WriteOnlyBaselineInputs {
  mainSha: string;
  headSha: string;
  sources: Array<{ path: string; text: string }>;
  gateScript: string;
  mergedBaseline: string;
  mainBaseline: string;
}

/** The gate's own functions over the merged tree, with main's baseline as the one the debt list may only shrink from.
 *  Runs in the ratchet worker; a throw is the caller's `cannot-run`. A merged tree that carries another version of the
 *  gate than this host runs is not judged by this one. */
export async function judgeWriteOnlyBaseline(input: WriteOnlyBaselineInputs): Promise<WriteOnlyBaselineJudgement> {
  const shas = { mainSha: input.mainSha, headSha: input.headSha };
  if (readFileSync(new URL(`../../${WRITE_ONLY_LEDGER_GATE_SCRIPT}`, import.meta.url), "utf8") !== input.gateScript) {
    return { verdict: "cannot-run", ...shas, reason: `this host runs another version of ${WRITE_ONLY_LEDGER_GATE_SCRIPT} than the merged tree carries` };
  }
  // @ts-expect-error a plain .mjs script with no declaration file; loaded here so only the worker pays for its parser.
  const { scanLedgerSteps, parseBaseline, baselineOrderViolations, ratchetVerdict } = await import("../../scripts/write-only-ledger-step-ratchet.mjs");
  const scan = scanLedgerSteps(input.sources) as { emitted: Map<string, string[]>; writeOnly: string[] };
  if (scan.emitted.size === 0) return { verdict: "cannot-run", ...shas, reason: "the gate found no emitted ledger step in the merged src/" };
  const baseline = parseBaseline(input.mergedBaseline, WRITE_ONLY_LEDGER_BASELINE);
  const unsorted = (baselineOrderViolations(baseline) as Array<{ key: string }>).map((v) => v.key);
  const { unrecorded, stale, grown, emptyReasons, ok } = ratchetVerdict({ writeOnly: scan.writeOnly, baseline,
    baseBaseline: parseBaseline(input.mainBaseline, `main's ${WRITE_ONLY_LEDGER_BASELINE}`) }) as Record<"unrecorded" | "stale" | "grown" | "emptyReasons", string[]> & { ok: boolean };
  if (ok && unsorted.length === 0) return { verdict: "pass", ...shas };
  const refusedSteps = Object.fromEntries(Object.entries({ unrecorded, stale, grown, emptyReasons, unsorted }).filter(([, steps]) => steps.length > 0));
  return { verdict: "refused", ...shas, refusedSteps };
}

export type OriginTips = { mainSha: string; headSha: string } | { error: string };

/** The base branch's tip and the PR's head as origin holds them now, each read by name: FETCH_HEAD is shared by every
 *  fetch in the clone. OBSERVED 2026-12-24 to 12-27: read after another lane's fetch it named no commit for 57 merges,
 *  and another pull request's commit for 11. */
export function* originTipsSteps(run: PlanSafetyGit, baseRef: string, prNumber: number): Steps<OriginTips> {
  const refs = [`refs/heads/${baseRef}`, `refs/pull/${prNumber}/head`] as const;
  const listed = yield* git(run, ["ls-remote", "origin", ...refs]);
  if (listed.status !== 0) return { error: failed("git ls-remote", listed) };
  const shas = new Map(listed.stdout.split("\n").map((line) => line.split("\t")).map(([sha, ref]) => [ref, sha]));
  const [mainSha, headSha] = refs.map((ref) => shas.get(ref));
  return mainSha && headSha ? { mainSha, headSha } : { error: `origin names no ${mainSha ? refs[1] : refs[0]}` };
}

/** Both tips' commits in the clone, fetched only when absent and never through FETCH_HEAD; the reason when one is not there. */
function* tipsInCloneSteps(run: PlanSafetyGit, tips: { mainSha: string; headSha: string }, baseRef: string,
  prNumber: number): Steps<string | undefined> {
  for (const [sha, ref] of [[tips.mainSha, `refs/heads/${baseRef}`], [tips.headSha, `refs/pull/${prNumber}/head`]] as const) {
    if ((yield* git(run, ["cat-file", "-e", `${sha}^{commit}`])).status === 0) continue;
    const fetched = yield* git(run, ["fetch", "--no-tags", "--quiet", "--no-write-fetch-head", "origin", ref]);
    if (fetched.status !== 0) return failed(`git fetch ${ref}`, fetched);
    if ((yield* git(run, ["cat-file", "-e", `${sha}^{commit}`])).status !== 0) return `${sha} is not in the clone after fetching ${ref}`;
  }
  return undefined;
}

function* readWriteOnlyBaselineInputsSteps(run: PlanSafetyGit, tips: { mainSha: string; headSha: string }, baseRef: string,
  prNumber: number): Steps<WriteOnlyBaselineInputs | { error: string }> {
  const { mainSha, headSha } = tips;
  const missing = yield* tipsInCloneSteps(run, tips, baseRef, prNumber);
  if (missing !== undefined) return { error: missing };
  const base = yield* git(run, ["merge-base", mainSha, headSha]);
  if (base.status !== 0) return { error: failed("git merge-base", base) };
  // The causes again, at the tips judged here: main may have moved since the caller read its lists.
  const lists: string[][] = [];
  for (const sha of [headSha, mainSha]) {
    const diff = yield* git(run, ["diff", "--name-only", "--no-renames", "-z", base.stdout.trim(), sha]);
    if (diff.status !== 0) return { error: failed("git diff --name-only", diff) };
    lists.push(diff.stdout.split("\0").filter((p) => p !== ""));
  }
  if (!onlyWriteOnlyBaselineRefreshes(lists[0], { files: lists[1]!, truncated: false })) {
    return { error: `${WRITE_ONLY_LEDGER_BASELINE} is not the only refresh cause at main ${mainSha}` };
  }
  const merged = yield* git(run, ["merge-tree", "--write-tree", "--no-messages", mainSha, headSha]);
  if (merged.status === 1) return { error: "the merge with main conflicts" };
  const tree = merged.stdout.split("\n")[0]?.trim() ?? "";
  if (merged.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) return { error: failed("git merge-tree", merged) };
  const listing = yield* git(run, ["ls-tree", "-r", "-l", "-z", tree, "--", "src"]);
  const parsed = listing.status === 0 ? parsePopulationListing(listing.stdout, (p) => RATCHET_SOURCE_RE.test(p)) : { error: failed("git ls-tree -l", listing) };
  if ("error" in parsed) return parsed;
  const parts = populationParts(parsed.paths, parsed.sizes);
  if (!Array.isArray(parts)) return { error: parts.oversized };
  const read = function* (rev: string, paths: readonly string[], ids: ReadonlyMap<string, string> = new Map()): Steps<string[]> {
    const res = yield* git(run, ["cat-file", BLOB_ID_BATCH], blobIdRequest(rev, paths, ids));
    if (res.status !== 0) throw new Error(failed("git cat-file --batch", res));
    return [...parseBlobBatchAllowingMissing(res.stdout, paths)].map(([path, text]) => {
      if (text === null) throw new Error(`${rev} has no ${path}`);
      return text;
    });
  };
  const sources: WriteOnlyBaselineInputs["sources"] = [];
  for (const part of parts) for (const [i, text] of (yield* read(tree, part, parsed.ids)).entries()) sources.push({ path: part[i]!, text });
  const [gateScript, mergedBaseline] = yield* read(tree, [WRITE_ONLY_LEDGER_GATE_SCRIPT, WRITE_ONLY_LEDGER_BASELINE]);
  const [mainBaseline] = yield* read(mainSha, [WRITE_ONLY_LEDGER_BASELINE]);
  return { mainSha, headSha, sources, gateScript: gateScript!, mergedBaseline: mergedBaseline!, mainBaseline: mainBaseline! };
}

/**
 * W1-T15505 — the gate on the merge of `headSha` with main's tip, read and judged by `judge` in the managed clone. The
 * answer holds for those two commits only: origin is asked for both before the read and again after a pass, and a head or
 * a main that moved is `cannot-run`. `last`, an earlier answer, is returned when both commits are still the same.
 * W1-T17751: a main that moved during a passing gate is judged once more, at its new tip. On 2026-12-21 one merge during
 * #23093's 37 s gate read as cannot-run, and the update that followed threw away a review that had just passed.
 */
export function* writeOnlyBaselineOnMergeSteps(
  target: { owner: string; repo: string; prNumber: number },
  headSha: string,
  rest: (args: string[]) => unknown,
  run: PlanSafetyGit,
  judge: (input: WriteOnlyBaselineInputs) => WriteOnlyBaselineJudgement | Promise<WriteOnlyBaselineJudgement>,
  last?: WriteOnlyBaselineJudgement,
): Steps<WriteOnlyBaselineJudgement> {
  let mainSha: string | undefined;
  const cannotRun = (reason: string): WriteOnlyBaselineJudgement => ({ verdict: "cannot-run", ...(mainSha ? { mainSha } : {}), headSha, reason });
  try {
    const pr = (yield* step(() => rest(singlePrRestArgs(target.owner, target.repo, target.prNumber)))) as { base?: { ref?: unknown } } | undefined;
    const baseRef = pr?.base?.ref;
    if (typeof baseRef !== "string") return cannotRun("the pull read named no base ref");
    let tips = yield* originTipsSteps(run, baseRef, target.prNumber);
    if ("error" in tips) return cannotRun(tips.error);
    mainSha = tips.mainSha;
    if (tips.headSha !== headSha) return cannotRun(`the head moved from ${headSha} to ${tips.headSha}`);
    for (let retried = false; ; retried = true) {
      mainSha = tips.mainSha;
      if (last?.mainSha === mainSha && last.headSha === headSha) return last;
      const input = yield* readWriteOnlyBaselineInputsSteps(run, tips, baseRef, target.prNumber);
      if ("error" in input) return cannotRun(input.error);
      const judged = yield* step(() => judge(input));
      if (judged.verdict !== "pass") return judged;
      const after: OriginTips = yield* originTipsSteps(run, baseRef, target.prNumber);
      if ("error" in after) return cannotRun(after.error);
      if (after.headSha !== headSha) return cannotRun(`the head moved from ${headSha} to ${after.headSha} during the gate`);
      if (after.mainSha === mainSha) return judged;
      if (retried) {
        // A later pass is only for a main that moved with no other refresh cause; another cause still updates the branch.
        const newer = yield* readWriteOnlyBaselineInputsSteps(run, after, baseRef, target.prNumber);
        if ("error" in newer) return cannotRun(newer.error);
        return { ...cannotRun(`main moved from ${mainSha} to ${after.mainSha} during the gate, and once before that`), mainOutran: true };
      }
      tips = after;
    }
  } catch (e) {
    // Reason: a failed read is no answer, and the caller updates the branch on it.
    return cannotRun(String((e as Error)?.message ?? e));
  }
}

/** The evidence one judgement adds to the arm's own ledger row. */
export function writeOnlyBaselineLedgerFields(j: WriteOnlyBaselineJudgement): Record<string, unknown> {
  return { verdict: j.verdict, ...(j.mainSha ? { main_sha: j.mainSha } : {}), ...(j.headSha ? { head_sha: j.headSha } : {}),
    ...(j.refusedSteps ? { refused_steps: j.refusedSteps } : {}), ...(j.reason ? { reason: j.reason } : {}),
    ...(j.elapsedMs !== undefined ? { elapsed_ms: j.elapsedMs } : {}) };
}
