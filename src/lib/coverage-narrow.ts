/**
 * W1-T9483 — the push coverage precheck's NARROW pass and its verdicts.
 *
 * The precheck used to select suites by reach alone, and a diff touching src/run-task.ts reaches thousands (2503
 * for #11677) — far past the 40-suite ceiling — so a real source diff read `unavailable` and a new module's
 * uncovered error arms were learned from CI's coverage-ratchet a fix round later. The suites most likely to cover
 * a diff are its OWN test files plus the DIRECT importers of its changed src files; those run first.
 *
 * W1-T5309 — ONE HUB FILE MUST NOT BLIND THE WHOLE DIFF. src/run-task.ts alone has ~930 direct-importer suites, so a
 * diff touching it put the union over the ceiling and the precheck read `unavailable` on 31 of 46 source diffs
 * (2026-10-20/21) — while 20 of 28 heads CI then blocked had every blocked line in a file with at most 40. The narrow
 * pass is therefore chosen PER FILE (judgeCoverage), and a gap counts only in a file whose suites all ran.
 *
 * THE DIFF'S OWN SUITES RUN ALONE FIRST. One hub file has more direct importers than the ceiling, so its diff ran nothing:
 * 283 of the 294 source diffs from 2026-12-22 to 26 read `unavailable` for width, and 5 got an answer. The one to four
 * suites a diff brings covered every added line of 10 of 14 merged pull requests.
 *
 * WHAT THAT RUN SETTLED IS NOT ASKED AGAIN. The wider run still held the importers of files whose added lines were all
 * covered: on 2026-12-26 and 27, 12 of 105 build pushes waited 7 to 28 minutes for it, 2.7 hours together, and got no
 * answer. In the longest one, 28 of the 37 suites belonged to such a file.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildAffectedSuitesGraphInTurns } from "./affected-suites.js";
import { parseCiFailingTests } from "./ci-incidents.js";
import { sourceTextReaderOf } from "./source-text-readers.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/** W1-T5309 — the source files CI's diff-coverage gate judges (scripts/diff-coverage.mjs `changedSourceFiles`):
 *  src/ TypeScript, and src/ or scripts/ ESM. The push precheck reads the same predicate, so an .mjs change is
 *  judged here exactly as CI judges it. */
export const COVERAGE_SOURCE_FILE = /^(?:src\/.*\.ts|(?:src|scripts)\/.*\.mjs)$/;
const SRC_FILE = COVERAGE_SOURCE_FILE;
const TEST_FILE = /^test\/.*\.test\.ts$/;

/** W1-T5309 — what a narrow listing is made of: the diff's own test files, and each changed source file's
 *  direct-importer suites. Kept beside the listing (never in it), so a caller that only reads the suites is unchanged. */
export interface NarrowGroups {
  own: readonly string[];
  importers: ReadonlyMap<string, readonly string[]>;
  /** W1-T16406: each changed src file's source-text readers (exact-file walks), which import nothing from it. */
  readers?: ReadonlyMap<string, readonly string[]>;
}

/** PRIMARY CONTROL (W1-T4108): the suites one scoped local run may hold; a wider listing is cut or not run. */
export const SCOPED_COVERAGE_SUITE_CEILING = 40;

const NARROW_GROUPS = new WeakMap<readonly string[], NarrowGroups>();

/** The narrow listing {@link coverageNarrowSuites} returns: the union of `groups`, sorted, carrying its groups. */
export function narrowListing(groups: NarrowGroups): string[] {
  const suites = [...new Set([...groups.own, ...[...groups.importers.values()].flat(), ...[...(groups.readers?.values() ?? [])].flat()])].sort();
  NARROW_GROUPS.set(suites, groups);
  return suites;
}

/** How long one scoped run may take: twice its measured time, and never less than the time the suite ceiling already admits,
 *  each suite at the fast tier's limit. The measured time knows neither the instrumentation nor the report, and a new suite
 *  has none, so twice of it alone ended healthy runs while they wrote their report. */
export function scopedCoverageBoundMs(predictedMs: number, staleness: number, fastLimitMs: number): number {
  return Math.max(SCOPED_COVERAGE_SUITE_CEILING * fastLimitMs, Math.ceil(predictedMs * staleness));
}

