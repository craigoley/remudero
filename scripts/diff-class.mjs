#!/usr/bin/env node
// scripts/diff-class.mjs — W1-T2428: classifies a diff as PLAN_ONLY, DOCS_ONLY, or SOURCE, so
// `ci` and `coverage-ratchet` can skip suites that class cannot fail (no `src/**` or `test/**`
// file moved). The coverage classifier adds TEST_ONLY only for the instrumented coverage lane;
// ordinary source/test validation remains SOURCE. The class comes from `isInPlanScope` (src/lib/plan-scope.ts), the same
// predicate the reviewer's sweep uses (W1-T205) — never a second scope-rule implementation.
//
// THREE BASE CLASSES: PLAN_ONLY (every file in plan scope), DOCS_ONLY (every file in plan scope or
// under `docs/`), SOURCE (anything else, including an empty or unreadable list). `classify()`
// never throws and fails closed to SOURCE, never PLAN_ONLY, on anything undeterminable.
// `classifyCoverage()` additionally returns TEST_ONLY when every changed path is under `test/`, and
// NO_SRC (W1-T5699) when none is under `src/` or is coverage/toolchain config (`steersCoverage`);
// it still fails closed to SOURCE for an empty, unreadable, or mixed list.
//
// USAGE: `--changed-files <path>` classifies a newline-separated file list (`-` reads stdin);
// `--list-plan-reading-suites` prints plan/docs readers, or shard readers, plan-integrity and census
// suites for a deletion-only shard diff. W1-T2680's
// `--list-census-suites --changed-files <path>` prints the suites `censusSuiteFiles` selects —
// suites a `git grep -l <symbol>` caller sweep cannot reach, because a census names none of the
// symbols a diff touches.
//
// OUTPUT: classify mode prints one class token to stdout (reason on stderr) and always exits 0.
// Both --list-* modes print one test path per line and, on an enumeration error, print NOTHING and
// exit 1 — a caller reading zero lines from a nonzero exit must fail closed and run the full suite.
//
// Why: docs/forensics/diff-class.md#module-header (CI-spend measurement, scope-predicate rationale).

import { lstatSync, readFileSync, readdirSync } from "node:fs";
// W1-T3602: a SECOND, namespace-style import of the same built-in, used only inside
// `censusSuiteFiles`'s per-file read below. A named `import { readFileSync }` binding cannot be
// intercepted by `t.mock.method` (verified: it still calls the real implementation), while the
// SAME underlying function reached via this default-export object can -- the same pattern
// `src/lib/status-board.ts` already uses for `fs.statSync`. That is what makes the ENOENT-skip
// arm below a real, driven fixture (test/a-census-suite-is-unreachable-from-the-symbols-a-diff-
// changes.test.ts) instead of an untested comment.
import fs from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
// `plan-scope.ts` is the canonical predicate's dependency-free leaf. Node 22.22.3 can strip its
// type annotations without `tsx`, so coverage-ratchet can classify before installing dependencies.
import { isInPlanScope, outOfPlanScopeFiles } from "../src/lib/plan-scope.ts";
import { isRuleSuitePath } from "../src/lib/rule-suites.ts";
import { isMainModule } from "./lib/argv.mjs";
import { REPO_ROOT } from "./lib/repo-root.mjs";

export { REPO_ROOT };

/** The three recognized class tokens, exported so callers never hand-copy the literal set. */
export const CLASSES = Object.freeze({
  PLAN_ONLY: "PLAN_ONLY",
  DOCS_ONLY: "DOCS_ONLY",
  SOURCE: "SOURCE",
});

/** The coverage lane's extra, safe-to-skip classes. They are deliberately not base classes. */
export const COVERAGE_CLASSES = Object.freeze({ ...CLASSES, TEST_ONLY: "TEST_ONLY", NO_SRC: "NO_SRC" });

/**
 * W1-T5699 — whether a changed path can move instrumented coverage: a src/ path, or config that
 * steers the coverage run or its toolchain (package*.json, tsconfig*, .nvmrc, ci.yml, ci-gate.yml,
 * the coverage gate scripts). A diff carrying one stays SOURCE; a non-string fails closed.
 */
export function steersCoverage(path) {
  return (
    typeof path !== "string" ||
    path.startsWith("src/") ||
    /(?:^|\/)(?:package[^/]*\.json|tsconfig[^/]*)$/.test(path) ||
    path === ".nvmrc" ||
    path === ".github/workflows/ci.yml" ||
    path === ".github/workflows/ci-gate.yml" ||
    /^scripts\/(?:diff-)?coverage[^/]*$/.test(path)
  );
}

/**
 * Whether a repo-relative path counts as "docs" for DOCS_ONLY — the `docs/` prefix only, never a
 * bare `.md` match: `MASTER-PLAN.md` is already plan scope, and a bare extension match would also
 * swallow a `src/`-adjacent README a docs-only diff should not be classified around.
 */
export function isDocsPath(path) {
  // W1-T4397: doctrine bodies and root-level markdown (CLAUDE.md, AGENTS.md, README.md, ...) are prose
  // too; a diff of them is DOCS, and planReadingSuiteFiles adds the suites that read exactly those files.
  return path.startsWith("docs/") || path.startsWith("doctrine/") || (!path.includes("/") && path.endsWith(".md"));
}

/** Whether `content` names one of the changed root-markdown or doctrine paths — the suites a DOCS diff
 *  of those files can fail, and only those, so a plan-only diff does not pay for all of them. */
