/**
 * W1-T4404 — WHICH SUITES A CHANGE AFFECTS, decided by one function that CI and `rmd preflight` share.
 *
 * Nothing in CI mapped a change to the tests it affects: a SOURCE pull request ran the whole
 * instrumented suite whatever it touched. This is the selector a later task (W1-T4406) may let
 * narrow a run — but only after it has run in SHADOW beside every full run and its record shows it
 * would have selected each real failure. Until then it decides nothing: CI prints what it would have
 * run and whether each failed file was in it.
 *
 * THE FLOOR, each arm catching what the others are blind to:
 *   - a changed test file selects itself;
 *   - the import graph selects every suite that reaches a changed module, however many hops away
 *     (relative imports, plus `scripts/…` paths a suite spawns or loads by path);
 *   - the path-reading census selects suites that read a changed file as TEXT — a suite that greps a
 *     source file imports nothing, so the graph alone misses it (the falsifier);
 *   - suites that failed recently stay selected while they are unstable.
 * A change the graph cannot model — config, the lockfile, a workflow, a test fixture —
 * selects the FULL suite and says which file forced it.
 */
import { createHash } from "node:crypto";
import { execFile, spawnSync, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import {
  IMPACT_MAP_STALENESS_BOUND,
  impactArmSelection,
  impactDrift,
  maskLiterals,
  spawningSuites,
  stripComments,
  testFilesASuiteRunsOrReads,
  usedAtRuntime,
  type ImpactArmInput,
} from "./test-impact-map.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { declaredReadWalks, readerJoins } from "./source-text-readers.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { isBasenameEligibleTestPath, resolveTestPath, sameTestFile, type ResolveTestPathOptions } from "./test-path-resolver.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import { REVIEW_MATERIAL_ADVANCE_PATHS } from "./self-sync.js";
import { resolveRepoLayout } from "./repo-layout.js";

export { stripComments };

export interface AffectedSelection {
  /** THE FLOOR: suites to run, sorted. Empty when `fullRun` — the full suite needs no list. */
  suites: string[];
  fullRun: boolean;
  /** W1-T7809 — the author lane's plan-only arm: `suites` are the readers of a changed shard plus the
   *  plan-integrity suites, and plan lint (`lint-plan:fast`) is part of the selection. */
  planOnly?: boolean;
  lintPlanFast?: boolean;
  /** One line per decision: why each suite was selected, or which file forced a full run. */
  reasons: string[];
  /** THE NARROW CANDIDATE, measured in shadow only: the floor's import-graph arm replaced by the
   *  suites naming a changed SYMBOL or one of its src/ callers. MEASURED 2026-09-24: 582 suites
   *  import src/run-task.ts, which imports ~195 modules, so a module-level graph reaches ~90% of
   *  suites from most src/ changes; symbol-level reach is where selectivity could come from, and
   *  the shadow record says whether it is safe. Suites naming a changed file by path stay in it.
   *  Absent when no symbol source was supplied. */
  narrow?: string[];
  /** W1-T4462 — suites counted in `suites`/`narrow` ONLY because they failed recently: no changed
   *  test, import-graph reach, symbol reach, or path-reading arm claims them — recentFailures is
   *  the sole reason. `shadowRecord` reads this to label a real failure caught only this way
   *  "flake" rather than "selected": a currently-unstable suite staying selected tells you nothing
   *  about whether the selector's MODEL would have reached it, which is the half W1-T4406 must be
   *  able to trust. `narrow` is present only when `narrow` above was computed. */
  recentOnly: { floor: string[]; narrow?: string[]; impact?: string[] };
  /** W1-T6083 — THE IMPACT ARM, measured in shadow only: the suites main's coverage run saw EXECUTE
   *  a changed function body, or LOAD a module whose module-scope code changed, plus the floor's
   *  suites the map cannot speak for (spawners, suites it never saw). Absent when no impact input
   *  was supplied; on a fallback it equals `narrow` (else the floor) and `impactFallback` says why. */
  impact?: string[];
  impactFallback?: string;
  /** Commits the base is past the impact map's sha, when known: the shadow record carries it so the
   *  arm's miss rate can be read by distance and IMPACT_MAP_STALENESS_BOUND set from it. */
  impactDistance?: number;
  /** W1-T6084 — set when a read map was asked for and cannot speak for this change (missing, stale,
   *  not an ancestor of the base): census membership and the non-code full-run triggers then follow
   *  today's rules, and this says why. */
  readMapFallback?: string;
  /** W1-T12505 — the sha of the read map that chose the readers of a path which forces a full run without one. */
  readMapSha?: string;
}

/** Everything the selector decides from, as plain DATA — the selector itself reads nothing. */
export interface AffectedSuitesInput {
  /** Every tracked code file under src/, scripts/, bin/ and test/, with its content. */
  files: ReadonlyMap<string, string>;
  /** W1-T17022: each file of {@link SELECTOR_EDGES_DIR} in the same tree as `files`, path to text. Absent means the
   *  reader did not look, so a change to one of them is a named full run. */
  selectorEdges?: ReadonlyMap<string, string>;
  /** W1-T16891: how many tracked files this listing read from disk; a blob an earlier listing held is not read again. */
  diskReads?: number;
  /** Suites that read a changed file by path (diff-class's census and plan-reading sets). */
  pathReaders: readonly string[];
  /** Suites that failed in recent runs. */
  recentFailures?: readonly string[];
  /** Suites naming a changed symbol or one of its src/ callers (ci-parity's callerReachableSuites). */
  symbolSuites?: readonly string[];
  /** W1-T18629: suites the impact map saw execute the changed code (test-impact-map's executedSuites); CI adds them to a short run. */
  executed?: readonly string[];
  /** W1-T6083: main's impact map and the change's place against it — enables `impact`. */
  impact?: ImpactArmInput;
  /** W1-T6084: main's read map — which suites READ or LISTED each non-code path — and its drift. */
  readMap?: ReadMapInput;
  /** W1-T10820: the tree whose package.json `imports` resolves the `#src/*` family; absent, this checkout's. */
  packageRoot?: string;
}

const CODE_FILE = /\.(?:ts|mts|mjs|js|cjs)$/;
const SUITE = /^test\/.*\.test\.ts$/;
/** Where a changed declaration can name a symbol other suites reach: never test/. */
const SYMBOL_SOURCE = /^(?:src|scripts|bin)\//;
/** W1-T12506: the harness state directory, repo-relative; its layout never overrides it, so no file is read. */
const STATE_DIR = resolveRepoLayout("", () => undefined).stateDir;
const STATE_DIR_PATTERN = STATE_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Areas the selector models: code the graph walks, and prose the path readers cover. */
const MODELLED = new RegExp(`^(?:src|scripts|bin|test|docs|doctrine|plan|${STATE_DIR_PATTERN}|hooks|\\.github)/|^[^/]+\\.md$`);
/** W1-T12506: a test/ code file that is not a suite, which the import graph walks to its importers. */
const TEST_HELPER = /^test\/helpers\/.*\.(?:ts|mts|mjs|js|cjs)$/;
/** W1-T12506: files no code imports, read by the suites that name them (and those the read map records). */
const NAMED_BY_SUITES = new RegExp(`^(?:${STATE_DIR_PATTERN}|hooks|\\.github)/`);
const CONTRACT_FILE = /^(?:openapi\/daemon\.yaml|packages\/api-client\/src\/schema\.d\.ts)$/;

/** The non-code files whose readers the read map OBSERVES: the contract, deploy and .github trees, and json. */
const READ_MAPPED = /^(?:(?:openapi|deploy|\.github)\/[\s\S]*|[\s\S]*\.json)$/;

/** The two modelled contracts use content readers; other contract-tree paths force a full run.
 *  Other {@link READ_MAPPED} paths force one only where `readMapUsable` (for every path, or asked per path) is false. */
export function fullRunTrigger(changed: readonly string[], readMapUsable: boolean | ((path: string) => boolean) = false): string | undefined {
  const usable = typeof readMapUsable === "function" ? readMapUsable : () => readMapUsable;
  return changed.find((f) => {
    if (CONTRACT_FILE.test(f)) return false;
    if (/^(?:openapi|packages)\//.test(f)) return true;
    return !(READ_MAPPED.test(f) && usable(f)) &&
      (!MODELLED.test(f) || (f.startsWith("test/") && !SUITE.test(f) && !TEST_HELPER.test(f)));
  });
}

/** Whether the read map observes the readers of `path`. */
export function isReadMappedPath(path: string): boolean {
  return READ_MAPPED.test(path);
}

/** A root-level path, or one under a dot-directory: a child tool reads such files (package.json, .claude/settings.json)
 *  without its suite naming them. */
function readByUnnamingTools(path: string): boolean {
  const dirs = path.split("/").slice(0, -1);
  return dirs.length === 0 || dirs.some((dir) => dir.startsWith("."));
}

/** W1-T12505 — whether main's nightly read map can narrow a change to `path`: a read-mapped path that forces a full
 *  run only for want of a map, and not one {@link readMapPathProblem} refuses (that map always holds unknown suites). */
export function readMapCanNarrow(path: string): boolean {
  return fullRunTrigger([path]) !== undefined && fullRunTrigger([path], true) === undefined && !readByUnnamingTools(path);
}

export const READ_MAP_FORMAT = "rmd-read-map-v2";

/** One test file's record, as test/setup/read-map.ts writes it. */
export interface ReadMapRecord {
  suite: string;
  reads: readonly string[];
  listed: readonly string[];
  unknownDescriptors?: boolean;
}

/** Main's merged read map: for each non-code path, the suites that read it (indices into `suites`),
 *  and for each directory, the suites that listed it — `dir/**` when the listing was recursive. */
export interface ReadMap {
  format: typeof READ_MAP_FORMAT;
  /** The main sha whose full run recorded this map. */
  sha: string;
  suites: string[];
  reads: Record<string, number[]>;
  listed: Record<string, number[]>;
  unknownDescriptorSuites: string[];
}

/** What the selector decides from beside the map: why it is absent, and its drift against the base. */
export interface ReadMapInput {
  map?: ReadMap;
  mapProblem?: string;
  drift: ImpactArmInput["drift"];
  stalenessBound?: number;
}

/** Merges per-suite records into one map keyed by `sha`. A suite named twice (a retry) is unioned. */
export function buildReadMap(records: readonly ReadMapRecord[], opts: { sha: string }): ReadMap {
  const merged = new Map<string, { reads: Set<string>; listed: Set<string> }>();
  const unknownDescriptorSuites = new Set<string>();
  for (const r of records) {
    if (r.unknownDescriptors !== false) unknownDescriptorSuites.add(r.suite);
    const into = merged.get(r.suite) ?? { reads: new Set<string>(), listed: new Set<string>() };
    for (const p of r.reads) into.reads.add(p);
    for (const p of r.listed) into.listed.add(p);
    merged.set(r.suite, into);
  }
  const suites = [...merged.keys()].sort();
  const reads: Record<string, number[]> = {};
  const listed: Record<string, number[]> = {};
  suites.forEach((suite, i) => {
    const entry = merged.get(suite)!;
    for (const p of [...entry.reads].sort()) (reads[p] ??= []).push(i);
    for (const p of [...entry.listed].sort()) (listed[p] ??= []).push(i);
  });
  return { format: READ_MAP_FORMAT, sha: opts.sha, suites, reads, listed, unknownDescriptorSuites: [...unknownDescriptorSuites].sort() };
}

/** The records one full run left in `dir` (test/setup/read-map.ts's files). A file that is not a
 *  record is reported in `problems`, never silently read as an empty one. */
export function readReadRecords(dir: string): { records: ReadMapRecord[]; problems: string[] } {
  const records: ReadMapRecord[] = [];
  const problems: string[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const value = JSON.parse(readFileSync(join(dir, name), "utf8")) as Partial<ReadMapRecord> & { format?: string };
    if (value.format !== "rmd-read-record-v2" || typeof value.suite !== "string" || !Array.isArray(value.reads) || !Array.isArray(value.listed) || typeof value.unknownDescriptors !== "boolean") {
      problems.push(`${name} is not a read record`);
      continue;
    }
    records.push({ suite: value.suite, reads: value.reads, listed: value.listed, unknownDescriptors: value.unknownDescriptors });
  }
  return { records, problems };
}

/** Parses the merged map at `path`; a missing or malformed file is a NAMED problem, never an empty map. */
export function readReadMap(path: string, read: (p: string) => string = (p) => readFileSync(p, "utf8")): { map?: ReadMap; problem?: string } {
  let value: Partial<ReadMap> | undefined;
  try {
    value = JSON.parse(read(path)) as Partial<ReadMap>;
  } catch (err) {
    return { problem: `read map ${path} unreadable: ${(err as Error).message}` };
  }
  const object = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (value?.format !== READ_MAP_FORMAT || typeof value.sha !== "string" || !Array.isArray(value.suites) ||
      !object(value.reads) || !object(value.listed) || !Array.isArray(value.unknownDescriptorSuites) ||
      !value.unknownDescriptorSuites.every(suite => typeof suite === "string" && value!.suites!.includes(suite))) {
    return { problem: `read map ${path} is not a ${READ_MAP_FORMAT} file` };
  }
  return { map: value as ReadMap };
}

/** The read map for a checkout: the map at `mapPath` and its drift against `base`. */
export function readReadMapInput(
  root: string, mapPath: string, base: string, run?: Parameters<typeof impactDrift>[3],
): ReadMapInput {
  const { map, problem } = readReadMap(mapPath);
  return map ? { map, drift: impactDrift(root, map.sha, base, run) } : { mapProblem: problem, drift: { changedSinceMap: [] } };
}

/** The fallback reason of a map that some suite's unobserved reads keep from speaking. */
const COVERAGE_INCOMPLETE = "read map descriptor coverage is incomplete";

/** Why the read map cannot speak at all, or undefined when it can. {@link readMapPathProblem} refuses single paths. */
export function readMapProblem(input: ReadMapInput | undefined): string | undefined {
  if (!input) return "no read map supplied";
  const map = input.map;
  if (!map) return `no read map (${input.mapProblem ?? "none supplied"})`;
  if (!Array.isArray(map.unknownDescriptorSuites)) return "read map records no descriptor coverage";
  if (input.drift.distance === undefined) {
    return `read map ${map.sha.slice(0, 12)} is not an ancestor of the base (${input.drift.problem ?? "unknown"})`;
  }
  const bound = input.stalenessBound ?? IMPACT_MAP_STALENESS_BOUND;
  if (input.drift.distance > bound) {
    return `read map ${map.sha.slice(0, 12)} is stale: ${input.drift.distance} commits behind the base, past its bound of ${bound}`;
  }
  return undefined;
}

/** W1-T12505 — why the read map cannot speak for one changed `path`, or undefined when it can. While any suite's reads
 *  are unknown, a file a child tool reads without naming it could have a reader no rule finds. */
export function readMapPathProblem(map: ReadMap, path: string): string | undefined {
  const unknown = map.unknownDescriptorSuites.length;
  if (unknown === 0 || !readByUnnamingTools(path)) return undefined;
  return `${COVERAGE_INCOMPLETE} for ${unknown} suite(s), and a child tool may read ${path} without its suite naming it`;
}

/** `dir`'s ancestors, nearest first, ending at the repo root (""): `a/b` → `a/b`, `a`, `""`. */
function ancestors(dir: string): string[] {
  const out: string[] = [];
  for (let d = dir === "." ? "" : dir; ; d = d.slice(0, Math.max(d.lastIndexOf("/"), 0))) {
    out.push(d);
    if (d === "") return out;
  }
}

/** The suites the map says READ `file`, and those that LISTED a directory it sits in: exactly that
 *  directory, or an ancestor listed recursively — the census reader of the file's population. */
export function readMapReaders(map: ReadMap, file: string): { readers: string[]; listers: Array<{ suite: string; dir: string }> } {
  const name = (i: number) => map.suites[i]!;
  const readers = Object.hasOwn(map.reads, file) ? map.reads[file]!.map(name) : [];
  const listers: Array<{ suite: string; dir: string }> = [];
  const slash = file.lastIndexOf("/");
  const own = slash < 0 ? "." : file.slice(0, slash);
  const keys = [own, ...ancestors(own).map((a) => (a === "" ? "**" : `${a}/**`))];
  for (const key of keys) {
    if (!Object.hasOwn(map.listed, key)) continue;
    for (const i of map.listed[key]!) listers.push({ suite: name(i), dir: key });
  }
  return { readers, listers };
}

/** The suites that reach any of `from` through `importers`, however many hops away. */
function suitesReaching(from: readonly string[], importers: ReadonlyMap<string, ReadonlySet<string>>, only?: (f: string) => boolean): string[] {
  const seen = new Set<string>();
  const queue = [...from];
  while (queue.length > 0) {
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const next of importers.get(f) ?? []) if (only === undefined || only(next)) queue.push(next);
  }
  return [...seen].filter((s) => SUITE.test(s)).sort();
}

/** W1-T12506 — the suites whose comment-free text, or that of a test/ file they import, names `path` or its
 *  directory: as written (`hooks/pre-push`, `hooks/`) or as quoted segments (`join(ROOT, "hooks", "pre-push")`). */
function suitesNaming(path: string, files: ReadonlyMap<string, string>, importers: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const parts = path.split("/");
  const quoted = (segments: string[]) => segments.map((s) => `["'\`]${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'\`]`).join("\\s*,\\s*");
  const dir = parts.slice(0, -1);
  const plain = [path, `${dir.join("/")}/`];
  const forms = new RegExp(`${quoted(parts)}|${quoted(dir)}`);
  const names = (text: string) => plain.some((n) => text.includes(n)) || forms.test(text);
  const namers = [...files].filter(([f, text]) => f.startsWith("test/") && CODE_FILE.test(f) && names(text) && names(stripComments(text)))
    .map(([f]) => f);
  return suitesReaching(namers, importers, (f) => f.startsWith("test/"));
}

/** W1-T12505 — the suites whose text, or that of a test/ file they import, names `path`, its file name or a directory
 *  above it (`deploy/`, `"deploy"`, `/deploy"`). Comments count: this decides which UNKNOWN reader is kept, so it errs wide. */
function suitesNamingAbove(path: string, files: ReadonlyMap<string, string>, importers: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = path.split("/");
  const forms = new RegExp([literal(parts.at(-1)!),
    ...parts.slice(0, -1).map((dir) => `${literal(dir)}/|(?<![\\w-])${literal(dir)}["'\`]`)].join("|"));
  const namers = [...files].filter(([f, text]) => f.startsWith("test/") && forms.test(text)).map(([f]) => f);
  return new Set(suitesReaching(namers, importers, (f) => f.startsWith("test/")));
}

/** Every module specifier a file names: static and dynamic imports, re-exports and requires. */
function specifiers(content: string): string[] {
  const out: string[] = [];
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s+["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) for (const m of content.matchAll(re)) out.push(m[1]!);
  return out;
}

/** Repo paths a file names outright — `"scripts/x.mjs"`, or `join(ROOT, "scripts", "x.mjs")`: how
 *  a suite reaches a script it spawns or loads by URL rather than imports. `at` is the offset of the
 *  path's first quote. */
function namedPaths(content: string): Array<{ path: string; at: number }> {
  const out = [...content.matchAll(/["'`]((?:src|scripts|bin|test)\/[\w./-]+\.(?:ts|mts|mjs|js|cjs)|openapi\/daemon\.yaml|packages\/api-client\/src\/schema\.d\.ts)["'`]/g)]
    .map((m) => ({ path: m[1]!, at: m.index }));
  for (const m of content.matchAll(/["'](src|scripts|bin|openapi|packages)["']\s*,\s*((?:["'][\w.-]+["']\s*,\s*)*)["']([\w.-]+\.(?:ts|mjs|js|cjs|yaml))["']/g)) {
    const middle = [...m[2]!.matchAll(/["']([\w.-]+)["']/g)].map((p) => p[1]);
    out.push({ path: [m[1], ...middle, m[3]].join("/"), at: m.index });
  }
  // A suite is selected by its own imports, never by being NAMED: a test path in a string is prose.
  return out.filter(({ path }) => !/\.test\.ts$/.test(path));
}

/** The named paths a file's comment-free text contributes as edges, before they are matched against a tree. A repo path written as a STRING inside a
 *  src/ module is usually data — authority.ts, config-schema.ts, worktree-sites.ts and
 *  baked-runtime-inputs.ts list src paths in tables — never an import: MEASURED 2026-10-06 those 114
 *  string edges made almost every module reach src/run-task.ts. It stays an edge only when the module
 *  USES it ({@link usedAtRuntime}): serve-supervisor, operator-mcp and gate-gardener spawn
 *  src/run-task.ts, measurement-cadence reads it. A test or script naming a path keeps its edge. */
function runtimeNamedPaths(fromSrc: boolean, content: string): string[] {
  let masked: string | undefined;
  return namedPaths(content).filter(({ at }) => {
    if (!fromSrc) return true;
    masked ??= maskLiterals(content);
    return usedAtRuntime(masked, at);
  }).map(({ path }) => path);
}

/** W1-T18572 — the starting files a suite names in a comment line, `@census-closure: src/lib/x.ts — why`. The marker is
 *  source-text-readers.ts's, which the census precheck reads too. `none` says that no import can change its answer. */
const CLOSURE_SEEDS = /^\s*(?:\/\/|\/?\*+)\s*@census-closure:((?:\s+[\w./-]+\.(?:ts|mts|mjs|js)\b[,;]?|\s+none\b)+)/gm;

/** The seeds a suite's text declares, or undefined when it declares none of either kind. */
function closureSeeds(text: string): string[] | undefined {
  const lines = [...text.matchAll(CLOSURE_SEEDS)];
  return lines.length === 0 ? undefined : lines.flatMap((m) => m[1]!.split(/[\s,;]+/).filter((token) => token !== "" && token !== "none"));
}

/** W1-T18572 — whether a suite follows imports by READING the files, from its text: it asks for a file's import
 *  specifiers, or joins a specifier onto the folder of the file that holds it and turns `.js` into `.ts`. No import and
 *  no path in such a suite names the files it reads, so it has to declare where it starts ({@link closureSeeds}). */
export function followsImportsUndeclared(text: string): boolean {
  if (!/\breadFile/.test(text) || closureSeeds(text) !== undefined) return false;
  const code = stripComments(text);
  return /\bruntimeSpecifiers\s*\(/.test(code) ||
    (/\b(?:join|resolve)\(\s*(?:[\w$]+\.)?dirname\([\w$.!]+\)\s*,\s*[\w$.!]+\s*\)/.test(code) && /\\\.[mc]?js\$\/\w*\s*,\s*["'`]\.m?ts["'`]/.test(code));
}

/** W1-T18546 — the code files a test names by a path relative to itself, outside an import: `"../src/lib/x.ts"` in a list
 *  that it reads through `new URL(rel, import.meta.url)`. {@link namedPaths} matches only a path from the repo root, so
 *  a short run left such a reader out (#23573 left out test/ledger-rotation.test.ts). */
function relativelyNamedPaths(content: string): string[] {
  return [...content.matchAll(/["'`](?:\.\.\/)+((?:src|scripts|bin)\/[\w./-]+\.(?:ts|mts|mjs|js|cjs))["'`]/g)]
    .filter((m) => !/\b(?:from|import|import\s*\(|require\s*\()\s*$/.test(content.slice(Math.max(0, m.index - 40), m.index)))
    .map((m) => m[1]!);
}

/** What one file's raw text contributes to the graph before it is resolved against a tree. Every field is a pure
 *  function of the text and of which root (src/, test/, other) the file sits under. */
interface FileGraphFacts {
  specs: readonly string[]; named: readonly string[]; runsOrReads: readonly string[];
  /** W1-T18704: the text's {@link sourceWalks}, found when a selection first asks for them. */
  walks?: SourceWalks;
}

/** File facts by root, then by {@link textKey}. */
type GraphFactsByRoot = Map<string, Map<string, FileGraphFacts>>;

/** The parse of each file text the last build to end used, builds of {@link GraphBuildOptions} `cutTexts` aside. A build reads this and what the builds under way have found,
 *  and leaves here what it used itself; anything it did not use is dropped. Concurrent selections' trees share
 *  almost every text, so an unchanged file is scanned once across selections while the cache stays bounded by the trees
 *  of the last build and of those under way. Keyed by the text's own hash, so a changed file can never be answered from a stale parse, and the texts
 *  are not kept: core's daemon held 210 MiB of them for each code version it had last read (W1-T18478). */
let graphFactsBefore: GraphFactsByRoot = new Map();
/** What each build under way has used so far: an awaited one gives up the loop, and another can begin or end meanwhile. */
const graphFactsUnderWay = new Set<GraphFactsByRoot>();
let graphFileParses = 0;
let sourceWalkScans = 0;

/** W1-T18478: the git blob sha of each unmodified file in a listing's `files`, so a graph build need not hash its text. */
const listedBlobs = new WeakMap<ReadonlyMap<string, string>, ReadonlyMap<string, string>>();

/** W1-T18704: the hash of each text of a `files` map no listing named. Kept no longer than the map, which holds the
 *  same texts itself, and used only while the map still holds the text that was hashed. */
const hashedTexts = new WeakMap<ReadonlyMap<string, string>, Map<string, { raw: string; key: string }>>();

/** A short name for the text of one file: its git blob when the listing read it from one, else a hash of the text. */
function textKey(files: ReadonlyMap<string, string>, file: string): string {
  const blob = listedBlobs.get(files)?.get(file);
  if (blob !== undefined) return `blob:${blob}`;
  const raw = files.get(file)!;
  let hashed = hashedTexts.get(files);
  if (hashed === undefined) hashedTexts.set(files, hashed = new Map());
  const known = hashed.get(file);
  if (known?.raw === raw) return known.key;
  const key = `text:${createHash("sha256").update(raw).digest("base64")}`;
  hashed.set(file, { raw, key });
  return key;
}

/** Which of the three ways to parse a file's text applies to it. */
function graphRoot(file: string): "src" | "test" | "other" {
  return file.startsWith("src/") ? "src" : file.startsWith("test/") ? "test" : "other";
}

/** How many file texts graph builds have parsed in this process: a cached text adds nothing. */
export function affectedGraphFileParses(): number {
  return graphFileParses;
}

/** How many file texts selections have searched for walks of src/ in this process: a kept answer adds nothing. */
export function affectedSourceWalkScans(): number {
  return sourceWalkScans;
}

/** One file's facts, kept in `used`. `start` is what the last build had left when this one began. */
function fileGraphFacts(files: ReadonlyMap<string, string>, file: string, used: GraphFactsByRoot, start: GraphFactsByRoot): FileGraphFacts {
  const root = graphRoot(file);
  const key = textKey(files, file);
  let cached = start.get(root)?.get(key) ?? graphFactsBefore.get(root)?.get(key) ?? graphFactsHandedOn?.given.get(root)?.get(key);
  for (const found of graphFactsUnderWay) cached ??= found.get(root)?.get(key);
  const facts = cached ?? (() => {
    graphFileParses += 1;
    const content = stripComments(files.get(file)!);
    // W1-T17904: copied, because V8 keeps a matched string of 13 characters or more as a view of the whole text it came
    // from. The copies end with this call, so `content` does too (MEASURED on core 2026-12-22: 167 -> 5 MiB kept).
    return JSON.parse(JSON.stringify({
      specs: specifiers(content),
      named: runtimeNamedPaths(root === "src", content),
      runsOrReads: root === "test" ? [...testFilesASuiteRunsOrReads(content), ...relativelyNamedPaths(content)] : [],
    })) as FileGraphFacts;
  })();
  for (const kept of graphFactsHandedOn === undefined ? [used] : [used, graphFactsHandedOn.used]) {
    let bucket = kept.get(root);
    if (bucket === undefined) kept.set(root, bucket = new Map());
    bucket.set(key, facts);
  }
  return facts;
}

/** W1-T19059: parsed facts as plain data, by root then by {@link textKey}. A thread that ends hands them to the next one. */
export type GraphFactsData = Array<[root: string, facts: Array<[key: string, facts: FileGraphFacts]>]>;

/** W1-T19059: what an earlier thread gave this one, and all this one used. A merge judgement can build two graphs, the merged
 *  tree's and main's, and the cache above ends with the last, so it alone would lose the texts that only the first holds. */
let graphFactsHandedOn: { given: ReadonlyMap<string, Map<string, FileGraphFacts>>; used: Map<string, Map<string, FileGraphFacts>> } | undefined;

/** W1-T19059: takes {@link graphFactsData} of an earlier thread, for every graph this thread builds. */
export function restoreGraphFacts(data: GraphFactsData): void {
  graphFactsHandedOn = { given: new Map(data.map(([root, facts]) => [root, new Map(facts)])), used: new Map() };
}

/** W1-T19059: what every graph since {@link restoreGraphFacts} used, or what that gave when none was built. The walks are
 *  left out: only a selection asks for them, and it finds them again. */
export function graphFactsData(): GraphFactsData {
  const { given, used } = graphFactsHandedOn ?? { given: new Map<string, Map<string, FileGraphFacts>>(), used: new Map<string, Map<string, FileGraphFacts>>() };
  return [...(used.size > 0 ? used : given)].map(([root, facts]) => [root, [...facts].map(([key, { specs, named, runsOrReads }]) => [key, { specs, named, runsOrReads }])]);
}

/** The candidate files a resolved base path may name, TS's `.js` → `.ts` included. */
function resolveBase(base: string, known: ReadonlySet<string>): string | undefined {
  const stem = base.replace(/\.(?:js|mjs|cjs)$/, "");
  const candidates = [base, `${stem}.ts`, `${stem}.mts`, `${base}.ts`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`];
  return candidates.find((c) => known.has(c));
}

/** W1-T10820 — a package.json `imports` map as Node reads it: `"#src/*": "./src/*"`. */
export type PackageImports = Readonly<Record<string, unknown>>;

/** Where a graph's `#` aliases come from: the map itself, or the root whose package.json holds it. */
export type AliasSource = PackageImports | { readonly root: string };

/** Reads `imports` from `<root>/package.json`. THROWS, naming the file, when it cannot be read or parsed; a
 *  package with no `imports` has no aliases. */
export function readPackageImports(root: string): PackageImports {
  const path = join(root, "package.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`cannot read the package imports map from ${path}: ${(err as Error).message}`);
  }
  const imports = (parsed as { imports?: unknown } | null)?.imports;
  if (imports === undefined) return {};
  if (typeof imports !== "object" || imports === null || Array.isArray(imports)) {
    throw new Error(`${path}: "imports" is not an object map, which the affected-suite resolver does not model`);
  }
  return imports as PackageImports;
}

/** One validated imports entry: Node's key with at most one `*`, and a string target inside the package. */
interface AliasRule { key: string; prefix: string; suffix: string | undefined; target: string }

/** Node's PACKAGE_IMPORTS_RESOLVE order: exact keys first, then pattern keys, the longest prefix first. THROWS
 *  naming any key or target shape this resolver does not model (conditions, arrays, a target outside the package). */
function aliasRules(map: PackageImports): AliasRule[] {
  const rules = Object.entries(map).map(([key, target]): AliasRule => {
    if (!key.startsWith("#") || key.split("*").length > 2) {
      throw new Error(`package imports key ${JSON.stringify(key)} is not one the affected-suite resolver models`);
    }
    if (typeof target !== "string" || !target.startsWith("./") || target.split("/").includes("..") || target.split("*").length > 2) {
      throw new Error(`package imports target for ${JSON.stringify(key)} (${JSON.stringify(target)}) is not a string inside the package, which the affected-suite resolver does not model`);
    }
    const star = key.indexOf("*");
    return { key, prefix: star < 0 ? key : key.slice(0, star), suffix: star < 0 ? undefined : key.slice(star + 1), target };
  });
  return rules.sort((a, b) => Number(a.suffix !== undefined) - Number(b.suffix !== undefined) || b.prefix.length - a.prefix.length);
}

/** Resolves a `#` specifier through the rules to a repo-relative base path, or undefined when no key matches. */
function aliasBase(spec: string, rules: readonly AliasRule[]): string | undefined {
  for (const rule of rules) {
    if (rule.suffix === undefined) {
      if (spec === rule.key) return normalize(rule.target).split("\\").join("/");
    } else if (spec.length >= rule.key.length && spec.startsWith(rule.prefix) && spec.endsWith(rule.suffix)) {
      const matched = spec.slice(rule.prefix.length, spec.length - rule.suffix.length);
      return normalize(rule.target.replaceAll("*", matched)).split("\\").join("/");
    }
  }
  return undefined;
}

/** Resolves a specifier from `from` against the known files, TS's `.js` → `.ts` included: relative ones against
 *  the importer, `#` ones through the package `imports` rules (`aliases`, loaded on first use). */
function resolve(from: string, spec: string, known: ReadonlySet<string>, aliases: () => readonly AliasRule[]): string | undefined {
  if (spec.startsWith("#")) {
    const base = aliasBase(spec, aliases());
    return base === undefined ? undefined : resolveBase(base, known);
  }
  if (!spec.startsWith(".")) return undefined;
  return resolveBase(normalize(join(dirname(from), spec)).split("\\").join("/"), known);
}

export interface AffectedSuitesGraph {
  dependencies: Map<string, Set<string>>;
  importers: Map<string, Set<string>>;
  directImports: Map<string, Set<string>>;
  namedDependencies: Map<string, Set<string>>;
}

/** Characters a graph build reads between two turns of the caller's loop: about 6 ms of parsing (MEASURED 2026-12-27:
 *  137.5 million characters took 3.3 s). A pacing step, not a limit: one file is never split. */
const GRAPH_CHARS_PER_TURN = 1 << 18;

/** Runs a job that marks its turns with `yield`, all of it now. */
function jobRunNow<T>(job: Generator<void, T>): T {
  let step = job.next();
  while (!step.done) step = job.next();
  return step.value;
}

/** Runs the same job, but lets the caller's loop turn at each `yield`. */
async function jobRunInTurns<T>(job: Generator<void, T>): Promise<T> {
  let step = job.next();
  for (; !step.done; step = job.next()) await new Promise<void>((resume) => setImmediate(resume));
  return step.value;
}

export interface GraphBuildOptions {
  /** `files` holds lines cut from each file, not its text. No selection can reuse the parse of such a text, so this
   *  build leaves the whole files' parses in place. MEASURED 2026-12-27: replacing them cost the next selection 2.5 s of CPU. */
  cutTexts?: boolean;
}

/** The selector's comment-free graph, shared with the reach census. Extra targets cover deletions. */
export function buildAffectedSuitesGraph(
  files: ReadonlyMap<string, string>, extraTargets: readonly string[] = [], aliasSource?: AliasSource, opts: GraphBuildOptions = {},
): AffectedSuitesGraph {
  return jobRunNow(affectedSuitesGraphJob(files, extraTargets, aliasSource, opts));
}

/** {@link buildAffectedSuitesGraph} for a caller on the daemon's loop: the same graph, with turns between its files. */
export function buildAffectedSuitesGraphInTurns(
  files: ReadonlyMap<string, string>, extraTargets: readonly string[] = [], aliasSource?: AliasSource, opts: GraphBuildOptions = {},
): Promise<AffectedSuitesGraph> {
  return jobRunInTurns(affectedSuitesGraphJob(files, extraTargets, aliasSource, opts));
}

function* affectedSuitesGraphJob(
  files: ReadonlyMap<string, string>, extraTargets: readonly string[], aliasSource: AliasSource | undefined, opts: GraphBuildOptions = {},
): Generator<void, AffectedSuitesGraph> {
  // The alias map is read on the first `#` specifier only: a tree that names none never needs it, and a map
  // this resolver cannot model THROWS there (callers turn that into a named full run).
  let rules: AliasRule[] | undefined;
  const aliases = (): readonly AliasRule[] => rules ??= aliasRules(
    aliasSource === undefined ? readPackageImports(HARNESS_ROOT) : "root" in aliasSource && typeof aliasSource.root === "string"
      ? readPackageImports(aliasSource.root) : aliasSource as PackageImports);
  const all = [...files.keys()].filter((f) => CODE_FILE.test(f));
  const known = new Set([...all, ...extraTargets]);
  const dependencies = new Map<string, Set<string>>();
  const importers = new Map<string, Set<string>>();
  const directImports = new Map<string, Set<string>>();
  const namedDependencies = new Map<string, Set<string>>();
  const start = graphFactsBefore;
  const used: GraphFactsByRoot = new Map();
  graphFactsUnderWay.add(used);
  let unyielded = 0;
  try {
    for (const file of all) {
      const facts = fileGraphFacts(files, file, used, start);
      const imported = new Set(facts.specs.map((s) => resolve(file, s, known, aliases))
        .filter((dep): dep is string => dep !== undefined && dep !== file));
      const named = new Set(facts.named.filter((dep) => known.has(dep) && dep !== file));
      // W1-T13788, W1-T18546: a test file's run-or-read edges to other suites, and to code it names by a relative
      // path, kept out of the import graph (and its reach).
      const runsOrReads = facts.runsOrReads.filter((p) => known.has(p) && p !== file);
      directImports.set(file, imported);
      namedDependencies.set(file, runsOrReads.length === 0 ? named : new Set([...named, ...runsOrReads]));
      const deps = new Set([...imported, ...named]);
      dependencies.set(file, deps);
      for (const dep of deps) {
        if (!importers.has(dep)) importers.set(dep, new Set());
        importers.get(dep)!.add(file);
      }
      unyielded += files.get(file)!.length;
      if (unyielded < GRAPH_CHARS_PER_TURN) continue;
      unyielded = 0;
      yield;
    }
  } finally {
    // The next build reads what this one used, and nothing older.
    graphFactsUnderWay.delete(used);
    if (!opts.cutTexts) graphFactsBefore = used;
  }
  return { dependencies, importers, directImports, namedDependencies };
}

/** W1-T17022 — one JSON file per suite, each holding the edges a coverage run proved the graph and the read map
 *  miss. Two repairs for two suites add two files, so they never edit the same lines. */
export const SELECTOR_EDGES_DIR = "scripts/selector-edges";
/** The suite that validates the directory; a change to any file in it selects this suite. */
const SELECTOR_EDGES_SUITE = "test/gardeners/a-recorded-selector-edge-is-one-data-file.test.ts";

/** W1-T18572 — the suite that refuses one which follows imports without declaring where it starts. */
const CLOSURE_CENSUS_SUITE = "test/rules/a-suite-that-follows-imports-is-selected-by-what-it-reaches.test.ts";

/** One changed path that must select the file's suite, and the task or coverage run that recorded it. */
export interface SelectorEdge {
  path: string;
  recordedBy: string;
}

/** W1-T17397 — the first changed suite that imports, directly or transitively, a source file a recorded edge names. */
function changedSuiteReachingEdge(
  edges: readonly SelectorEdge[],
  changed: readonly string[],
  importers: ReadonlyMap<string, ReadonlySet<string>>,
  suitePath: (cited: string) => string,
): { suite: string; edge: string } | undefined {
  const changedSuites = new Set(changed.filter((f) => SUITE.test(f)));
  if (changedSuites.size === 0) return undefined;
  for (const edge of edges) {
    const start = suitePath(edge.path);
    if (SUITE.test(start)) continue;
    const seen = new Set([start]);
    for (const file of seen) {
      if (changedSuites.has(file)) return { suite: file, edge: edge.path };
      for (const next of importers.get(file) ?? []) seen.add(next);
    }
  }
  return undefined;
}

/** Every file of the directory but its README, so a misnamed or nested one is refused rather than ignored. */
function isSelectorEdgeFile(path: string): boolean {
  return path.startsWith(`${SELECTOR_EDGES_DIR}/`) && path !== `${SELECTOR_EDGES_DIR}/README.md`;
}

/** The one file that holds `suite`'s edges. Named by basename, a test's identity, so a moved suite keeps its file. */
export function selectorEdgeFilePath(suite: string): string {
  return `${SELECTOR_EDGES_DIR}/${basename(suite).replace(/\.test\.ts$/, "")}.json`;
}

/** THE VALIDATOR for one edge file. `trackedSuite` resolves a cited suite in the tree being judged, or returns
 *  undefined when that tree has no such test; omitted, only the file itself is judged. */
export function parseSelectorEdgeFile(
  path: string, text: string, trackedSuite: (cited: string) => string | undefined = (cited) => cited,
): { suite: string; edges: SelectorEdge[] } | { problem: string } {
  let value: { suite?: unknown; edges?: unknown } | null;
  try {
    value = JSON.parse(text) as typeof value;
  } catch {
    // The parser's own message quotes the file's text, so it is not repeated.
    return { problem: `${path} is not valid JSON` };
  }
  const { suite, edges } = value ?? {};
  if (typeof suite !== "string" || !isBasenameEligibleTestPath(suite)) return { problem: `${path} names no test suite` };
  if (path !== selectorEdgeFilePath(suite)) return { problem: `${path} holds ${suite}, whose file is ${selectorEdgeFilePath(suite)}` };
  if (!Array.isArray(edges) || edges.length === 0) return { problem: `${path} records no edges` };
  const bad = (edges as Array<Partial<SelectorEdge> | null>).findIndex((edge) =>
    typeof edge?.path !== "string" || !/^[^/\\]+(?:\/[^/\\]+)*$/.test(edge.path) || normalize(edge.path) !== edge.path || edge.path.startsWith("..") ||
    typeof edge.recordedBy !== "string" || edge.recordedBy.trim() === "");
  if (bad >= 0) return { problem: `${path}: edge ${bad + 1} needs a repository-relative path and what recorded it` };
  const tracked = trackedSuite(suite);
  if (tracked === undefined) return { problem: `${path} names ${suite}, which is not a tracked test` };
  return { suite: tracked, edges: edges as SelectorEdge[] };
}

/** THE WRITER: record `edges` for `suite` in the checkout at `root`, creating its file or extending it. Edges are
 *  sorted by path and an edge already held keeps its first recorder, so the same edges in any order give the same
 *  bytes and recording one again changes nothing. THROWS rather than write over a file it cannot read as valid. */
export function recordSelectorEdges(root: string, suite: string, edges: readonly SelectorEdge[]): { path: string; changed: boolean } {
  const path = selectorEdgeFilePath(suite);
  const before = readFileIfExists(join(root, path));
  const held = before === undefined ? { suite, edges: [] } : parseSelectorEdgeFile(path, before);
  if ("problem" in held) throw new Error(`selector edges: ${held.problem}`);
  const all: SelectorEdge[] = [];
  for (const { path: changed, recordedBy } of [...held.edges, ...edges]) {
    if (!all.some((edge) => sameTestFile(edge.path, changed))) all.push({ path: changed, recordedBy });
  }
  all.sort((a, b) => (a.path < b.path ? -1 : 1));
  const after = `${JSON.stringify({ suite: held.suite, edges: all }, null, 2)}\n`;
  const written = parseSelectorEdgeFile(path, after);
  if ("problem" in written) throw new Error(`selector edges: ${written.problem}`);
  if (after === before) return { path, changed: false };
  writeAtomic(join(root, path), after);
  return { path, changed: true };
}

/** A call that lists files: a directory read, a glob, or a git child (counted only when it runs `ls-files`). */
const LISTING_CALL = /\b(readdirSync|readdir|opendirSync|globSync|execFileSync|execFile|spawnSync|spawn|git\w*)\s*\(/g;
/** A directory of src/ as a literal (`"src"`, `"src/lib/"`, `"src/**\/*.ts"`), and the segments joined after it. */
const SRC_DIRECTORY = /["'`](?:\.{1,2}\/)*(src(?:\/[\w-]+)*)\/?(?:\/\*[*/.\w]*)?["'`]((?:\s*,\s*["'][\w-]+["'])*)/g;
/** What a scratch tree is made from, what points a git child at a tree by name, and how this tree is named. */
const SCRATCH_TREE = /\bmkdtemp|\btmpdir\b/;
const OTHER_TREE = /\bcwd\b(?!\()|["']-C["']/;
const THIS_TREE = /\b(?:REPO_ROOT|ROOT|repoRoot|process\.cwd|import\.meta)\b/;
const LISTS_FILES = /["']ls-files["']/;
/** An `ls-files` with flags and no folder, or an ending such as `*.ts`, which git matches in every folder, src/ included. */
const LISTS_WHOLE_TREE = /["']ls-files["'](?:\s*,\s*["']-[\w-]*["'])*(?:(?:\s*,\s*["']\*\.\w+["'])*\s*,\s*["']\*\.[cm]?[jt]sx?["'](?:\s*,\s*["']\*\.\w+["'])*)?\s*(?:\]|$)/m;
/** A named function, up to its parameter list; an arrow function is told from a call by what follows the list. */
const FUNCTION_DECLARATION = /\bfunction\s*\*?\s*([\w$]+)\s*(?:<[^(]*>)?\(|\bconst\s+([\w$]+)\b[^=\n]*=\s*(?:async\s*)?\(/g;
/** What a constant holding a path or a git argument list starts with; a fixture object is neither. */
const PATH_VALUE = /^(?:["'`]|\[\s*["'`]|(?:path\.)?(?:join|resolve)\(|new URL\(|fileURLToPath\(|mkdtemp|realpathSync\()/;
/** Paths of each depth and kind src/ can hold: a listing whose filter refuses them all reads nothing under src/. */
const SOURCE_SAMPLES = ["ts", "tsx", "mjs", "js", "json"].flatMap((ext) => ["src/a", "src/lib/a", "src/lib/a/b"].map((path) => `${path}.${ext}`));
const COLUMN_ZERO_FUNCTION = /^(?:export\s+)?(?:(?:async\s+)?function\s*\*?\s*([\w$]+)|(?:const|let)\s+([\w$]+)\b[^=\n]*=\s*(?:async\s*)?(?:\([^)\n]*\)|[\w$]+)\s*(?::[^=\n]+)?=>)/gm;

const literalPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** W1-T11916 — one test file's run-time walks of src/: the directories its own calls list, and those each of its
 *  column-0 functions lists, directly or through another of them, so an importer is credited only with what it calls. */
interface SourceWalks { own: ReadonlySet<string>; byFunction: ReadonlyMap<string, ReadonlySet<string>> }

function sourceWalks(raw: string): SourceWalks {
  // `"ls" + "-files"` is one literal split so that a census of ls-files callers does not count the file itself.
  const text = stripComments(raw).replace(/(["'])\s*\+\s*\1/g, "");
  const code = maskLiterals(text);
  const closeOf = (open: number): number => {
    let end = open;
    for (let depth = 0; end < code.length; end++) {
      if ("([{".includes(code[end]!)) depth++;
      else if (")]}".includes(code[end]!) && --depth === 0) break;
    }
    return end;
  };
  /** Where the statement or expression at `from` ends: its `;`, or the bracket that closes what holds it. */
  const statementEnd = (from: number): number => {
    let end = from;
    for (; end < code.length && !";)]}".includes(code[end]!); end++) if ("([{".includes(code[end]!)) end = closeOf(end);
    return end;
  };
  // A function ends with its body; the code after it is not the function's, though nothing else starts there.
  const bodyEnd = (close: number, arrow: boolean): number => {
    if (arrow) {
      const body = code.indexOf("=>", close) + 2;
      return /^\s*\{/.test(code.slice(body)) ? closeOf(code.indexOf("{", body)) : statementEnd(body);
    }
    // A brace with more of a type after it belongs to the return type.
    let end = close;
    do {
      const brace = code.indexOf("{", end);
      if (brace < 0) return code.length;
      end = closeOf(brace);
    } while (/^\}\s*[{|&>,[]/.test(code.slice(end, end + 80)));
    return end;
  };
  const functions = [...code.matchAll(FUNCTION_DECLARATION)].flatMap((m) => {
    const open = m.index + m[0].length - 1;
    const close = closeOf(open);
    const arrow = m[1] === undefined;
    if (arrow && !/^\)\s*(?::[^=]+)?=>/.test(code.slice(close, close + 200))) return [];
    return [{ name: (m[1] ?? m[2])!, at: m.index, open, close, end: bodyEnd(close, arrow) }];
  });
  const functionOf = (at: number) => functions.findLast((f) => f.at <= at && at <= f.end);
  type Range = readonly [number, number];
  const argumentsOf = (open: number): Range[] => {
    const close = closeOf(open);
    const found: Range[] = [];
    for (let from = open + 1, end: number; from < close; from = end + 1) {
      for (end = from; end < close && code[end] !== ","; end++) if ("([{".includes(code[end]!)) end = closeOf(end);
      if (code.slice(from, end).trim() !== "") found.push([from, end]);
    }
    return found;
  };
  const constants = new Map<string, Range>();
  for (const m of code.matchAll(/\bconst ([\w$]+)[^=\n]*=(?!>)/g)) {
    const range: Range = [m.index + m[0].length, code.indexOf(";", m.index)];
    if (!constants.has(m[1]!) && PATH_VALUE.test(text.slice(...range).trim())) constants.set(m[1]!, range);
  }
  const loops = [...code.matchAll(/\bfor \((?:const|let) ([\w$]+) of /g)]
    .map((m): { name: string; over: Range } => ({ name: m[1]!, over: [m.index + m[0].length, closeOf(m.index + "for ".length)] }));
  const defaults = new Map(functions.map((f) => {
    // A parameter with no default hides a constant of the same name: only the caller knows what it holds.
    const found = new Map<string, Range | undefined>();
    for (const [from, end] of argumentsOf(f.open)) {
      const [head, name] = /^[\s.]*([\w$]+)[^=]*(?:=(?!>)|$)/.exec(code.slice(from, end)) ?? [];
      // A destructured parameter has no name to follow, but it still holds its place in the list.
      found.set(name ?? `{${from}`, name !== undefined && head!.endsWith("=") ? [from + head!.length, end] : undefined);
    }
    return [f, found];
  }));
  // What a name holds where it is used: its parameter's default, what a loop runs over, or a constant path or list.
  const valueOf = (name: string, at: number): Range | undefined => {
    const inside = functionOf(at);
    const parameters = inside === undefined ? undefined : defaults.get(inside);
    if (parameters?.has(name)) return parameters.get(name);
    return loops.findLast((l) => l.name === name && l.over[0] <= at)?.over ?? constants.get(name);
  };
  // The text of a range, then the value of each name in it, followed through `hops` more names.
  const resolved = (from: number, to: number, hops = 3): string => [text.slice(from, to), ...(hops === 0 ? [] :
    [...new Set(code.slice(from, to).match(/(?<![\w$]|(?<!\.\.)\.)[A-Za-z_$][\w$]*/g))].map((name) => {
      const value = valueOf(name, from);
      return value === undefined || (value[0] <= from && from <= value[1]) ? "" : resolved(...value, hops - 1);
    }))].join("\n");
  // A listing pointed at a scratch tree, or at a tree nobody names, reads that tree and never this one.
  const rootsIn = (listing: string): string[] => {
    if (SCRATCH_TREE.test(listing) || (OTHER_TREE.test(listing) && !THIS_TREE.test(listing))) return [];
    // A git child given no tree lists the one it runs in; a runner under another name may hold any tree.
    if (LISTS_WHOLE_TREE.test(listing) && (THIS_TREE.test(listing) || /["']git["']/.test(listing))) return ["src"];
    // In a call the segments after the directory extend it, to a folder or to one file; in a list they are other entries.
    return [...listing.matchAll(SRC_DIRECTORY)].flatMap((m) => {
      // Joined onto a folder nobody names, it is that folder's src/: a fixture's, as far as this file says.
      if (!THIS_TREE.test(listing) && /\b(?:join|resolve)\([^()]*,\s*$/.test(listing.slice(0, m.index))) return [];
      if (/\[[^[\]()]*$/.test(listing.slice(0, m.index).replace(/\([^()]*\)/g, ""))) return [m[1]!];
      if (/^\s*,\s*["'][\w-]*\./.test(listing.slice(m.index + m[0].length))) return [];
      return [[m[1]!, ...(m[2]!.match(/[\w-]+/g) ?? [])].join("/")];
    });
  };

  // A program reads the tree it runs in: this one, unless its `cwd` says otherwise. Undefined means it names no `cwd`.
  const cwdOf = (from: number, to: number): string | undefined => {
    const at = /\bcwd\b(?!\()/.exec(code.slice(from, to))?.index;
    if (at === undefined) return undefined;
    const value = /^cwd\s*:/.exec(code.slice(from + at))?.[0].length ?? 0;
    let end = from + at + Math.max(value, 3);
    for (; end < to && !",}".includes(code[end]!); end++) if ("([{".includes(code[end]!)) end = closeOf(end);
    return resolved(from + at + value, end);
  };
  // Whether the filters chained on a listing keep any path of src/. A condition this cannot read is taken to keep them.
  const keepsSource = (from: number): boolean => {
    let kept = SOURCE_SAMPLES;
    const chain = code.slice(from, statementEnd(from));
    for (const m of chain.matchAll(/\.filter\(\s*\(?\s*([\w$]+)[^)=]*\)?\s*=>/g)) {
      const start = from + m.index + m[0].length;
      const condition = text.slice(start, statementEnd(start));
      if (condition.includes("||")) continue;
      for (const part of condition.split("&&")) {
        const [, not, literal, flags, constant] = new RegExp(`^\\s*(!?)(?:/((?:\\\\.|[^/\\\\])+)/(\\w*)|([A-Z][\\w$]*))\\.test\\(${literalPattern(m[1]!)}\\)\\s*$`).exec(part) ?? [];
        const [, notMethod, method, argument] = new RegExp(`^\\s*(!?)${literalPattern(m[1]!)}\\.(startsWith|endsWith|includes)\\(["']([^"']*)["']\\)\\s*$`).exec(part) ?? [];
        const named = constant === undefined ? undefined
          : new RegExp(`\\bconst ${literalPattern(constant)}\\s*=\\s*/((?:\\\\.|[^/\\\\\n])+)/(\\w*)\\s*;`).exec(text);
        const pattern = literal ?? named?.[1];
        if (pattern !== undefined) {
          const tested = new RegExp(pattern, (flags ?? named?.[2] ?? "").replace(/[gy]/g, ""));
          kept = kept.filter((path) => tested.test(path) !== (not === "!"));
        } else if (method !== undefined) {
          kept = kept.filter((path) => path[method as "startsWith" | "endsWith" | "includes"](argument!) !== (notMethod === "!"));
        }
      }
    }
    return kept.length > 0;
  };
  // The filters on a call's result: chained on the call, or on every use of the constant that holds it.
  const listsSource = (close: number, at: number): boolean => {
    if (!keepsSource(close + 1)) return false;
    const held = /\bconst ([\w$]+)[^=;]*=\s*$/.exec(code.slice(0, at).replace(/(?:await\s+)?[\w$.]*$/, ""))?.[1];
    if (held === undefined) return true;
    const end = statementEnd(close + 1);
    const uses = [...code.slice(end, functionOf(at)?.end).matchAll(new RegExp(`(?<![\\w$.])${literalPattern(held)}(?![\\w$])`, "g"))];
    return uses.length === 0 || uses.some((use) => keepsSource(end + use.index + held.length));
  };

  const starts = [...code.matchAll(COLUMN_ZERO_FUNCTION)].map((m) => {
    const name = (m[1] ?? m[2])!;
    const parsed = functions.find((f) => f.name === name && f.at >= m.index && f.at < m.index + m[0].length);
    return { name, at: m.index, end: parsed?.end ?? bodyEnd(m.index, true) };
  });
  const ownerOf = (at: number) => starts.findLast((s) => s.at <= at && at <= s.end)?.name;
  const own = new Set<string>();
  const byFunction = new Map(starts.map((s) => [s.name, new Set<string>()]));
  // A listing whose directory its function is handed is known where that function is called, or one caller further out.
  const settled = new Set<string>();
  // `program` holds the directories a child process is given by name, when the tree it runs in is all its callers decide.
  const settle = (at: number, handed: string, before: string, hops: number, program?: readonly string[]): void => {
    const listing = `${before}\n${handed}`;
    const lister = functionOf(at);
    const key = [lister?.at, ownerOf(at), hops, listing].join("\0");
    if (settled.has(key)) return;
    settled.add(key);
    const git = /^git/.test(listing);
    if (git && LISTS_FILES.test(listing) && !listsSource(closeOf(code.indexOf("(", at)), at)) return;
    const roots = program !== undefined ? (THIS_TREE.test(listing) && !SCRATCH_TREE.test(listing) ? program : [])
      : git && !LISTS_FILES.test(listing) ? [] : rootsIn(listing);
    for (const root of roots) {
      own.add(root);
      byFunction.get(ownerOf(at) ?? "")?.add(root);
    }
    if (roots.length > 0 || hops === 0 || lister === undefined || SCRATCH_TREE.test(listing)) return;
    // Only the arguments that reach the listing say what it lists; the rest of a call is the caller's own data.
    const reaching = [...defaults.get(lister)!.keys()].flatMap((name, i) => new RegExp(`(?<![\\w$])${literalPattern(name)}(?![\\w$])`).test(handed) ? [i] : []);
    if (reaching.length === 0) return;
    const rest = argumentsOf(lister.open).findIndex(([from]) => /^\s*\.\.\./.test(code.slice(from, from + 40)));
    for (const call of code.matchAll(new RegExp(`(?<!function\\*? )(?<![\\w$]|(?<!\\.\\.)\\.)${literalPattern(lister.name)}\\(`, "g"))) {
      if (functionOf(call.index) === lister && call.index <= lister.end) continue;
      const open = call.index + call[0].length - 1;
      const given = argumentsOf(open);
      // A spread argument may land on any parameter, and a rest parameter takes every argument from its place on.
      const spread = given.some(([from]) => /^\s*\.\.\./.test(code.slice(from, from + 40)));
      const passed = given.filter((_, i) => spread || reaching.includes(i) || (rest >= 0 && i >= rest && reaching.includes(rest)));
      if (passed.length > 0) settle(call.index, passed.map((range) => resolved(...range)).join(", "), listing, hops - 1, program);
    }
  };
  for (const call of code.matchAll(LISTING_CALL)) {
    const open = call.index + call[0].length - 1;
    const listing = resolved(open + 1, closeOf(open));
    const child = !/^(?:readdir|opendir|glob|git)/.test(call[1]!) && !/["']git["']/.test(listing);
    if (/^(?:readdir|opendir|glob)/.test(call[1]!) ) settle(call.index, listing, "", 3);
    else if (child) {
      const program = rootsIn(listing.replace(/\bcwd\b/g, ""));
      if (program.length > 0) settle(call.index, cwdOf(open, closeOf(open)) ?? "REPO_ROOT", "", 3, program);
    }
    // A child process that is no git listing yet may still be the runner its callers hand `ls-files` to.
    else if (LISTS_FILES.test(listing) || (!call[1]!.startsWith("git") && /["']git["']/.test(listing))) settle(call.index, listing, "git", 3);
  }
  for (let grew = own.size > 0; grew;) {
    grew = false;
    for (const { name, at, end } of starts) {
      for (const call of code.slice(at, end).matchAll(/([\w$]+)\s*\(/g)) {
        for (const root of byFunction.get(call[1]!) ?? []) {
          if (byFunction.get(name)!.has(root)) continue;
          byFunction.get(name)!.add(root);
          grew = true;
        }
      }
    }
  }
  return { own, byFunction };
}

/** {@link sourceWalks} of one file of the tree the last graph was built from, kept beside that file's other facts. */
function keptSourceWalks(files: ReadonlyMap<string, string>, file: string): SourceWalks {
  const facts = graphFactsBefore.get(graphRoot(file))?.get(textKey(files, file));
  if (facts?.walks !== undefined) return facts.walks;
  sourceWalkScans += 1;
  const found = sourceWalks(files.get(file)!);
  if (facts === undefined) return found;
  // Copied for the reason fileGraphFacts copies: a matched name would keep the whole scanned text alive.
  const [own, byFunction] = JSON.parse(JSON.stringify([[...found.own], [...found.byFunction].map(([name, roots]) => [name, [...roots]])])) as
    [string[], Array<[string, string[]]>];
  return facts.walks = { own: new Set(own), byFunction: new Map(byFunction.map(([name, roots]) => [name, new Set(roots)])) };
}

/** W1-T11916 — the suites that list a directory of src/ holding a changed file: in their own code, or by a name they
 *  import from a test/ helper that does. No import edge and no symbol connects such a census to what it reads. */
function suitesWalkingSource(
  changed: readonly string[], files: ReadonlyMap<string, string>, directImports: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const source = changed.filter((f) => f.startsWith("src/"));
  if (source.length === 0) return [];
  const walks = new Map<string, SourceWalks>();
  for (const [file, text] of files) {
    if (!file.startsWith("test/") || !/readdir|opendir|globSync|-files/.test(text) || !text.includes("src")) continue;
    const found = keptSourceWalks(files, file);
    if (found.own.size > 0) walks.set(file, found);
  }
  const holdsAChange = (roots: Iterable<string>) => [...roots].some((root) => source.some((f) => f.startsWith(`${root}/`)));
  const helpers = [...walks].filter(([file, { own }]) => !SUITE.test(file) && holdsAChange(own));
  return [...files.keys()].filter((suite) => {
    if (!SUITE.test(suite)) return false;
    if (holdsAChange(walks.get(suite)?.own ?? [])) return true;
    return helpers.some(([helper, { byFunction }]) => {
      if (directImports.get(suite)?.has(helper) !== true) return false;
      const stem = basename(helper).replace(/\.\w+$/, "");
      return [...stripComments(files.get(suite)!).matchAll(/\bimport\s([^'"`;]*?)\bfrom\s*["']([^"']+)["']/g)].some(([, clause, spec]) =>
        basename(spec!).replace(/\.\w+$/, "") === stem &&
        (/\*\s*as\b/.test(clause!) || [...byFunction].some(([name, roots]) => holdsAChange(roots) &&
          new RegExp(`(?<![\\w$])${literalPattern(name)}(?![\\w$])`).test(clause!))));
    });
  });
}

/** A name for this repository's own tree in a test's text; a `repoRoot:` option is the caller's tree, not this one. */
const NAMES_THIS_TREE = /\b(?:REPO_ROOT|ROOT|__dirname|__filename)\b|\brepoRoot\s*\(|\bprocess\.cwd\b|\bimport\.meta\b/;
/** A child process: with neither a `cwd` nor `-C` it runs in this tree. */
const CHILD_CALL = /(?<![.\w])(?:execFileSync|execFile|execSync|exec|spawnSync|spawn|fork)\s*\(/g;
/** A child or a file read handed on as a value, so its arguments are given where this file does not show them. */
const RUNNER_HANDED_ON = /\bpromisify\s*\(|[(,]\s*(?:execFileSync|execFile|execSync|spawnSync|readFileSync)\s*[,)]/;
const FILE_READ_CALL = /(?<!\w)(?:readFileSync|readFile|createReadStream|existsSync|statSync|lstatSync|readdirSync|readdir|opendirSync|globSync|cpSync|copyFileSync|openSync)\s*\(/g;
/** A repository path written out whole: joined onto this tree's root, or a URL beside the test. */
const WHOLE_TREE_PATH = /\b(?:path\.)?(?:join|resolve)\(\s*(?:REPO_ROOT|ROOT|repoRoot\(\))((?:\s*,\s*["'][^"'\n]+["'])+)\s*,?\s*\)/g;
/** The declaration or import that gives this tree's root its name; it reads nothing by itself. */
const ROOT_DECLARATION = /\bimport\s[^;]*?\bfrom\s*["'][^"']*["']\s*;|\bconst\s+(?:REPO_ROOT|ROOT)\s*=\s*[^;\n]*\bimport\.meta\b[^;\n]*;/g;

/** The text of a call's arguments, from the offset after its opening bracket to the bracket that closes it. */
function argumentsOfCall(code: string, text: string, from: number): string {
  let end = from;
  for (let depth = 1; end < code.length; end++) {
    if ("([{".includes(code[end]!)) depth++;
    else if (")]}".includes(code[end]!) && --depth === 0) break;
  }
  return text.slice(from, end);
}

/** W1-T17853 — what a test text reads of the tree it runs in: `paths` it writes out whole, or `built` when it may read
 *  any path, because the name is put together, handed on, or read in a way this cannot follow. */
function treeReads(raw: string): { paths: ReadonlySet<string>; built: boolean } {
  const paths = new Set<string>();
  const text = stripComments(raw).replace(ROOT_DECLARATION, " ").replace(WHOLE_TREE_PATH, (_, parts: string) => {
    paths.add(normalize([...parts.matchAll(/["']([^"'\n]+)["']/g)].map((m) => m[1]!).join("/")).replace(/\/$/, ""));
    return '""';
  });
  if (NAMES_THIS_TREE.test(text) || RUNNER_HANDED_ON.test(text)) return { paths, built: true };
  const code = maskLiterals(text);
  const argumentsAt = (call: RegExpMatchArray): string => argumentsOfCall(code, text, call.index! + call[0].length);
  for (const call of code.matchAll(CHILD_CALL)) {
    if (!/\bcwd\b|["']-C["']/.test(argumentsAt(call))) return { paths, built: true };
  }
  for (const call of code.matchAll(FILE_READ_CALL)) {
    // A path with no folder before it is read from the tree the test runs in; a name may hold one.
    const given = argumentsAt(call).trim();
    const [, joined, literal, name] = /^((?:path\.)?(?:join|resolve)\(\s*|`\$\{)?(?:["'`]([^"'`]*)|([\w$]+)\s*(?:[,)}]|$))/.exec(given) ?? [];
    if (literal !== undefined && !/^(?:\/|\$\{)/.test(literal)) {
      if (joined !== undefined || literal.includes("${")) return { paths, built: true };
      paths.add(normalize(literal).replace(/\/$/, ""));
    } else if (name !== undefined && !holdsAnotherTree(code, text, name, joined !== undefined)) return { paths, built: true };
  }
  return { paths, built: false };
}

/** Whether a name holds a path in another tree: each value it is given in this file is joined onto a folder or made as a
 *  scratch one. A `folder` others are joined onto is taken for one unless this file gives it a relative path. */
function holdsAnotherTree(code: string, text: string, name: string, folder: boolean): boolean {
  const given = [...code.matchAll(new RegExp(`\\b(?:const|let)\\s+${literalPattern(name)}\\b[^=\\n]*=(?![=>])`, "g"))]
    .map((m) => text.slice(m.index + m[0].length, code.indexOf(";", m.index)).trim());
  if (folder) return !given.some((value) => /^(?:(?:path\.)?(?:join|resolve)\(\s*)?["'`](?!\/|\$\{)/.test(value));
  return given.length > 0 && given.every((value) => {
    const base = /^(?:(?:path\.)?(?:join|resolve)\(\s*|`\$\{)([\w$]+)/.exec(value)?.[1];
    return base === undefined ? /^mkdtempSync\(/.test(value) : base === name || holdsAnotherTree(code, text, base, true);
  });
}

/** Whether a test hands a src/ path to what it takes from the helper at `spec`: in a call's arguments, in a value those name,
 *  through what such a call gave back, or by handing the helper's function on. */
function handsHelperASourcePath(raw: string, spec: string): boolean {
  const text = stripComments(raw);
  const code = maskLiterals(text);
  const imported = [...text.matchAll(/\bimport\s([^'"`;]*?)\bfrom\s*["']([^"']+)["']/g)].filter((m) => m[2] === spec)
    .flatMap((m) => [...m[1]!.matchAll(/(?<!\btype\s+)\b(?!type\b|as\b)([\w$]+)\b(?!\s+as\b)/g)].map((n) => n[1]!));
  const valueOf = (name: string): string => [...code.matchAll(new RegExp(`\\b(?:const|let)\\s+${literalPattern(name)}\\b[^=\\n]*=(?![=>])|\\bfor \\((?:const|let) ${literalPattern(name)} of `, "g"))]
    .map((m) => text.slice(m.index + m[0].length, code.indexOf(m[0].startsWith("for") ? "{" : ";", m.index + m[0].length))).join("\n");
  const namesSource = (given: string, hops: number): boolean => /["'`\s](?:\.{1,2}\/)*src(?:\/|["'`])/.test(` ${given}`) ||
    (hops > 0 && [...new Set(given.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g))].some((name) => namesSource(valueOf(name), hops - 1)));
  return imported.some((name) => {
    const taken = literalPattern(name);
    if (new RegExp(`[(,]\\s*${taken}\\s*[,)]`).test(code.replace(/\bimport\s[^;]*;/g, ""))) return true;
    const gaveBack = [...code.matchAll(new RegExp(`\\bconst\\s+([\\w$]+)[^=;\\n]*=\\s*(?:await\\s+)?${taken}\\(`, "g"))].map((m) => literalPattern(m[1]!));
    return [...code.matchAll(new RegExp(`(?<![\\w$.])(?:${[taken, ...gaveBack].join("|")})(?:\\.[\\w$]+)*\\(`, "g"))]
      .some((call) => namesSource(argumentsOfCall(code, text, call.index + call[0].length), 2));
  });
}

/** W1-T17853 — the `named` src/ files a test reads, imports or lists, out of those its text names. A test that reads this
 *  tree by a name it builds keeps them all, as does one that hands a src/ path to a helper that does, or whose helper
 *  cannot be read: only a name shown to be unread is left out. `readSource` answers a test/ helper's text at the same commit. */
export function sourceFilesATestReads(
  suite: string, text: string, named: readonly string[], readSource: (path: string) => string | undefined,
): string[] {
  const own = treeReads(text);
  if (own.built) return [...named];
  const resolveHere = (spec: string): string | undefined => spec.startsWith(".")
    ? normalize(join(dirname(suite), spec)) : /^#(?:src|scripts|test)\//.test(spec) ? spec.slice(1) : undefined;
  const bases = new Map(specifiers(stripComments(text)).flatMap((spec): Array<[string, string]> => {
    const base = resolveHere(spec);
    return base === undefined ? [] : [[base, spec]];
  }));
  const imported = new Set([...bases.keys()].map((base) => resolveBase(base, new Set(named))));
  const reads = (paths: ReadonlySet<string>, file: string): boolean => [...paths].some((p) => file === p || file.startsWith(`${p}/`));
  const left = named.filter((file) => !imported.has(file) && !reads(own.paths, file));
  if (left.length === 0) return [...named];
  const files = new Map([[suite, text]]);
  const helpers = new Map<string, string>();
  for (const [base, spec] of bases) {
    // The root helper gives only the root itself, and treeReads follows every use of that name.
    if (!base.startsWith("test/") || base === "test/helpers/repo-root.js") continue;
    const helper = base.replace(/\.([cm]?)js$/, ".$1ts");
    const source = readSource(helper);
    if (source === undefined) return [...named];
    files.set(helper, source);
    helpers.set(helper, spec);
  }
  const held = new Set([...helpers].flatMap(([helper, spec]) => {
    const theirs = treeReads(files.get(helper)!);
    return theirs.built && handsHelperASourcePath(text, spec) ? left : left.filter((file) => reads(theirs.paths, file));
  }));
  const lists = (changed: readonly string[]): boolean => suitesWalkingSource(changed, files, new Map([[suite, new Set(helpers.keys())]])).includes(suite);
  const listsAny = lists(left);
  return named.filter((file) => !left.includes(file) || held.has(file) || (listsAny && lists([file])));
}

/** THE SELECTOR — see the file header. Pure: it decides from `input` alone. */
export function selectAffectedSuites(changed: readonly string[], input: AffectedSuitesInput): AffectedSelection {
  return jobRunNow(affectedSelectionJob(changed, input));
}

/** {@link selectAffectedSuites} for a caller on the daemon's loop: the same selection, which turns while it builds its graph. */
export function selectAffectedSuitesInTurns(changed: readonly string[], input: AffectedSuitesInput): Promise<AffectedSelection> {
  return jobRunInTurns(affectedSelectionJob(changed, input));
}

function* affectedSelectionJob(changed: readonly string[], input: AffectedSuitesInput): Generator<void, AffectedSelection> {
  const files = changed.filter((f) => f.length > 0);
  const mapProblem = readMapProblem(input.readMap);
  const map = mapProblem === undefined ? input.readMap!.map! : undefined;
  const pathProblem = (f: string) => map === undefined ? mapProblem : readMapPathProblem(map, f);
  const trigger = fullRunTrigger(files, (f) => pathProblem(f) === undefined);
  if (trigger !== undefined) {
    const problem = isReadMappedPath(trigger) ? pathProblem(trigger) : undefined;
    const why = problem === undefined ? "" : ` (the read map cannot speak for it: ${problem})`;
    return {
      suites: [], fullRun: true, reasons: [`full run: ${trigger} is outside what the selector models${why}`], recentOnly: { floor: [] },
      ...(problem === undefined ? {} : { readMapFallback: problem }),
    };
  }
  // W1-T12505: INVARIANT read-map-never-widens-past-the-floor. A map with unknown suites speaks only for a path that
  // forces a full run without it; for every other path it is refused whole, as it was, and the selection is the floor's.
  const forcesFullRun = (f: string) => fullRunTrigger([f]) !== undefined;
  const mapFor = (f: string) => map !== undefined && (map.unknownDescriptorSuites.length === 0 || forcesFullRun(f)) ? map : undefined;
  const mapChose = map !== undefined && files.some(forcesFullRun);
  const silentMap = mapProblem ?? (files.some((f) => mapFor(f) !== undefined) ? undefined : COVERAGE_INCOMPLETE);
  const mapNote = {
    ...(mapChose ? { readMapSha: map.sha } : {}),
    ...(input.readMap !== undefined && silentMap !== undefined ? { readMapFallback: silentMap } : {}),
  };

  const absentSuite = files.find((file) => SUITE.test(file) && !input.files.has(file));
  if (absentSuite !== undefined) {
    return {
      suites: [], fullRun: true,
      reasons: [`full run: changed suite ${absentSuite} is absent from the current selector input`],
      recentOnly: { floor: [] },
    };
  }

  // Deleted, untracked, or never read: the suite it named is unknown here, so nothing narrower is safe.
  const absentEdgeFile = files.find((file) => isSelectorEdgeFile(file) && input.selectorEdges?.has(file) !== true);
  if (absentEdgeFile !== undefined) {
    return {
      suites: [], fullRun: true,
      reasons: [`full run: changed selector edge file ${absentEdgeFile} is absent from the current selector input`],
      recentOnly: { floor: [] },
    };
  }

  const reasons = new Map<string, string>();
  const pick = (suite: string, why: string) => {
    if (!reasons.has(suite)) reasons.set(suite, why);
  };
  for (const f of files) if (SUITE.test(f)) pick(f, "changed test");

  // The reverse import graph, walked breadth-first from every changed module or contract.
  const { importers, namedDependencies, directImports } = yield* affectedSuitesGraphJob(input.files, files, input.packageRoot === undefined ? undefined : { root: input.packageRoot });
  // Resolve against this input's tree, keeping the selector independent of the checkout and git.
  const suitePathOptions: ResolveTestPathOptions = {
    root: "", tree: "input", cache: new Map(),
    git: { treeSha: () => "input", listTestTree: () => [...input.files.keys()] },
  };
  const suitePath = (cited: string): string => {
    const resolved = resolveTestPath(cited, suitePathOptions);
    return "path" in resolved ? resolved.path : cited;
  };

  const trackedSuite = (cited: string): string | undefined => {
    const suite = suitePath(cited);
    return input.files.has(suite) ? suite : undefined;
  };
  const recordedEdges: Array<{ file: string; suite: string; edges: readonly SelectorEdge[] }> = [];
  for (const [file, text] of input.selectorEdges ?? []) {
    const parsed = parseSelectorEdgeFile(file, text, trackedSuite);
    if ("problem" in parsed) {
      return { suites: [], fullRun: true, reasons: [`full run: ${parsed.problem}`], recentOnly: { floor: [] } };
    }
    recordedEdges.push({ file, ...parsed });
  }

  const reviewPath = new Set<string>(REVIEW_MATERIAL_ADVANCE_PATHS);
  const reviewQueue = [...reviewPath];
  while (reviewQueue.length > 0) {
    for (const dependency of directImports.get(reviewQueue.shift()!) ?? []) {
      if (!dependency.startsWith("src/lib/") || reviewPath.has(dependency)) continue;
      reviewPath.add(dependency);
      reviewQueue.push(dependency);
    }
  }
  const reviewReplaySuite = suitePath("test/review/a-review-path-change-replays-recorded-reviews.test.ts");
  const reviewReplayRequired = input.files.has(reviewReplaySuite) && files.some(file => reviewPath.has(file));
  if (reviewReplayRequired) pick(reviewReplaySuite, "replays recorded reviews for the review path and its transitive imports");
  const changedSet = new Set(files);
  // Suites that name a changed file by path (spawn it, read it): a one-hop read the narrow arm keeps.
  const pathNamers = new Set<string>();
  if (reviewReplayRequired) pathNamers.add(reviewReplaySuite);
  for (const [file, named] of namedDependencies) {
    if (SUITE.test(file) && [...named].some((p) => changedSet.has(p))) pathNamers.add(file);
  }
  // W1-T13788: a suite that runs or reads a changed suite, or a suite selected so, to a fixed point.
  const runOrRead = new Set(files.filter((f) => SUITE.test(f)));
  for (let grew = runOrRead.size > 0; grew;) {
    grew = false;
    for (const [file, named] of namedDependencies) {
      const hit = SUITE.test(file) && !runOrRead.has(file) ? [...named].find((p) => SUITE.test(p) && runOrRead.has(p)) : undefined;
      if (hit === undefined) continue;
      runOrRead.add(file);
      pathNamers.add(file);
      pick(file, `runs or reads ${hit}`);
      grew = true;
    }
  }
  const seen = new Set<string>();
  const contractSeen = new Set<string>();
  const queue = files.filter((f) => CODE_FILE.test(f) || CONTRACT_FILE.test(f)).map((f) => ({ file: f, root: f }));
  while (queue.length > 0) {
    const { file, root } = queue.shift()!;
    const visited = CONTRACT_FILE.test(root) ? contractSeen : seen;
    if (visited.has(file)) continue;
    visited.add(file);
    if (SUITE.test(file) && file !== root) {
      pick(file, `reaches ${root}`);
      if (CONTRACT_FILE.test(root)) pathNamers.add(file);
    }
    for (const next of importers.get(file) ?? []) queue.push({ file: next, root });
  }

  const pathReaders = [...input.pathReaders];
  // W1-T17022: the recorded edges kept as data feed the same list as the blocks below.
  for (const { file, suite, edges } of recordedEdges) {
    const hit = edges.find((edge) => changedSet.has(suitePath(edge.path)));
    // W1-T17397: a changed suite that reaches a recorded source edge shares that edge's coverage, so it selects the
    // suite too, rather than needing its own filename recorded after each miss.
    const sharing = hit === undefined && !changedSet.has(file) ? changedSuiteReachingEdge(edges, files, importers, suitePath) : undefined;
    if (hit === undefined && sharing === undefined && !changedSet.has(file)) continue;
    pathReaders.push(suite);
    pick(suite, hit === undefined
      ? sharing === undefined ? `its edges changed in ${file}` : `changed suite ${sharing.suite} reaches recorded edge ${sharing.edge} in ${file}`
      : `recorded edge from ${hit.path} in ${file}`);
  }
  const edgesSuite = trackedSuite(SELECTOR_EDGES_SUITE);
  if (edgesSuite !== undefined && files.some(isSelectorEdgeFile)) pathReaders.push(edgesSuite);
  // Standalone tsc probes run a compiler child whose diagnostics and timeouts aren't tracked by
  // runtime coverage. Keep them in every selection arm for TypeScript changes, including tests.
  if (files.some((f) => /^(?:src|scripts|bin|test)\/.*\.(?:[cm]?ts|tsx)$/.test(f))) {
    yield; // This search and the next each read every suite's text, about 60 ms.
    for (const [suite, text] of input.files) {
      if (!SUITE.test(suite) || !text.includes("typescript/package.json") || !text.includes("--ignoreConfig")) continue;
      const code = stripComments(text);
      if (/["']typescript\/package\.json["']/.test(code) && /["']--ignoreConfig["']/.test(code)) {
        pathReaders.push(suite);
        pick(suite, "runs a standalone TypeScript compiler probe");
      }
    }
  }
  // W1-T18572: a suite that follows a file's imports reads every file it reaches, and no arm above sees that (#23595).
  yield;
  for (const [suite, text] of input.files) {
    const seeds = SUITE.test(suite) && text.includes("@census-closure:") ? closureSeeds(text) : undefined;
    if (seeds === undefined) continue;
    const closure = new Set(seeds);
    for (const file of closure) for (const next of directImports.get(file) ?? []) closure.add(next);
    const hit = files.find((f) => closure.has(f));
    if (hit === undefined) continue;
    pathReaders.push(suite);
    pick(suite, `follows imports to ${hit}`);
  }
  // A suite that declares what it reads as text joins every change to it. The author's check before a push obeys the
  // declaration; this selector did not, so #24555 passed a short run without the census it broke, and main went red.
  for (const [suite, text] of input.files) {
    if (!SUITE.test(suite)) continue;
    const walks = declaredReadWalks(text);
    const hit = files.find((f) => readerJoins({ walks }, f));
    if (hit === undefined) continue;
    pathReaders.push(suite);
    pick(suite, `declares that it reads ${hit}`);
  }
  const closureCensus = trackedSuite(CLOSURE_CENSUS_SUITE);
  if (closureCensus !== undefined && files.some((f) => SUITE.test(f) && followsImportsUndeclared(input.files.get(f)!))) {
    pathReaders.push(closureCensus);
  }
  // The mkdtemp census scans tracked src/, scripts/ and test/ .ts/.mjs files outside the maps.
  const mkdtempCensus = suitePath("test/mkdtemp-allowlist-rekey.test.ts");
  if (input.files.has(mkdtempCensus) && files.some((f) => /^(?:src|scripts|test)\/.*\.(?:ts|mjs)$/.test(f))) {
    pathReaders.push(mkdtempCensus);
  }
  const changedSrcTypeScript = files.some((f) => f.startsWith("src/") && f.endsWith(".ts"));
  // The daemon-loop census walks all tracked src TypeScript through its shared helper.
  const daemonLoopCensus = suitePath("test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts");
  if (input.files.has(daemonLoopCensus) && (changedSrcTypeScript || changedSet.has("test/helpers/daemon-loop-walk.ts"))) {
    pathReaders.push(daemonLoopCensus);
  }
  const declaredSenderCensus = suitePath("test/every-message-names-one-declared-sender.test.ts");
  if (input.files.has(declaredSenderCensus) && changedSrcTypeScript) {
    pathReaders.push(declaredSenderCensus);
  }
  // This census greps tracked src/**/*.ts in a child process, outside the import and read maps.
  const errorCensus = suitePath("test/error-subclass-census.test.ts");
  if (input.files.has(errorCensus) && changedSrcTypeScript) {
    pathReaders.push(errorCensus);
  }
  // W1-T19482: this suite starts the CLI as a child process, and every start loads some 990 src modules. A new import at the
  // top of one of them changes no function, so #24866 passed a short run without this suite and main went red.
  const cliStart = suitePath("test/read-only-inspection.test.ts");
  if (input.files.has(cliStart) && changedSrcTypeScript) {
    pathReaders.push(cliStart);
  }
  // This census reads tracked src TypeScript through git ls-files, outside the import/read maps.
  const dependencyCensus = suitePath("test/dependency-declarations-match-use.test.ts");
  if (input.files.has(dependencyCensus) && changedSrcTypeScript) {
    pathReaders.push(dependencyCensus);
  }
  const gitLeafCensus = suitePath("test/the-git-leaf-check-sees-a-cwd-option-spawn.test.ts");
  if (input.files.has(gitLeafCensus) && changedSrcTypeScript) {
    pathReaders.push(gitLeafCensus);
  }
  // W1-T5557: this suite scans tracked src/**/*.ts for env literals through git ls-files, outside the maps.
  const envRegistry = suitePath("test/env-var-registry.test.ts");
  if (input.files.has(envRegistry) && changedSrcTypeScript) {
    pathReaders.push(envRegistry);
  }
  // W1-T4994: a coverage shard failed on this suite at 39737b73 and the narrow selector missed it. The suite
  // drives runSweep and buildSweepEffects, so a change to the sweep, status or run-task seams must select it.
  const verdictReuse = suitePath("test/a-verdict-is-reused-when-nothing-it-judged-changed.test.ts");
  const verdictReuseSeams = ["src/lib/sweep.ts", "src/lib/status.ts", "src/run-task.ts"];
  if (input.files.has(verdictReuse) && files.some((f) => verdictReuseSeams.includes(f))) {
    pathReaders.push(verdictReuse);
  }
  const ledgerRotation = suitePath("test/ledger-rotation.test.ts");
  const ledgerRotationEdges = [
    "src/lib/sweep.ts",
    suitePath("test/sweep/a-fix-that-stood-down-without-a-pr-answer-releases-its-head.test.ts"),
    suitePath("test/sweep/a-stood-down-repair-is-not-re-dispatched-on-the-same-head.test.ts"),
    suitePath("test/sweep/a-taskless-fix-seed-releases-its-deferred-requeue.test.ts"),
  ];
  if (input.files.has(ledgerRotation) && files.some((f) => ledgerRotationEdges.includes(f))) {
    pathReaders.push(ledgerRotation);
  }
  // W1-T16210: this ledger compression suite failed in a coverage shard after changes to these
  // seams, but the selector's import and read maps did not connect the failure to them.
  const ledgerCompression = suitePath("test/ledger/compress-src-lib-ledger-ts.test.ts");
  const ledgerCompressionEdges = [
    "src/lib/arm-auto-merge.ts",
    suitePath("test/arm-at-open.test.ts"),
    suitePath("test/github/a-pr-is-not-armed-on-ci-that-missed-mains-change-to-its-own-files.test.ts"),
    suitePath("test/shadow-instance-safety.test.ts"),
  ];
  if (input.files.has(ledgerCompression) && files.some((f) => ledgerCompressionEdges.includes(f))) {
    pathReaders.push(ledgerCompression);
  }
  const claimsCheck = suitePath("test/claims-check.test.ts");
  const claimsCheckEdges = ["src/lib/plan.ts", "src/run-task.ts", suitePath("test/one-bad-plan-shard-never-takes-the-daemon-down.test.ts")];
  if (input.files.has(claimsCheck) && files.some((f) => claimsCheckEdges.includes(f))) {
    pathReaders.push(claimsCheck);
  }
  const runTaskGitLeaf = suitePath("test/run-task-git-calls-into-a-worker-worktree-go-through-the-leaf.test.ts");
  const runTaskGitLeafEdges = [
    "src/run-task.ts",
    suitePath("test/check-proof-grep-cause.test.ts"),
    suitePath("test/check-proof-warns-when-its-target-differs-from-head.test.ts"),
  ];
  if (input.files.has(runTaskGitLeaf) && files.some((f) => runTaskGitLeafEdges.includes(f))) {
    pathReaders.push(runTaskGitLeaf);
  }
  const precheckParity = suitePath("test/every-ci-census-is-asked-before-the-push.test.ts");
  const precheckParityEdges = ["scripts/affected-reach-baseline.json", "src/lib/affected-suites.ts", suitePath("test/the-affected-suite-reach-ratchet.test.ts")];
  if (input.files.has(precheckParity) && files.some((f) => precheckParityEdges.includes(f))) {
    pathReaders.push(precheckParity);
  }
  // W1-T9588: coverage run 38655191772 (PR #11852) failed on this suite and the selector missed it.
  const shippedDetector = suitePath("test/a-shipped-detector-exits-one-and-is-wired-to-nothing.test.ts");
  const shippedDetectorEdges = [
    "src/lib/ledger.ts",
    "src/lib/operator-interventions.ts",
    "src/lib/replay-harness.ts",
    "src/lib/run-child.ts",
    "src/run-child-main.ts",
    "src/run-task.ts",
    suitePath("test/a-build-run-executes-in-a-detached-child.test.ts"),
    suitePath("test/run-child-shadow-a-probe-child-records-what-a-run-child-costs.test.ts"),
  ];
  // W1-T15307: the detector scans every tracked test/**/*.ts. Changes to that population,
  // or code reaching a test with coverage/session handling, require its census without symbol reach.
  // Keep the recorded edges as a floor when the input graph is incomplete.
  const detectorPopulationChanged = files.some((f) => f.startsWith("test/") && f.endsWith(".ts")) ||
    [...seen].some((f) => SUITE.test(f) && /\bNODE_(?:TEST_CONTEXT|V8_COVERAGE)\b/.test(input.files.get(f) ?? ""));
  if (input.files.has(shippedDetector) &&
      (detectorPopulationChanged || files.some((f) => shippedDetectorEdges.includes(f)))) {
    pathReaders.push(shippedDetector);
  }
  // W1-T9666: coverage run 38752153481 (PR #12044) failed on this suite and the selector missed it.
  const ciFrictionNoOwner = suitePath("test/a-ci-friction-cause-owned-by-a-test-alone-escalates-as-no-owner.test.ts");
  const ciFrictionNoOwnerEdges = [
    "src/lib/pr-blocker.ts",
    "src/lib/sweep.ts",
    suitePath("test/a-security-arm-refusal-names-its-hold.test.ts"),
    suitePath("test/every-open-pr-names-one-blocker-and-its-owner.test.ts"),
  ];
  if (input.files.has(ciFrictionNoOwner) && files.some((f) => ciFrictionNoOwnerEdges.includes(f))) {
    pathReaders.push(ciFrictionNoOwner);
  }
  // W1-T10111: coverage run 39071533441 (c5782eda9e6a) failed on this suite and the selector missed it.
  const resolverDivergence = suitePath("test/resolver-divergence-detector.test.ts");
  const resolverDivergenceEdges = ["src/lib/proof-amendment.ts", "src/run-task.ts"];
  if (input.files.has(resolverDivergence) && files.some((f) => resolverDivergenceEdges.includes(f))) {
    pathReaders.push(resolverDivergence);
  }
  // W1-T10183: coverage run 39182261499 (PR #12863) recorded a narrow miss on the run-task suite.
  const runTask = suitePath("test/run-task.test.ts");
  const runTaskEdges = [
    "docs/security-merge-policy.md",
    "src/lib/security-merge-admission.ts",
    suitePath("test/security-merge-admission.test.ts"),
    suitePath("test/security-merge-effectors.test.ts"),
  ];
  if (input.files.has(runTask) && files.some((f) => runTaskEdges.includes(f))) {
    pathReaders.push(runTask);
  }
  // W1-T10286: coverage run 39484775706 (PR #13195) recorded a miss on the garden due-interval suite.
  const gardenAges = suitePath("test/a-deferred-garden-ages-against-its-own-due-interval.test.ts");
  const gardenAgesEdges = [
    "src/lib/host-memory-admission.ts",
    suitePath("test/a-deferred-garden-child-gains-priority-the-longer-it-waits.test.ts"),
    suitePath("test/an-enforced-memory-budget-waits-in-priority-order.test.ts"),
  ];
  if (input.files.has(gardenAges) && files.some((f) => gardenAgesEdges.includes(f))) {
    pathReaders.push(gardenAges);
  }
  // W1-T10330: coverage run 39573110596 (PR #13317) recorded a miss on the busy-primary recycle suite.
  const busyPrimaryRecycle = suitePath("test/a-busy-primary-reaches-its-image-recycle.test.ts");
  const busyPrimaryRecycleEdges = [
    "src/lib/ledger.ts",
    "src/lib/state-backup-engine-links.ts",
    suitePath("test/state-backup.test.ts"),
  ];
  if (input.files.has(busyPrimaryRecycle) && files.some((f) => busyPrimaryRecycleEdges.includes(f))) {
    pathReaders.push(busyPrimaryRecycle);
  }
  // W1-T10323: coverage run 39532402813 recorded a floor miss on the scout writer suite.
  const scoutWriter = suitePath("test/the-scout-declares-the-writer-of-its-symptom.test.ts");
  const scoutWriterEdges = ["src/lib/scout-gardener.ts", suitePath("test/scout-inbox-draft-escalated.test.ts")];
  if (input.files.has(scoutWriter) && files.some((f) => scoutWriterEdges.includes(f))) {
    pathReaders.push(scoutWriter);
  }
  // W1-T10356: coverage run 39573110596 (PR #13317) failed on this suite and the selector missed it.
  const bakedInputs = suitePath("test/baked-supervisor-inputs.test.ts");
  const bakedInputsEdges = ["src/lib/ledger.ts", "src/lib/state-backup-engine-links.ts", suitePath("test/state-backup.test.ts")];
  if (input.files.has(bakedInputs) && files.some((f) => bakedInputsEdges.includes(f))) {
    pathReaders.push(bakedInputs);
  }
  // W1-T10505 / W1-T10506: coverage run 39968804318 (PR #13736) recorded both floor misses.
  const preflightMissEdges = [
    "scripts/comment-load-baseline.json",
    "src/lib/commit-message.ts",
    suitePath("test/a-harness-checkpoint-commit-never-fails-the-preopen-gate.test.ts"),
    suitePath("test/preflight.test.ts"),
  ];
  if (files.some((f) => preflightMissEdges.includes(f))) {
    const preflightPhase = suitePath("test/github/preflight-phase-integration.test.ts");
    if (input.files.has(preflightPhase)) pathReaders.push(preflightPhase);
    const unreadableCommitRange = suitePath("test/an-unreadable-commit-range-is-not-an-empty-emitter-pass.test.ts");
    if (input.files.has(unreadableCommitRange)) pathReaders.push(unreadableCommitRange);
  }
  // W1-T10535: coverage run 40034558634 (PR #13845) recorded a floor miss on the lifetime-history backstop.
  const lifetimeHistoryBackstop = suitePath("test/triage/lifetime-history-keeps-the-approved-identity-backstop.test.ts");
  const lifetimeHistoryEdges = [
    "src/lib/issue-revalidation-garden.ts",
    "src/lib/ledger-steps.ts",
    "src/lib/spend-rows.ts",
    suitePath("test/a-gardener-spend-read-requires-the-exact-parent-pass.test.ts"),
    suitePath("test/the-issue-revalidation-garden-re-judges-every-open-issue.test.ts"),
  ];
  if (input.files.has(lifetimeHistoryBackstop) && files.some((f) => lifetimeHistoryEdges.includes(f))) {
    pathReaders.push(lifetimeHistoryBackstop);
  }
  // W1-T10557 (PR #13946): the import graph covers the source paths. Keep the two sibling routing edges explicit.
  const claudeLogin = suitePath("test/routing/the-console-claude-login-reaches-the-fleet-store.test.ts");
  const claudeLoginSiblings = [
    suitePath("test/routing/a-console-claude-swap-names-the-account-it-switched-to.test.ts"),
    suitePath("test/routing/the-console-signs-the-fleet-into-claude.test.ts"),
  ];
  if (input.files.has(claudeLogin) && claudeLoginSiblings.some((suite) => changedSet.has(suite))) {
    pathReaders.push(claudeLogin);
  }
  // W1-T6338: preserve the recorded dashboard/settings miss beyond the narrow arm's symbol reach.
  const viewSchemas = suitePath("test/every-view-body-matches-its-schema.test.ts");
  const viewSchemaEdges = ["src/lib/repo-dashboard-route.ts", suitePath("test/repo-settings-report-their-effective-values.test.ts")];
  if (input.files.has(viewSchemas) && files.some((f) => viewSchemaEdges.includes(f))) {
    pathReaders.push(viewSchemas);
  }
  const viewEtags = suitePath("test/view-etags-are-deterministic.test.ts");
  const viewEtagsEdges = ["src/lib/repo-dashboard-route.ts", suitePath("test/repo-settings-report-their-effective-values.test.ts")];
  if (input.files.has(viewEtags) && files.some((f) => viewEtagsEdges.includes(f))) {
    pathReaders.push(viewEtags);
  }
  const proofExecTmpHygiene = suitePath("test/proof-exec-tmp-hygiene.test.ts");
  const proofExecTmpHygieneEdges = [
    "src/lib/ci-parity.ts",
    suitePath("test/the-coverage-entry-shards-the-way-ci-does.test.ts"),
    suitePath("test/the-local-coverage-shard-count-equals-cis.test.ts"),
  ];
  if (input.files.has(proofExecTmpHygiene) && files.some((f) => proofExecTmpHygieneEdges.includes(f))) {
    pathReaders.push(proofExecTmpHygiene);
  }
  // W1-T6783: a coverage shard failed on this suite (run 37877770799) and the narrow selector missed it.
  const coverageMode = suitePath("test/preflight-coverage-mode.test.ts");
  const coverageModeEdges = [
    "src/lib/ci-parity.ts",
    suitePath("test/the-coverage-entry-shards-the-way-ci-does.test.ts"),
    suitePath("test/the-local-coverage-shard-count-equals-cis.test.ts"),
  ];
  if (input.files.has(coverageMode) && files.some((f) => coverageModeEdges.includes(f))) {
    pathReaders.push(coverageMode);
  }
  // Keep the truncated-report and empty-coverage retry regressions selected for the recorded shard changes.
  const coverageShardEdges = [
    ".github/workflows/ci.yml",
    "scripts/test-tier-manifest.mjs",
    "scripts/test-with-retry.mjs",
    suitePath("test/ci/suites/a-hung-coverage-test-fails-by-name.test.ts"),
    "test/helpers/operator-agent-corpus.ts",
    suitePath("test/operator-agent-gets-read-the-read-model.test.ts"),
  ];
  if (coverageShardEdges.some((edge) => changedSet.has(edge))) {
    for (const cited of [
      "test/a-truncated-child-coverage-report-does-not-fail-an-all-pass-shard.test.ts",
      "test/an-empty-coverage-file-retries-the-shard-not-fails-it.test.ts",
    ]) {
      const suite = suitePath(cited);
      if (input.files.has(suite)) pathReaders.push(suite);
    }
  }
  const nowViewRederives = suitePath("test/now-view-rederives-only-dirtied-tasks.test.ts");
  const nowViewRederivesEdges = [
    "src/lib/read-model-db.ts",
    suitePath("test/read-model-readers-never-contend-with-the-writer.test.ts"),
  ];
  if (input.files.has(nowViewRederives) && files.some((f) => nowViewRederivesEdges.includes(f))) {
    pathReaders.push(nowViewRederives);
  }
  const promptRender = suitePath("test/prompt-render.test.ts");
  const promptRenderEdges = [
    "src/lib/prompt-render.ts",
    "src/run-task.ts",
    suitePath("test/the-prerequisite-split-contract-has-no-optional-seam.test.ts"),
  ];
  if (input.files.has(promptRender) && files.some((f) => promptRenderEdges.includes(f))) {
    pathReaders.push(promptRender);
  }
  // The prerequisite contract suite was missed for these parked-PR remedy changes.
  const prerequisiteSplit = suitePath("test/the-prerequisite-split-contract-has-no-optional-seam.test.ts");
  const prerequisiteSplitEdges = [
    "src/lib/parked-pr-remedy.ts",
    "src/lib/sweep.ts",
    suitePath("test/sweep/a-pr-whose-only-red-main-fixed-takes-main-before-a-rebuild.test.ts"),
  ];
  if (input.files.has(prerequisiteSplit) && prerequisiteSplitEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(prerequisiteSplit);
  }
  // W1-T17401: test/triage.test.ts was missed again after its narrow edge merged (#22791). Every recorded edge, whole.
  const triageSuite = suitePath("test/triage.test.ts");
  const triageEdges = [
    "src/lib/task-id-reservation.ts",
    "src/cli/commands/sweep.ts",
    "src/lib/daemon.ts",
    "src/lib/sweep.ts",
    "src/lib/parked-pr-remedy.ts",
    "src/lib/branch-reaper.ts",
    "src/run-task.ts",
    suitePath("test/a-remote-task-reservation-never-crosses-the-allocation-ceiling.test.ts"),
    suitePath("test/plan/a-prefixed-w1-mint-ignores-the-burned-sentinel-at-the-allocation-bound.test.ts"),
    suitePath("test/daemon/a-light-pass-that-is-still-running-names-what-it-waits-on.test.ts"),
    suitePath("test/sweep/a-held-rebuild-landing-claims-only-records-in-its-tree.test.ts"),
    suitePath("test/github/a-branch-inside-a-pr-is-reaped-as-that-prs-head.test.ts"),
    suitePath("test/the-fleet-reviews-plan-prs-on-a-console-product-repository.test.ts"),
  ];
  if (input.files.has(triageSuite) && files.some((f) => triageEdges.includes(f))) {
    pathReaders.push(triageSuite);
  }
  // W1-T8471: a coverage shard failed on this suite (run 38231421366, PR #11044) and the narrow selector missed it.
  const repoLayoutSuite = suitePath("test/repo-layout.test.ts");
  const repoLayoutSuiteEdges = [
    "src/lib/daemon.ts",
    "src/lib/loop-stall-profiler.ts",
    "src/lib/read-plane.ts",
    suitePath("test/an-unattributed-loop-stall-is-profiled-live.test.ts"),
  ];
  if (input.files.has(repoLayoutSuite) && files.some((f) => repoLayoutSuiteEdges.includes(f))) {
    pathReaders.push(repoLayoutSuite);
  }
  // W1-T7475: a coverage shard failed on this suite at 49b4c36c and the narrow selector missed it.
  const redBranchStrike = suitePath("test/a-red-branch-behind-its-base-spends-a-strike-first.test.ts");
  const redBranchStrikeEdges = [
    "src/lib/sweep.ts",
    suitePath("test/the-sweep-reads-a-glossed-diff-coverage-line.test.ts"),
  ];
  if (input.files.has(redBranchStrike) && files.some((f) => redBranchStrikeEdges.includes(f))) {
    pathReaders.push(redBranchStrike);
  }
  // W1-T4894: a coverage shard failed on this suite (run 36693671413, PR #7998) and the narrow selector missed it.
  const wallClockBound = suitePath("test/a-wall-clock-bound-declares-itself.test.ts");
  const wallClockBoundEdges = [
    "src/lib/board.ts",
    "src/lib/github-transport.ts",
    "src/lib/serve.ts",
    "src/lib/status.ts",
    suitePath("test/board-github-off-loop.test.ts"),
  ];
  if (input.files.has(wallClockBound) && files.some((f) => wallClockBoundEdges.includes(f))) {
    pathReaders.push(wallClockBound);
  }
  // W1-T7763: a coverage shard failed on this suite (run 38063468054, PR #10671) and the narrow selector missed it.
  const refusalAmendment = suitePath("test/a-worker-refusal-becomes-a-plan-amendment.test.ts");
  const refusalAmendmentEdges = [
    "src/lib/in-tree-budget.ts",
    "src/lib/plan-pr-emitter.ts",
    suitePath("test/a-starved-plan-pr-preflight-leg-times-out-and-is-asked-again.test.ts"),
  ];
  if (input.files.has(refusalAmendment) && files.some((f) => refusalAmendmentEdges.includes(f))) {
    pathReaders.push(refusalAmendment);
  }
  const cappedRepair = suitePath("test/a-capped-pr-exhausts-repair-before-it-reaches-a-human.test.ts");
  const cappedRepairEdges = [
    "src/lib/in-tree-budget.ts",
    "src/lib/plan-pr-emitter.ts",
    suitePath("test/a-starved-plan-pr-preflight-leg-times-out-and-is-asked-again.test.ts"),
  ];
  if (input.files.has(cappedRepair) && files.some((f) => cappedRepairEdges.includes(f))) {
    pathReaders.push(cappedRepair);
  }
  // A coverage shard failed on this suite (run 41111628169, PR #15805) and the narrow selector missed it. The
  // suite drives scripts/openweight-probe.mjs, which reaches worker-provider's tool boundary, not a symbol it names.
  const openWeightProbe = suitePath("test/openweight-probe.test.ts");
  const openWeightProbeEdges = ["src/lib/worker-provider.ts", "scripts/openweight-probe.mjs"];
  if (input.files.has(openWeightProbe) && files.some((f) => openWeightProbeEdges.includes(f))) {
    pathReaders.push(openWeightProbe);
  }
  // W1-T4952: a coverage shard failed on this suite (run 36747569062, PR #8110) and the narrow selector missed it.
  const statusJsonDeadline = suitePath("test/status-json-deadline.test.ts");
  const statusJsonDeadlineEdges = [
    "docs/dep-review.md",
    "src/lib/dep-review.ts",
    "src/run-task.ts",
    suitePath("test/dep-review.test.ts"),
  ];
  if (input.files.has(statusJsonDeadline) && files.some((f) => statusJsonDeadlineEdges.includes(f))) {
    pathReaders.push(statusJsonDeadline);
  }
  // W1-T7703: a coverage shard failed on this suite (run 38051864963, PR #10627) and the narrow selector missed it.
  const costOfDelay = suitePath("test/new-work-is-ordered-by-cost-of-delay.test.ts");
  const costOfDelayEdges = [
    "src/lib/test-gardener.ts",
    suitePath("test/a-duration-adoption-waits-for-the-noise-to-settle.test.ts"),
    suitePath("test/the-test-gardener-adopts-the-coverage-duration-ledger.test.ts"),
    suitePath("test/the-test-suite-tends-itself.test.ts"),
  ];
  if (input.files.has(costOfDelay) && files.some((f) => costOfDelayEdges.includes(f))) {
    pathReaders.push(costOfDelay);
  }
  // W1-T9275: recorded miss on coverage run 38438103359, PR #11434.
  const shardSizing = suitePath("test/every-lint-pass-sizes-a-shard-by-its-own-slug.test.ts");
  const shardSizingEdges = [
    "docs/review-gate.md",
    "src/lib/companion-paths.ts",
    suitePath("test/a-test-helper-is-the-concern-its-suites-accompany.test.ts"),
    suitePath("test/the-one-concern-arm-never-adopted-the-shared-table.test.ts"),
  ];
  if (input.files.has(shardSizing) && files.some((f) => shardSizingEdges.includes(f))) {
    pathReaders.push(shardSizing);
  }
  const ciFrictionFileAdmission = suitePath("test/ci-friction-remedies-file-admission.test.ts");
  const ciFrictionFileAdmissionEdges = [
    "src/lib/prompt-render.ts",
    suitePath("test/check-reviewer-unmet.test.ts"),
  ];
  if (input.files.has(ciFrictionFileAdmission) && files.some((f) => ciFrictionFileAdmissionEdges.includes(f))) {
    pathReaders.push(ciFrictionFileAdmission);
  }
  // W1-T9614: recorded miss on coverage run 38695464139, PR #11951.
  const proofFailureFix = suitePath("test/a-reviewer-only-proof-failure-reaches-the-fix-worker.test.ts");
  const proofFailureFixEdges = [
    "src/lib/proofExecutor.ts",
    "src/lib/review.ts",
    suitePath("test/proof-failure-tail-bounded-redacted.test.ts"),
    suitePath("test/proof-failure-tail-recorded-on-verdict.test.ts"),
  ];
  if (input.files.has(proofFailureFix) && files.some((f) => proofFailureFixEdges.includes(f))) {
    pathReaders.push(proofFailureFix);
  }
  // W1-T9511: recorded miss on coverage run 38608353967, PR #11748.
  const envNames = suitePath("test/every-env-name-a-source-file-reads-is-registered.test.ts");
  const envNamesEdges = [
    "src/lib/board-worker.ts",
    "src/lib/child-entry-argv.ts",
    "src/lib/read-model-slow-lane.ts",
    "src/lib/read-model-worker.ts",
    "src/lib/serve.ts",
    "src/lib/status.ts",
    "src/lib/worker-heaps.ts",
    suitePath("test/serve-starts-its-workers-from-current-worker-bundles.test.ts"),
    // W1-T18961: missed again; the census reads every tracked src/**/*.ts, so any src change selects it.
    "scripts/write-only-ledger-step-baseline.json",
  ];
  if (input.files.has(envNames) && (changedSrcTypeScript || files.some((f) => envNamesEdges.includes(f)))) {
    pathReaders.push(envNames);
  }
  // W1-T10546: recorded miss on coverage run 40056042457, PR #13876.
  const infrastructureRerun = suitePath("test/a-plan-only-pr-red-only-on-a-ci-infrastructure-step-is-re-run.test.ts");
  const infrastructureRerunEdges = [
    "src/lib/sweep.ts",
    suitePath("test/a-stalled-pr-stage-is-named-by-the-reason-it-kept-repeating.test.ts"),
  ];
  if (input.files.has(infrastructureRerun) && files.some((f) => infrastructureRerunEdges.includes(f))) {
    pathReaders.push(infrastructureRerun);
  }
  // W1-T10644: recorded miss on coverage run 40212330452, PR #14196.
  const cancelledCheckRequeue = suitePath("test/a-plan-only-pr-requeues-its-cancelled-check.test.ts");
  const cancelledCheckRequeueEdges = [
    "src/lib/sweep.ts",
    suitePath("test/a-superseded-runs-rerun-never-overrides-the-newest-run.test.ts"),
  ];
  if (input.files.has(cancelledCheckRequeue) && cancelledCheckRequeueEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(cancelledCheckRequeue);
  }
  // W1-T13160 and W1-T13161: the same sweep edges missed both suites in the narrow arm.
  const sweepEdges = [
    "src/lib/sweep.ts",
    suitePath("test/sweep/flow-other-not-positively-mergeable.test.ts"),
  ];
  if (sweepEdges.some((edge) => changedSet.has(edge))) {
    for (const path of [
      "test/escalation-retirability.test.ts",
      "test/sweep/a-pull-request-that-needs-operator-input-is-never-parked.test.ts",
    ]) {
      const suite = suitePath(path);
      if (input.files.has(suite)) pathReaders.push(suite);
    }
  }
  // Coverage recovery runs the retry wrapper in a child process. Keep the recorded shard inputs
  // together so a change to the wrapper, shard configuration, or a neighboring fixture runs it.
  const coverageRecovery = suitePath("test/a-coverage-recovery-never-greens-a-failing-run.test.ts");
  const coverageRecoveryEdges = [
    ".github/workflows/ci.yml",
    "scripts/test-tier-manifest.mjs",
    "scripts/test-with-retry.mjs",
    suitePath("test/ci/suites/a-hung-coverage-test-fails-by-name.test.ts"),
    "test/helpers/operator-agent-corpus.ts",
    suitePath("test/operator-agent-gets-read-the-read-model.test.ts"),
  ];
  if (input.files.has(coverageRecovery) && coverageRecoveryEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(coverageRecovery);
  }
  // W1-T15719: a coverage shard miss on the cross-provider review pairing suite was not
  // recovered by its retry. Keep the ledger-union producer and its regression suite together.
  const crossProviderReview = suitePath("test/review/a-live-review-is-paired-with-a-shadow-review-on-the-other-provider.test.ts");
  const crossProviderReviewEdges = [
    "src/lib/ledger-union.ts",
    suitePath("test/ledger/a-union-stream-answers-a-stored-rotation-unopened.test.ts"),
  ];
  if (input.files.has(crossProviderReview) && crossProviderReviewEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(crossProviderReview);
  }
  // W1-T16324: a coverage shard miss in the review wait path was not recovered by its retry.
  // Keep that regression suite selected for each recorded producer and consumer edge.
  const greenPullRequestReview = suitePath("test/review/a-green-pull-request-waiting-for-review-starts-before-a-new-worker.test.ts");
  const greenPullRequestReviewEdges = [
    "src/lib/review-sticky-provider.ts",
    "src/lib/reviewer-model-incidents.ts",
    "src/lib/sweep.ts",
    "src/lib/worker-provider.ts",
    "src/lib/worker.ts",
    suitePath("test/review/a-diverged-reviewer-model-serves-no-code-pr-review.test.ts"),
  ];
  if (input.files.has(greenPullRequestReview) && greenPullRequestReviewEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(greenPullRequestReview);
  }
  // W1-T16323: keep the review-admission flow suite on the edges missed by the coverage shadow.
  const reviewFlow = suitePath("test/flow-awaiting-review-checks-green-review-never-posted.test.ts");
  const reviewFlowEdges = [
    "src/lib/review-sticky-provider.ts",
    "src/lib/reviewer-model-incidents.ts",
    "src/lib/sweep.ts",
    "src/lib/worker-provider.ts",
    "src/lib/worker.ts",
    suitePath("test/review/a-diverged-reviewer-model-serves-no-code-pr-review.test.ts"),
  ];
  if (input.files.has(reviewFlow) && reviewFlowEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(reviewFlow);
  }
  // W1-T16231: coverage run 47653127259 missed the staleness clock scan and its retry did not recover.
  // Keep its regression suite selected for each recorded review-path edge.
  const stalenessClockScan = suitePath("test/ci/gates/every-fixture-the-staleness-scan-listed-ages-from-the-clock.test.ts");
  const stalenessClockScanEdges = [
    "src/cli/commands/review.ts",
    "src/lib/review.ts",
    suitePath("test/review/a-review-the-reclaim-aborted-posts-no-pending-and-stops-its-proofs.test.ts"),
  ];
  if (input.files.has(stalenessClockScan) && stalenessClockScanEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(stalenessClockScan);
  }
  // W1-T15753: coverage run 46850988584 recorded a floor miss that its retry did not recover.
  // The importer-map census reads these inputs as a group, including package import aliases.
  const mutationImporterMap = suitePath("test/ci/gates/the-mutation-importer-map-sees-package-import-aliases.test.ts");
  const mutationImporterMapEdges = [
    "scripts/write-only-ledger-step-baseline.json",
    "src/cli/commands/review.ts",
    "src/cli/commands/sweep.ts",
    "src/lib/ledger-steps.ts",
    "src/lib/review-shadow-pairs.ts",
    "src/lib/sweep.ts",
    "src/run-task.ts",
    suitePath("test/an-explicit-plan-lint-retry-request-drives-one-bounded-review.test.ts"),
    suitePath("test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts"),
  ];
  if (input.files.has(mutationImporterMap) && mutationImporterMapEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(mutationImporterMap);
  }
  // W1-T16365: repeated shard misses showed that this audit follows several recorded dependency groups.
  // Keep every exercised edge structural so source, docs, and test changes all select the audit.
  const daemonLoopSyncSpawn = suitePath("test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts");
  const daemonLoopSyncSpawnEdges = [
    "docs/cli-reference.md",
    "docs/operator-guide.md",
    "src/lib/bakeoff-trigger.ts",
    "src/lib/cash-invoice-reconcile.ts",
    "src/cli/commands/review.ts",
    "src/cli/commands/run-task-verb.ts",
    "src/lib/arm-auto-merge.ts",
    "src/lib/gh-read-broker.ts",
    "src/lib/review.ts",
    "src/lib/status.ts",
    "src/lib/task-dispatch-hold.ts",
    "src/lib/tick-read-worker.ts",
    "src/lib/untasked-review.ts",
    "test/arm-outcome-five-sites.test.ts",
    "test/github/a-held-tasks-pr-is-not-mergeable-until-the-operator-releases-it.test.ts",
    "test/github/every-arm-lane-reads-the-task-hold-before-it-arms.test.ts",
    "test/retro-prepublish-validation.test.ts",
    "test/review.test.ts",
    "test/verdict-calibration-join-fraction.test.ts",
    "scripts/write-only-ledger-step-baseline.json",
    "src/lib/redesign-gardener.ts",
    "test/gardeners/the-redesign-architect-reads-ops-catalog-refusal-holds.test.ts",
    "src/lib/drain.ts",
    "src/lib/sweep.ts",
    "test/dispatch/an-expedited-task-is-admitted-past-the-wip-hold.test.ts",
    "src/cli/commands/fix.ts",
    "src/lib/fix-round-rename-dodge.ts",
    "src/lib/gate-gardener.ts",
    "test/fix-lane/a-fix-round-that-renames-a-regex-matched-symbol-is-refused-before-push.test.ts",
    "src/lib/refusal-amendment.ts",
    "test/fix-lane/a-new-path-scope-refusal-becomes-a-plan-amendment.test.ts",
    "src/lib/inbox-bakeoff.ts",
    "src/lib/worker-provider.ts",
    "test/routing/an-interrupted-bakeoff-that-spent-nothing-is-requeued.test.ts",
    "test/routing/the-deployment-bake-off-runs-from-the-cadence.test.ts",
    "src/lib/compaction.ts",
    "src/lib/garden-registry.ts",
    "src/lib/papercuts.ts",
    "src/lib/plan.ts",
    "src/lib/worker.ts",
    "test/gardeners/a-gardener-that-files-a-new-task-reserves-its-id-for-the-sealed-landing.test.ts",
    "test/gardeners/every-machine-shard-generator-passes-the-changed-task-plan-lint.test.ts",
    "test/ledger/a-worker-reports-the-tool-friction-it-hit.test.ts",
    "test/fix-lane/a-fix-round-refreshes-when-main-already-fixes-the-red.test.ts",
    "src/run-task.ts",
    suitePath("test/help-renders-a-summary-not-a-paragraph.test.ts"),
    suitePath("test/routing/an-open-weight-lead-waits-for-a-reconciled-invoice.test.ts"),
  ];
  if (input.files.has(daemonLoopSyncSpawn) && daemonLoopSyncSpawnEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(daemonLoopSyncSpawn);
  }
  // W1-T13718: a coverage shard failure on this suite, which its retry did not recover, was missed.
  const triagePlanDeps = suitePath("test/triage-plan-deps-seam.test.ts");
  const triagePlanDepsEdges = [
    "src/lib/github-http-read.ts",
    "src/lib/github-transport.ts",
    suitePath("test/github/a-repeated-github-read-sends-its-etag.test.ts"),
    suitePath("test/github/an-unchanged-github-read-costs-none-of-the-rate-limit.test.ts"),
    suitePath("test/github/daemon-github-reads-share-one-in-process-client.test.ts"),
  ];
  if (input.files.has(triagePlanDeps) && triagePlanDepsEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(triagePlanDeps);
  }
  // The daemon-loop walk scans all tracked src TypeScript and follows function names across files.
  // Even a file with no import connection to the daemon can change the census.
  const syncGitLeaf = suitePath("test/no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts");
  const walksDaemonSource = directImports.get(syncGitLeaf)?.has("test/helpers/daemon-loop-walk.ts");
  // Retain the original edge and cover the non-source companions of the recorded misses.
  const syncGitLeafCompanions = [
    "src/run-task.ts",
    "docs/proof-dialect.md",
    "scripts/write-only-ledger-step-baseline.json",
    suitePath("test/deploy-run-freshness-exempt.test.ts"),
    suitePath("test/fix-lane/a-fix-round-never-edits-source-to-answer-a-base-inherited-red-step.test.ts"),
    suitePath("test/learning/a-fix-round-records-the-learnings-its-failure-would-match.test.ts"),
    suitePath("test/a-main-repair-pr-carries-a-dispatcher-written-acceptance-block.test.ts"),
    suitePath("test/a-main-repair-proof-is-the-red-suite-never-a-comment-line.test.ts"),
    suitePath("test/a-red-main-repairs-itself-fix-pr-then-revert-pr.test.ts"),
    suitePath("test/check-proof-base.test.ts"),
    suitePath("test/proof-grammar.test.ts"),
    suitePath("test/review/a-repair-proof-that-passes-at-the-base-is-replaced.test.ts"),
    suitePath("test/review/a-grep-proof-may-target-a-tracked-extensionless-file.test.ts"),
    suitePath("test/worker/a-build-without-its-data-stops-instead-of-inventing-it.test.ts"),
  ];
  if (input.files.has(syncGitLeaf) &&
      ((walksDaemonSource && changedSrcTypeScript) || syncGitLeafCompanions.some((edge) => changedSet.has(edge)))) {
    pathReaders.push(syncGitLeaf);
  }
  const daemonClosure = suitePath("test/the-daemon-is-stale-only-when-its-own-closure-changed.test.ts");
  const daemonClosureEdges = [
    "src/cli/commands/fix.ts",
    "src/lib/fix-round-rename-dodge.ts",
    "src/lib/gate-gardener.ts",
    suitePath("test/fix-lane/a-fix-round-that-renames-a-regex-matched-symbol-is-refused-before-push.test.ts"),
  ];
  if (input.files.has(daemonClosure) && daemonClosureEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(daemonClosure);
  }
  const mergeTimeVerdict = suitePath("test/gardeners/the-merge-time-verdict-counts-learnings-reach-and-house-layout.test.ts");
  const mergeTimeVerdictEdges = [
    "src/lib/serve-read-deadline.ts",
    "src/lib/serve.ts",
    suitePath("test/console-api/serve/a-serve-read-past-its-deadline-is-ledgered-late-and-answered-stale-in-enforce.test.ts"),
  ];
  if (input.files.has(mergeTimeVerdict) && mergeTimeVerdictEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(mergeTimeVerdict);
  }
  const issueGarden = suitePath("test/a-managed-repo-runs-the-issue-garden-in-shadow.test.ts");
  const issueGardenEdges = [
    "src/lib/flow-gardener.ts",
    "src/lib/garden-registry.ts",
    "src/run-task.ts",
    suitePath("test/gardeners/the-flow-garden-runs-on-every-managed-repo-in-shadow.test.ts"),
  ];
  if (input.files.has(issueGarden) && issueGardenEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(issueGarden);
  }
  const codexSolSuite = suitePath("test/routing/the-codex-sol-seats-lead-with-gpt-6-2-sol.test.ts");
  const codexSolEdges = [
    `${STATE_DIR}/mounts.yaml`,
    "src/lib/cash-responses.ts",
    "src/lib/inbox-bakeoff.ts",
    "src/lib/worker-provider.ts",
    "src/lib/worker.ts",
    suitePath("test/a-cash-deployment-is-priced-shaped-and-bounded.test.ts"),
    suitePath("test/routing/terra61-router-switch.test.ts"),
  ];
  if (input.files.has(codexSolSuite) && codexSolEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(codexSolSuite);
  }
  // The serve suite exercises inbox routes through the assembled server.
  // Keep it in the narrow selection for the inbox changes that shadow CI missed.
  const serveSuite = suitePath("test/serve.test.ts");
  const serveInboxTestEdges = [
    "test/a-decline-can-be-taken-back.test.ts",
    "test/a-drafted-absence-proof-is-refused-at-the-ratify-floor.test.ts",
    "test/a-drafted-task-is-linted-with-the-push-floors-repo-facts.test.ts",
    "test/a-drafted-task-raised-to-risk-high-declares-its-band.test.ts",
    "test/a-failed-approve-tears-down-only-the-worktree-it-added.test.ts",
    "test/a-joining-approve-cuts-its-own-worktree.test.ts",
    "test/a-placeholder-draft-never-reaches-a-ratify-pr.test.ts",
    "test/a-ratification-draft-is-refused-before-it-reaches-ci.test.ts",
    "test/a-ratification-draft-names-only-paths-the-tree-holds.test.ts",
    "test/a-ratified-follow-up-carries-its-own-words.test.ts",
    "test/a-retired-tasks-proposal-cannot-be-ratified.test.ts",
    "test/adoption-debt-becomes-a-proposal.test.ts",
    "test/an-inbox-draft-is-linted-with-the-plan-pr-preflights-options.test.ts",
    "test/an-inbox-gardener-retires-only-proven-terminal-asks.test.ts",
    "test/approvals-land-in-one-pull-request.test.ts",
    "test/approve-files-a-shard-not-the-monolith.test.ts",
    "test/board-review-proposal-lifecycle.test.ts",
    "test/console-read-routes-share-the-serve-plan.test.ts",
    "test/every-lane-locks-its-worktree-before-adding-it.test.ts",
    "test/github-transport.test.ts",
    "test/inbox-approve-mint.test.ts",
    "test/inbox-approve.test.ts",
    "test/inbox-deps-unobservable.test.ts",
    "test/inbox-registry-atomic.test.ts",
    "test/inbox.test.ts",
    "test/inbox/inbox-feedback-response-causal-link.test.ts",
    "test/legacy-board-review-proposals-can-retire.test.ts",
    "test/live-write-guard-command-sites.test.ts",
    "test/panel-graph.test.ts",
    "test/proof-debt-becomes-a-proposal.test.ts",
    "test/the-console-inbox-can-decline-a-proposal.test.ts",
    "test/the-draft-lint-refuses-a-directory-as-a-files-entry.test.ts",
    "test/the-inbox-is-classified-once-per-change.test.ts",
  ];
  if (input.files.has(serveSuite) &&
      (changedSet.has("src/lib/inbox.ts") || serveInboxTestEdges.some((edge) => changedSet.has(suitePath(edge))))) {
    pathReaders.push(serveSuite);
  }
  // Keep the routing-policy estimate regression in both arms for the recorded review/sweep edges.
  const routingPolicyEstimate = suitePath("test/routing/the-fleet-estimates-each-routing-policy-from-logged-probabilities.test.ts");
  const routingPolicyEstimateEdges = [
    "src/cli/commands/review.ts",
    "src/cli/commands/sweep.ts",
    "src/lib/sweep.ts",
    "src/lib/tick-read-worker.ts",
    suitePath("test/review-status-pending.test.ts"),
    suitePath("test/review/a-dead-owner-proof-holds-only-against-a-live-replacement.test.ts"),
    suitePath("test/sweep/a-dead-review-claim-is-rerun-while-checks-are-pending.test.ts"),
  ];
  if (input.files.has(routingPolicyEstimate) && routingPolicyEstimateEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(routingPolicyEstimate);
  }
  // Keep the fix progress-failure regression in both arms for the recorded config/drain/sweep edges.
  const fixProgressFailure = suitePath("test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts");
  const fixProgressFailureEdges = [
    "src/lib/config-gardener.ts",
    "src/lib/drain.ts",
    "src/lib/sweep.ts",
    suitePath("test/dispatch/an-expedited-task-is-admitted-past-the-wip-hold.test.ts"),
    suitePath("test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts"),
    suitePath("test/gardeners/the-config-gardener-reads-the-same-steps-once-gather-runs-owns-its-list.test.ts"),
    suitePath("test/the-config-garden-step-check-makes-one-inventory-at-a-time.test.ts"),
  ];
  if (input.files.has(fixProgressFailure) && fixProgressFailureEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(fixProgressFailure);
  }
  // W1-T16062: the coverage shard missed the plan base-reader suite on both recorded proof edges.
  const planBaseReader = suitePath("test/plan/plan-base-reader.test.ts");
  const planBaseReaderEdges = [
    "src/lib/task-linter.ts",
    suitePath("test/plan/a-grep-proof-on-a-bare-identifier-must-name-its-call.test.ts"),
  ];
  if (input.files.has(planBaseReader) && planBaseReaderEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(planBaseReader);
  }
  // W1-T16290: keep the inbox draft bake-off selected for both recorded plan-loader edges.
  const inboxBakeoff = suitePath("test/the-inbox-draft-lead-is-chosen-by-a-bake-off.test.ts");
  const inboxBakeoffEdges = [
    "src/lib/plan.ts",
    suitePath("test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts"),
  ];
  if (input.files.has(inboxBakeoff) && inboxBakeoffEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(inboxBakeoff);
  }
  // W1-T15375: keep the scout's healed-tree regression with the recorded reviewer-health changes.
  const healedTreeUnavailable = suitePath("test/worker/run-task/scout-reviewer-healed-tree-unavailable.test.ts");
  const healedTreeUnavailableEdges = [
    "src/lib/reviewer-health.ts",
    suitePath("test/review/a-regression-blame-names-a-merge-that-matches-the-failure.test.ts"),
    suitePath("test/review/a-reviewer-regression-heals-itself.test.ts"),
  ];
  if (input.files.has(healedTreeUnavailable) && healedTreeUnavailableEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(healedTreeUnavailable);
  }
  const opsGateMover = suitePath("test/plan/the-mover-leaves-out-a-record-the-ops-gate-would-refuse.test.ts");
  const opsGateMoverEdges = [
    "src/lib/plan.ts",
    suitePath("test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts"),
  ];
  if (input.files.has(opsGateMover) && opsGateMoverEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(opsGateMover);
  }
  // W1-T16730: keep the wall-clock child-timeout census selected for each recorded edge.
  const wallClockChild = suitePath("test/no-daemon-loop-path-arms-a-wall-clock-child-timeout.test.ts");
  const wallClockChildEdges = [
    "scripts/write-only-ledger-step-baseline.json",
    "src/cli/commands/fix.ts",
    "src/cli/commands/run-task-verb.ts",
    "src/run-task.ts",
    "test/a-commit-names-the-assignment-that-wrote-it.test.ts",
    "test/a-conflict-marker-never-reaches-a-commit.test.ts",
    "test/a-fix-commit-cannot-land-on-a-moved-branch.test.ts",
    "test/a-fix-round-may-add-its-own-registry-row.test.ts",
    "test/a-merge-conflict-round-merges-the-current-main.test.ts",
    "test/a-new-test-is-committed-through-the-subpath-alias.test.ts",
    "test/a-round-that-changed-nothing-is-not-a-missing-commit-line.test.ts",
    "test/a-worker-may-add-the-test-its-proof-names.test.ts",
    "test/a-writer-that-cannot-resume-still-names-its-commit.test.ts",
    "test/an-unresolved-conflict-outside-the-declared-paths-is-a-named-refusal.test.ts",
    "test/harness-commit-refusal-retry.test.ts",
    "test/retro-cash-divert.test.ts",
    "test/review-provider-provenance.test.ts",
    "test/the-harness-commits-for-a-worker-with-no-shell.test.ts",
    "test/worker/a-harness-commit-that-changes-a-doc-carries-a-fresh-docs-index.test.ts",
    "test/worker/run-task/a-fix-lane-commit-body-never-carries-an-over-long-line.test.ts",
  ];
  if (input.files.has(wallClockChild) && wallClockChildEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(wallClockChild);
  }
  // W1-T17387: the triage-claim suite was missed again after its narrow edge merged. Select it
  // structurally for every source file its subjects import directly (one hop from the modules it loads),
  // and keep the recorded edges, including their tests, as a floor when the graph is incomplete.
  const triageClaim = suitePath("test/the-triage-claim-runs-git-off-the-daemon-loop.test.ts");
  const triageClaimEdges = [
    "src/lib/task-id-reservation.ts",
    "src/cli/commands/sweep.ts",
    "src/lib/daemon.ts",
    "src/lib/sweep.ts",
    "src/lib/parked-pr-remedy.ts",
    "src/lib/branch-reaper.ts",
    "src/run-task.ts",
    suitePath("test/a-remote-task-reservation-never-crosses-the-allocation-ceiling.test.ts"),
    suitePath("test/plan/a-prefixed-w1-mint-ignores-the-burned-sentinel-at-the-allocation-bound.test.ts"),
    suitePath("test/daemon/a-light-pass-that-is-still-running-names-what-it-waits-on.test.ts"),
    suitePath("test/sweep/a-held-rebuild-landing-claims-only-records-in-its-tree.test.ts"),
    suitePath("test/github/a-branch-inside-a-pr-is-reaped-as-that-prs-head.test.ts"),
    suitePath("test/the-fleet-reviews-plan-prs-on-a-console-product-repository.test.ts"),
  ];
  // The src/ modules `suite` imports, and the src/ modules those import.
  const twoSrcHops = (suite: string): Set<string> => {
    const hop = new Set<string>();
    for (const first of directImports.get(suite) ?? []) {
      if (!first.startsWith("src/")) continue;
      hop.add(first);
      for (const second of directImports.get(first) ?? []) if (second.startsWith("src/")) hop.add(second);
    }
    return hop;
  };
  if (input.files.has(triageClaim)) {
    const hop = twoSrcHops(triageClaim);
    if (files.some((f) => hop.has(f) || triageClaimEdges.includes(f))) pathReaders.push(triageClaim);
  }
  // W1-T17286: the diff-coverage strike suite was missed again after its narrow edge merged (#22714). Select it
  // for the src/ modules it loads and their direct imports; its recorded edges stay in scripts/selector-edges/.
  const coverageStrike = suitePath("test/a-diff-coverage-red-on-the-prs-own-lines-takes-a-strike-not-a-refresh.test.ts");
  const coverageStrikeHop = twoSrcHops(coverageStrike);
  if (files.some((f) => coverageStrikeHop.has(f))) pathReaders.push(coverageStrike);
  const moverRemoval = suitePath("test/review/a-verified-mover-removal-is-admitted-and-every-other-move-shape-fails-closed.test.ts");
  const moverRemovalEdges = [
    "src/lib/ledger.ts",
    "src/lib/plan-task-move.ts",
    suitePath("test/plan/an-in-flight-catalog-move-that-stalls-is-reported.test.ts"),
  ];
  if (input.files.has(moverRemoval) && moverRemovalEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(moverRemoval);
  }
  // W1-T16279: keep the draft final-message regression selected for both recorded plan edges.
  const draftFinalMessage = suitePath("test/inbox/the-draft-lane-reads-one-final-message.test.ts");
  const draftFinalMessageEdges = [
    "src/lib/plan.ts",
    suitePath("test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts"),
  ];
  if (input.files.has(draftFinalMessage) && draftFinalMessageEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(draftFinalMessage);
  }
  // W1-T16458: the hand-filing destination suite was missed by a coverage shard retry on these
  // plan catalog edges; it exercises plan destinations through a child CLI, not an import edge.
  const handFilingDestination = suitePath("test/worker/run-task/a-hand-filing-follows-the-plan-destination.test.ts");
  const handFilingDestinationEdges = [
    "scripts/plan-reader-catalog-baseline.json",
    "src/lib/plan.ts",
    suitePath("test/plan/a-satellite-plans-core-records-resolve-their-dependencies-in-the-core-catalog.test.ts"),
  ];
  if (input.files.has(handFilingDestination) && handFilingDestinationEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(handFilingDestination);
  }
  const shadowInstanceSafety = suitePath("test/shadow-instance-safety.test.ts");
  const shadowInstanceSafetyEdges = [
    "src/lib/arm-auto-merge.ts",
    suitePath("test/github/a-pr-is-not-armed-on-ci-that-missed-mains-change-to-its-own-files.test.ts"),
  ];
  if (input.files.has(shadowInstanceSafety) && shadowInstanceSafetyEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(shadowInstanceSafety);
  }
  // The instance-pause suite drives the CLI in a child; these intervention edges escaped the graph.
  const instancePause = suitePath("test/a-pause-holds-only-the-instance-it-targets.test.ts");
  const instancePauseEdges = [
    "src/lib/operator-interventions.ts",
    "src/lib/sre-lane.ts",
    "src/run-task.ts",
    suitePath("test/inbox/a-cli-control-verb-counts-as-an-intervention-only-when-it-ran.test.ts"),
  ];
  if (input.files.has(instancePause) && instancePauseEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(instancePause);
  }
  // W1-T16753: a coverage shard missed the spawn-guard suite on these recorded edges; its src/ walk joins only narrow.
  const spawnGuard = suitePath("test/spawn-guard.test.ts");
  const spawnGuardEdges = [
    "docs/cli-reference.md",
    "src/lib/fix-lineage-replay.ts",
    "src/run-task.ts",
    suitePath("test/fix-lane/a-failed-review-fix-replays-in-sealed-lineage-arms.test.ts"),
  ];
  if (input.files.has(spawnGuard) && spawnGuardEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(spawnGuard);
  }
  // W1-T16905: a coverage shard missed the fix-arm learning suite on these recorded edges, which it does not import.
  const fixArmsLearn = suitePath("test/fix-lane/fix-arms-learn-by-kind-of-red-round-and-pr.test.ts");
  const fixArmsLearnEdges = ["src/lib/affected-suites.ts", suitePath("test/the-affected-suite-selector-runs-in-shadow.test.ts")];
  if (input.files.has(fixArmsLearn) && fixArmsLearnEdges.some((edge) => changedSet.has(edge))) {
    pathReaders.push(fixArmsLearn);
  }
  const recent = input.recentFailures ?? [];
  for (const s of pathReaders) pick(s, "reads a changed file by path");
  // W1-T18546: a path a suite names relative to itself is no edge of the import graph, so the walk above missed it.
  for (const s of pathNamers) pick(s, "names a changed file by path");
  // W1-T6084: the OBSERVED readers and census readers, beside the source-text rules above (which still
  // run: a suite whose reads happen in a spawned child, or through `git ls-files`, leaves no record).
  const observed = new Set<string>();
  const notes: string[] = [];
  if (map !== undefined) {
    const spawners = files.some((f) => READ_MAPPED.test(f) && mapFor(f)) ? spawningSuites(input.files) : new Set<string>();
    const since = new Set(input.readMap!.drift.changedSinceMap);
    const known = new Set(map.suites);
    const unknown = new Set([...map.unknownDescriptorSuites, ...spawners]);
    for (const f of files) {
      if (SUITE.test(f) || mapFor(f) === undefined) continue;
      const { readers, listers } = readMapReaders(map, f);
      for (const s of readers) {
        observed.add(s);
        pick(s, `read ${f} (read map)`);
      }
      for (const { suite, dir } of listers) {
        observed.add(suite);
        pick(suite, `listed ${dir} (read map: a census reader of ${f})`);
      }
      if (!READ_MAPPED.test(f)) continue;
      // What the record cannot see: a suite spawning children that read the file, and suites newer than
      // the map or edited since it was taken. Each is selected when it names the file, or is unseen.
      const slash = f.lastIndexOf("/");
      const names = slash < 0 ? [f] : [f, `${f.slice(0, slash)}/`];
      // INVARIANT no-narrowing-past-unknown-reader, for a path that forced every suite before a map spoke for it.
      if (forcesFullRun(f)) {
        for (const s of suitesNamingAbove(f, input.files, importers)) {
          if (!unknown.has(s)) continue;
          observed.add(s);
          pick(s, `its reads are not all recorded, and it names ${f}, its file name or a directory above it`);
        }
      } else for (const s of spawners) {
        const text = input.files.get(s) ?? "";
        if (names.some((n) => text.includes(n))) {
          observed.add(s);
          pick(s, `spawns children and names ${f}; the read map cannot credit their reads`);
        }
      }
      for (const s of input.files.keys()) {
        if (!SUITE.test(s)) continue;
        if (!known.has(s)) pick(s, "absent from the read map");
        else if (since.has(s)) pick(s, "changed after the read map's sha");
        else continue;
        observed.add(s);
      }
      if (readers.length === 0 && listers.length === 0) notes.push(`${f}: read by no suite on the read map`);
    }
  }
  // W1-T12506: a test helper's readers are the suites the graph reaches from it; a state-dir or hooks/ file's
  // are the suites naming it, plus those the read map records. Either way the narrow arm keeps them.
  for (const f of files) {
    const helper = TEST_HELPER.test(f);
    if (!helper && !NAMED_BY_SUITES.test(f)) continue;
    const readers = helper ? suitesReaching([f], importers) : suitesNaming(f, input.files, importers);
    for (const s of readers) {
      pathNamers.add(s);
      pick(s, helper ? `reaches ${f}` : `names ${f}`);
    }
    const speaking = helper ? undefined : mapFor(f);
    const mapped = speaking !== undefined && Object.values(readMapReaders(speaking, f)).some((r) => r.length > 0);
    if (readers.length === 0 && !mapped) {
      return {
        suites: [], fullRun: true, recentOnly: { floor: [] },
        reasons: [`full run: ${f} is modelled, but no reader was found: no suite imports, names or reads it`],
        ...(mapNote.readMapFallback === undefined ? {} : { readMapFallback: mapNote.readMapFallback }),
      };
    }
  }
  for (const s of recent) pick(s, "failed recently");

  const suites = [...reasons.keys()].filter((s) => SUITE.test(s)).sort();
  // W1-T4462: a suite whose FIRST-registered reason is "failed recently" claimed no earlier arm —
  // pick() never overwrites, so this is exactly the suites recentFailures alone rescued.
  const recentOnlyFloor = suites.filter((s) => reasons.get(s) === "failed recently");
  const selection: AffectedSelection = {
    suites,
    fullRun: false,
    reasons: [...suites.map((s) => `${s}: ${reasons.get(s)}`), ...notes],
    recentOnly: { floor: recentOnlyFloor },
    ...mapNote,
  };
  if (input.symbolSuites) {
    const changedTests = files.filter((f) => SUITE.test(f));
    const walkers = suitesWalkingSource(files, input.files, directImports);
    const narrowStructural = new Set([...changedTests, ...input.symbolSuites, ...(input.executed ?? []), ...pathReaders, ...pathNamers, ...observed, ...walkers]);
    const narrow = new Set([...narrowStructural, ...recent]);
    selection.narrow = [...narrow].filter((s) => SUITE.test(s)).sort();
    selection.recentOnly.narrow = selection.narrow.filter((s) => !narrowStructural.has(s));
  }
  if (input.impact) {
    const arm = impactArmSelection(input.impact, {
      changed: files, files: input.files, floor: suites, pathReaders: [...pathReaders, ...observed], pathNamers: [...pathNamers], recent,
      fallback: selection.narrow ?? suites,
    });
    selection.impact = arm.suites;
    selection.recentOnly.impact = arm.recentOnly;
    if (arm.fallback !== undefined) selection.impactFallback = arm.fallback;
    if (input.impact.map && input.impact.drift.distance !== undefined) selection.impactDistance = input.impact.drift.distance;
  }
  return selection;
}

/** Top-level declaration names whose lines a unified diff (`git diff -U0`) touches, per SOURCE file
 *  (src/, scripts/, bin/). A removed-only hunk names the declaration at its position in the new file.
 *  A changed TEST file's declarations are never symbols: the suite selects itself, and its locals
 *  (`const one`, `base`) are namesakes of nothing — MEASURED 2026-10-06, `one` alone named 2,210
 *  suites. */
export function changedSymbols(diffText: string, readFile: (path: string) => string): string[] {
  const DECL = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/;
  const symbols = new Set<string>();
  let file: string | undefined;
  let lines: string[] = [];
  for (const line of diffText.split("\n")) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) {
      file = CODE_FILE.test(header[1]!) && SYMBOL_SOURCE.test(header[1]!) ? header[1] : undefined;
      try {
        let depth = 0;
        lines = file ? maskLiterals(stripComments(readFile(file), { keepLines: true, conservative: true }), { conservative: true }).split("\n").map((text) => {
          const declaration = depth === 0 ? DECL.exec(text)?.[0] : undefined;
          for (const c of text) {
            if ("({[".includes(c)) depth++;
            else if (")}]".includes(c)) depth--;
          }
          return declaration ?? "";
        }) : [];
      } catch (err) {
        // Deleted in the new tree: it declares nothing now, and its importers are the graph's business.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          if (err instanceof Error && err.message.startsWith("lexical context unknown at line ")) {
            throw new Error(`changed-symbols ${JSON.stringify(file)}: ${err.message}`, { cause: err });
          }
          throw err;
        }
        lines = [];
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || !file || lines.length === 0) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let n = Math.max(start, 1); n <= Math.max(start, start + count - 1); n += 1) {
      for (let i = Math.min(n, lines.length) - 1; i >= 0; i -= 1) {
        const m = DECL.exec(lines[i]!);
        if (m) {
          symbols.add(m[1]!);
          break;
        }
      }
    }
  }
  return [...symbols].sort();
}

/** The changed src/, scripts/ and bin/ CODE files whose hunks in `diffText` name no declaration —
 *  an import-only edit, a deleted module. The narrow arm reaches a module only through the symbols
 *  it changed, so for one of these it reaches nothing, and a caller must run the floor instead. */
export function symbollessSourceFiles(changed: readonly string[], diffText: string, readFile: (path: string) => string): string[] {
  const sections = new Map<string, string>();
  for (const section of diffText.split(/^(?=diff --git )/m)) {
    const header = /^\+\+\+ b\/(.+)$/m.exec(section);
    const removed = /^--- a\/(.+)$/m.exec(section);
    const path = header?.[1] ?? removed?.[1];
    if (path !== undefined) sections.set(path, (sections.get(path) ?? "") + section);
  }
  return changed.filter((f) => CODE_FILE.test(f) && SYMBOL_SOURCE.test(f) &&
    changedSymbols(sections.get(f) ?? "", readFile).length === 0);
}

/** This module's own checkout. The census and plan-reading listings run ITS diff-class.mjs, tsx and
 *  tsconfig, pointed at the target tree as DATA: a worker worktree's own scripts/ are worker-written
 *  code, and the host must not execute them (the W1-T6091 shape, worker-provider.ts). */
const HARNESS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** BACKSTOP on one listing child: it fires only when a listing hangs, and the overrun throws. */
export const AFFECTED_LISTING_TIMEOUT_MS = 2 * 60_000;

/** The listing child's whole environment: an allowlist, never the parent's, so no GH_, GITHUB_,
 *  token, key or provider variable reaches it, under a throwaway HOME and TMPDIR. */
export function affectedListingEnv(home: string, parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const tmp = join(home, "tmp");
  mkdirSync(tmp, { recursive: true });
  const env: Record<string, string> = { HOME: home, TMPDIR: tmp, PATH: parent.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
  for (const key of ["LANG", "LC_ALL"] as const) {
    const value = parent[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** One listing child's result: spawnSync's own fields, or the same fields from its awaited sibling. */
interface ListingChild {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function listingLines(r: ListingChild, what: string): string[] {
  if (r.status !== 0) throw new Error(`${what} exited ${r.status}: ${(r.error?.message ?? r.stderr ?? "").trim().slice(0, 200)}`);
  // The selector's own count of the imports it could not follow belongs in the job log, not in a dropped pipe.
  const count = /^diff-class: census unresolved_imports=.*$/m.exec(r.stderr ?? "");
  if (count !== null) console.error(count[0]);
  return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** Reads the selector's input from `repoRoot`: git's tracked code files and their contents, and
 *  diff-class's own census and plan-reading listings (spawned from {@link HARNESS_ROOT} with
 *  `--plan-reading-root <repoRoot>`, as src/ always reaches scripts/). A tracked file missing from
 *  disk (a concurrent delete) imports nothing and is left out; any other failure THROWS, and
 *  {@link affectedSelectionOrFull} turns that into a named full run. */
export function readAffectedSuitesInput(
  repoRoot: string,
  changed: readonly string[],
  extra: Pick<AffectedSuitesInput, "recentFailures" | "symbolSuites" | "readMap" | "executed" | "impact"> = {},
): AffectedSuitesInput {
  // W1-T6136: coveragePrecheck (run-task.ts) passes a WORKER worktree, so the listing goes through the leaf.
  const tracked = hostWorktreeGit(repoRoot, TRACKED_CODE_ARGS, { maxBuffer: 1 << 26 });
  return { ...jobRunNow(trackedCodeFiles(repoRoot, tracked)), pathReaders: readAffectedListings(repoRoot, changed), packageRoot: repoRoot, ...extra };
}

/** W1-T7744 — {@link readAffectedSuitesInput} with its git and listing children awaited, for the build lane the
 *  daemon runs on its own loop. The same reads in the same order; a failure THROWS (rejects) the same way. */
export async function readAffectedSuitesInputAsync(
  repoRoot: string,
  changed: readonly string[],
  extra: { recentFailures?: readonly string[]; symbolSuites?: readonly string[] } = {},
): Promise<AffectedSuitesInput> {
  const tracked = await hostWorktreeGitAsync(repoRoot, TRACKED_CODE_ARGS, { maxBuffer: 1 << 26 });
  return { ...await jobRunInTurns(trackedCodeFiles(repoRoot, tracked)), pathReaders: await readAffectedListingsAsync(repoRoot, changed), packageRoot: repoRoot, ...extra };
}

const CODE_ROOTS = ["src", "scripts", "bin", "test"];
/** W1-T16891: ONE listing, tagged: each tracked path (`H`, `M`, ...) with its index blob sha, and again tagged `C` when
 *  its working-tree file differs from the index (edited or deleted), so such a path is read from disk. */
const TRACKED_CODE_ARGS = ["ls-files", "-t", "-c", "-m", "-s", "--", ...CODE_ROOTS];

/** W1-T16891: the text of each blob the LATEST listing read, by sha, so concurrent selections on trees that share blobs
 *  share one string per blob. W1-T18478: held only while an input made from it is in use ({@link textsInUse}); between
 *  selections the texts are free to go, because a daemon selects a few times an hour and kept 210 MiB for that. */
let blobTexts = new WeakRef(new Map<string, string>());
/** Ties a listing's shared texts to the life of its `files`. */
const textsInUse = new WeakMap<ReadonlyMap<string, string>, ReadonlyMap<string, string>>();
/** Disk reads between two turns of the caller's loop: about 5 ms of reading. A pacing step, not a limit. */
const READS_PER_TURN = 100;

/** The tracked code files in an `ls-files -t -c -m -s` listing, and the selector edge files, with their contents. A path
 *  tagged `C` (changed on disk), or one not at stage 0, is read from disk and never cached: its blob sha does not name
 *  what is on disk. It yields between groups of disk reads, so the daemon's loop turns while the texts are read again. */
function* trackedCodeFiles(repoRoot: string, tracked: string): Generator<void, { files: Map<string, string>; selectorEdges: Map<string, string>; diskReads: number }> {
  const files = new Map<string, string>();
  const selectorEdges = new Map<string, string>();
  const entries = tracked.split("\n").flatMap((line) => {
    const tab = line.indexOf("\t");
    if (tab < 0) return [];
    const [tag, , sha, stage] = line.slice(0, tab).split(" ");
    return [{ tag, sha, stage, path: line.slice(tab + 1) }];
  });
  const onDisk = new Set(entries.filter((e) => e.tag === "C").map((e) => e.path));
  const held = new Map<string, string>();
  // Published before the first read: two listings read at once then share what either has read so far.
  const before = blobTexts.deref();
  const latest = (blobTexts = new WeakRef(held));
  const blobs = new Map<string, string>();
  let reads = 0;
  for (const { tag, sha, stage, path } of entries) {
    if (tag === "C") continue;
    const into = isSelectorEdgeFile(path) ? selectorEdges : CODE_FILE.test(path) ? files : undefined;
    if (into === undefined || into.has(path)) continue;
    const cacheable = stage === "0" && sha !== undefined && !onDisk.has(path);
    // Written anew: a piece of the listing would keep the whole listing alive.
    if (cacheable && into === files) blobs.set(path, Buffer.from(sha, "hex").toString("base64"));
    const cached = cacheable ? held.get(sha) ?? before?.get(sha) ?? (blobTexts === latest ? undefined : blobTexts.deref()?.get(sha)) : undefined;
    if (cached !== undefined) {
      into.set(path, cached);
      held.set(sha, cached);
      continue;
    }
    try {
      reads += 1;
      const text = readFileSync(join(repoRoot, path), "utf8");
      into.set(path, text);
      if (cacheable) held.set(sha, text);
    } catch (err) {
      // Tracked but gone from disk imports nothing now; any other read failure is real.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (reads % READS_PER_TURN === 0) yield;
  }
  textsInUse.set(files, held);
  listedBlobs.set(files, blobs);
  return { files, selectorEdges, diskReads: reads };
}

/** diff-class's census and plan-reading listings for `repoRoot`, from {@link HARNESS_ROOT}'s copy
 *  with the tree passed as data. Reads no git; a listing that fails or overruns THROWS. */
export function readAffectedListings(repoRoot: string, changed: readonly string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}affected-`));
  try {
    const job = affectedListingJob(dir, repoRoot, changed);
    const listing = (flag: string) => listingLines(spawnSync(process.execPath, job.argv(flag), job.options), `diff-class ${flag}`);
    return job.flags.flatMap(listing);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** W1-T7744 — {@link readAffectedListings} with each listing child awaited: the same children, the same
 *  bound and the same listing; a listing that fails or overruns REJECTS with the same message shape. */
export async function readAffectedListingsAsync(repoRoot: string, changed: readonly string[]): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}affected-`));
  try {
    const job = affectedListingJob(dir, repoRoot, changed);
    const out: string[] = [];
    for (const flag of job.flags) out.push(...listingLines(await listingChildAsync(job.argv(flag), job.options), `diff-class ${flag}`));
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The listings one changed set needs (the census set; the plan-reading set too when a non-code path changed),
 *  each child's argv and its options, with the changed list written under `dir`. */
function affectedListingJob(dir: string, repoRoot: string, changed: readonly string[]) {
  const list = join(dir, "changed.txt");
  writeFileSync(list, changed.join("\n") + "\n");
  const env = affectedListingEnv(join(dir, "home"));
  const diffClass = join(HARNESS_ROOT, "scripts", "diff-class.mjs");
  const prose = changed.some((f) => !/^(?:src|scripts|bin|test)\//.test(f));
  return {
    flags: ["--list-census-suites", ...(prose ? ["--list-plan-reading-suites"] : [])],
    argv: (flag: string) => ["--import", "tsx", diffClass, flag, "--changed-files", list, "--plan-reading-root", realpathSync(repoRoot)],
    options: { cwd: HARNESS_ROOT, env, encoding: "utf8" as const, timeout: AFFECTED_LISTING_TIMEOUT_MS },
  };
}

/** One listing child through `execFile`, in spawnSync's result shape: a non-zero exit is its `status`; a child
 *  that could not start, or was killed at its bound, has a null status and carries the `error`. */
function listingChildAsync(args: string[], options: ExecFileOptionsWithStringEncoding): Promise<ListingChild> {
  return new Promise((resolveChild) => {
    execFile(process.execPath, args, options, (error, stdout, stderr) => {
      const code = (error as { code?: unknown } | null)?.code;
      const status = error === null ? 0 : typeof code === "number" ? code : null;
      resolveChild({ status, stdout: String(stdout), stderr: String(stderr), ...(error !== null && status === null ? { error } : {}) });
    });
  });
}

/** W1-T7809 — whether every changed path is under plan/: the diff the author lane sizes by shard reach. */
export function isPlanOnlyDiff(changed: readonly string[]): boolean {
  return changed.length > 0 && changed.every((f) => f.startsWith("plan/"));
}

/** diff-class's plan-only listing for `repoRoot`: the suites that read a changed shard plus the
 *  plan-integrity suites. Reads no git; a listing that fails or overruns THROWS. */
export function readPlanOnlyListing(repoRoot: string, changed: readonly string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}plan-only-`));
  try {
    const list = join(dir, "changed.txt");
    writeFileSync(list, changed.join("\n") + "\n");
    const env = affectedListingEnv(join(dir, "home"));
    const diffClass = join(HARNESS_ROOT, "scripts", "diff-class.mjs");
    return listingLines(spawnSync(
      process.execPath,
      ["--import", "tsx", diffClass, "--list-plan-only-suites", "--changed-files", list, "--plan-reading-root", realpathSync(repoRoot)],
      { cwd: HARNESS_ROOT, env, encoding: "utf8", timeout: AFFECTED_LISTING_TIMEOUT_MS },
    ), "diff-class --list-plan-only-suites");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** W1-T7809 — the AUTHOR selection for a plan-only diff: plan lint (`lintPlanFast`) plus the suites in
 *  `listing`. Unlike {@link affectedSelectionOrFull} it is not the census floor plus every `loadPlan` caller,
 *  and an unreadable listing is a named FULL run, never a narrower guess. */
export function planOnlySelectionOrFull(changed: readonly string[], readListing: () => string[]): AffectedSelection {
  try {
    const suites = [...new Set(readListing())].sort();
    return {
      suites,
      fullRun: false,
      planOnly: true,
      lintPlanFast: true,
      reasons: [
        `plan-only: every changed path is under plan/ — lint-plan:fast plus ${suites.length} suite(s) that read a changed shard or are plan-integrity suites`,
        ...changed.map((f) => `plan-only: ${f}`),
      ],
      recentOnly: { floor: [] },
    };
  } catch (err) {
    // An unreadable listing is a FULL run that names its cause — never an empty or narrower plan-only guess.
    return {
      suites: [],
      fullRun: true,
      reasons: [`full run: the plan-only listing could not be read — ${(err as Error).message}`],
      recentOnly: { floor: [] },
    };
  }
}

/** W1-T7744 — {@link affectedSelectionOrFull} over an awaited read, turning as {@link selectAffectedSuitesInTurns} does:
 *  a rejected read is the same named FULL run. */
export async function affectedSelectionOrFullAsync(
  changed: readonly string[],
  readInput: () => Promise<AffectedSuitesInput>,
): Promise<AffectedSelection> {
  const read = await readInput().then((input) => () => input, (err: unknown) => (): AffectedSuitesInput => { throw err; });
  return jobRunInTurns(affectedSelectionOrFullJob(changed, read));
}

/** The selection, or a FULL run naming why its input could not be read — never a narrower guess. */
export function affectedSelectionOrFull(changed: readonly string[], readInput: () => AffectedSuitesInput): AffectedSelection {
  return jobRunNow(affectedSelectionOrFullJob(changed, readInput));
}

function* affectedSelectionOrFullJob(changed: readonly string[], readInput: () => AffectedSuitesInput): Generator<void, AffectedSelection> {
  try {
    return yield* affectedSelectionJob(changed, readInput());
  } catch (err) {
    // A failed read is a FULL run that names its cause — never an empty selection.
    return {
      suites: [],
      fullRun: true,
      reasons: [`full run: the selector could not read its input — ${(err as Error).message}`],
      recentOnly: { floor: [] },
    };
  }
}

/** One real failure's verdict against each selection: would that selection have run it? "flake"
 *  (W1-T4462) is neither: the failure WAS caught, but only because recentFailures rescued a
 *  suite no structural arm reached — the informative half (does the MODEL reach it) still reads
 *  as unproven, so a flake is never mistaken for a real hit. */
export interface ShadowFailure {
  file: string;
  floor: "selected" | "missed" | "flake";
  narrow?: "selected" | "missed" | "flake";
  impact?: "selected" | "missed" | "flake";
  /** The file's own W1-T4398 retry in this shard: "recovered" when pass two did not fail it again.
   *  Absent when no retry ran or its outcome could not be read. */
  retry?: "recovered" | "failed";
}

/** W1-T4404 (ii) — the SHADOW RECORD for one full run: for every file that really failed, whether
 *  each selection would have run it. A full-run selection runs everything, so it misses nothing.
 *  This is the evidence W1-T4406 needs before any selection may skip a suite. */
export function shadowRecord(
  selection: AffectedSelection, failedFiles: readonly string[], retried: Readonly<Record<string, "recovered" | "failed">> = {},
): {
  fullRun: boolean; floorSize: number; narrowSize?: number; impactSize?: number; impactFallback?: string; impactDistance?: number;
  failures: ShadowFailure[];
} {
  const floor = new Set(selection.suites);
  const narrow = selection.narrow ? new Set(selection.narrow) : undefined;
  const recentOnlyFloor = new Set(selection.recentOnly.floor);
  const recentOnlyNarrow = new Set(selection.recentOnly.narrow ?? []);
  const impact = selection.impact ? new Set(selection.impact) : undefined;
  const recentOnlyImpact = new Set(selection.recentOnly.impact ?? []);
  const verdict = (set: Set<string>, recentOnly: Set<string>, file: string): "selected" | "missed" | "flake" => {
    if (selection.fullRun) return "selected";
    if (!set.has(file)) return "missed";
    return recentOnly.has(file) ? "flake" : "selected";
  };
  return {
    fullRun: selection.fullRun,
    floorSize: selection.suites.length,
    ...(narrow ? { narrowSize: narrow.size } : {}),
    ...(impact ? { impactSize: impact.size } : {}),
    ...(selection.impactFallback === undefined ? {} : { impactFallback: selection.impactFallback }),
    ...(selection.impactDistance === undefined ? {} : { impactDistance: selection.impactDistance }),
    failures: [...new Set(failedFiles)].sort().map((file) => ({
      file,
      floor: verdict(floor, recentOnlyFloor, file),
      ...(narrow ? { narrow: verdict(narrow, recentOnlyNarrow, file) } : {}),
      ...(impact ? { impact: verdict(impact, recentOnlyImpact, file) } : {}),
      ...(Object.hasOwn(retried, file) ? { retry: retried[file] } : {}),
    })),
  };
}