/** What one scoped `diff-coverage-local.mjs` run came back with. */
export type CoverageRun = { status: number | null; output: string; timedOut: boolean; spawnError?: string };

/** The precheck's answers, never collapsed. `uncovered` (a refusal) is reachable ONLY from a wide-enough pass:
 *  `uncovered-narrow` is ADVISORY — the narrow suites leave lines uncovered and the reach is too wide to widen to. */
export type CoverageVerdict =
  | { outcome: "covered"; reason: string; suites: number }
  | { outcome: "uncovered"; text: string; suites: number }
  | { outcome: "uncovered-narrow"; reason: string; text: string; suites: number; head: string }
  | { outcome: "unavailable"; reason: string }
  | { outcome: "tests-failed"; reason: string; failing: string[]; text: string; suites: number };

/** W1-T13391: one bounded run of `suites` without coverage instrumentation, or a suite the merge base does not have. */
export type SuiteRerun = { boundMs: number; r: CoverageRun } | { absent: true };

/** W1-T13391: the push site of a fix round, the only site where a `tests-failed` head is refused. */
export const COVERAGE_FIX_PUSH_SITE = "rung.fix_push";

/** W1-T13391: whether the precheck's verdict refuses the push at `site`. */
export function coverageVerdictRefuses(result: { outcome: string }, site: string): boolean {
  return result.outcome === "uncovered" || (result.outcome === "tests-failed" && site === COVERAGE_FIX_PUSH_SITE);
}

/**
 * The narrow pass's suites: the diff's own added or changed test files (still on disk) plus every tracked test
 * file whose import specifiers name a changed src file DIRECTLY. Built from the selector's own comment-free
 * import graph over the test tree only, so it costs one listing and the test files' reads.
 */
export async function coverageNarrowSuites(wt: string, changed: string[]): Promise<string[]> {
  const srcChanged = changed.filter((f) => SRC_FILE.test(f));
  const own = changed.filter((f) => TEST_FILE.test(f) && existsSync(join(wt, f)));
  if (srcChanged.length === 0 && own.length === 0) return [];
  const files = new Map<string, string>();
  const tracked = (await hostWorktreeGitAsync(wt, ["ls-files"], { maxBuffer: 1 << 26 })).split("\n").map((l) => l.trim()).filter(Boolean);
  for (const f of tracked) {
    if (!TEST_FILE.test(f) || !existsSync(join(wt, f))) continue;
    files.set(f, readFileSync(join(wt, f), "utf8"));
  }
  // W1-T10820: the aliases come from the measured worktree's own package.json, never this module's checkout.
  const { directImports } = await buildAffectedSuitesGraphInTurns(files, srcChanged, { root: wt });
  const importers = new Map(srcChanged.map((s) => [s, [...files.keys()].filter((f) => directImports.get(f)?.has(s)).sort()]));
  // W1-T16406: a suite that reads a changed src file as text imports nothing from it, so only its read can join it,
  // as W1-T16376 joins it for the fix preflight: exact-file walks only.
  const roots = new Set(tracked.map((f) => f.split("/")[0]!));
  const walks = new Map([...files].map(([f, text]) => [f, sourceTextReaderOf(f, text, roots).walks] as const));
  const readers = new Map(srcChanged.map((s) => [s, [...walks].filter(([, w]) => w.includes(s)).map(([f]) => f).sort()]));
  return narrowListing({ own, importers, readers });
}

/** The suites one narrow run spawns, and the changed source files whose every direct-importer suite is among them. */
interface NarrowRun {
  suites: string[];
  /** Undefined: the whole listing runs, so every changed file is measured (the pre-W1-T5309 pass). */
  measured?: ReadonlySet<string>;
}

/**
 * W1-T5309 — the narrow run within `ceiling`. A listing that fits runs whole, as before. One over it, with known
 * groups, runs the own tests plus the importer groups of as many changed files as fit, smallest first; each other
 * changed file adds ONE of its importers (when none is already in), so the report still carries its SF record. A
 * file whose group did not fit is not measured, and its lines are never a gap. Undefined: nothing can run.
 */