export function readsChangedProse(content, changedFiles) {
  const names = (changedFiles ?? []).filter((f) => !f.includes("/") && f.endsWith(".md"));
  const esc = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (names.some((n) => new RegExp(`["'\`](?:\\.\\./)*${esc(n)}["'\`]`).test(content))) return true;
  return (changedFiles ?? []).some((f) => f.startsWith("doctrine/")) && /["'`](?:\.\.\/)*doctrine(?:\/|["'`])/.test(content);
}

/** A test-only path is rooted under test/, never a similarly named source or docs path. */
export function isTestPath(path) {
  return typeof path === "string" && path.startsWith("test/");
}

/**
 * Parses a changed-file list — one path per line, blanks ignored. Matches `git diff --name-only
 * <base>...HEAD`'s own output shape, the convention every diff-scoped ci.yml job uses.
 */
export function parseChangedFiles(rawText) {
  if (typeof rawText !== "string") return [];
  return rawText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Classifies a changed-file list. Never throws: a non-array, `null`/`undefined`, or empty input
 * is itself an "undeterminable" case and resolves to SOURCE — see the module header.
 * @param {unknown} files
 * @returns {{ class: string, reason: string }}
 */
export function classify(files) {
  try {
    if (!Array.isArray(files)) {
      return { class: CLASSES.SOURCE, reason: "no changed-file list was provided — undeterminable, failing closed to SOURCE" };
    }
    if (files.length === 0) {
      return {
        class: CLASSES.SOURCE,
        reason: "the changed-file list is EMPTY — failing closed to SOURCE rather than reading an empty list as plan-only",
      };
    }
    const outOfPlan = outOfPlanScopeFiles(files);
    if (outOfPlan.length === 0) {
      return {
        class: CLASSES.PLAN_ONLY,
        reason: `all ${files.length} changed file(s) are in plan scope per isInPlanScope (src/lib/plan-scope.ts)`,
      };
    }
    const nonDocs = outOfPlan.filter((f) => !isDocsPath(f));
    if (nonDocs.length === 0) {
      return {
        class: CLASSES.DOCS_ONLY,
        reason: `every changed file is in plan scope or under docs/ (${outOfPlan.length} docs/ file(s), 0 source path(s))`,
      };
    }
    return {
      class: CLASSES.SOURCE,
      reason:
        `${nonDocs.length} changed file(s) are outside plan scope and outside docs/ (e.g. "${nonDocs[0]}") — ` +
        "a diff carrying one source path is SOURCE whatever else it carries",
    };
  } catch (err) {
    return {
      class: CLASSES.SOURCE,
      reason: `classification threw — undeterminable, failing closed to SOURCE: ${err && err.message ? err.message : String(err)}`,
    };
  }
}

/**
 * Classifies the expensive coverage lane without weakening the ordinary source/test lane.
 * Instrumented source coverage cannot change when a diff adds or edits only test/** files, so
 * those diffs can register the required coverage check with a skipped artifact. Any uncertainty
 * (empty, malformed, mixed, or a base class other than SOURCE) keeps the base verdict intact.
 */
export function classifyCoverage(files) {
  const base = classify(files);
  if (base.class !== CLASSES.SOURCE || !Array.isArray(files) || files.length === 0) return base;
  if (files.every(isTestPath)) {
    return {
      class: COVERAGE_CLASSES.TEST_ONLY,
      reason: `all ${files.length} changed file(s) are under test/ — instrumented source coverage cannot move`,
    };
  }
  // W1-T5699: no src/ path and no coverage or toolchain config — diff coverage of src/ is empty by
  // construction. ci-shard and test-slow-shard then run the FULL uninstrumented fast and slow tiers.
  if (!files.some(steersCoverage)) {
    return {
      class: COVERAGE_CLASSES.NO_SRC,
      reason: `none of the ${files.length} changed file(s) is under src/ or is coverage/toolchain config — the full suite runs uninstrumented`,
    };
  }
  return base;
}

/**
 * W1-T4395 — what the ordinary test lane runs for a diff under test/ only. The coverage lane may skip
 * such a diff (source coverage cannot move), but the tests it changed must still run: #6867 changed one
 * test file and no job ran it. Only `*.test.ts` files: run exactly those. Anything else under test/
 * (helpers, fixtures, setup) can change many suites: run the full suite. Outside test/: `null`, the
 * ordinary classification applies.
 * @param {unknown} files
 * @param {(changed: string[]) => string[]} [censusSuites] the census suites the changed files join (default: {@link censusSuiteFiles}).
 * @returns {{ mode: "files", files: string[] } | { mode: "full" } | null}
 */
export function testOnlyRun(files, censusSuites = (changed) => censusSuiteFiles(changed)) {
  if (!Array.isArray(files) || files.length === 0 || !files.every(isTestPath)) return null;
  if (!files.every((f) => f.endsWith(".test.ts"))) return { mode: "full" };
  // A changed test is DATA to every census that walks test/: #10092 edited one suite, ran only it,
  // and shrank a population a census it never ran pinned, turning main red. Run those censuses too.
  return { mode: "files", files: [...new Set([...files, ...censusSuites(files)])] };
}

/**
 * Whether `content` (a test file's source) reads a repo-root path — the `REPO_ROOT` constant, or
 * an inline `join(__dirname, "..")`. Exported for its own unit tests below; `planReadingSuiteFiles`
 * no longer gates on it (see that function's doc).
 */
export function hasRepoRootConstant(content) {
  return /\bREPO_ROOT\b/.test(content) || /join\(\s*__dirname\s*,/.test(content);
}

/**
 * Whether `content` names a plan or docs path — `plan/`, `docs/`, or `MASTER-PLAN.md` as a string
 * literal, including the `join(REPO_ROOT, "docs", ...)` spelling. Deliberately over-inclusive:
 * running one extra harmless suite is cheaper than silently dropping one that can fail.
 */
export function namesPlanOrDocsPath(content) {
  return (
    /["'`](?:\.\.\/)*(?:plan\/|docs\/)/.test(content) ||
    /\bjoin\(\s*REPO_ROOT\s*,\s*["'`](?:plan|docs)["'`]\s*(?:,|\))/.test(content) ||
    /MASTER-PLAN\.md/.test(content)
  );
}

/** Literal paths and joined segments, retaining directory prefixes in dynamic template paths. */
export function namedPlanOrDocsPaths(content) {
  const paths = new Set();
  const add = (path) => paths.add(path.replace(/^(?:\.\.\/)+/, "").split("${")[0].replace(/\/+$/, ""));
  for (const m of content.matchAll(/["'`]((?:\.\.\/)*(?:plan\/|docs\/)[^"'`]*|MASTER-PLAN\.md)["'`]/g)) add(m[1]);
  for (const m of content.matchAll(/\bjoin\(\s*[^,()]+,\s*((?:["'`][^"'`]+["'`]\s*,?\s*)+)/g)) {
    const segments = [...m[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((q) => q[1]);
    const path = segments.join("/").replace(/^(?:\.\.\/)+/, "");
    if (/^(?:plan|docs)(?:\/|$)/.test(path)) add(path);
  }
  return paths;
}

/** The plan paths that name the whole population rather than one record. */
const PLAN_POPULATION_PATHS = ["plan", "plan/tasks.d", "plan/tasks.yaml"];

/** Whether `content` loads the whole plan (`loadPlan(` on plan/tasks.yaml) or walks its population. */
function readsWholePlan(content, paths = namedPlanOrDocsPaths(content)) {
  const loadsPlan = /\bloadPlan\s*\(/.test(content) && paths.has("plan/tasks.yaml");
  const walksPlan = enumeratesPopulation(content) && PLAN_POPULATION_PATHS.some((p) => paths.has(p));
  return loadsPlan || walksPlan;
}

/** The modules that lint or validate the plan itself — the subject of a plan-integrity suite. */
const PLAN_INTEGRITY_MODULE = /\bfrom\s+["'][^"']*\/(?:task-linter|plan-coherence|plan-index)(?:\.[a-z]+)?["']/;

/**
 * W1-T7809 — whether `content` is a plan-integrity suite: it imports the module that lints or validates
 * the plan AND reads the real plan (loads it or walks its shards), so a changed shard is its subject.
 * Derived from the suite's own source, never from a hand list. A suite that merely calls `loadPlan(`
 * (fixtures, a status board) is not one.
 */
export function isPlanIntegritySuite(content) {
  return PLAN_INTEGRITY_MODULE.test(content) && readsWholePlan(content);
}

/** W1-T7809 — whether `content` reads a changed plan path itself: the file, a path under a named
 *  record directory, or a shard id. A reader of the whole plan population is NOT one (see
 *  {@link isPlanIntegritySuite}); that is what made a one-shard filing select hundreds of suites. */
export function readsChangedShard(content, changedFiles) {
  const paths = namedPlanOrDocsPaths(content);
  return changedFiles.some((file) => {
    for (const path of paths) {
      if (file === path) return true;
      if (!PLAN_POPULATION_PATHS.includes(path) && file.startsWith(path + "/")) return true;
    }
    const id = /^plan\/tasks\.d\/(W\d+-T\d+)(?:[-.]|$)/.exec(file)?.[1];
    return Boolean(id && new RegExp(`\\b${id}\\b`).test(content));
  });
}

/** Match the changed file, a directory ancestor, a shard id, or a reader of the whole plan. */
export function readsChangedPlanOrDocs(content, changedFiles) {
  const paths = namedPlanOrDocsPaths(content);
  const planChanged = changedFiles.some(isInPlanScope);
  if (planChanged && readsWholePlan(content, paths)) return true;
  return changedFiles.some((file) => {
    for (const path of paths) if (file === path || file.startsWith(path + "/")) return true;
    const id = /^plan\/tasks\.d\/(W\d+-T\d+)(?:[-.]|$)/.exec(file)?.[1];
    return Boolean(id && new RegExp(`\\b${id}\\b`).test(content));
  });
}

// A `mutants-*` directory is test/helpers/mutant-module.ts's shadow checkout: it holds copies, not suites, and a
// concurrently-run suite removes it mid-walk (ENOENT on #15177, 2026-10-29), so the walk never enters one.
function* suiteFiles(testDir, fixtures = join(testDir, "fixtures")) {
  for (const entry of readdirSync(testDir, { withFileTypes: true })) {
    const abs = join(testDir, entry.name);
    if (abs === fixtures || (entry.isDirectory() && entry.name.startsWith("mutants-"))) continue;
    if (entry.isDirectory()) yield* suiteFiles(abs, fixtures);
    else if (entry.isFile() && entry.name.endsWith(".test.ts")) yield abs;
  }
}

/**
 * Enumerate readers of changed plan/docs paths, plus the census floor. Without a changed list,
 * preserve the broad set for older callers and for the CLI's previous-count comparison.
 */
// Why: docs/forensics/diff-class.md#planreadingsuitefiles.
export function planReadingSuiteFiles(root = REPO_ROOT, changedFiles = []) {
  const testDir = join(root, "test");
  const out = new Set(changedFiles.length > 0 ? censusSuiteFiles(changedFiles, root) : []);
  for (const abs of suiteFiles(testDir)) {
    const content = readFileSync(abs, "utf8");
    if ((changedFiles.length > 0 ? readsChangedPlanOrDocs(content, changedFiles) : namesPlanOrDocsPath(content)) ||
        readsChangedProse(content, changedFiles)) {
      out.add(relative(root, abs).split(sep).join("/"));
    }
  }
  return [...out].sort();
}

/**
 * W1-T7809 — the suites a PLAN-ONLY author diff reaches: those that read a changed shard by path or id,
 * and the plan-integrity suites. Shared by the author lane and CI's deletion-only selection.
 */
export function planOnlySuiteFiles(root = REPO_ROOT, changedFiles = []) {
  const testDir = join(root, "test");
  const out = [];
  for (const abs of suiteFiles(testDir)) {
    const content = readFileSync(abs, "utf8");
    if (readsChangedShard(content, changedFiles) || isPlanIntegritySuite(content)) {
      out.push(relative(root, abs).split(sep).join("/"));
    }
  }
  return out.sort();
}

// ── W1-T2680: THE SUITES A `git grep <symbol>` SWEEP CANNOT REACH ─────────────────────────────

/**
 * The directory-prefix areas (`src/`, `test/`, `src/lib/`, ...) a changed file belongs to — the
 * unit `censusSuiteFiles` matches a candidate suite against.
 */
export function changedAreas(files) {
  const areas = new Set();
  for (const f of files ?? []) {
    const parts = f.split("/");
    if (parts.length < 2) continue;
    areas.add(parts[0] + "/"); // e.g. "src/", "test/", "scripts/"
    if (parts.length > 2) areas.add(parts[0] + "/" + parts[1] + "/"); // e.g. "src/lib/"
  }
  return areas;
}

/**
 * `content` reduced to text where naming an area means something: relative path literals
 * (`"../src/lib/x.js"`, which are imports) and comments (which are prose) both stripped. Both
 * subtractions were measured necessary — without them, a bare `content.includes("src/")` also
 * matches every file's own imports and any mention inside a doc comment.
 */
// Why: docs/forensics/diff-class.md#withoutrelativepathliterals.
export function withoutRelativePathLiterals(content) {
  return content
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, "$1")
    .replace(/["'`](?:\.\.\/)+[^"'`]*["'`]/g, '""');
}

/**
 * Whether `content` enumerates a population of repo files — `ls-files`, a directory read, or a
 * real glob call; shelling `git` for something else (e.g. a tmpdir fixture's `init`/`add`/`commit`)
 * is not this. A bare `src/**`-shaped string was tried as a fourth signal and removed: it
 * false-positived on a suite asserting about a `node --test` command string, not a population walked.
 */
// Why: docs/forensics/diff-class.md#enumeratespopulation-the-removed-glob-clause.
export function enumeratesPopulation(content) {
  return (
    lsFilesWalksRepo(content) ||
    enumerationCalls(content, /\b(?:readdirSync|readdir|globSync|glob)\s*\(/g).some((arg) => rootIsRepo(arg, content)) ||
    // `git grep` as an argv element enumerates the files it matches: #10092's census
    // (`["grep", "-lF", HELPER, "--", "test/*.test.ts"]`) was invisible to the three arms above.
    /["'`]grep["'`]\s*,/.test(content)
  );
}

// ── W1-T6092: A CENSUS SUITE WALKS THE REPOSITORY, NOT ANY DIRECTORY ───────────────────────────
// `readdirSync(mkdtemp-dir)` lists the suite's OWN fixture. Counting it made run-task,
// live-write-guard-command-sites and recycle-container (~400 s) join every src change's census set.
// A call counts only when its ROOT is the repository; a root this scan cannot resolve (a helper's
// parameter, a variable declared elsewhere) still counts — over-listing costs one suite, under-listing
// is the silent miss this verb exists to end (W1-T4787: walkers through a helper must stay selected).

/** Evidence that a path expression is rooted in the repository. */
const REPO_ROOT_MARKER = /\bREPO_ROOT\b|\bprocess\.cwd\s*\(|\bimport\.meta\b|\b(?:repoRoot|repoDir|projectRoot)\b/;
/** Evidence that a path expression is rooted in a scratch/fixture directory. */
const FIXTURE_ROOT_MARKER = /\bmkdtemp(?:Sync)?\b|\btmpdir\s*\(|\bos\.tmpdir\b|tmp|fixture|scratch|sandbox/i;

/** The first-argument text of every call matching `callRe` (a /g regexp ending at the open paren). */
function enumerationCalls(content, callRe) {
  const args = [];
  for (const m of content.matchAll(callRe)) {
    let depth = 0;
    let quote = "";
    let i = m.index + m[0].length;
    const start = i;
    for (; i < content.length; i++) {
      const c = content[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) break;
        depth--;
      } else if (c === "," && depth === 0) break;
    }
    args.push(content.slice(start, i));
  }
  return args;
}

/** The initialiser text of every `const|let|var <name> = ...;` declaration of `name` in `content`. */
function initialisersOf(name, content) {
  const out = [];
  const re = new RegExp(`\\b(?:const|let|var)\\s+${name}\\b\\s*(?::[^=\\n]+)?=\\s*`, "g");
  for (const m of content.matchAll(re)) {
    const rest = content.slice(m.index + m[0].length);
    const end = rest.search(/;|\n\s*\n/);
    out.push(end === -1 ? rest.slice(0, 400) : rest.slice(0, Math.min(end, 400)));
  }
  return out;
}

/** Whether the path expression `expr` resolves to the repository (true) or to a fixture (false). */
function rootIsRepo(expr, content, depth = 0, seen = new Set()) {
  if (REPO_ROOT_MARKER.test(expr)) return true;
  if (FIXTURE_ROOT_MARKER.test(expr)) return false;
  if (depth < 5) {
    const names = [...new Set(expr.replace(/["'`](?:\\.|[^"'`\\])*["'`]/g, " ").match(/\b[A-Za-z_$][\w$]*\b/g) ?? [])]
      .filter((n) => !seen.has(n) && !/^(?:join|resolve|dirname|normalize|relative|path|posix|new|URL|fileURLToPath|String|as|const|let|var)$/.test(n));
    let resolvedFixture = false;
    for (const name of names) {
      const inits = initialisersOf(name, content);
      if (inits.length === 0) continue;
      const next = new Set(seen).add(name);
      if (inits.some((init) => rootIsRepo(init, content, depth + 1, next))) return true;
      resolvedFixture = true;
    }
    if (resolvedFixture) return false;
  }
  return true; // unresolved (a literal repo area, a parameter, an import): conservative
}

/** `git ls-files` counts unless its `cwd` option is a fixture repository. */
function lsFilesWalksRepo(content) {
  for (const m of content.matchAll(/\bls-files\b/g)) {
    const cwd = /\bcwd\s*:\s*([^,}\n]+)/.exec(content.slice(m.index, m.index + 300));
    if (!cwd || rootIsRepo(cwd[1], content)) return true;
  }
  return false;
}

/**
 * Every repo-relative source path a test file reads AS TEXT — a path spelled inside a
 * `readFileSync` call. This is the second census shape: a suite can assert on a changed file's
 * shape (e.g. test/mounts-wiring.test.ts) while naming no symbol it mentions.
 */
// Why: docs/forensics/diff-class.md#sourcetextpathsread.
export function sourceTextPathsRead(content) {
  const paths = new Set();
  // Only paths spelled INSIDE a readFileSync call — a fixture string elsewhere doesn't count.
  const CALL = /\breadFileSync\s*\(/g;
  for (let m = CALL.exec(content); m; m = CALL.exec(content)) {
    // The call's own argument text, bounded to 240 chars (covers the longest real call in this tree).
    const arg = content.slice(m.index, m.index + 240);
    for (const q of arg.matchAll(/["'`](?:\.\.\/)+((?:src|scripts|test|plan)\/[^"'`]*)["'`]/g)) paths.add(q[1]);
    for (const q of arg.matchAll(/["'`]((?:src|scripts|test|plan)\/[^"'`*]*\.[a-z]+)["'`]/g)) paths.add(q[1]);
  }
  return paths;
}

/**
 * The repository's own `#alias/*` subpath imports (package.json `imports`, e.g. `"#src/*": "./src/*"`),
 * read once from THIS checkout, as `[aliasPrefix, targetPrefix]` pairs. A suite written
 * `import { walk } from "#scripts/walker.mjs"` names the same module as `"../scripts/walker.mjs"`;
 * #15046 moved the test tree onto these aliases and the one-hop arms below, which saw only a
 * `.`-relative specifier, stopped reaching the walkers those suites import. An alias resolves from
 * the enumeration ROOT, never from the importing file's directory.
 */
function readImportAliases() {
  /** @type {Record<string, unknown>} */
  const imports = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).imports ?? {};
  return Object.entries(imports)
    .filter(([key, target]) => key.startsWith("#") && key.endsWith("/*") && typeof target === "string" &&
      target.startsWith("./") && target.endsWith("/*"))
    .map(([key, target]) => [key.slice(0, -1), /** @type {string} */ (target).slice(2, -1)]);
}
const IMPORT_ALIASES = readImportAliases();

/**
 * The absolute path a relative or `#alias/` specifier names, read from `fromDir` (relative) or
 * `root` (alias), with its extension left exactly as written: `"#src/lib/x.js"` names
 * `src/lib/x.js`, as `"../src/lib/x.js"` always has. `undefined` for a bare package name.
 */
export function repoImportPath(spec, fromDir, root) {
  if (spec.startsWith(".")) return normalize(join(fromDir, spec));
  for (const [alias, target] of IMPORT_ALIASES) {
    if (spec.startsWith(alias)) return normalize(join(root, target, spec.slice(alias.length)));
  }
  return undefined;
}

/**
 * Literal relative import/require specifiers a file names — never a bare package name. With
 * `aliases`, a repository `#alias/` specifier ({@link repoImportPath}) counts too.
 */
export function relativeImportSpecifiers(content, { aliases = false } = {}) {
  const out = [];
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of content.matchAll(re)) {
      if (m[1].startsWith(".") || (aliases && IMPORT_ALIASES.some(([alias]) => m[1].startsWith(alias)))) out.push(m[1]);
    }
  }
  return out;
}

const PATH_LITERAL = /"[^"\\\r\n\0]*"|'[^'\\\r\n\0]*'|`(?:[^`\\$\r\n\0]|\$(?!\{))*`/g;
const PATH_CALL = String.raw`(?<method>join|resolve)\s*\(\s*(?<base>REPO_ROOT|__dirname)` +
  String.raw`(?<segments>(?:\s*,\s*(?:${PATH_LITERAL.source}))+?)\s*,?\s*\)`;
const PATH_NAME = /[A-Za-z_$][\w$]*/.source;
const COMPUTED_IMPORT = new RegExp(String.raw`(?<![\w$.])import\s*\(\s*pathToFileURL\s*\(\s*` +
  String.raw`(?:${PATH_CALL}|(?<name>${PATH_NAME}))\s*,?\s*\)\s*\.\s*href\s*,?\s*\)`, "g");
const PATH_CONST = new RegExp(String.raw`\bconst\s+(?<name>${PATH_NAME})\s*(?::\s*string\s*)?=\s*${PATH_CALL}` +
  String.raw`(?=[ \t]*(?:[;,}]|$)|[ \t]*\r?\n(?!\s*(?:[.([?+*/%&|^<>=-]|as\b|satisfies\b)))`, "g");

function* computedImportPaths(content, testDir, root) {
  if (!content.includes("pathToFileURL")) return;
  const { stripComments, maskLiterals } = runOrReadScanner();
  const code = stripComments(content);
  const masked = maskLiterals(code);
  const imports = [...code.matchAll(COMPUTED_IMPORT)].filter((m) => masked.startsWith("import", m.index));
  if (imports.length === 0) return;

  const constPaths = new Map([...code.matchAll(PATH_CONST)]
    .filter((m) => masked.startsWith("const", m.index))
    .map((m) => [m.groups.name, m.groups]));
  for (const m of imports) {
    const path = m.groups.name === undefined ? m.groups : constPaths.get(m.groups.name);
    if (path === undefined) continue;
    const segments = [...path.segments.matchAll(PATH_LITERAL)].map(([literal]) => literal.slice(1, -1));
    const build = path.method === "join" ? join : resolve;
    yield build(path.base === "REPO_ROOT" ? root : testDir, ...segments);
  }
}

/**
 * Whether `content` names one of `areas` as a directory it walks — LOOSER than the suite's own
 * `bare.includes(area)` check above: a walker module typically joins the BARE segment name
 * (`join(root, "src")`, no trailing slash) rather than a slash-suffixed path literal, so a quoted
 * bare segment (`"src"`) counts too, not only a prefixed path literal (`"src/lib/x.ts"`).
 */
export function namesAreaLoosely(content, areas) {
  const bare = withoutRelativePathLiterals(content);
  for (const area of areas) {
    if (bare.includes(area)) return true;
    const segment = area.slice(0, -1);
    if (segment.length > 0 && new RegExp(`["'\`]${segment}["'\`]`).test(bare)) return true;
  }
  return false;
}

/**
 * W1-T4462 — A CENSUS THAT IMPORTS ITS WALKER SCRIPT LOOKS LIKE A PLAIN SUITE. MEASURED on #6967:
 * test/clock-signature-census.test.ts imports `scanClockSignatures` from
 * scripts/clock-signature-ratchet.mjs, whose OWN `readdirSync`-based walk of `src/` is what the
 * census actually holds — the test file's own text names no enumeration idiom and no `src/`
 * literal, so `walksAnArea` above never sees it. Follows one hop of the suite's imports/requires,
 * including `import(pathToFileURL(path).href)` for literal paths into `scripts/`, `src/`, or `bin/`.
 * A module that enumerates a population and names one of `areas` ({@link namesAreaLoosely}) makes
 * the suite that imports it a census suite too, exactly as if it had walked the tree inline.
 */
export function importedWalkerWalksArea(content, testDir, root, areas) {
  const importedPaths = relativeImportSpecifiers(content, { aliases: true })
    .map((spec) => /** @type {string} */ (repoImportPath(spec, testDir, root)));
  for (const abs of [...importedPaths, ...computedImportPaths(content, testDir, root)]) {
    const rel = relative(root, abs).split(sep).join("/");
    if (!/^(?:scripts|src|bin)\//.test(rel)) continue;
    let moduleContent;
    try {
      moduleContent = fs.readFileSync(join(root, rel), "utf8");
    } catch (err) {
      if ((err && /** @type {{code?: string}} */ (err).code) === "ENOENT") continue; // `x.ts` on disk: callsHelperWalker's
      throw err;
    }
    if (enumeratesPopulation(moduleContent) && namesAreaLoosely(moduleContent, areas)) return true;
  }
  return false;
}

// ── W1-T4787: A SUITE THAT CLONES THE REPOSITORY WALKS EVERY AREA ─────────────────────────────
// test/a-gate-run-leaves-the-tracked-tree-clean.test.ts runs the fast gate inside
// `isolatedCheckout(REPO_ROOT)` (test/helpers/isolated-checkout.ts), a `git clone` of the whole
// tree. It names no area and no enumeration idiom, so selector-shadow run 36525454210 saw it missed
// for #7740's src change. A clone copies every area, so it needs no area name to count.

/** The repository itself, spelled as a clone source: narrower than {@link REPO_ROOT_MARKER}, whose
 *  `repoDir` names the DESTINATION of most fixture clones in this tree. */
const CLONE_SOURCE_IS_REPO = /^(?:REPO_ROOT|repoRoot|process\.cwd\s*\(\s*\))$|\bimport\.meta\b|^(?:join|resolve)\s*\(\s*REPO_ROOT\b/;

/** Whether a `"clone"` argv in `content` clones the repository: its SOURCE, the first element after
 *  `"clone"` that is not a `-` option literal, is plainly the repository, never a fixture remote. */
function clonesRepoArgv(content) {
  for (const m of content.matchAll(/["'`]clone["'`]\s*,/g)) {
    const rest = content.slice(m.index + m[0].length, m.index + 400);
    const end = rest.indexOf("]");
    const source = (end === -1 ? rest : rest.slice(0, end)).split(",").map((a) => a.trim())
      .find((a) => a.length > 0 && !/^["'`]-/.test(a));
    if (source !== undefined && CLONE_SOURCE_IS_REPO.test(source)) return true;
  }
  return false;
}

/**
 * Whether the suite `content` (in `testDir`) clones the repository: by a clone argv of its own, or
 * by calling a name it imports from a `test/helpers/` module, with a repository-rooted argument,
 * when that helper's own clone argv clones its repository parameter. Relative imports and the
 * declared `#test/*` mapping are followed; a `.js` specifier resolves to its `.ts` source.
 */
export function clonesTheRepository(content, testDir, root) {
  const bare = withoutRelativePathLiterals(content);
  if (clonesRepoArgv(bare)) return true;
  for (const m of content.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*["']([.#][^"']+)["']/g)) {
    const names = m[1].split(",").map((n) => n.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop() ?? "")
      .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
    if (names.length === 0) continue;
    let abs;
    if (m[2].startsWith("#test/")) {
      let target;
      try {
        target = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"))?.imports?.["#test/*"];
      } catch (err) {
        if ((err && /** @type {{code?: string}} */ (err).code) === "ENOENT") continue;
        throw err;
      }
      if (typeof target !== "string" || !target.startsWith("./") || !/^[^*]*\*$/.test(target)) continue;
      const mapped = target.slice(2, -1) + m[2].slice("#test/".length);
      if (mapped.split(/[\\/]/).some((part) => /^(?:\.{1,2}|node_modules)$/i.test(part)) || /%2[ef]|%5c/i.test(mapped)) continue;
      abs = normalize(join(root, mapped));
    } else abs = repoImportPath(m[2], testDir, root);
    if (abs === undefined) continue;
    // Only a SHARED TEST HELPER: an imported src or scripts module is a suite's subject, not its walker.
    if (!relative(root, abs).split(sep).join("/").startsWith("test/helpers/")) continue;
    let moduleContent;
    for (const candidate of [abs, abs.replace(/\.js$/, ".ts")]) {
      try {
        moduleContent = fs.readFileSync(candidate, "utf8");
        break;
      } catch (err) {
        if ((err && /** @type {{code?: string}} */ (err).code) !== "ENOENT") throw err;
      }
    }
    if (moduleContent === undefined || !clonesRepoArgv(withoutRelativePathLiterals(moduleContent))) continue;
    for (const name of names) {
      if (enumerationCalls(bare, new RegExp(`\\b${name}\\s*\\(`, "g")).some((arg) => REPO_ROOT_MARKER.test(arg))) return true;
    }
  }
  return false;
}

// ── W1-T19131: A SUITE WHOSE SOURCE WALK LIVES IN A test/helpers/ MODULE ──────────────────────
// The sync-spawn censuses call test/helpers/daemon-loop-walk.ts, which lists tracked src and spells
// the verb `"ls" + "-files"`. The suite names no walk and the one-hop arm above follows no helper, so
// a src diff reached coverage-shard with the census unrun (#24329, #24087, #24233).

/** Each name a text calls, as {@link calls} finds one name. */
const CALLED_NAME = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g;
const TOP_LEVEL_FUNCTION = /^(?:export\s+)?(?:(?:async\s+)?function\b\s*\*?\s*|const\s+)([A-Za-z_$][\w$]*)/gm;

/** The name and body of each top-level function of comment-free `code`. */
function topLevelBodies(code) {
  const joined = code.replace(/(["'])[ \t]*\+[ \t]*\1/g, "");
  const found = [...joined.matchAll(TOP_LEVEL_FUNCTION)];
  return found.map((m, i) => [m[1], joined.slice(m.index + m[0].length, found[i + 1]?.index)]);
}

/** The functions of `bodies` that pass `test`, and every one that calls such a function, at any depth. */
function withCallers(bodies, test) {
  const reached = new Set(bodies.filter(([name, body]) => test(body, name)).map(([name]) => name));
  if (reached.size === 0) return reached;
  const callers = new Map(bodies.map(([name]) => [name, []]));
  for (const [name, body] of bodies) {
    for (const [, called] of body.matchAll(CALLED_NAME)) callers.get(called)?.push(name);
  }
  // A Set hands out what is added while it is walked, so this follows callers of callers to the end.
  for (const name of reached) for (const caller of callers.get(name)) reached.add(caller);
  return reached;
}

/** The top-level functions of a helper's comment-free `code` that list tracked files under one of
 *  `areas`, directly or by calling one that does. */
function trackedFileWalkers(code, areas) {
  const namesArea = (body) => [...areas].some((area) => new RegExp(`["'\`]${area}`).test(body));
  return withCallers(topLevelBodies(code), (body) => namesArea(body) && lsFilesWalksRepo(body));
}

/** The top-level functions of a source module's comment-free `code` that list files and name one of
 *  `areas`, each itself or through a function it calls. `test/` does not count: the test runners list
 *  it, and every test of a runner would join each diff that touches a test. */
function sourceTreeWalkers(code, areas) {
  return listersNaming(code, new Set([...areas].filter((area) => !area.startsWith("test/"))));
}

/** The top-level functions of `code` that list files and name one of `walked`. */
function listersNaming(code, walked) {
  const bodies = topLevelBodies(code);
  const lists = withCallers(bodies, enumeratesPopulation);
  return withCallers(bodies, (body, name) => lists.has(name) && namesAreaLoosely(body, walked));
}

function calls(code, name) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$.])${escapedName}\\s*\\(`).test(code);
}

/** The files a specifier's path can stand for: `x.js` is `x.ts` on disk, `x.mjs` may be `x.mts`. */
const sourceSpellings = (abs) => [abs.replace(/\.(m?)js$/, ".$1ts"), abs];

/** One module's walkers, kept while its text and the areas stay the same: hundreds of suites import one. */
const walkersByModule = new Map();
function walkersOf(rel, text, find, areas) {
  const key = [rel, find.name, ...[...areas].sort()].join(" ");
  const kept = walkersByModule.get(key);
  if (kept?.text === text) return kept.walkers;
  const walkers = find(runOrReadScanner().stripComments(text), areas);
  walkersByModule.set(key, { text, walkers });
  return walkers;
}

// The name stands in a lookbehind, so the search starts at the few parentheses and not at every word.
const CALL_ON_THE_REPOSITORY =
  /(?<=(?<![\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*)\(\s*(?:REPO_ROOT\b|repoRoot\s*\(\s*\)|process\.cwd\s*\(\s*\))/g;

/** The names `code` calls with the repository itself as the first argument. */
const calledOnTheRepository = (code) => new Set([...code.matchAll(CALL_ON_THE_REPOSITORY)].map(([, name]) => name));

/**
 * Whether the suite `content` (in `testDir`) calls a function it imports from a `test/helpers/`
 * module that lists tracked files under one of `areas`, or hands the repository itself to a function
 * of a TypeScript source module that does. A suite borrowing only that module's other functions, or
 * running its walk over a fixture, is not selected: thousands of suites import such a module.
 */
export function callsHelperWalker(content, testDir, root, areas) {
  const { stripComments } = runOrReadScanner();
  const onTheRepository = calledOnTheRepository(content);
  for (const m of content.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*["']([.#][^"']+)["']/g)) {
    const abs = repoImportPath(m[2], testDir, root);
    const rel = abs === undefined ? "" : relative(root, abs).split(sep).join("/");
    const isHelper = rel.startsWith("test/helpers/");
    if (!isHelper && !/^(?:scripts|src|bin)\//.test(rel)) continue;
    const names = m[1].split(",").map((specifier) => specifier.trim().split(/\s+as\s+/));
    const called = isHelper ? names : names.filter(([imported, local = imported]) => onTheRepository.has(local));
    if (called.length === 0) continue;
    let helper;
    // A source module under its own spelling is importedWalkerWalksArea's.
    for (const candidate of isHelper ? sourceSpellings(abs) : sourceSpellings(abs).slice(0, 1)) {
      try {
        helper = fs.readFileSync(candidate, "utf8");
        break;
      } catch (err) {
        if ((err && /** @type {{code?: string}} */ (err).code) !== "ENOENT") throw err;
      }
    }
    if (helper === undefined) continue;
    const walkers = walkersOf(rel, helper, isHelper ? trackedFileWalkers : sourceTreeWalkers, areas);
    if (walkers.size === 0) continue;
    const code = stripComments(content);
    const isCalled = isHelper ? (local) => calls(code, local) : (local) => calledOnTheRepository(code).has(local);
    if (called.some(([imported, local = imported]) => walkers.has(imported) && isCalled(local))) return true;
  }
  return false;
}

const LOADED_MODULE = /\bconst\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*\(*\s*await\s+import\s*\(\s*/g;

/** The repository module the path expression `expr` spells, itself or through the constants it names:
 *  `SCRIPT`, for `const SCRIPT = join(REPO_ROOT, "scripts", "x.mjs")`. `undefined` when it spells none. */
function spelledModule(expr, content, depth = 0) {
  const parts = [...expr.matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1].replace(/^(?:\.\.\/)+|^#/, ""));
  const first = parts.findIndex((part) => /^(?:scripts|src|bin)(?:\/|$)/.test(part));
  const last = parts.findIndex((part, i) => i >= first && /\.m?[jt]s$/.test(part));
  if (first !== -1 && last !== -1) return parts.slice(first, last + 1).join("/");
  if (depth === 3) return undefined;
  for (const name of new Set(expr.match(/\b[A-Za-z_$][\w$]*/g) ?? [])) {
    for (const init of initialisersOf(name, content)) {
      const found = spelledModule(init, content, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Whether the suite `content` hands the repository itself to a walker of a module it loads by a computed
 * path, `await import(pathToFileURL(SCRIPT).href)`. The two arms above follow a written specifier alone, so
 * the census of temp folder names went unrun for a test-only diff that removed two of them, and main turned
 * red (#25772). Here a walk of `test/` counts: only a call on the repository selects the suite.
 */
export function callsLoadedWalker(content, root, areas) {
  if (!/\bimport\s*\(\s*[^"'\s]/.test(content)) return false;
  const code = runOrReadScanner().stripComments(content);
  const paths = enumerationCalls(code, LOADED_MODULE);
  if (paths.length === 0) return false;
  const onTheRepository = calledOnTheRepository(code);
  return [...code.matchAll(LOADED_MODULE)].some(([, bound], i) => {
    const rel = spelledModule(paths[i], code);
    const file = rel && sourceSpellings(join(root, rel)).find((path) => fs.existsSync(path));
    if (!file) return false;
    const walkers = walkersOf(rel, fs.readFileSync(file, "utf8"), listersNaming, areas);
    const names = bound.startsWith("{")
      ? bound.slice(1, -1).split(",").map((name) => name.trim().split(/\s*:\s*/))
      : [...walkers].map((name) => [name, `${bound}.${name}`]);
    return names.some(([name, local = name]) => walkers.has(name) && onTheRepository.has(local));
  });
}

/**
 * The suites a diff joins that name none of its symbols — enumerated from the tree at run time,
 * never a registry. Listed when relevant to the changed areas: enumerates a population and names
 * a touched area, declares itself a rule suite (source diffs only), or reads a specific changed file as text. The first arm is deliberately loose
 * (over-listing costs one suite; under-listing is the silent miss this verb exists to end); the
 * second is exact. An empty changed-file set yields an empty list, unlike `classify()`'s SOURCE.
 */
/** W1-T13788 — the shared run-or-read scanner, loaded on the census path only: the coverage jobs check out a
 *  sparse tree to classify a diff, and it holds only the src modules `classify` reads. */
let scanner;
const runOrReadScanner = () => (scanner ??= createRequire(import.meta.url)("../src/lib/test-impact-map.ts"));

// Why: docs/forensics/diff-class.md#censussuitefiles.
export function censusSuiteFiles(changedFiles, root = REPO_ROOT, unresolved = new Map()) {
  const files = (changedFiles ?? []).filter((f) => typeof f === "string" && f.length > 0);
  if (files.length === 0) return [];
  const { stripComments, testFilesASuiteRunsOrReads } = runOrReadScanner();
  const areas = changedAreas(files);
  const changed = new Set(files);
  const rulesJoin = classify(files).class === CLASSES.SOURCE;
  const testDir = join(root, "test");
  const out = [];
  const runsOrReads = new Map();
  for (const abs of suiteFiles(testDir)) {
    const rel = relative(root, abs).split(sep).join("/");
    let content;
    try {
      content = fs.readFileSync(abs, "utf8");
    } catch (err) {
      // W1-T3602: `readdirSync` above is a SNAPSHOT; a concurrently-run suite (e.g.
      // test/a-ci-skip-guard-can-fire-unconditionally.test.ts's "UNSTAGED suite" probe) can write
      // and then remove a real, untracked `test/*.test.ts` file WHILE this loop is still walking
      // the directory it listed a moment earlier — node's test runner executes files in parallel by
      // default, so this snapshot-then-read TOCTOU is a genuine, measured race (reproduced under a
      // full, un-sharded local suite run), never a synthetic one. A file that vanished between the
      // two syscalls was never a real member of the population this run enumerates over, so
      // skipping it changes no census answer for a real, present file. Only ENOENT is swallowed —
      // any OTHER read failure (permissions, a genuinely corrupt tree) still propagates and fails
      // this call closed, exactly as the CLI's own `--plan-reading-root`-driven test demands for a
      // missing DIRECTORY.
      if ((err && /** @type {{code?: string}} */ (err).code) === "ENOENT") continue;
      throw err;
    }
    const lost = unresolvedImports(content, dirname(abs), root);
    if (lost.length > 0) unresolved.set(rel, lost);
    if (changed.has(rel)) continue; // a suite the diff itself edits is already in hand
    // A suite walking its own roots names them as bare segments as often as an imported walker does:
    // `["plan", "docs"].map((d) => join(REPO_ROOT, d))` went unselected for #12389 and turned main red.
    const walksAnArea =
      (enumeratesPopulation(content) && namesAreaLoosely(content, areas)) ||
      importedWalkerWalksArea(content, dirname(abs), root, areas) ||
      callsHelperWalker(content, dirname(abs), root, areas) ||
      callsLoadedWalker(content, root, areas);
    // W1-T13788: a test path read only inside a comment is named, not read.
    const namesATest = content.includes(".test.ts");
    const code = namesATest ? stripComments(content) : content;
    const readsAChangedFile = [...sourceTextPathsRead(content)]
      .some((p) => changed.has(p) && (!p.endsWith(".test.ts") || sourceTextPathsRead(code).has(p)));
    if (namesATest) {
      const paths = testFilesASuiteRunsOrReads(code).filter((p) => p !== rel);
      if (paths.length > 0) runsOrReads.set(rel, paths);
    }
    if ((rulesJoin && isRuleSuitePath(rel, content)) || walksAnArea || readsAChangedFile ||
      // A root-level file (CLAUDE.md) has no area; its readers alone run for it (W1-T4397).
      (areas.size > 0 && clonesTheRepository(content, dirname(abs), root))) out.push(rel);
  }
  // W1-T13788: a suite that runs a changed test as a child or reads its text joins, and so does a suite that
  // runs or reads one that joined this way, until none joins (#19469 changed a test another suite spawns).
  const reached = new Set(files);
  for (let grew = true; grew;) {
    grew = false;
    for (const [rel, paths] of runsOrReads) {
      if (reached.has(rel) || !paths.some((p) => reached.has(p))) continue;
      reached.add(rel);
      if (!out.includes(rel)) out.push(rel);
      grew = true;
    }
  }
  out.sort();
  return out;
}

/** The repository modules the import statements at the head of a suite name in a form this selector finds
 *  no file for, so no walk in them can select it. One such form, skipped in silence, let #24511 merge red.
 *  Only the head: a fixture quoted further down imports modules that exist nowhere. */
export function unresolvedImports(content, testDir, root) {
  const lost = [];
  // One blank, comment or import statement at a time: one pattern for a whole run of them can backtrack.
  const part = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|import\s[^"';]*["']([^"']+)["'](?:\s*with\s*\{[^}]*\})?;?/y;
  for (let m = part.exec(content); m !== null; m = part.exec(content)) {
    if (m[1] === undefined) continue;
    const abs = /^[.#]/.test(m[1]) ? repoImportPath(m[1], testDir, root) : undefined;
    if (abs === undefined) continue;
    if (!sourceSpellings(abs).some((path) => fs.statSync(path, { throwIfNoEntry: false })?.isFile())) {
      lost.push(m[1]);
    }
  }
  return lost;
}

/** One line for the job log: how many suites import a module the selector found no file for, and which. */
function unresolvedImportsLine(unresolved) {
  const named = [...unresolved].map(([suite, modules]) => `${suite} (${modules.join(", ")})`);
  return `diff-class: census unresolved_imports=${named.length}${named.length > 0 ? `: ${named.join("; ")}` : ""}`;
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────

function readChangedFilesArg(value) {
  const raw = value === "-" ? readFileSync(0, "utf8") : readFileSync(value, "utf8");
  return parseChangedFiles(raw);
}

function deletesOnlyPlanShards(root, files) {
  if (files.length === 0 || !files.every((path) => /^plan\/tasks\.d\/[^/]+\.yaml$/.test(path))) return false;
  try {
    // A checkout can lose its last shard, but it must still have a readable plan directory.
    readdirSync(join(root, "plan"));
    return files.every((path) =>
      lstatSync(join(root, path), { throwIfNoEntry: false }) === undefined);
  } catch (err) {
    console.error(`diff-class: could not confirm shard deletions, using the full plan-reading selector — ${err}`);
    return false;
  }
}

export function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "changed-files": { type: "string" },
      // Coverage-only optimization: required coverage still registers, but test-only diffs do not
      // spend ~39 minutes installing browsers and collecting an unchanged source-coverage graph.
      "coverage-class": { type: "boolean", default: false },
      "list-plan-reading-suites": { type: "boolean", default: false },
      // W1-T7809: the author lane's shard readers and plan-integrity suites.
      "list-plan-only-suites": { type: "boolean", default: false },
      // W1-T4395: prints "files" then the changed test files plus the census suites that walk them, or "full",
      // or nothing (not a test-only diff).
      "test-only-run": { type: "boolean", default: false },
      // W1-T2680: given a changed-file list, print every suite that WALKS a population those files
      // belong to, or READS one of them as text — the suites `git grep -l <symbol>` cannot reach.
      "list-census-suites": { type: "boolean", default: false },
      // TEST-ONLY: overrides the enumeration root passed to planReadingSuiteFiles(). ci.yml never
      // passes this flag (it always enumerates the real repo tree); it exists so
      // test/fast-lane-classifier.test.ts can drive main()'s own --list-plan-reading-suites catch
      // block (below) as a REAL subprocess, by pointing it at a directory that does not exist, and
      // so genuinely throws — without chmod'ing a file under the real test/ dir, which
      // test/host-capability-fixtures.test.ts ratchets against a declared allowlist this task's
      // file scope (W1-T1227) does not include.
      "plan-reading-root": { type: "string" },
    },
  });

  if (values["test-only-run"]) {
    try {
      const run = testOnlyRun(readChangedFilesArg(values["changed-files"]));
      if (run) console.log(run.mode === "files" ? ["files", ...run.files].join("\n") : "full");
      process.exitCode = 0;
    } catch (err) {
      // An unreadable list prints nothing, so the caller keeps the ordinary classification.
      console.error(`diff-class: FAILED to read the changed files for --test-only-run — ${err && err.message ? err.message : String(err)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (values["list-census-suites"]) {
    try {
      const files = readChangedFilesArg(values["changed-files"]);
      const root = values["plan-reading-root"] ?? REPO_ROOT;
      const unresolved = new Map();
      for (const path of censusSuiteFiles(files, root, unresolved)) console.log(path);
      console.error(unresolvedImportsLine(unresolved));
      process.exitCode = 0;
    } catch (err) {
      console.error(`diff-class: FAILED to enumerate the census suite set — ${err && err.message ? err.message : String(err)}`);
      console.error("diff-class: printing NOTHING — a caller reading zero lines here must fail closed and run the full suite.");
      process.exitCode = 1;
    }
    return;
  }

  if (values["list-plan-only-suites"]) {
    try {
      const root = values["plan-reading-root"] ?? REPO_ROOT;
      for (const path of planOnlySuiteFiles(root, readChangedFilesArg(values["changed-files"]))) console.log(path);
      process.exitCode = 0;
    } catch (err) {
      console.error(`diff-class: FAILED to enumerate the plan-only suite set — ${err && err.message ? err.message : String(err)}`);
      console.error("diff-class: printing NOTHING — a caller reading zero lines here must fail closed.");
      process.exitCode = 1;
    }
    return;
  }

  if (values["list-plan-reading-suites"]) {
    try {
      const root = values["plan-reading-root"] ?? REPO_ROOT;
      const changed = values["changed-files"] ? readChangedFilesArg(values["changed-files"]) : [];
      const deletionOnly = deletesOnlyPlanShards(root, changed);
      const suites = deletionOnly
        ? [...new Set([...planOnlySuiteFiles(root, changed), ...censusSuiteFiles(changed, root)])].sort()
        : planReadingSuiteFiles(root, changed);
      const previous = changed.length > 0 ? planReadingSuiteFiles(root).length : suites.length;
      const selection = deletionOnly ? " selection=deletion-only" : "";
      console.error(`diff-class: plan-reading selected_count=${suites.length} previous_count=${previous}${selection}`);
      for (const path of suites) console.log(path);
      process.exitCode = 0;
    } catch (err) {
      console.error(`diff-class: FAILED to enumerate the plan-reading suite set — ${err && err.message ? err.message : String(err)}`);
      console.error("diff-class: printing NOTHING — a caller reading zero lines here must fail closed and run the full suite.");
      process.exitCode = 1;
    }
    return;
  }

  let files;
  try {
    files = readChangedFilesArg(values["changed-files"]);
  } catch (err) {
    console.error(`diff-class: could not read --changed-files: ${err && err.message ? err.message : String(err)}`);
    files = undefined; // classify() below treats this as undeterminable — fails closed to SOURCE
  }

  const { class: cls, reason } = values["coverage-class"] ? classifyCoverage(files) : classify(files);
  console.error(`diff-class: ${cls} — ${reason}`);
  console.log(cls);
  process.exitCode = 0; // ALWAYS 0 in classify mode — the class token on stdout carries the verdict
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