function narrowRun(narrow: readonly string[], ceiling: number): NarrowRun | undefined {
  if (narrow.length === 0) return undefined;
  if (narrow.length <= ceiling) return { suites: [...narrow] };
  const groups = NARROW_GROUPS.get(narrow);
  if (groups === undefined) return undefined;
  const files = [...groups.importers.keys()].sort((a, b) => groups.importers.get(a)!.length - groups.importers.get(b)!.length || a.localeCompare(b));
  for (let k = files.length; k > 0; k--) {
    const measured = new Set(files.slice(0, k));
    const suites = new Set([...groups.own, ...files.slice(0, k).flatMap((f) => groups.importers.get(f)!)]);
    for (const f of files.slice(k)) {
      const own = groups.importers.get(f)!;
      if (own.length > 0 && !own.some((s) => suites.has(s))) suites.add(own[0]!);
    }
    if (suites.size <= ceiling) return { suites: withReaders(suites, groups, ceiling), measured };
  }
  return undefined;
}

/** W1-T16406: a cut run adds each changed file's whole reader group that still fits, smallest first. A reader never
 *  displaces an importer group: it only fills the room the importer groups left. */
function withReaders(suites: Set<string>, groups: NarrowGroups, ceiling: number): string[] {
  const byFile = [...(groups.readers ?? new Map<string, readonly string[]>())].sort(([a, x], [b, y]) => x.length - y.length || a.localeCompare(b));
  for (const [, readers] of byFile) {
    const added = readers.filter((r) => !suites.has(r));
    if (added.length > 0 && suites.size + added.length <= ceiling) for (const r of added) suites.add(r);
  }
  return [...suites].sort();
}

/** The refusal text with only the listed lines of `measured` files kept; undefined when none is left. */
function measuredGap(text: string, measured: ReadonlySet<string> | undefined): string | undefined {
  if (measured === undefined) return text;
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    const listed = /^\s+[-!] (\S+?):\d+/.exec(line);
    return listed === null || measured.has(listed[1]!);
  });
  return kept.some((line) => /^\s+[-!] /.test(line)) ? kept.join("\n") : undefined;
}

/** Everything {@link judgeCoverage} reads or spawns, so a test drives each arm without an instrumented suite. */
export interface CoverageJudgement {
  /** {@link coverageNarrowSuites}, already listed; empty when there is no narrow pass. */
  narrow: string[];
  /** Why the narrow listing was unreadable, as a sentence suffix ("" when it was readable). */
  narrowUnreadable: string;
  selection: { suites: string[]; fullRun: boolean; reasons: string[] };
  /** The reach passes for the selected suites, narrowest first. */
  passes: string[][];
  ceiling: number;
  /** One bounded run of `suites`, the bound set by the tier manifest's measured durations. */
  bounded: (suites: string[]) => Promise<{ predictedMs: number; boundMs: number; r: CoverageRun }>;
  head: () => string | Promise<string>;
  /** CI's `diff-coverage:` refusal headline. */
  isUncovered: (output: string) => boolean;
  /** The refusal lines of a run's output, bounded. */
  refusalText: (output: string) => string;
  /** A changed src file with no `SF:` record in the report — widen to the slow-tier siblings. */
  isMissingSf: (output: string) => boolean;
  /** W1-T13391: CI's failed-file retry at the head, or one suite at the merge base. Absent (every push but a fix
   *  round's): no failure is attributed and the verdict is origin/main's. */
  rerun?: (suites: string[], at: "head" | "merge-base") => Promise<SuiteRerun>;
  /** What {@link judgeOwnSuites} already ran, so a narrow run of the same suites is not made twice. */
  own?: OwnSuitesRun;
  /** A build's push: the pre-open gate has just judged this commit, so a narrow run that can only advise
   *  holds the importers of the files whose added lines the own suites left uncovered, and no others. */
  onlyGaps?: boolean;
}

/** One run of the diff's own suites that decided nothing. */
export interface OwnSuitesRun { suites: readonly string[]; boundMs: number; r: CoverageRun }

const REAL_TEST_FAILURE = /^diff-coverage-local: the instrumented suite exited \d+ .*this is a real test failure/m;

/** The suites of `among` that a TAP log names as failing, with each failing test's title. */
function namedFailures(output: string, among: readonly string[]): { suites: string[]; lines: string[] } {
  const failing = parseCiFailingTests(output).map((t) => ({ file: t.file.split("\\").join("/"), title: t.title }));
  const named = (s: string) => failing.filter((t) => t.file === s || t.file.endsWith(`/${s}`));
  const suites = among.filter((s) => named(s).length > 0);
  return { suites, lines: suites.flatMap((s) => named(s).map((t) => `  - ${s}: ${t.title}`)) };
}

/** The listed files of a refusal text. */
const gapFilesOf = (text: string): Set<string> =>
  new Set(text.split("\n").flatMap((line) => /^\s+[-!] (\S+?):\d+/.exec(line)?.[1] ?? []));

/** `narrow` without the importers and readers of any changed file outside `files`; a listing with no known groups is kept. */
function listingFor(narrow: string[], files: ReadonlySet<string>): string[] {
  const groups = NARROW_GROUPS.get(narrow);
  if (groups === undefined) return narrow;
  const kept = (of: ReadonlyMap<string, readonly string[]> | undefined) => new Map([...(of ?? [])].filter(([file]) => files.has(file)));
  return narrowListing({ own: groups.own, importers: kept(groups.importers), readers: kept(groups.readers) });
}

type Attribution = { head: string[]; main: string[]; lines: string[]; unjudged: string[] };

const unrun = (r: CoverageRun, boundMs: number) =>
  r.timedOut ? `timed out over its ${boundMs}ms bound` : r.spawnError !== undefined ? `spawn failed: ${r.spawnError.slice(0, 300)}` : undefined;

/**
 * W1-T13391: who owns a failing selected suite, judged as CI judges it. A suite that passes its uninstrumented retry
 * is no failure; one that still fails and also fails at the merge base is main's; one that passes there, or that the
 * merge base does not have, is the round's. A run that cannot finish judges nothing.
 */
async function attributeFailure(failing: string[], rerun: NonNullable<CoverageJudgement["rerun"]>): Promise<Attribution> {
  const none = (why: string): Attribution => ({ head: [], main: [], lines: [], unjudged: [why] });
  if (failing.length === 0) return none("the instrumented suite failed but its output names no selected suite");
  const retry = await rerun(failing, "head");
  if ("absent" in retry) return none(`the uninstrumented retry of ${failing.join(", ")} did not run`);
  const retryUnrun = unrun(retry.r, retry.boundMs);
  if (retryUnrun !== undefined) return none(`the uninstrumented retry of ${failing.join(", ")} ${retryUnrun}`);
  if (retry.r.status === 0) return none(`${failing.join(", ")} passed without coverage instrumentation`);
  const still = namedFailures(retry.r.output, failing);
  if (still.suites.length === 0) return none(`the uninstrumented retry exited ${retry.r.status} and names no selected suite`);
  const a: Attribution = { head: [], main: [], lines: still.lines, unjudged: [] };
  for (const suite of still.suites) {
    const base = await rerun([suite], "merge-base");
    if ("absent" in base) {
      a.head.push(suite);
      continue;
    }
    const baseUnrun = unrun(base.r, base.boundMs);
    if (baseUnrun !== undefined) a.unjudged.push(`${suite} at the merge base ${baseUnrun}`);
    else (base.r.status === 0 ? a.head : a.main).push(suite);
  }
  return a;
}

const reasonOf = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);

/** Judges the failing suites of a run, each set once. `onMain` gets the note about a failure that main already has. */
function failureJudge(onMain: (note: string) => void) {
  let note = "";
  const attributions = new Map<string, Promise<Attribution>>();
  return async (output: string, suites: string[], rerun: NonNullable<CoverageJudgement["rerun"]>): Promise<{ refused?: CoverageVerdict; main?: string; unjudged?: string }> => {
    const failing = namedFailures(output, suites).suites;
    const key = failing.join("\n");
    if (!attributions.has(key)) attributions.set(key, attributeFailure(failing, rerun));
    const a = await attributions.get(key)!;
    if (a.main.length > 0) onMain(note = `; main already fails ${a.main.join(", ")} at the merge base`);
    const main = a.main.length > 0 ? `${a.main.length} selected suite(s) fail at the merge base too, so main already has this failure: ${a.main.join(", ")}` : undefined;
    if (a.head.length === 0) return { main, unjudged: a.unjudged[0] };
    const text = [`selected suite(s) fail at this head with and without coverage instrumentation, and not at its merge base with origin/main: ${a.head.join(", ")}`,
      ...a.lines.filter((l) => a.head.some((s) => l.startsWith(`  - ${s}: `)))].join("\n").slice(0, 4000);
    return { main, refused: { outcome: "tests-failed", reason: `${a.head.length} selected suite(s) fail at this head and pass at its merge base${note}`, failing: a.head, text, suites: suites.length } };
  };
}

/**
 * The diff's own suites alone, before anything else is listed: every added line covered there is `covered`. A gap they
 * leave proves nothing, as an older suite may cover it, so the run is handed on to {@link judgeCoverage}.
 */
export async function judgeOwnSuites(
  changed: readonly string[], wt: string, j: Pick<CoverageJudgement, "ceiling" | "bounded" | "rerun">,
): Promise<{ verdict: CoverageVerdict } | { ran?: OwnSuitesRun }> {
  const suites = changed.filter((f) => TEST_FILE.test(f) && existsSync(join(wt, f)));
  if (suites.length === 0 || suites.length > j.ceiling) return {};
  const { boundMs, r } = await j.bounded(suites);
  if (r.status === 0) return { verdict: { outcome: "covered", reason: `the diff's ${suites.length} own suite(s) cover every added src line`, suites: suites.length } };
  if (unrun(r, boundMs) === undefined && j.rerun !== undefined && REAL_TEST_FAILURE.test(r.output)) {
    const { refused } = await failureJudge(() => {})(r.output, suites, j.rerun);
    if (refused !== undefined) return { verdict: refused };
  }
  return { ran: { suites, boundMs, r } };
}

/**
 * The narrow pass first, within the same scoped ceiling: covering every added src line is `covered`. A gap
 * runs the reach passes as before — only they can return `uncovered` — and when the reach is over the ceiling (or
 * a changed file forces the full suite) the gap is `uncovered-narrow`, advisory. A narrow pass that cannot look
 * (over ceiling, timeout, spawn failure, no `SF:` record) is no verdict; valid reach passes can still decide.
 */
export async function judgeCoverage(j: CoverageJudgement): Promise<CoverageVerdict> {
  let narrowGap: string | undefined;
  const { own, selection } = j;
  // A reach that cannot run leaves the narrow pass nothing but advice to give.
  const adviceOnly = selection.fullRun || (j.passes[0]?.length ?? 0) > j.ceiling;
  // INVALID reports list only directive errors, not every file whose added lines remain uncovered.
  const narrow = j.onlyGaps === true && adviceOnly && own !== undefined && /^diff-coverage: BLOCKED -- this diff adds/m.test(own.r.output)
    ? listingFor(j.narrow, gapFilesOf(own.r.output)) : j.narrow;
  // Suites that ran over their bound alone are not run again beside others: not here, where the narrow pass holds them,
  // and not in a reach pass below, which runs without them and so can find the lines covered but not uncovered.
  const ownCut = own?.r.timedOut === true ? own : undefined;
  const run = ownCut !== undefined ? undefined : narrowRun(narrow, j.ceiling);
  const ran = run?.suites ?? [];
  const unmeasured = run?.measured === undefined ? 0 : [...NARROW_GROUPS.get(narrow)!.importers.keys()].filter((f) => !run.measured!.has(f)).length;
  const skippedNarrow = ownCut !== undefined ? `; the diff's ${ownCut.suites.length} own suite(s) ${unrun(ownCut.r, ownCut.boundMs)}: ${ownCut.suites.join(", ").slice(0, 300)}` : run === undefined && narrow.length > j.ceiling
    ? `; ${narrow.length} own and direct-importer suite(s) were not measured (over preflight's scoped ceiling of ${j.ceiling})`
    : unmeasured > 0 ? `; ${unmeasured} changed source file(s) had too many direct-importer suites to measure (over preflight's scoped ceiling of ${j.ceiling})` : "";
  let mainNote = "";
  let cutNote = "";
  const unavailable = (reason: string): Extract<CoverageVerdict, { outcome: "unavailable" }> => ({ outcome: "unavailable", reason: `${reason}${mainNote}${cutNote}${skippedNarrow}` });
  const failed = failureJudge((note) => { mainNote = note; });
  if (run !== undefined) {
    const same = own?.suites.length === ran.length && own.suites.every((suite) => ran.includes(suite));
    const { boundMs, r } = same ? own! : await j.bounded(ran);
    const cut = unrun(r, boundMs);
    if (cut !== undefined) cutNote = `; the ${ran.length} own and direct-importer suite(s) ${cut}`;
    if (!r.timedOut && r.spawnError === undefined) {
      if (r.status === 0) return { outcome: "covered", reason: `${ran.length} own and direct-importer suite(s) cover every added src line`, suites: ran.length };
      if (j.isUncovered(r.output)) narrowGap = measuredGap(j.refusalText(r.output), run.measured);
      else if (j.rerun !== undefined && REAL_TEST_FAILURE.test(r.output)) {
        const verdict = await failed(r.output, ran, j.rerun);
        if (verdict.refused !== undefined) return verdict.refused;
      }
    }
  }
  const advisory = async (why: string): Promise<CoverageVerdict | undefined> => {
    if (narrowGap === undefined) return undefined;
    let head: string;
    try {
      head = await j.head();
    } catch (e) {
      head = `unreadable: ${reasonOf(e)}`;
    }
    return { outcome: "uncovered-narrow", reason: `${ran.length} own and direct-importer suite(s) leave added src lines uncovered; ${why}`, text: narrowGap, suites: ran.length, head };
  };
  if (selection.fullRun) {
    const why = selection.reasons[0] ?? "a changed file forces the full suite";
    return (await advisory(why)) ?? unavailable(why);
  }
  if (selection.suites.length === 0) return unavailable("no suite reaches the changed src files");
  for (const pass of j.passes) {
    const suites = ownCut === undefined ? pass : pass.filter((suite) => !ownCut.suites.includes(suite));
    if (suites.length === 0) continue;
    // A pass the narrow run already contained would repeat a run that left a gap: the verdict stands.
    if (narrowGap !== undefined && run?.measured === undefined && suites.every((f) => ran.includes(f))) return { outcome: "uncovered", text: narrowGap, suites: ran.length };
    if (suites.length > j.ceiling) {
      const tooWide = `${suites.length} suite(s) are too wide to precheck quickly (over preflight's scoped ceiling of ${j.ceiling})`;
      return (await advisory(tooWide)) ?? unavailable(`${tooWide}${j.narrowUnreadable}`);
    }
    const { predictedMs, boundMs, r } = await j.bounded(suites);
    if (r.timedOut) return unavailable(`timed out over its ${boundMs}ms bound (manifest-measured ${predictedMs}ms for ${suites.length} suite(s))`);
    if (r.spawnError !== undefined) return unavailable(`spawn failed: ${r.spawnError.slice(0, 300)}`);
    if (r.status === 0) return { outcome: "covered", reason: `${suites.length} scoped suite(s) cover every added src line${ownCut === undefined ? "" : skippedNarrow}`, suites: suites.length };
    if (j.isUncovered(r.output)) return ownCut !== undefined ? unavailable(`${suites.length} other scoped suite(s) leave added src lines uncovered`) : { outcome: "uncovered", text: j.refusalText(r.output), suites: suites.length };
    if (!j.isMissingSf(r.output)) {
      if (j.rerun !== undefined && REAL_TEST_FAILURE.test(r.output)) {
        const verdict = await failed(r.output, suites, j.rerun);
        if (verdict.refused !== undefined) return verdict.refused;
        if (verdict.main !== undefined) return { outcome: "unavailable", reason: `${verdict.main}${skippedNarrow}` };
        if (verdict.unjudged !== undefined) return unavailable(verdict.unjudged.slice(0, 300));
      }
      const why = /^diff-coverage-local: .*$/m.exec(r.output)?.[0] ?? `exited ${r.status}`;
      return unavailable(why.slice(0, 300));
    }
  }
  return unavailable(ownCut !== undefined ? "no other scoped suite gave an answer" : "a changed src file has no SF record even after widening to the slow-tier siblings");
}

/** The `push.coverage_precheck` row fields an `uncovered-narrow` adds: the lines to cover and the head they were
 *  judged on (so CI's later verdict can be joined to it) — never a refusal. */
export function coverageNarrowRowFields(result: { outcome: string; text?: string; head?: string }): Record<string, unknown> {
  return result.outcome === "uncovered-narrow" ? { lines: result.text, head: result.head } : {};
}
