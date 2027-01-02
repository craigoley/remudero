/**
 * CENSUS COUNTS AND SUITES, ASKED BEFORE THE PUSH.
 *
 * A census walks a whole population and names none of a caller's symbols, so the `git grep
 * <symbol>` sweep an author runs cannot find one this diff breaks. MEASURED in one session
 * (2026-09-23/24): #6955 (fixture-copy), #6962 (comment-load) and #6986 (clock signature) each
 * burned a CI round on exactly that, and #6967 and #7001 turned main red on a comment-load row.
 *
 * W1-T3225 took the census SUITES out of hooks/pre-push: spawning the runner caught none of nine
 * incidents and twice damaged the repository. This asks the same questions a different way: it
 * imports each census's own counter from scripts/, reads files, and spawns only `git merge-base`,
 * `git diff` and `git show`. It builds no fixture and starts no runner. The ONE exception is the
 * instrument-surface census (W1-T5101): its declarations live in src/lib/review.ts, which loads only
 * under tsx, so a diff that can matter spawns scripts/lib/instrument-surface-census.mjs as a child
 * (`node --import tsx`), and a diff that cannot never starts it.
 *
 * W1-T17061: the counts-only pass has the same kind of child for the reach ratchet's importer count, started only for
 * a diff whose suite names src/run-task.ts in a way its merge base did not (see runTaskImporterCount). The import ring is
 * counted by the same child, only for a diff whose source file gains an import of the repository (see importRingGrowth).
 *
 * W1-T5617 PARTLY REVERSES W1-T3225 for the census-admitted suites: `CENSUS_ADMITTED_MEMBERS`
 * (src/lib/ci-parity.ts) names suites measured under the fast-gate census bound, and only `rmd
 * preflight` ran them, which no worker has run since W1-T464. A diff joining one's `walks` population
 * now RUNS those suites in a `node --test` child with every GIT_* variable stripped (the
 * W1-T3224 mechanism behind the damage W1-T3225 recorded), bounded, and read from its TAP. They run
 * on head; failing suites run again in a private merge-base checkout borrowing node_modules.
 * Only head-red/base-green refuses; an unrunnable base is not measured (W1-T5663).
 *
 * ONLY GROWTH THIS BRANCH CAUSES REFUSES. Each count is taken twice, on this tree and on the merge
 * base with `--base`, and a finding blocks only when the base did not already carry it (or this
 * branch grew it further). A census main already fails is main's to fix. Blocking every push on
 * it would be a bound that fires on a healthy condition, which is this repo's recurring defect.
 *
 * Exit 0 clean, 1 a caused violation, 2 could not measure (the hook does not block on 2).
 */
import { spawn, spawnSync } from "node:child_process";
import { parse, parseExpressionAt } from "acorn";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism, homedir, loadavg, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, posix, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
// By its file, as src/lib/typescript-scanner.ts explains: the daemon's bundle hoists this import to its own start.
import { createScanner, NodeFlags, SyntaxKind } from "../node_modules/typescript/dist/ast/index.js";
import { isMainModule } from "./lib/argv.mjs";
import { git } from "./lib/git.mjs";
// A static import keeps the codemod an ES module: require()-ing it under tsx compiles it as
// CommonJS, which reports a synthetic scripts/<define:import.meta> coverage source.
import { analyzeSource } from "./test-repo-root-codemod.mjs";
import { scanSource as scanChildCoverage } from "./coverage-session-blanking-check.mjs";
import { captureStepSync } from "./lib/author-step-capture.mjs";
import { describeJudgedRun, judgedNodeTestArgs, judgeRun, prepareJudgedRun } from "./pure-test-pool.mjs";
import { fixtureRetentionReason, retainFixture } from "./lib/retained-fixtures.mjs";
import { measureTree } from "./lib/instrument-surface-census.mjs";
import {
  DEFAULT_BASELINE_RELATIVE_PATH as CLOCK_BASELINE,
  readBaseline as readClockBaseline,
  scanClockSignaturesFromText,
} from "./clock-signature-ratchet.mjs";
import {
  CEILING_BUCKET_COMMENTS,
  MEASURED_ROOTS,
  countCommentLines,
  listMeasuredFiles,
} from "./comment-load-ratchet.mjs";
import { DEPS_INTERFACE_BASELINE, DEPS_INTERFACE_CEILING_KEYS, depsInterfaceCounts } from "./deps-interface-census.mjs";
import { BOUND_KIND_BASELINE, boundDeclarations } from "./bound-kind.mjs";
import { HOUSE_LITERALS, houseLiteralCounts, listHouseLayoutSrcFiles, qualifiedRunTaskLayoutSplit } from "./house-layout-census.mjs";
import {
  FIXTURE_COPY_CENSUS_FILENAME,
  FIXTURE_COPY_SIGNATURES,
  countFixtureCopiesInTexts,
  fixtureCopySignaturesThatMayRise,
  isIgnoredTestDir,
  listFixtureCopyFiles,
} from "./fixture-copy-census.mjs";

export const FIXTURE_COPY_BASELINE = "scripts/fixture-copy-baseline.json";
const FIXTURE_BUILDER_FORMS_SUITE = "test/rules/a-generic-or-async-fixture-builder-is-counted-by-the-fixture-copy-census.test.ts";
export const CENSUS_SNAPSHOT_ENV = "RMD_CENSUS_SNAPSHOT";
/** W1-T19878: the facts file the harness hands over ({@link readFacts}). Harness code sets it on every start, empty where it has none. */
export const LEDGER_STEP_FACTS_ENV = "RMD_LEDGER_STEP_FACTS";
export const CENSUS_SNAPSHOT_ROOTS = [...MEASURED_ROOTS, "test", "plan"];

export function readCensusSnapshot(path = process.env[CENSUS_SNAPSHOT_ENV]) {
  return path ? parseCensusSnapshot(readFileSync(path, "utf8")) : null;
}

function parseCensusSnapshot(text) {
  const snapshot = JSON.parse(text);
  if (snapshot.version !== 1 || typeof snapshot.root !== "string" || typeof snapshot.mergeBase !== "string" ||
      !Array.isArray(snapshot.headPaths) || !Array.isArray(snapshot.basePaths) ||
      !snapshot.baseBlobs || typeof snapshot.baseBlobs !== "object" || Array.isArray(snapshot.baseBlobs) ||
      !snapshot.mainBlobs || typeof snapshot.mainBlobs !== "object" || Array.isArray(snapshot.mainBlobs)) {
    throw new Error("invalid census snapshot");
  }
  if (snapshot.listedPaths !== undefined && !Array.isArray(snapshot.listedPaths)) throw new Error("invalid census snapshot");
  for (const name of [...(snapshot.listedPaths ?? []), ...snapshot.headPaths, ...snapshot.basePaths, ...Object.keys(snapshot.baseBlobs), ...Object.keys(snapshot.mainBlobs)]) {
    if (typeof name !== "string" || posix.isAbsolute(name) || name.split("/").includes("..")) {
      throw new Error("invalid census snapshot path");
    }
  }
  if (snapshot.basePaths.some((p) => typeof snapshot.baseBlobs[p] !== "string") ||
      Object.values(snapshot.mainBlobs).some((text) => typeof text !== "string")) throw new Error("invalid census snapshot blobs");
  return snapshot;
}

// Include new census files before the harness stages them; deleted files disappear from the live population. A test run's
// ignored leftovers are not among them: git never stages those.
export function censusSnapshotPaths(snapshot) {
  const paths = new Set(snapshot.headPaths.filter((p) => existsSync(join(snapshot.root, p))));
  function walk(dir) {
    if (!existsSync(join(snapshot.root, dir))) return;
    for (const entry of readdirSync(join(snapshot.root, dir), { withFileTypes: true })) {
      const path = posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dir !== "test" || !isIgnoredTestDir(entry.name)) walk(path);
      } else if (entry.isFile() && (/\.(?:ts|mts|mjs|js|cjs|json|ya?ml|sh|toml|txt)$/.test(path) || !posix.extname(path))) paths.add(path);
    }
  }
  for (const dir of CENSUS_SNAPSHOT_ROOTS) walk(dir);
  return [...paths].sort();
}

// W1-T15795: the reader census answers `git ls-files --cached --others --exclude-standard` from the snapshot, so it
// needs git's own unfiltered list. censusSnapshotPaths keeps only census roots, and a suite that reads docs/ or
// tsconfig.json then has no root, no walk, and no membership. The round's new and deleted files are taken from its
// tree, as censusSnapshotPaths does. A snapshot written before listedPaths existed answers as before.
export function censusSnapshotListedPaths(snapshot) {
  if (snapshot.listedPaths === undefined) return censusSnapshotPaths(snapshot);
  const listed = snapshot.listedPaths.filter((p) => existsSync(join(snapshot.root, p)));
  return [...new Set([...listed, ...censusSnapshotPaths(snapshot)])].sort();
}

const CLOCK_FIELDS = ["legacy", "dateNow", "newDate"];
const CLOCK_SCOPE_RE = /^src\/.+\.ts$/;
/** A test file at any depth under test/, except test/fixtures/** (data, never a suite). */
const FIXTURE_SCOPE_RE = /^test\/(?!fixtures\/)(?:[^/]+\/)*[^/]+\.test\.ts$/;

/** A count is this branch's to answer for when it is over its ceiling here, and the base was
 *  either under its own ceiling or carried a smaller count. */
function caused(head, headCeiling, base, baseCeiling) {
  return head > headCeiling && (base <= baseCeiling || head > base);
}

function parseOr(text, parse, fallback) {
  return text === null ? fallback : parse(text);
}

function clockViolations({ changed, readHead, readBase }) {
  const headBaseline = parseOr(readHead(CLOCK_BASELINE), (t) => readClockBaseline(t, CLOCK_BASELINE), {});
  const baseBaseline = parseOr(readBase(CLOCK_BASELINE), (t) => readClockBaseline(t, CLOCK_BASELINE), {});
  const paths = new Set(changed.filter((p) => CLOCK_SCOPE_RE.test(p)));
  if (changed.includes(CLOCK_BASELINE)) {
    for (const key of [...Object.keys(headBaseline), ...Object.keys(baseBaseline)]) if (key !== "_comment") paths.add(key);
  }
  const zero = { legacy: 0, dateNow: 0, newDate: 0 };
  const scan = (text) => (text === null ? zero : scanClockSignaturesFromText(text));
  const out = [];
  for (const path of [...paths].sort()) {
    const head = scan(readHead(path));
    const base = scan(readBase(path));
    for (const field of CLOCK_FIELDS) {
      const headCeiling = headBaseline[path]?.[field] ?? 0;
      if (caused(head[field], headCeiling, base[field], baseBaseline[path]?.[field] ?? 0)) {
        out.push(
          `clock-signature: ${path} ${field} ${head[field]} > baseline ${headCeiling} — move it onto ` +
            `src/lib/clock.ts's Clock port, or record the row in ${CLOCK_BASELINE}`,
        );
      }
    }
  }
  return out;
}

function commentLoadViolations({ changed, readHead, measuredFiles, reportCommentSignal = () => {} }) {
  const measured = new Set(measuredFiles);
  for (const path of changed.filter(path => measured.has(path))) {
    const text = readHead(path);
    if (text === null) continue;
    const { comments } = countCommentLines(text, path);
    if (comments > CEILING_BUCKET_COMMENTS) reportCommentSignal({ path, comments, policy: "nonblocking-followup" });
  }
  return [];
}

function fixtureCopyViolations({ changed, readHead, readBase, testFiles }) {
  const scoped = changed.filter((p) => FIXTURE_SCOPE_RE.test(p) && !p.endsWith(`/${FIXTURE_COPY_CENSUS_FILENAME}`));
  if (scoped.length === 0 && !changed.includes(FIXTURE_COPY_BASELINE)) return [];
  const headBaseline = parseOr(readHead(FIXTURE_COPY_BASELINE), JSON.parse, {});
  const baseBaseline = parseOr(readBase(FIXTURE_COPY_BASELINE), JSON.parse, {});
  // A text both trees hold is read once. Under unchanged ceilings only a count that rose can be refused, so a branch
  // whose changed files add nothing to any count is answered from those files alone (the full count took 5 s of CPU).
  const known = new Map();
  const texts = (read) => scoped.map(read).filter((text) => text !== null);
  if (FIXTURE_COPY_SIGNATURES.every((sig) => (headBaseline[sig] ?? 0) === (baseBaseline[sig] ?? 0)) &&
      fixtureCopySignaturesThatMayRise(texts(readBase), texts(readHead), known).length === 0) return [];
  const headTexts = new Map();
  for (const name of testFiles) {
    const text = readHead(`test/${name}`);
    if (text !== null) headTexts.set(name, text);
  }
  // The base population is this tree with each changed test file read at the base instead — the
  // unchanged files are identical on both sides, so only the diff is fetched from git.
  const baseTexts = new Map(headTexts);
  for (const path of scoped) {
    const name = path.slice("test/".length);
    const text = readBase(path);
    if (text === null) baseTexts.delete(name);
    else baseTexts.set(name, text);
  }
  const head = countFixtureCopiesInTexts(headTexts, known);
  const base = countFixtureCopiesInTexts(baseTexts, known);
  return FIXTURE_COPY_SIGNATURES.filter((sig) =>
    caused(head[sig], headBaseline[sig] ?? 0, base[sig], baseBaseline[sig] ?? 0),
  ).map(
    (sig) =>
      `fixture-copy: ${sig} ${head[sig]} > baseline ${headBaseline[sig] ?? 0} — build the fixture with ` +
      "test/helpers/ (git-repo.ts, fake-github.ts, gh-shim.ts, ledger-fixture.ts) instead of by hand",
  );
}

/** Every src file's text on this tree, and the same population with each changed src file read at the merge
 *  base instead — the unchanged files are identical on both sides, so only the diff is fetched from git. */
function srcTextsOnBothSides({ scoped, readHead, readBase, srcFiles = [] }) {
  const headTexts = new Map();
  for (const path of srcFiles) {
    const text = readHead(path);
    if (text !== null) headTexts.set(path, text);
  }
  const baseTexts = new Map(headTexts);
  for (const path of scoped) {
    const text = readBase(path);
    if (text === null) baseTexts.delete(path);
    else baseTexts.set(path, text);
  }
  return { head: [...headTexts.values()], base: [...baseTexts.values()], headByPath: headTexts, baseByPath: baseTexts };
}

function houseLayoutViolations(input) {
  const scoped = input.changed.filter((p) => CLOCK_SCOPE_RE.test(p));
  if (scoped.length === 0) return [];
  const texts = srcTextsOnBothSides({ ...input, scoped });
  const head = houseLiteralCounts(texts.head);
  const base = houseLiteralCounts(texts.base);
  const split = qualifiedRunTaskLayoutSplit(texts.baseByPath, texts.headByPath);
  for (const [literal, count] of Object.entries(split)) {
    input.reportHouseLayoutSplit?.(`house-layout: W1-T9332 qualified structural split: ${literal} raw physical files ${head[literal]}, merge base ${base[literal]}; excluding ${count} conserved split duplicate`);
  }
  return HOUSE_LITERALS.filter((literal) => caused(head[literal] - (split[literal] ?? 0), base[literal], base[literal], base[literal])).map(
    (literal) =>
      `house-layout: ${literal} now in ${head[literal]} non-test src files, up from ${base[literal]} at the ` +
      "merge base — resolve it through resolveRepoLayout (src/lib/repo-layout.ts)" +
      (split[literal] ? " [W1-T9332 qualified structural split: one physical duplicate excluded]" : ""),
  );
}

function depsInterfaceViolations(input) {
  const scoped = input.changed.filter((p) => CLOCK_SCOPE_RE.test(p));
  if (scoped.length === 0 && !input.changed.includes(DEPS_INTERFACE_BASELINE)) return [];
  const headBaseline = parseOr(input.readHead(DEPS_INTERFACE_BASELINE), JSON.parse, {});
  const baseBaseline = parseOr(input.readBase(DEPS_INTERFACE_BASELINE), JSON.parse, {});
  const texts = srcTextsOnBothSides({ ...input, scoped });
  const head = depsInterfaceCounts(texts.head);
  const base = depsInterfaceCounts(texts.base);
  const out = [];
  for (const [count, key] of Object.entries(DEPS_INTERFACE_CEILING_KEYS)) {
    // The lower of the two ceilings, so raising one in this diff never excuses the growth it rides in on.
    const ceiling = Math.min(headBaseline[key] ?? Infinity, baseBaseline[key] ?? Infinity);
    if (caused(head[count], ceiling, base[count], baseBaseline[key] ?? Infinity)) {
      out.push(
        `deps-interface: ${count} ${head[count]} > baseline ${ceiling} — reuse an existing seam ` +
          '(Pick<PreflightFastDeps, "spawn"> is the counted-sibling remedy) instead of adding another *Deps shape',
      );
    }
  }
  return out;
}

function testRepoRootViolations({ changed, readHead, readBase }) {
  const paths = changed.filter((p) => /^test\/(?!helpers\/|setup\/|lib\/|fixtures\/).*\.test\.ts$/.test(p));
  const out = [];
  let headCount = 0;
  let baseCount = 0;
  for (const path of paths) {
    const head = readHead(path);
    const base = readBase(path);
    const derivesRoot = (text) => {
      if (text === null || !/import\s*\.\s*meta|__dirname/.test(text)) return false;
      return analyzeSource(text, path).computations.length > 0;
    };
    const headOwnsRoot = derivesRoot(head);
    headCount += Number(headOwnsRoot);
    baseCount += Number(derivesRoot(base));
    if (base === null && headOwnsRoot) {
      out.push(`test-repo-root: new test ${path} derives its own root — import #test/helpers/repo-root.js`);
    }
  }
  // Unchanged files cancel: comparing changed-file counts asks the whole-tree ratchet's question.
  if (headCount > baseCount) {
    out.push(`test-repo-root: own-folder root files in the diff head=${headCount}, merge base=${baseCount} — ` +
      "import #test/helpers/repo-root.js; run test/every-test-finds-the-repo-root-through-one-helper.test.ts");
  }
  return out;
}

/** Parse tracked src TypeScript files, or supplied texts, without creating a type-checking program. */
export function bareIdentifierCensus({ root = process.cwd(), ignoreParseErrors = false,
  files = gitOut(root, ["ls-files", "-z", "--", "src/*.ts", "src/**/*.ts"]).split("\0").filter(Boolean),
  read = (path) => readFileSync(join(root, path), "utf8") } = {}) {
  // Loaded when called, not imported: the sync API finds its native binary from its own file, so a static import
  // would pack that lookup into every bundle reaching this script (src/lib/gate-gardener.ts imports it).
  const { API } = createRequire(import.meta.url)("typescript/sync");
  const api = new API({ cwd: root });
  const violations = [];
  let parsed = 0;
  try {
    for (const file of files) {
      const retained = api.createSourceFile(resolve(root, file), read(file));
      try {
        const source = retained.sourceFile;
        // TypeScript recovery can synthesize identifier statements from malformed text. The
        // direct census exposes those nodes for its parser-recovery positive control; enforcement
        // comparisons ignore them because recovery nodes are not source statements.
        if (!ignoreParseErrors || (source.flags & NodeFlags.ThisNodeOrAnySubNodesHasError) === 0) {
          const visit = (node) => {
            if (node.kind === SyntaxKind.ExpressionStatement && node.expression.kind === SyntaxKind.Identifier) {
              const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
              violations.push(`${file}:${line}`);
            }
            node.forEachChild(visit);
          };
          visit(source);
        }
        parsed++;
      } finally {
        retained.dispose();
      }
    }
    return { parsed, violations };
  } finally {
    api.close();
  }
}

function bareIdentifierViolations({ changed, readHead, readBase, ignoreBareIdentifierParseErrors = false }) {
  const paths = changed.filter((path) => /^src\/.*\.ts$/.test(path));
  if (paths.length === 0) return [];
  const scan = (read) => bareIdentifierCensus({
    files: paths.filter((path) => read(path) !== null), read,
    ignoreParseErrors: ignoreBareIdentifierParseErrors,
  }).violations;
  const before = scan(readBase);
  const remaining = new Map(paths.map((path) => [path, before.filter((hit) => hit.startsWith(`${path}:`)).length]));
  return scan(readHead).filter((hit) => {
    const path = hit.slice(0, hit.lastIndexOf(":"));
    const count = remaining.get(path);
    if (count > 0) { remaining.set(path, count - 1); return false; }
    return true;
  }).map((hit) => `bare-identifier: ${hit} — remove the identifier expression statement that does nothing`);
}

/**
 * Every census violation this branch causes. Pure over its readers, so every arm is testable
 * without git: `readHead` and `readBase` return a repo-relative file's text on this tree and at
 * the merge base, or null when it does not exist there.
 *
 * @param {{ changed: string[], readHead: (p: string) => string | null, readBase: (p: string) => string | null,
 *   measuredFiles: string[], testFiles: string[], reportHouseLayoutSplit?: (line: string) => void,
 *   runWriteOnlyLedgerStep?: () => { status: number | null, stdout: string } }} input
 */
export function evaluateCensusPrecheck(input) {
  return [
    ...negativeReachabilityViolations(input),
    ...clockViolations(input),
    ...commentLoadViolations(input),
    ...fixtureCopyViolations(input),
    ...houseLayoutViolations(input),
    ...depsInterfaceViolations(input),
    ...scriptRatchetViolations(input),
    ...testRepoRootViolations(input),
    ...bareIdentifierViolations(input),
    ...boundKindViolations(input),
    ...writeOnlyLedgerStepViolations({ changed: input.changed, readHead: input.readHead, runRatchet: input.runWriteOnlyLedgerStep }),
  ];
}

const NEGATIVE_REACHABILITY_SUITE = "test/negative-reachability-ratchet.test.ts";

/** Ask the fixture-less validator census before a worker returns its edits. Keep the gate's
 * declaration, marker and assertion-window grammar; no baseline is written by this check. */
function negativeReachabilityViolations({ changed, readHead, readBase, testFiles, negativePaths }) {
  if (!changed.some((p) => /^src\/.*\.ts$/.test(p) || /^test\/.*\.(ts|mjs)$/.test(p))) return [];
  const gate = readHead(NEGATIVE_REACHABILITY_SUITE);
  if (gate === null) return [];
  const table = /const BASELINE_RE_FIXTURELESS[^=]*=\s*\{([^}]+)\}/.exec(gate)?.[1];
  if (!table) throw new Error("negative-reachability: validator baseline could not be read");
  const baseline = Object.fromEntries([...table.matchAll(/"([^"]+)":\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]));
  const paths = [...new Set([...(negativePaths ?? testFiles), ...changed])].filter((p) => /^test\/.*\.(ts|mjs)$/.test(p));
  const outcomes = (corpus) => {
    const arms = new Map();
    for (const m of corpus.matchAll(/\b([A-Z][A-Z0-9_]*_RE)\.(test|exec)\(/g)) {
      let end = m.index + m[0].length;
      let depth = 1;
      for (; end < corpus.length && depth > 0; end++) {
        if (corpus[end] === "(") depth++;
        else if (corpus[end] === ")") depth--;
      }
      const window = corpus.slice(Math.max(0, m.index - 120), end + 200);
      const previous = arms.get(m[1]) ?? [false, false];
      arms.set(m[1], [previous[0] || /\bfalse\b|,\s*null\s*\)|===\s*null\b/.test(window),
        previous[1] || /\btrue\b|!==\s*null\b|\)\??\.\[/.test(window)]);
    }
    return arms;
  };
  const count = (source, arms) => {
    const lines = source.split("\n");
    return lines.flatMap((line, i) => {
      const symbol = /^(?:export )?const ([A-Z][A-Z0-9_]*_RE)\b\s*=/.exec(line)?.[1];
      if (!symbol || /structurally total/i.test(lines.slice(Math.max(0, i - 5), i + 1).join("\n"))) return [];
      return arms.get(symbol)?.every(Boolean) ? [] : [symbol];
    });
  };
  const changedPaths = new Set(changed);
  const headTexts = new Map(paths.map((p) => [p, readHead(p) ?? ""]));
  const headTests = outcomes([...headTexts.values()].join("\n"));
  const baseTests = outcomes(paths.map((p) => changedPaths.has(p) ? readBase(p) ?? "" : headTexts.get(p)).join("\n"));
  return [...new Set([...(negativePaths ?? []), ...changed])].filter((p) => /^src\/.*\.ts$/.test(p)).flatMap((path) => {
    const head = count(readHead(path) ?? "", headTests);
    const base = count((changedPaths.has(path) ? readBase(path) : readHead(path)) ?? "", baseTests);
    if (head.length <= Math.max(baseline[path] ?? 0, base.length)) return [];
    return [`negative-reachability: ${path}: ${head.length} fixture-less surface(s) > baseline ${baseline[path] ?? 0} (${head.join(", ")}) — ` +
      "add fixtures driving the unhealthy and healthy arms and asserting distinct outputs; no allowlist to add it to"];
  });
}

/** W1-T19397: a changed source file's bound-shaped constants, and the baseline rows that name it, as the bound-kind census
 *  reads them (test/bound-kind-declared.test.ts). A finding the merge base already had is main's. */
function boundKindViolations({ changed, readHead, readBase }) {
  const listed = (read) => {
    const rows = parseOr(read(BOUND_KIND_BASELINE), JSON.parse, null)?.grandfathered;
    return Array.isArray(rows) ? rows.map(String) : null;
  };
  const head = listed(readHead);
  if (head === null) return [];
  const base = listed(readBase) ?? [];
  const files = new Set(changed.filter((p) => p.startsWith("src/") && p.endsWith(".ts")));
  if (changed.includes(BOUND_KIND_BASELINE)) for (const row of [...head, ...base]) files.add(row.split(":")[0]);
  const findings = (read, rows) => [...files].flatMap((path) => {
    const declared = new Map(boundDeclarations(path, read(path) ?? "").map((d) => [`${path}:${d.name}`, d.declaresKind]));
    return [
      ...[...declared].filter(([key, kind]) => !kind && !rows.includes(key)).map(([key]) =>
        `bound-kind: ${key} does not say which kind of bound it is — write BACKSTOP or PRIMARY CONTROL in the comment directly above it, ` +
        "or, if it bounds nothing, drop its export or rename it"),
      ...rows.filter((key) => key.startsWith(`${path}:`) && declared.get(key) !== false).map((key) =>
        `bound-kind: ${BOUND_KIND_BASELINE} lists ${key}, which ${declared.has(key) ? "now says its kind" : "is gone"} — remove that row`),
    ];
  });
  const inherited = new Set(findings(readBase, base));
  return findings(readHead, head).filter((finding) => !inherited.has(finding));
}

const UNUSED_IMPORTS_CHILD = fileURLToPath(new URL("./unused-imports.mjs", import.meta.url));

/** W1-T19441: each unused import and local this branch adds, as CodeQL counts them on main after the merge. The compiler
 *  loads the changed files' whole import graph, so it runs in a child and only for a diff that changes source: the child
 *  itself says which files count. */
export function unusedImportViolations({ root, changed, mergeBase, spawn = spawnSync }) {
  if (!existsSync(UNUSED_IMPORTS_CHILD) || !changed.some((p) => /^(?:src|scripts|packages)\/.+\.(?:ts|mjs)$/.test(p))) return { violations: [], unmeasured: null };
  const run = spawn(process.execPath, [UNUSED_IMPORTS_CHILD, "--root", root, "--base", mergeBase], { encoding: "utf8" });
  if (run.status === 0) return { violations: [], unmeasured: null };
  // Node also exits with 1 when the child crashes, as it does on a Node too old for the child's syntax. A crash names no import.
  if (run.status !== 1 || run.stdout.trim() === "") {
    const said = (run.stderr || String(run.error ?? `exit ${run.status}`)).trim();
    return { violations: [], unmeasured: /^\w*Error\b.*$/m.exec(said)?.[0] ?? said.split("\n").at(-1) };
  }
  return { unmeasured: null, violations: run.stdout.trim().split("\n")
    .map((line) => `unused-import: ${line} — remove it; node scripts/unused-imports.mjs --fix removes the imports`) };
}

const CI_YAML_PATH = ".github/workflows/ci.yml";

/** W1-T5737: a push that edits ci.yml, package.json or the parity baseline must leave every script gate ci.yml runs
 *  with a verdict — asked in PRECHECK_SCRIPT_PARITY, or a reasoned `ciOnlyScripts` row. Reads only those files. */
function scriptRatchetViolations({ changed, readHead }) {
  if (![CI_YAML_PATH, PACKAGE_JSON, PRECHECK_PARITY_BASELINE].some((p) => changed.includes(p))) return [];
  const ci = readHead(CI_YAML_PATH);
  const baselineText = readHead(PRECHECK_PARITY_BASELINE);
  if (ci === null || baselineText === null) return [];
  let rows;
  try {
    rows = JSON.parse(baselineText).ciOnlyScripts;
  } catch {
    return [];
  }
  if (typeof rows !== "object" || rows === null || Array.isArray(rows)) return [];
  const verdict = scriptRatchetParityVerdict({ population: ciScriptRatchetPopulation(ci, readHead(PACKAGE_JSON)), baseline: rows });
  return verdict.unasked.map(
    (key) =>
      `script-ratchet: ${key} runs in ${CI_YAML_PATH} but nothing asks it before the push — model it in ` +
      `PRECHECK_SCRIPT_PARITY (scripts/census-precheck.mjs) or record a reason under ciOnlyScripts in ${PRECHECK_PARITY_BASELINE}`,
  );
}

const INSTRUMENT_SCOPE_RE = /^(?:\.github\/workflows\/|scripts\/|package\.json$|src\/lib\/review\.ts$)/;
const INSTRUMENT_CHILD = fileURLToPath(new URL("./lib/instrument-surface-census.mjs", import.meta.url));
const INSTRUMENT_CHILD_CWD = resolve(dirname(INSTRUMENT_CHILD), "..", "..");
// BACKSTOP only: a healthy derivation takes well under a second; this ends a hung child as not measured.
const INSTRUMENT_CHILD_TIME_BOUND_MS = 60_000;

function isSide(side) {
  return Boolean(side) && Array.isArray(side.candidates) && Array.isArray(side.gaps);
}

/** A `[ "pattern", ... ];` array literal of plain strings, or [] for any other shape. */
function branchSurfacePatterns(scanner) {
  if (scanner.scan() !== SyntaxKind.OpenBracketToken) return [];
  const patterns = [];
  let token = scanner.scan();
  while (token !== SyntaxKind.CloseBracketToken) {
    if (token !== SyntaxKind.StringLiteral || scanner.isUnterminated()) return [];
    patterns.push(scanner.getTokenValue());
    token = scanner.scan();
    if (token === SyntaxKind.CommaToken) token = scanner.scan();
    else if (token !== SyntaxKind.CloseBracketToken) return [];
  }
  return [SyntaxKind.SemicolonToken, SyntaxKind.EndOfFile].includes(scanner.scan()) ? patterns : [];
}

// W1-T6237: read only literal entries and string concatenations; never import the branch reviewer.
// `name` is INSTRUMENT_SURFACE_EXCLUSIONS ({ path: reason } as a Map) or INSTRUMENT_SURFACE ([pattern] as an array).
function branchInstrumentDeclaration(text, name) {
  const scanner = createScanner(true, undefined, text ?? "");
  const empty = () => (name === "INSTRUMENT_SURFACE" ? [] : new Map());
  const scan = () => {
    const start = scanner.getTokenEnd();
    const next = scanner.scan();
    if (next !== SyntaxKind.EndOfFile && scanner.getTokenEnd() <= start) scanner.resetTokenState(start + 1);
    return next === SyntaxKind.SlashToken || next === SyntaxKind.SlashEqualsToken ? scanner.reScanSlashToken() : next;
  };
  function skipTemplate() {
    let depth = 0;
    for (let next = scan(); next !== SyntaxKind.EndOfFile; next = scan()) {
      if (next === SyntaxKind.TemplateHead) skipTemplate();
      else if (next === SyntaxKind.OpenBraceToken) depth++;
      else if (next === SyntaxKind.CloseBraceToken) {
        if (depth > 0) depth--;
        else if (scanner.reScanTemplateToken(false) === SyntaxKind.TemplateTail) return;
      }
    }
  }
  let token;
  while ((token = scan()) !== SyntaxKind.EndOfFile) {
    if (token === SyntaxKind.TemplateHead) {
      skipTemplate();
      continue;
    }
    if (token !== SyntaxKind.ExportKeyword || scanner.scan() !== SyntaxKind.ConstKeyword ||
        scanner.scan() !== SyntaxKind.Identifier || scanner.getTokenValue() !== name) continue;
    while ((token = scanner.scan()) !== SyntaxKind.EqualsToken) {
      if (token === SyntaxKind.EndOfFile || token === SyntaxKind.SemicolonToken) return empty();
    }
    if (name === "INSTRUMENT_SURFACE") return branchSurfacePatterns(scanner);
    if (scanner.scan() !== SyntaxKind.OpenBraceToken) return empty();
    const exclusions = new Map();
    token = scanner.scan();
    while (token !== SyntaxKind.CloseBraceToken) {
      if (token !== SyntaxKind.StringLiteral || scanner.isUnterminated()) return empty();
      const path = scanner.getTokenValue();
      if (scanner.scan() !== SyntaxKind.ColonToken) return empty();
      let reason = "";
      do {
        if (scanner.scan() !== SyntaxKind.StringLiteral || scanner.isUnterminated()) return empty();
        reason += scanner.getTokenValue();
        token = scanner.scan();
      } while (token === SyntaxKind.PlusToken);
      exclusions.set(path, reason);
      if (token === SyntaxKind.CommaToken) token = scanner.scan();
      else if (token !== SyntaxKind.CloseBraceToken) return empty();
    }
    return [SyntaxKind.SemicolonToken, SyntaxKind.EndOfFile].includes(scanner.scan()) ? exclusions : empty();
  }
  return empty();
}

/**
 * Runs the shared derivation as a child under tsx over `root` and its merge base. THROWS, naming why, on
 * every way the measurement can fail (spawn error, time bound, signal, non-zero exit, output that is not
 * the `{ head, base }` shape): the caller reports each as NOT MEASURED, never as a clean tree.
 */
export function measureViaChild({ root, mergeBase, run = spawnSync }) {
  const res = run(
    process.execPath,
    ["--import", "tsx", INSTRUMENT_CHILD, "--root", root, "--merge-base", mergeBase],
    { cwd: INSTRUMENT_CHILD_CWD, encoding: "utf8", timeout: INSTRUMENT_CHILD_TIME_BOUND_MS, maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.error) throw new Error(`the derivation child could not run to completion: ${res.error.message}`);
  if (res.signal) throw new Error(`the derivation child was ended by ${res.signal}`);
  if (res.status !== 0) {
    throw new Error(`the derivation child exited ${res.status}: ${String(res.stderr || "no diagnostic").trim().slice(0, 300)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(res.stdout).trim());
  } catch (e) {
    throw new Error(`the derivation child printed output that is not JSON: ${String(e.message ?? e)}`);
  }
  if (!isSide(parsed?.head) || !isSide(parsed?.base)) {
    throw new Error("the derivation child printed JSON that is not { head, base } of { candidates, gaps }");
  }
  return parsed;
}

/**
 * The instrument-surface census, as a pure check over an injected measurement. A gap at head the merge base
 * did not carry is this branch's doing: one row each, on ONE physical line, because src/run-task.ts
 * censusPushRefusal reads a row as `^\s+[a-z][\w-]*: ` and the remedy file from a tail `... in <file>`.
 * Every failure to measure is `unmeasured` with its reason, never an empty violation list.
 *
 * @param {{ changed: string[], measureInstrumentSurface?: () => { head: { candidates: string[], gaps: string[] },
 *   base: { candidates: string[], gaps: string[] } }, readHead?: (p: string) => string | null,
 *   reportExcused?: (line: string) => void }} input
 * @returns {{ violations: string[], unmeasured: string | null }}
 */
export function evaluateInstrumentSurface(input) {
  if (!input.changed.some((p) => INSTRUMENT_SCOPE_RE.test(p))) return { violations: [], unmeasured: null };
  if (typeof input.measureInstrumentSurface !== "function") return { violations: [], unmeasured: "no measurement supplied" };
  let measured;
  try {
    measured = input.measureInstrumentSurface();
  } catch (e) {
    return { violations: [], unmeasured: String(e?.message ?? e) };
  }
  if (!isSide(measured?.head) || !isSide(measured?.base)) {
    return { violations: [], unmeasured: "the measurement is not { head, base } of { candidates, gaps }" };
  }
  if (measured.head.candidates.length === 0) {
    return { violations: [], unmeasured: "the derivation found no candidates at all, which is a failed read, not a clean tree" };
  }
  const carried = new Set(measured.base.gaps);
  const review = input.readHead?.("src/lib/review.ts");
  const exclusions = branchInstrumentDeclaration(review, "INSTRUMENT_SURFACE_EXCLUSIONS");
  // A branch DECLARING its new script an instrument only widens what CI scrutinises, so it is honored too.
  const declared = branchInstrumentDeclaration(review, "INSTRUMENT_SURFACE").flatMap((p) => {
    try {
      return [new RegExp(p)];
    } catch {
      return [];
    }
  });
  const violations = measured.head.gaps
    .filter((path) => !carried.has(path))
    .sort()
    .filter((path) => {
      if (declared.some((re) => re.test(path))) {
        input.reportExcused?.(`instrument-surface: ${path} declared an instrument by this branch (CI and review judge it)`);
        return false;
      }
      if (!exclusions.get(path)?.trim()) return true;
      input.reportExcused?.(`instrument-surface: ${path} excused by this branch (CI and review judge the reason)`);
      return false;
    })
    .map(
      (path) =>
        `instrument-surface: ${path} is neither on INSTRUMENT_SURFACE nor excused in INSTRUMENT_SURFACE_EXCLUSIONS - ` +
        `TO FIX: add a "^${path.replace(/[\\.]/g, "\\$&")}$" pattern to INSTRUMENT_SURFACE if it is gate-rule logic, ` +
        "or record a reasoned exclusion in INSTRUMENT_SURFACE_EXCLUSIONS if it is not, both in src/lib/review.ts",
    );
  return { violations, unmeasured: null };
}

const SCRIPT_REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Keep literal runtime import edges so isolated source snapshots can follow the scanner dependencies.
const PRECHECK_MODULE_IMPORTS = {
  "trust-root-text.ts": () => import("../src/lib/trust-root-text.ts"),
  "rule-suites.ts": () => import("../src/lib/rule-suites.ts"),
};

function configureTsxCache() {
  if (process.env.TSX_DISABLE_CACHE) return;
  const directory = tmpdir();
  try {
    if (statSync(directory).isDirectory()) {
      accessSync(directory, constants.W_OK | constants.X_OK);
      return;
    }
  } catch (error) {
    if (!["EACCES", "EPERM", "ENOENT", "ENOTDIR", "EROFS"].includes(error?.code)) throw error;
  }
  process.env.TSX_DISABLE_CACHE = "1";
}

async function importPrecheckModule(moduleName) {
  const url = pathToFileURL(join(SCRIPT_REPO, "src", "lib", moduleName)).href;
  // An active tsx resolver remaps the graph's .js imports to .ts, including API-registered loaders.
  if (import.meta.resolve(url.replace(/\.ts$/, ".js")) === url) {
    return PRECHECK_MODULE_IMPORTS[moduleName]?.() ?? import(url);
  }
  const { tsImport } = await import("tsx/esm/api");
  return tsImport(url, import.meta.url);
}

// tsx chooses its cache on import. A worker with an unusable TMPDIR can still compile in memory.
configureTsxCache();
// Use one source-map shape for the census scanners even when the precheck starts under plain Node.
const { isTrustRootPath, scanTrustRootText, trustRootFor } = await importPrecheckModule("trust-root-text.ts");
const { isRuleSuitePath } = await importPrecheckModule("rule-suites.ts");
const TMP_HYGIENE_URL = pathToFileURL(join(SCRIPT_REPO, "test", "setup", "tmp-hygiene.ts")).href;
const ADMISSION_TABLE = "src/lib/ci-parity.ts";
// BACKSTOP only: this ends a hung child as not measured. The seven admitted suites take 6-10 s together on an 8-core
// host, but a structural whole-tree suite runs alone: the literal masker took 61-62 s at load 1.1-1.8 on a 4-core host
// (2026-10-27), so the old 60 s fired on a healthy tree. Raised to 120 s by the operator (W1-T9919 named the decision).
// src/run-task.ts's fix-lane controller pins the same value and refuses a budget that reports another.
// W1-T13146: the FALLBACK. A child with recorded completed runs on this host is bounded by censusSuiteChildBound's
// multiple of their floored median instead; this stays the bound of a child with no history or a recorded overrun.
const CENSUS_SUITE_CHILD_TIME_BOUND_MS = 120_000;
/** W1-T9919: the label of a census whose ONLY unmeasured cause is a suite child stopped on the backstop above.
 *  scripts/preflight-author.mjs reads this exact line and goes on (CI runs the suites); every other label refuses. */
export const CENSUS_TIME_BOUND_LABEL = "census suites NOT MEASURED (time bound)";
const TIME_BOUND_CODES = new Set(["ETIMEDOUT", "ERR_AUTHOR_STEP_TIMEOUT"]);
// A hook's GIT_DIR family (W1-T3224), a parent runner's context (it turns the child's TAP into v8 frames), and
// the lanes' read-only escape, which only flips checkCliFreshness — no census reads it — and makes the setup refuse.
const CHILD_ENV_DROPPED = /^(?:GIT_|NODE_TEST_CONTEXT$|RMD_SELF_SYNC_DONE$)/;

function childEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !CHILD_ENV_DROPPED.test(k)));
}

function childOptions(root, timeoutMs = CENSUS_SUITE_CHILD_TIME_BOUND_MS) {
  return { cwd: root, encoding: "utf8", env: childEnv(), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 };
}

/** Throws, naming why, when a child did not run to a status: a spawn error (the time bound included) or a signal. */
function assertChildFinished(res, what) {
  if (res.error) throw new Error(`the ${what} child could not run to completion: ${res.error.message}`);
  if (res.signal) throw new Error(`the ${what} child was ended by ${res.signal}`);
  if (res.outputComplete === false) throw new Error(`the ${what} child has incomplete captured output`);
}

function isMember(m) {
  return typeof m?.testFile === "string" && typeof m.script === "string" && Array.isArray(m.walks) && m.walks.length > 0;
}

/**
 * The tree's admission table and census-shaped source-text readers, read under tsx. Readers run
 * separately, calibrated on that reader, never on unrelated historical census durations.
 * A missing table admits nothing; a failed read or empty table is never a clean set.
 */
export function listAdmittedCensusMembers(root, run = spawnSync, { snapshotPaths } = {}) {
  const table = join(root, ADMISSION_TABLE);
  if (!existsSync(table)) return [];
  const readers = join(root, "src/lib/source-text-readers.ts");
  // W1-T15795: a snapshot run serves the reader census's git seam from the snapshot's own file set (piped on stdin,
  // which no argv limit bounds), so the child spawns no git; any other run reads the checkout through git.
  const code = `
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { pathToFileURL } = await import("node:url");
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    const m = await import(pathToFileURL(input.table).href);
    const members = m.CENSUS_ADMITTED_MEMBERS.map((x) => ({ testFile: x.testFile, script: x.script, walks: [...(x.walks ?? [])] }));
    if (input.readers) {
      if (members.length === 0) throw new Error("the admission table lists no admitted member");
      const r = await import(pathToFileURL(input.readers).href);
      const readerRuntimePolicy = { floorMs: m.FAST_GATE_CENSUS_REFERENCE_FLOOR_MS, multiple: m.FAST_GATE_CENSUS_RUNAWAY_MULTIPLE,
        remeasureMargin: m.FAST_GATE_CENSUS_REMEASURE_MARGIN };
      if (![readerRuntimePolicy.floorMs, readerRuntimePolicy.multiple].every((x) => Number.isFinite(x) && x > 0) ||
          !(readerRuntimePolicy.remeasureMargin >= 1 && Number.isFinite(readerRuntimePolicy.remeasureMargin))) throw new Error("no measured census runtime policy");
      const readerGit = input.snapshotPaths === undefined ? undefined :
        r.snapshotReaderGit(input.snapshotPaths, (p) => fs.readFileSync(path.join(input.root, p), "utf8"));
      members.push(...r.discoverSourceTextReaders(input.root, readerGit).filter((x) => x.censusShaped && x.walks.length > 0)
        .map((x) => ({ testFile: x.testFile, script: "", walks: [...x.walks], structural: true, readerRuntimePolicy })));
    }
    console.log(JSON.stringify(members));
  `;
  const options = childOptions(root);
  options.input = JSON.stringify({ root, table,
    ...(existsSync(readers) ? { readers } : {}),
    ...(snapshotPaths === undefined ? {} : { snapshotPaths }) });
  const res = run(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", code], options);
  assertChildFinished(res, "admission table");
  if (res.status !== 0) {
    throw new Error(`the admission table child exited ${res.status}: ${String(res.stderr || "no diagnostic").trim().slice(0, 300)}`);
  }
  let members;
  try {
    members = JSON.parse(String(res.stdout).trim());
  } catch (e) {
    throw new Error(`the admission table child printed output that is not JSON: ${String(e.message ?? e)}`);
  }
  if (!Array.isArray(members) || !members.every(isMember)) {
    throw new Error("the admission table child printed JSON that is not a list of { testFile, script, walks }");
  }
  if (members.length === 0) throw new Error(`${ADMISSION_TABLE} lists no admitted member, which is a failed read, not a clean set`);
  return members;
}

/** The given suites a TAP stream fails, read from each TOP-LEVEL `not ok` and its `location:`. Throws on a
 *  failure it cannot attribute to one of `files`, so an unread failure is never dropped. */
function failingSuitesFromTap(stdout, files) {
  const lines = stdout.split("\n");
  const failing = new Set();
  lines.forEach((line, i) => {
    if (!/^not ok \d+ - /.test(line)) return;
    let location = null;
    let exitedProcess = false;
    let processFailureCode = false;
    for (let j = i + 1; j < lines.length && /^\s/.test(lines[j]); j++) {
      location ??= lines[j].match(/^ {2}location: '(.*):\d+:\d+'$/)?.[1] ?? null;
      exitedProcess ||= /^ {2}(?:exitCode: [1-9][0-9]*|signal: ['"]SIG[A-Z0-9]+['"])$/.test(lines[j]);
      processFailureCode ||= /^ {2}code: ['"]ERR_TEST_FAILURE['"]$/.test(lines[j]);
    }
    const file = files.find((f) => location === f || location?.endsWith(`/${f}`));
    if (file === undefined) throw new Error(`the census suite child failed a test its TAP attributes to no suite it was given: ${line}`);
    if (exitedProcess && processFailureCode) {
      throw new Error(`the census suite process ${file} did not complete its assertions; a process exit is not base-red evidence`);
    }
    failing.add(file);
  });
  return [...failing];
}

/**
 * How a census suite child starts: niced, with an explicit `--test-concurrency` (src/lib/test-slot.ts, loaded through
 * tsx's own API because this script runs under plain node). No host-wide slot: a pre-push census is seconds of work
 * and must not wait behind a coverage run. A tree whose tsx or test-slot.ts cannot load gets `priority: "none"` and
 * a reason, so the run says it went unwrapped instead of reading as niced.
 */
export async function loadTestPriority(importSlot = defaultImportTestSlot) {
  try {
    const slot = await importSlot();
    return {
      priority: "nice",
      wrap: (file, args) => {
        const load = slot.readHostLoad();
        return slot.lowPriorityCommand(file, slot.testRunArgv(args, slot.testRunConcurrency(load, slot.defaultTestSlots(load.cores))));
      },
    };
  } catch (e) {
    // A named third value, not a silent unwrapped run: the caller prints `reason` beside its result.
    return { priority: "none", reason: `test-slot.ts did not load (${String(e?.message ?? e)})`, wrap: (file, args) => ({ file, args: [...args] }) };
  }
}

function defaultImportTestSlot() {
  return importPrecheckModule("test-slot.ts");
}

const TEST_PRIORITY = await loadTestPriority();

/** A fresh outer-pool width, bounded by both the CPU share and the pool's per-child peak estimate. */
export async function censusPrecheckWidth(importSlot = defaultImportTestSlot) {
  try {
    const slot = await importSlot();
    const load = slot.readHostLoad();
    const headroom = slot.readMemoryHeadroom(undefined, { vmStat: slot.readVmStat });
    const memoryWidth = slot.memoryTestConcurrency(headroom, slot.TEST_FILE_PEAK_BYTES) ?? 1;
    return { width: Math.min(slot.testRunConcurrency(load, slot.defaultTestSlots(load.cores)), memoryWidth),
      load1: load.load1, cores: load.cores, memoryHeadroomMiB: headroom === undefined ? null : headroom / 1024 ** 2 };
  } catch (error) {
    return { width: 1, load1: null, cores: null, memoryHeadroomMiB: null,
      reason: `test-slot capacity unreadable (${error.message})` };
  }
}

/** Share the verdict logic between synchronous API callers and the CLI's asynchronous children. */
function censusOperation(steps) {
  const advance = (method, value) => {
    let step = steps[method](value);
    while (!step.done) {
      if (step.value && typeof step.value.then === "function") {
        return Promise.resolve(step.value).then(value => advance("next", value), error => advance("throw", error));
      }
      step = steps.next(step.value);
    }
    return step.value;
  };
  return advance("next");
}

/**
 * The reader's qualification budget: `multiple` times its calibration (floored), capped at the backstop. `margin`
 * (> 1 only for the one re-measure) is the fast gate's FAST_GATE_CENSUS_REMEASURE_MARGIN, applied as ci-parity does.
 */
export function censusReaderBudget(measurement, context, policy, nowMs, margin = 1) {
  if (!policy || ![policy.floorMs, policy.multiple].every((n) => Number.isFinite(n) && n > 0) ||
      !(margin >= 1 && Number.isFinite(margin)) ||
      !measurement || measurement.context !== context || measurement.complete !== true || measurement.passed !== true ||
      !Number.isFinite(measurement.elapsedMs) || measurement.elapsedMs <= 0 ||
      !Number.isSafeInteger(measurement.tests) || measurement.tests <= 0 ||
      !Number.isFinite(nowMs) || !Number.isFinite(measurement.finishedMs) || nowMs < measurement.finishedMs ||
      nowMs - measurement.finishedMs > CENSUS_SUITE_CHILD_TIME_BOUND_MS) {
    throw new Error("source-reader runtime is UNKNOWN: missing, stale, mismatched or incomplete calibration");
  }
  if (measurement.elapsedMs > CENSUS_SUITE_CHILD_TIME_BOUND_MS) throw new Error("source-reader calibration exceeded the existing backstop");
  const budgetMs = Math.ceil(Math.max(policy.floorMs, measurement.elapsedMs) * policy.multiple * margin);
  if (!Number.isSafeInteger(budgetMs)) throw new Error("source-reader runtime is UNKNOWN: invalid derived budget");
  return Math.min(budgetMs, CENSUS_SUITE_CHILD_TIME_BOUND_MS);
}

/**
 * W1-T11100 — A READER'S BUDGET FROM ITS OWN HISTORY. The history keeps a reader's newest measured qualification
 * runtimes per test file and runtime fingerprint, never per tree: censusReaderContext hashes the whole tree, so a
 * context-keyed entry would never be seen again after the next commit. PRIMARY CONTROL of the history's size: the
 * median a history budget is priced from is taken over this many newest measurements.
 */
export const CENSUS_READER_HISTORY_WINDOW = 9;
/** Unset uses a full history, `act` also uses partial history, and other values select shadow. */
export const CENSUS_READER_HISTORY_ENV = "RMD_CENSUS_READER_HISTORY";

export function censusReaderHistoryPath(home = homedir()) {
  return join(home, ".cache", "remudero", "census-reader-history.json");
}

export function censusReaderHistoryKey(file, runtime = { version: process.version, platform: process.platform, arch: process.arch, cores: availableParallelism() }, width = 1) {
  return [file, runtime.version, runtime.platform, runtime.arch, runtime.cores, `width=${width}`].join("|");
}

/** The history map, or an empty one with why when the file is absent, unreadable or not this shape. */
export function readCensusReaderHistory(path) {
  if (!path || !existsSync(path)) return { runs: {}, reason: "no history file" };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed?.version !== 1 || typeof parsed.runs !== "object" || parsed.runs === null || Array.isArray(parsed.runs)) {
      return { runs: {}, reason: "history file is not version 1" };
    }
    const runs = {};
    for (const [key, list] of Object.entries(parsed.runs)) {
      if (Array.isArray(list)) runs[key] = list.filter((ms) => Number.isFinite(ms) && ms > 0).slice(-CENSUS_READER_HISTORY_WINDOW);
    }
    return { runs };
  } catch (error) {
    return { runs: {}, reason: `history file unreadable (${String(error?.message ?? error)})` };
  }
}

/** Append one accepted measurement, keeping the window; written 0600 by atomic rename. A failure is reported, never a verdict.
 *  `alsoClear` names keys emptied in the same write (W1-T13146: a suite child's recorded overruns, once it completes). */
export function recordCensusReaderRuntime(path, key, ms, alsoClear = []) {
  if (!path || !(Number.isFinite(ms) && ms > 0)) return;
  try {
    const { runs } = readCensusReaderHistory(path);
    runs[key] = [...runs[key] ?? [], Math.ceil(ms)].slice(-CENSUS_READER_HISTORY_WINDOW);
    for (const cleared of alsoClear) delete runs[cleared];
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const next = `${path}.${process.pid}.tmp`;
    writeFileSync(next, `${JSON.stringify({ version: 1, runs })}\n`, { mode: 0o600 });
    renameSync(next, path);
  } catch (error) {
    console.error(`census-precheck: reader history NOT recorded (${String(error?.message ?? error)}); the verdict is unaffected`);
  }
}

/** censusReaderBudget's rule over a history: the policy multiple of the floored median of `runs`; undefined with none. */
function censusHistoryBudget(runs, policy) {
  if (!Array.isArray(runs) || runs.length === 0) return undefined;
  const sorted = [...runs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.ceil(Math.max(policy.floorMs, median) * policy.multiple);
}

/** The reader's history budget: that rule over the reader's history, capped at the backstop. */
export function censusReaderHistoryBudget(runs, policy) {
  const budgetMs = censusHistoryBudget(runs, policy);
  return budgetMs === undefined ? undefined : Math.min(budgetMs, CENSUS_SUITE_CHILD_TIME_BOUND_MS);
}

/** W1-T13146: a suite child's key in the reader history store, by the suites it runs (in any order) and the runtime. */
export function censusSuiteChildHistoryKey(files, runtime, width = 1) {
  return censusReaderHistoryKey(`suite-child:${[...files].sort().join(",")}`, runtime, width);
}

/** W1-T13146: where a suite child's OVERRUNS are kept: its own key, so an overrun is never mixed into completed runtimes. */
export function censusSuiteChildOverrunKey(files, runtime, width = 1) {
  return censusReaderHistoryKey(`suite-child-overrun:${[...files].sort().join(",")}`, runtime, width);
}

/**
 * W1-T13146 — A SUITE CHILD'S BOUND FROM ITS OWN RUNS. OBSERVED 2026-11-16: a suite that passes alone in 179 s was
 * stopped at the fixed 120 s on four author preflights. The child's completed passing runtimes are kept in W1-T11100's
 * store under its own key, and its bound is that task's rule over them: the policy multiple of the floored median,
 * never below the floor times the multiple, and neither capped by nor raised to the backstop. The fixed backstop is the
 * bound of a child with no usable history, and of one with a recorded overrun (kept under its own key with the elapsed
 * time, until a run completes), so a child that hangs on every run keeps the one backstop and never climbs. A history
 * no finite bound can be priced from is no history. `suiteHistory` is `{ path, policy, runtime? }`; a caller that
 * passes none (every snapshot-mode child, so snapshotControllerBudget's total holds) gets the backstop.
 */
export function censusSuiteChildBound({ files = [], suiteHistory, width = 1 } = {}) {
  const record = suiteChildRecord(files, suiteHistory, width);
  const known = record ? readCensusReaderHistory(record.path).runs : {};
  const runs = record ? known[record.key] ?? [] : [];
  const overruns = record ? known[record.overrunKey]?.length ?? 0 : 0;
  const budgetMs = record && overruns === 0 ? censusHistoryBudget(runs, record.policy) : undefined;
  // A timer cannot hold more than 2^31-1 ms (Node resets a longer one to 1 ms), so a longer budget is no budget.
  return Number.isSafeInteger(budgetMs) && budgetMs > 0 && budgetMs <= 2 ** 31 - 1
    ? { ms: budgetMs, source: "history", historyRuns: runs.length, overruns }
    : { ms: CENSUS_SUITE_CHILD_TIME_BOUND_MS, source: "backstop", historyRuns: runs.length, overruns };
}

/** W1-T10948: loaded as git-spawn-shapes is below, so a copied census without it still answers a run given no budget.
 *  A run given one refuses with this error. */
const parentBudgetModule = await import("./lib/census-parent-budget.mjs").catch((error) => ({ error }));

/** The budget of this run, or undefined when its parent gave none. */
export function parentBudgetFor(text, now, load = parentBudgetModule) {
  if (text === undefined) return undefined;
  if (load.error) throw new Error(`the parent budget (scripts/lib/census-parent-budget.mjs) could not be loaded: ${load.error.message}`);
  return load.censusParentBudget(load.parseParentBudgetMs(text), { now });
}

/** W1-T10948: a reader may use a history run, a calibration, a qualification and its one re-measure. */
const READER_CHILDREN_MAX = 4;

/** W1-T10948: the longest one suite may take over one tree, which a parent's budget must hold before it starts. */
export function censusSuiteReserveMs(files, { timeoutMs, readerRuntimePolicy, suiteHistory, width = 1 } = {}) {
  if (readerRuntimePolicy !== undefined) return READER_CHILDREN_MAX * CENSUS_SUITE_CHILD_TIME_BOUND_MS;
  return timeoutMs ?? censusSuiteChildBound({ files, suiteHistory, width }).ms;
}

/** Where a suite child's runs are kept, or null when its caller asked for no history or gave no usable policy. */
function suiteChildRecord(files, suiteHistory, width = 1) {
  const policy = suiteHistory?.policy;
  if (!suiteHistory?.path || files.length === 0 || ![policy?.floorMs, policy?.multiple].every((n) => Number.isFinite(n) && n > 0)) return null;
  return { path: suiteHistory.path, key: censusSuiteChildHistoryKey(files, suiteHistory.runtime, width),
    overrunKey: censusSuiteChildOverrunKey(files, suiteHistory.runtime, width), policy };
}

const CENSUS_CAPTURE_DISPOSITION = Symbol("census capture disposition");

function assertCensusDirectory(path, owner) {
  const current = lstatSync(path);
  if (!current.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino ||
      current.uid !== owner.uid) throw new Error("capture directory ownership changed");
}

function inCensusDirectory(dir, owner, visit) {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    // On both POSIX hosts, relative operations now use the verified directory even if its name is rebound.
    assertCensusDirectory(".", owner);
    visit();
  } finally {
    process.chdir(previous);
  }
}

/** Puts `from` back at `to` while nothing else holds `to`; returns why it could not (and retains `from`), else undefined. */
function returnCensusDirectory(from, to) {
  try {
    if (lstatSync(to, { throwIfNoEntry: false })) throw new Error(`${to} is occupied`);
    renameSync(from, to);
  } catch (error) {
    const reason = `capture could not be returned to ${to} (${error.message})`;
    retainFixture(from, `capture custody UNKNOWN (${reason})`);
    return reason;
  }
  return undefined;
}

/**
 * W1-T13191 — REMOVING A COMPLETE CAPTURE WITHOUT NAMING A DIRECTORY SOMEONE ELSE MAY HOLD. Node has no
 * fd-relative unlink or rmdir, so a verified path can be rebound before the call that uses it. Every destructive
 * step is therefore bound to a directory inode this process has VERIFIED as its own: the capture is first MOVED
 * (rename: it destroys nothing, and a foreign directory it picks up is moved straight back) to a fresh private name
 * nothing has seen, its identity is checked there, its files are removed relative to it as the working directory, and
 * only then is it rmdir'd. Nothing is ever written through a path: a failed removal restores the original bytes
 * relative to the verified directory, or, when a name is occupied, into a new retained directory.
 */
function removeCompleteCensusCapture(dir, owner, names, pins, bytes) {
  const tomb = join(dirname(dir), `${basename(dir)}-removing-${randomUUID()}`);
  const removed = [];
  const assertFile = (path, pin) => {
    const current = lstatSync(path);
    if (!current.isFile() || ["dev", "ino", "uid", "size", "mtimeMs", "ctimeMs"].some(key => current[key] !== pin[key])) {
      throw new Error(`capture ${path} was replaced or changed`);
    }
  };
  renameSync(dir, tomb);
  try {
    assertCensusDirectory(tomb, owner);
  } catch (error) {
    const unreturned = returnCensusDirectory(tomb, dir);
    throw unreturned ? new Error(`${error.message}; ${unreturned}`, { cause: error }) : error;
  }
  try {
    inCensusDirectory(tomb, owner, () => {
      for (const [index, name] of names.entries()) assertFile(name, pins[index]);
      for (const [index, name] of names.entries()) {
        assertFile(name, pins[index]);
        unlinkSync(name);
        removed.push(name);
      }
      assertCensusDirectory(".", owner);
      rmdirSync(tomb);
    });
  } catch (error) {
    try {
      assertCensusDirectory(tomb, owner);
    } catch (locationError) {
      throw new Error(`${error.message}; the capture is no longer at ${tomb} (${locationError.message})`, { cause: error });
    }
    const failures = [];
    try {
      inCensusDirectory(tomb, owner, () => {
        for (const name of removed) {
          try {
            writeFileSync(name, bytes[names.indexOf(name)], { flag: "wx", mode: 0o600 });
          } catch (restoreError) {
            failures.push(`${name}: ${restoreError.message}`);
          }
        }
      });
    } catch (restoreError) {
      failures.push(`capture directory: ${restoreError.message}`);
    }
    let reason = error.message;
    if (failures.length > 0) {
      try {
        const backup = mkdtempSync(join(dirname(dir), "rmd-census-cleanup-"));
        const backupOwner = lstatSync(backup);
        retainFixture(backup, `${error.message}; original capture files (${failures.join(", ")})`);
        inCensusDirectory(backup, backupOwner, () => {
          for (const [index, name] of names.entries()) writeFileSync(name, bytes[index], { flag: "wx", mode: 0o600 });
        });
        reason += `; original capture files retained at ${backup} (${failures.join(", ")})`;
      } catch (backupError) {
        reason += `; original capture files could NOT be backed up (${failures.join(", ")}; ${backupError.message})`;
      }
    }
    const unreturned = returnCensusDirectory(tomb, dir);
    if (unreturned) reason += `; ${unreturned}`;
    if (failures.length === 0 && !unreturned) throw error;
    throw new Error(reason, { cause: error });
  }
}

function completeCensusCapture(dir, owner, result) {
  const names = ["stdout", "stderr", "native.json"];
  let pins, pinError;
  try { pins = names.map((name) => lstatSync(join(dir, name))); }
  catch (error) { pinError = error; }
  return (accepted, reason) => {
    try {
      if (pinError) throw pinError;
      assertCensusDirectory(dir, owner);
      const bytes = names.map((name, index) => {
        const path = join(dir, name), pin = pins[index];
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = fstatSync(fd), linked = lstatSync(path);
          if (!opened.isFile() || !pin.isFile() || linked.isSymbolicLink() ||
              [opened, linked].some((stat) => ["dev", "ino", "uid", "size", "mtimeMs", "ctimeMs"].some((key) => stat[key] !== pin[key]))) {
            throw new Error(`capture ${name} was replaced or changed`);
          }
          // Kept as bytes: a failed removal restores exactly these, never a re-encoding of them.
          return Buffer.from(readFileSync(fd));
        } finally { closeSync(fd); }
      });
      const [stdout, stderr, receipt] = bytes.map((raw) => raw.toString("utf8"));
      const native = JSON.parse(receipt);
      if (stdout !== result.stdout || stderr !== result.stderr || native.version !== 1 ||
          native.outputComplete !== true || native.status !== result.status || native.signal !== result.signal ||
          !native.finishedAt || native.finishedAt !== result.finishedAt || native.startedAt !== result.startedAt ||
          native.durationMs !== result.durationMs || native.error?.code !== result.error?.code) {
        throw new Error("native receipt does not bind this closed complete capture");
      }
      if (fixtureRetentionReason(dir) !== undefined) return;
      if (!accepted) {
        retainFixture(dir, `rejected complete census measurement: ${reason}`);
        return;
      }
      if (readdirSync(dir).length !== names.length) throw new Error("capture directory has unexpected entries");
      removeCompleteCensusCapture(dir, owner, names, pins, bytes);
    } catch (error) {
      const reason = `capture custody UNKNOWN (${error.message})`;
      retainFixture(dir, reason);
      throw new Error(reason);
    }
  };
}

async function captureCensusStep(file, args, { cwd, env, runtimeMs, maxBytes, stdoutPath, stderrPath, resultPath }) {
  const settingsPath = `${resultPath}.settings`;
  const settings = openSync(settingsPath, "wx+", 0o600);
  let transport;
  try {
    const config = Buffer.from(JSON.stringify({ file, args, cwd, runtimeMs, maxBytes, stdoutPath, stderrPath, resultPath,
      trackParent: true, parentPid: process.pid }));
    for (let at = 0; at < config.length;) at += writeSync(settings, config, at, config.length - at, at);
    transport = await new Promise(resolve => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("./lib/author-step-capture.mjs", import.meta.url))],
        { cwd, env, detached: true, stdio: [settings, "inherit", "inherit"] });
      let error;
      child.once("error", cause => { error = cause; });
      child.once("close", (status, signal) => resolve({ status, signal, error }));
    });
  } finally {
    closeSync(settings);
    rmSync(settingsPath, { force: true });
  }
  let outcome;
  try {
    if (transport.status !== 0 || transport.signal || transport.error) {
      throw transport.error ?? new Error(`capture transport exited ${transport.status}, signal=${transport.signal}`);
    }
    outcome = JSON.parse(readFileSync(resultPath, "utf8"));
    if (outcome.version !== 1 || typeof outcome.outputComplete !== "boolean" ||
        !(outcome.status === null || Number.isInteger(outcome.status))) throw new Error("invalid native capture receipt");
  } catch (error) {
    outcome = { status: transport.status, signal: transport.signal, error: { message: error.message, code: error.code }, outputComplete: false };
  }
  return { ...outcome,
    ...(outcome.error ? { error: Object.assign(new Error(outcome.error.message), { code: outcome.error.code }) } : {}),
    stdout: existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : "",
    stderr: existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : "",
    groupClosed: outcome.processGroup?.closed === true };
}

function runCensusChildAsync(file, args, options) {
  return runCensusChild(file, args, options, captureCensusStep);
}

function runCensusChild(file, args, options, capture = captureStepSync) {
  return censusOperation(runCensusChildSteps(file, args, options, capture));
}

function* runCensusChildSteps(file, args, options, capture) {
  const test = args.indexOf("--test");
  if (test >= 0 && (!Number.isFinite(options.timeout) || options.timeout <= 0)) throw new RangeError("census test timeout must be finite and positive");
  const insertion = args[test + 1]?.startsWith("--test-reporter=") ? test + 2 : test + 1;
  const timedArgs = test < 0 ? args : [...args.slice(0, insertion), `--test-timeout=${options.timeout}`, ...args.slice(insertion)];
  // W1-T13191: absolute, so a relative TMPDIR cannot leave the capture's path meaning something else once cleanup
  // changes the working directory. Every capture path (and the cleanup's sibling names) derives from this one.
  const dir = mkdtempSync(join(resolve(tmpdir()), "rmd-census-capture-"));
  const owner = lstatSync(dir);
  let result;
  try {
    result = yield capture(file, timedArgs, { cwd: options.cwd, env: options.env, runtimeMs: options.timeout,
      maxBytes: options.maxBuffer, trackParent: true,
      stdoutPath: join(dir, "stdout"), stderrPath: join(dir, "stderr"), resultPath: join(dir, "native.json") });
  } catch (error) {
    const reason = `capture custody UNKNOWN (${error.message})`;
    retainFixture(dir, reason);
    throw new Error(reason);
  }
  if (result.outputComplete) result[CENSUS_CAPTURE_DISPOSITION] = completeCensusCapture(dir, owner, result);
  else {
    let custody = "capture retained at";
    try {
      const fd = openSync(join(dir, "native.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let native;
      try {
        if (!fstatSync(fd).isFile()) throw new Error("native receipt is not a regular file");
        native = JSON.parse(readFileSync(fd, "utf8"));
      } finally {
        closeSync(fd);
      }
      if (native.version !== 1 || native.outputComplete !== false || native.status !== result.status ||
          native.signal !== result.signal || !native.finishedAt || native.finishedAt !== result.finishedAt ||
          native.startedAt !== result.startedAt || native.error?.code !== result.error?.code) {
        throw new Error("native receipt does not bind this closed incomplete capture");
      }
    } catch (error) {
      // Keeping partial bytes is not evidence that the native receipt remains readable or valid.
      custody = `capture custody UNKNOWN (${error.message}); partial diagnostics retained at`;
    }
    const reason = result.error?.message ?? (result.signal ? `child ended by ${result.signal}` : "incomplete census capture");
    retainFixture(dir, `${custody} ${dir}: ${reason}`);
    // Custody changes neither the original native outcome nor W1-T9919's timeout disposition.
    result.error = Object.assign(new Error(`${reason}; ${custody} ${dir}`), { code: result.error?.code });
  }
  return result;
}

function censusReaderContext(root, child, options) {
  const env = { ...Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith("GIT_")).map((k) => [k, undefined])), ...options.env };
  const readGit = (args) => gitOut(root, args, { env, timeout: CENSUS_SUITE_CHILD_TIME_BOUND_MS });
  const untracked = readGit(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  const dependencies = join(root, "node_modules");
  const dependency = lstatSync(dependencies, { throwIfNoEntry: false }) ? statSync(dependencies) : null;
  if (dependency && !dependency.isDirectory()) throw new Error("source-reader runtime is UNKNOWN: node_modules is not a directory donor");
  const input = { root: resolve(root), head: readGit(["rev-parse", "HEAD"]).trim(),
    tracked: readGit(["ls-files", "--stage", "-z"]), diff: readGit(["diff", "--binary", "HEAD"]),
    untracked: untracked.filter((p) => p !== "node_modules" && p !== "node_modules/")
      .map((p) => [p, readFileSync(join(root, p)).toString("base64")]),
    dependency: dependency ? [realpathSync(dependencies), dependency.dev, dependency.ino,
      ...["package-lock.json", "node_modules/tsx/package.json"].map((p) => existsSync(join(root, p)) ? readFileSync(join(root, p)).toString("base64") : null)] : null,
    loader: readFileSync(fileURLToPath(import.meta.resolve("tsx"))).toString("base64"),
    runtime: [process.execPath, process.version, process.versions.v8, process.platform, process.arch],
    command: child, environment: Object.entries(options.env).sort(([a], [b]) => a.localeCompare(b)),
    snapshot: options.env[CENSUS_SNAPSHOT_ENV] ? readFileSync(options.env[CENSUS_SNAPSHOT_ENV]).toString("base64") : null };
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function readSnapshotContextBytes(options) {
  const path = options.env[CENSUS_SNAPSHOT_ENV];
  return path ? readFileSync(path) : null;
}

function digestSnapshotReaderContext(snapshot, root, child, options, bytes) {
  if (resolve(snapshot.root) !== resolve(root)) throw new Error("census snapshot belongs to another worktree");
  const dependencies = join(root, "node_modules");
  const dependency = lstatSync(dependencies, { throwIfNoEntry: false }) ? statSync(dependencies) : null;
  if (dependency && !dependency.isDirectory()) throw new Error("source-reader runtime is UNKNOWN: node_modules is not a directory donor");
  const tree = createHash("sha256");
  for (const p of censusSnapshotPaths(snapshot)) {
    tree.update(JSON.stringify([p, createHash("sha256").update(readFileSync(join(root, p))).digest("hex")]));
  }
  const input = { root: resolve(root), mergeBase: snapshot.mergeBase, tree: tree.digest("hex"),
    dependency: dependency ? [realpathSync(dependencies), dependency.dev, dependency.ino,
      ...["package-lock.json", "node_modules/tsx/package.json"].map((p) => existsSync(join(root, p)) ? readFileSync(join(root, p)).toString("base64") : null)] : null,
    loader: readFileSync(fileURLToPath(import.meta.resolve("tsx"))).toString("base64"),
    runtime: [process.execPath, process.version, process.versions.v8, process.platform, process.arch],
    command: child, environment: Object.entries(options.env).sort(([a], [b]) => a.localeCompare(b)),
    snapshot: bytes === null ? null : createHash("sha256").update(bytes).digest("hex") };
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/** Each sample binds the bytes of the snapshot and the tree those same bytes name. */
export function censusSnapshotReaderContext(root, child, options) {
  const bytes = readSnapshotContextBytes(options);
  if (bytes === null) throw new Error("source-reader runtime is UNKNOWN: no census snapshot file");
  return digestSnapshotReaderContext(parseCensusSnapshot(bytes.toString("utf8")), root, child, options, bytes);
}

/** A snapshot run (its env names the snapshot file) derives its context from the tree; any other run reads git. */
function defaultReaderContext(root, child, options) {
  return options.env[CENSUS_SNAPSHOT_ENV] ? censusSnapshotReaderContext(root, child, options) : censusReaderContext(root, child, options);
}

/** Only explicit `process.platform ===/!== "..."` test guards account for TAP skips here. */
function platformGuardedSkipTitles(source, platform) {
  const titles = new Set();
  const testCall = /\b(?:test|it)\s*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1\s*,\s*\{([^{}]*)\}/gs;
  for (const match of source.matchAll(testCall)) {
    const skip = match[3].match(/(?:^|,)\s*skip\s*:\s*process\.platform\s*(===|!==)\s*(["'])([^"']+)\2\s*(?=,|$)/);
    if (!skip) continue;
    const condition = skip[1] === "===" ? platform === skip[3] : platform !== skip[3];
    if (condition) titles.add(match[2].replace(/\\([\\"'`])/g, "$1"));
  }
  return titles;
}

function hasOnlyDeclaredPlatformSkips({ root, files, stdout, summary, tests, platform = process.platform }) {
  if (summary.skipped === 0) return true;
  if (summary.skipped === null || summary.pass + summary.skipped !== tests) return false;
  const actual = [...stdout.matchAll(/^( *)(?:not )?ok [0-9]+ - (.+?)\s+# SKIP(?:\s|$).*$/gm)]
    .map((match) => match[2]);
  if (actual.length !== summary.skipped) return false;
  const declared = new Set(files.flatMap((file) =>
    [...platformGuardedSkipTitles(readFileSync(join(root, file), "utf8"), platform)]));
  return actual.every((title) => declared.has(title)) && actual.length === declared.size;
}

const require = createRequire(import.meta.url);

function isLinuxSkipCondition(bytes, node) {
  if (node?.type !== "BinaryExpression") return false;
  const scanner = createScanner(true, undefined, bytes.subarray(node.span.start - 1, node.span.end - 1).toString());
  const tokens = [[SyntaxKind.Identifier, "process"], [SyntaxKind.DotToken], [SyntaxKind.Identifier, "platform"],
    [SyntaxKind.ExclamationEqualsEqualsToken], [SyntaxKind.StringLiteral, "linux"], [SyntaxKind.EndOfFile]];
  return tokens.every(([kind, value]) => scanner.scan() === kind && (value === undefined || scanner.getTokenValue() === value));
}

function hasLinuxBodyGate(bytes, callback) {
  if (callback?.type !== "ArrowFunctionExpression" && callback?.type !== "FunctionExpression") return false;
  const parameter = callback.params[0]?.pat ?? callback.params[0];
  const first = callback.body?.stmts?.[0];
  if (parameter?.type !== "Identifier" || first?.type !== "IfStatement" || first.alternate ||
      !isLinuxSkipCondition(bytes, first.test) || first.consequent.type !== "BlockStatement") return false;
  const [skip, exit, ...rest] = first.consequent.stmts;
  const call = skip?.type === "ExpressionStatement" ? skip.expression : null;
  return call?.type === "CallExpression" && call.callee.type === "MemberExpression" &&
    call.callee.object.type === "Identifier" && call.callee.object.value === parameter.value &&
    call.callee.property.type === "Identifier" && call.callee.property.value === "skip" &&
    call.arguments.length === 1 && !call.arguments[0].spread &&
    exit?.type === "ReturnStatement" && exit.argument === null && rest.length === 0;
}

function hasLinuxTestGate(bytes, call) {
  const [, second, third, ...rest] = call.arguments;
  if (!second || second.spread || third?.spread || rest.length > 0) return false;
  const options = second.expression;
  if (options.type !== "ObjectExpression") return !third && hasLinuxBodyGate(bytes, options);
  if (options.properties.some((property) => property.type === "SpreadElement" || property.key?.type === "Computed")) return false;
  const skips = options.properties.filter((property) => (property.key?.value ?? property.value) === "skip");
  if (skips.length === 0) return hasLinuxBodyGate(bytes, third?.expression);
  return skips.length === 1 && skips[0].type === "KeyValueProperty" && isLinuxSkipCondition(bytes, skips[0].value);
}

// Node's TAP reporter escapes controls, backslashes and hashes in test names.
function readerTapTitle(name) {
  const escapes = { "\b": "b", "\f": "f", "\t": "t", "\n": "n", "\r": "r", "\v": "v" };
  return name.replace(/[\b\f\t\n\r\v\\#]/g, (char) => char in escapes ? "\\\\" + escapes[char] : "\\" + char);
}

function classifyReaderPlatformSkips(source, skipped, platform) {
  if (platform === "linux" || skipped.length === 0) return [];
  const { parseSync } = require("@swc/core");
  const tree = parseSync(source, { syntax: "typescript", target: "es2022" });
  const bytes = Buffer.from(source);
  const titles = new Map(skipped.map((title) => [title, []]));
  const topLevel = new Set(tree.body.filter((node) => node.type === "ExpressionStatement")
    .map(({ expression }) => expression.type === "AwaitExpression" ? expression.argument : expression));
  const visit = (node) => {
    if (node === null || typeof node !== "object") return;
    if (node.type === "CallExpression") {
      const { callee } = node;
      const first = node.arguments[0];
      const direct = callee.type === "Identifier" && ["test", "it"].includes(callee.value);
      const suite = callee.type === "Identifier" && ["describe", "suite"].includes(callee.value);
      const member = callee.type === "MemberExpression" && ["test", "it", "describe", "suite"].includes(callee.object.value);
      if ((direct || suite || member) && first?.expression.type === "StringLiteral" && !first.spread) {
        const title = first.expression.value;
        titles.get(readerTapTitle(title))?.push({ title, gated: direct && topLevel.has(node) && hasLinuxTestGate(bytes, node) });
      }
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(tree);
  return skipped.flatMap((name) => {
    const matches = titles.get(name);
    return matches.length === 1 && matches[0].gated ? [matches[0].title] : [];
  });
}

function readerPlatformGates({ root, file, stdout, skippedCount, platform }) {
  if (!skippedCount) return [];
  const skipped = [...stdout.matchAll(/^ok [0-9]+ - (.+?) # SKIP(?:[^\S\r\n]|$).*$/gm)].map((match) => match[1]);
  if (skipped.length !== skippedCount || new Set(skipped).size !== skipped.length) return [];
  return classifyReaderPlatformSkips(readFileSync(join(root, file), "utf8"), skipped, platform);
}

/**
 * Runs `files` (repo-relative suite paths) once, in ONE `node --test` child over `root`, and returns the ones
 * that fail. THROWS, naming why, on every way the run can fail to be a measurement (spawn error, time bound,
 * signal, no `# tests` summary, zero tests, a non-zero exit its TAP does not explain): never `[]` for those.
 */
export function runCensusSuitesViaChild(input) {
  return censusOperation(runCensusSuitesViaChildSteps(input));
}

export function runCensusSuitesViaChildAsync(input) {
  return runCensusSuitesViaChild({ ...input, width: input.width ?? 1, run: input.run ?? runCensusChildAsync });
}

function* runCensusSuitesViaChildSteps({ root, files, run = runCensusChild, priority = TEST_PRIORITY, snapshotPath, pathOverride, timeoutMs,
  readerRuntimePolicy, judgeRuntime = true, now = () => performance.now(), readContext = defaultReaderContext, load1 = () => loadavg()[0],
  platform = process.platform, observe, width = 1,
  history = { path: censusReaderHistoryPath(), mode: process.env[CENSUS_READER_HISTORY_ENV] }, suiteHistory }) {
  const args = ["--test", "--test-reporter=tap", "--import", import.meta.resolve("tsx"), "--import", TMP_HYGIENE_URL, ...files];
  if (priority.reason) console.error(`census-precheck: census suites run at default priority - ${priority.reason}`);
  const child = priority.wrap(process.execPath, args);
  // W1-T13146: an injected timeout is its caller's bound, and a source reader's budget is W1-T11100's (calibrated under
  // the backstop, qualified under its own multiple of that), so neither reads nor records a suite child history.
  const ownHistory = timeoutMs === undefined && readerRuntimePolicy === undefined ? suiteHistory : undefined;
  const childBound = censusSuiteChildBound({ files, suiteHistory: ownHistory, width });
  const childRecord = suiteChildRecord(files, ownHistory, width);
  const options = childOptions(root, timeoutMs ?? childBound.ms);
  if (snapshotPath) options.env[CENSUS_SNAPSHOT_ENV] = snapshotPath;
  if (pathOverride !== undefined) options.env.PATH = pathOverride;
  const pending = new Set();
  const dispose = (sample, accepted, reason) => {
    if (!pending.delete(sample)) return;
    sample[CENSUS_CAPTURE_DISPOSITION]?.(accepted, reason);
  };
  const reject = (sample, error) => {
    try { dispose(sample, false, error.message); }
    catch (custody) { error.message += `; ${custody.message}`; }
    return error;
  };
  try {
    const once = function* () {
      // W1-T8379: a run of this module's own child is JUDGED (scripts/pure-test-pool.mjs): a suite that exits 0
      // before its own summary is failing, never clean. Only that runner: an injected one may build its own argv
      // (the pre-push hook's proof-sandbox runner does), so the judge's reporter would never reach its child.
      // Per run, so `child` and `options` (the reader context hashes both) stay unjudged.
      if (run !== runCensusChild && run !== runCensusChildAsync) return yield* judgedOnce(null);
      const judged = prepareJudgedRun();
      try {
        return yield* judgedOnce(judged);
      } finally {
        judged.cleanup();
      }
    };
    const judgedOnce = function* (judged) {
      const judgedChild = judged ? priority.wrap(process.execPath, judgedNodeTestArgs(args, judged.args)) : child;
      const startLoad = load1();
      const startedMs = now();
      const res = yield run(judgedChild.file, judgedChild.args, judged ? { ...options, env: { ...options.env, ...judged.env } } : options);
      pending.add(res);
      let finishedMs;
      try {
        observe?.(res);
      } finally {
        finishedMs = now();
        if (run === runCensusChild && readerRuntimePolicy === undefined) {
          console.log(`census-precheck: suite child ${JSON.stringify({ files, elapsedMs: res.durationMs ?? finishedMs - startedMs, startLoad })}`);
        }
      }
      const nodeDeadline = String(res.stdout ?? "").split(/^\s*\.\.\.\s*$/m).some((block) =>
        /^\s*failureType: ['"]testTimeoutFailure['"]\s*$/m.test(block) &&
        Number(block.match(/^\s*error: ['"]test timed out after ([0-9]+)ms['"]\s*$/m)?.[1]) === options.timeout);
      const timeBound = TIME_BOUND_CODES.has(res.error?.code) || nodeDeadline;
      const timeoutMessage = res.error?.message ?? "Node test reached its admitted per-test deadline";
      if (timeBound && options.timeout === childBound.ms) {
        // W1-T9919: the child's bound fired; name what sizes it, so a loaded host reads differently from a hung child.
        const loads = [startLoad, load1()].map((n) => (Number.isFinite(n) ? n.toFixed(2) : "unknown"));
        // W1-T13146: the overrun is recorded under its own key, with the elapsed time; the next run's bound sees it.
        if (childRecord) recordCensusReaderRuntime(childRecord.path, childRecord.overrunKey, finishedMs - startedMs);
        const sizedBy = childBound.source === "history" ? `a bound from its history (${childBound.historyRuns} recorded run(s))`
          : `the fixed backstop (${childBound.overruns > 0 ? `${childBound.overruns} recorded overrun(s)`
            : childBound.historyRuns === 0 ? "no recorded run" : "no usable history"})`;
        throw reject(res, Object.assign(new Error(`the census suite child could not run to completion: ${timeoutMessage} - ` +
          `${files.join(", ")} under ${sizedBy} - time bound: ` +
          `${Math.round(finishedMs - startedMs)} ms elapsed of the ${childBound.ms} ms bound, ${files.length} suite(s), ` +
          `1-minute load ${loads[0]} at start and ${loads[1]} at end`), { censusTimeBound: true }));
      }
      if (timeBound) {
        // Below the child's bound the bound is a reader's measured budget: an overrun its qualification re-measures once.
        throw reject(res, Object.assign(new Error(`the census suite child could not run to completion: ${timeoutMessage}`), { readerBudgetOverrun: true }));
      }
      assertChildFinished(res, "census suite");
      const stdout = String(res.stdout ?? "");
      const totals = [...stdout.matchAll(/^# tests (\d+)$/gm)];
      const total = totals.length === 1 ? totals[0] : null;
      if (total === null) {
        throw new Error(
          `the census suite child printed no \`# tests\` summary (exit ${res.status}): ${String(res.stderr || "no diagnostic").trim().slice(0, 300)}`,
        );
      }
      if (Number(total[1]) === 0) throw new Error("the census suite child ran 0 tests, which is a failed run, not a clean one");
      const failing = failingSuitesFromTap(stdout, files);
      if (res.status !== 0 && failing.length === 0) {
        throw new Error(`the census suite child exited ${res.status} but its TAP names no failing suite`);
      }
      // A nonzero exit keeps the TAP's own reading; only an exit 0 gains the judgment.
      const verdict = judged && res.status === 0 ? judgeRun(files, { status: 0, pool: false, root, ...judged.read() }) : null;
      if (verdict && !verdict.complete) {
        const line = describeJudgedRun("census suite", verdict, { prefix: "census-precheck" });
        // Incomplete with every file reported (a cancelled test): no suite to name, so not a measurement at all.
        if (verdict.missing.length === 0) throw new Error(`the census suite child exited 0 but did not finish: ${line}`);
        console.error(line);
        for (const file of verdict.missing) if (!failing.includes(file)) failing.push(file);
      }
      const summary = Object.fromEntries(["pass", "fail", "cancelled", "skipped", "todo"].map((key) => {
        const matches = [...stdout.matchAll(new RegExp(`^# ${key} (\\d+)$`, "gm"))];
        return [key, matches.length === 1 ? Number(matches[0][1]) : null];
      }));
      const tests = Number(total[1]);
      const complete = verdict?.complete !== false && summary.pass + summary.skipped === tests &&
        ["fail", "cancelled", "todo"].every((key) => summary[key] === 0);
      const classifySkips = readerRuntimePolicy !== undefined && platform !== "linux";
      const gated = classifySkips && complete && summary.pass !== null && failing.length === 0
        ? readerPlatformGates({ root, file: files[0], stdout, skippedCount: summary.skipped, platform }) : [];
      // Linux readers and non-reader groups retain their existing TAP verdict.
      const passed = classifySkips
        ? complete && summary.skipped === gated.length
        : hasOnlyDeclaredPlatformSkips({ root, files, stdout, summary, tests, platform }) && complete;
      // W1-T13146: only a complete passing run is a runtime the child's next bound may be priced from.
      if (childRecord && passed && failing.length === 0) {
        recordCensusReaderRuntime(childRecord.path, childRecord.key, finishedMs - startedMs, [childRecord.overrunKey]);
      }
      const identities = [...stdout.matchAll(/^( *)(?:not )?ok [0-9]+ - (.+)$/gm)]
        .map((match) => `${match[1].length}:${match[2]}`);
      return { failing, tests, identities, passed, gated, elapsedMs: finishedMs - startedMs, finishedMs,
        [CENSUS_CAPTURE_DISPOSITION]: (accepted, reason) => dispose(res, accepted, reason) };
    };
    const finish = (sample, accepted, reason) => sample[CENSUS_CAPTURE_DISPOSITION](accepted, reason);
    if (readerRuntimePolicy === undefined) {
      const sample = yield* once();
      finish(sample, sample.passed && sample.failing.length === 0, "unsuccessful census result");
      return sample.failing;
    }
    if (files.length !== 1 || timeoutMs !== undefined) throw new Error("source-reader calibration requires one reader and no timeout override");
    if (!lstatSync(join(root, files[0])).isFile()) throw new Error("source-reader calibration requires a physical test file");
    if (!readerRuntimePolicy || ![readerRuntimePolicy.floorMs, readerRuntimePolicy.multiple].every((n) => Number.isFinite(n) && n > 0) ||
        !(readerRuntimePolicy.remeasureMargin >= 1 && Number.isFinite(readerRuntimePolicy.remeasureMargin))) {
      throw new Error("source-reader runtime is UNKNOWN: invalid calibration policy");
    }
    const deferToCi = (sample, reason) => {
      finish(sample, true, reason);
      throw Object.assign(new Error(`platform-gated on ${platform} - ${files[0]}`), { censusPlatformDeferred: true });
    };
    const platformEvidence = ({ gated }) => gated.length === 0 ? {} : { platformGated: { platform, cases: gated } };
    if (!judgeRuntime) {
      // W1-T17814: one run under the backstop; the assertions are its verdict and its duration is judged by no one here.
      const single = yield* once();
      if (single.failing.length > 0) {
        finish(single, false, "failed single-run assertions");
        return single.failing;
      }
      if (!single.passed) throw new Error("source-reader result is UNKNOWN: its one run has no complete unskipped pass");
      if (single.gated.length === single.tests) deferToCi(single, "deferred single run");
      finish(single, true, "accepted single run");
      console.log(`census-reader-single-run: ${JSON.stringify({ width, file: files[0], tests: single.tests - single.gated.length,
        cases: single.identities, measuredMs: Math.ceil(single.elapsedMs), ...platformEvidence(single) })}`);
      return single.failing;
    }
    const context = readContext(root, child, options);
    const historyKey = censusReaderHistoryKey(files[0], history?.runtime, width);
    const known = history?.path ? readCensusReaderHistory(history.path) : { runs: {}, reason: "history off" };
    const historyRuns = known.runs[historyKey] ?? [];
    const historyBudgetMs = censusReaderHistoryBudget(historyRuns, readerRuntimePolicy);
    const useHistory = history?.mode === "act" ||
      (history?.mode === undefined && historyRuns.length === CENSUS_READER_HISTORY_WINDOW);
    if (useHistory && historyBudgetMs !== undefined) {
      // W1-T11100 act: one run under the history budget; an overrun falls back to the calibrate-then-qualify path below.
      options.timeout = historyBudgetMs;
      let single;
      try {
        single = yield* once();
      } catch (e) {
        // A history budget capped at the backstop stops as a census time bound; that is still an overrun of the history budget.
        if (e?.readerBudgetOverrun !== true && e?.censusTimeBound !== true) throw e;
        console.log(`census-reader-history-fallback: ${JSON.stringify({ width, file: files[0], historyBudgetMs, reason: e.message })}`);
      }
      if (single !== undefined && !(single.elapsedMs <= historyBudgetMs)) {
        // A run that finished past its history budget overran it too: never accepted, it falls back like a stopped one.
        const reason = `took ${Math.ceil(single.elapsedMs)}ms against its ${historyBudgetMs}ms history budget`;
        finish(single, false, reason);
        console.log(`census-reader-history-fallback: ${JSON.stringify({ width, file: files[0], historyBudgetMs, reason })}`);
        single = undefined;
      }
      if (single !== undefined) {
        if (readContext(root, child, options) !== context) throw new Error("source-reader inputs changed during the history run");
        if (single.failing.length > 0) {
          finish(single, false, "failed history-run assertions");
          return single.failing;
        }
        if (!single.passed) throw new Error("source-reader runtime is UNKNOWN: the history run has no complete unskipped pass");
        if (single.gated.length === single.tests) deferToCi(single, "deferred history run");
        finish(single, true, "accepted history run");
        recordCensusReaderRuntime(history.path, historyKey, single.elapsedMs);
        console.log(`census-reader-runtime: ${JSON.stringify({ width, file: files[0], context, tests: single.tests - single.gated.length, cases: single.identities,
          budgetMs: historyBudgetMs, measuredMs: Math.ceil(single.elapsedMs), budgetSource: "history", historyRuns: historyRuns.length,
          ...platformEvidence(single), assurance: "fresh-timing-only-no-cached-verdict" })}`);
        return single.failing;
      }
      options.timeout = childBound.ms;
    }
    const calibration = yield* once();
    if (readContext(root, child, options) !== context) throw new Error("source-reader inputs changed during calibration");
    if (calibration.failing.length > 0) {
      finish(calibration, false, "failed calibration assertions");
      return calibration.failing;
    }
    if (!calibration.passed) throw new Error("source-reader runtime is UNKNOWN: calibration has no complete unskipped pass");
    if (calibration.gated.length === calibration.tests) deferToCi(calibration, "deferred calibration");
    const measurement = { ...calibration, tests: calibration.tests - calibration.gated.length, context, complete: true, passed: true };
    console.log(`census-reader-calibration: ${JSON.stringify({ file: files[0], context, tests: measurement.tests,
      cases: calibration.identities, measuredMs: Math.ceil(calibration.elapsedMs), ...platformEvidence(calibration),
      assurance: "observation-not-qualification" })}`);
    // As the fast gate judges a RUNAWAY (ci-parity.ts): a first overrun is re-measured once, against the budget
    // times FAST_GATE_CENSUS_REMEASURE_MARGIN; only a second overrun refuses. Both budgets share one calibration age.
    const budgetAtMs = now();
    const budgets = [1, readerRuntimePolicy.remeasureMargin].map((margin) =>
      censusReaderBudget(measurement, context, readerRuntimePolicy, budgetAtMs, margin));
    finish(calibration, true, "accepted calibration");
    const overruns = [];
    let measured;
    for (const budgetMs of budgets) {
      options.timeout = budgetMs;
      let sample;
      try {
        sample = yield* once();
      } catch (e) {
        if (e?.readerBudgetOverrun !== true) throw e;
        overruns.push(`stopped at its ${budgetMs}ms bound (${e.message})`);
        continue;
      }
      if (readContext(root, child, options) !== context) throw new Error("source-reader inputs changed during qualification");
      if (sample.tests !== calibration.tests || JSON.stringify(sample.identities) !== JSON.stringify(calibration.identities)) {
        throw new Error("source-reader runtime is UNKNOWN: qualification case inventory differs from calibration");
      }
      if (!(sample.elapsedMs > 0 && Number.isFinite(sample.elapsedMs))) throw new Error("source-reader runtime is UNKNOWN: invalid native duration");
      if (sample.elapsedMs <= budgetMs) {
        measured = sample;
        break;
      }
      overruns.push(`took ${Math.ceil(sample.elapsedMs)}ms against ${budgetMs}ms`);
      finish(sample, false, overruns.at(-1));
    }
    if (measured === undefined) {
      throw new Error(`source-reader runtime exceeded its ${budgets[0]}ms measured budget, then its one re-measure exceeded ` +
        `${budgets[1]}ms (x${readerRuntimePolicy.remeasureMargin} margin): ${overruns.join("; then ")}`);
    }
    if (!measured.passed && measured.failing.length === 0) throw new Error("source-reader runtime is UNKNOWN: qualification has no complete unskipped result");
    finish(measured, measured.passed && measured.failing.length === 0, "failed qualification assertions");
    console.log(`census-reader-runtime: ${JSON.stringify({ width, file: files[0], context, tests: measured.tests - measured.gated.length,
      cases: measured.identities, calibrationMs: Math.ceil(calibration.elapsedMs), budgetMs: options.timeout,
      measuredMs: Math.ceil(measured.elapsedMs), ...(overruns.length > 0 ? { remeasuredAfter: overruns[0] } : {}),
      ...platformEvidence(measured), assurance: "fresh-timing-only-no-cached-verdict" })}`);
    if (history?.path && measured.passed && measured.failing.length === 0) {
      console.log(`census-reader-history-shadow: ${JSON.stringify(historyBudgetMs === undefined
        ? { file: files[0], historyRuns: 0, reason: known.reason ?? "no history for this reader" }
        : { file: files[0], historyRuns: historyRuns.length, historyBudgetMs, qualificationMs: Math.ceil(measured.elapsedMs),
          wouldFit: measured.elapsedMs <= historyBudgetMs, wouldSaveMs: Math.ceil(calibration.elapsedMs) })}`);
      recordCensusReaderRuntime(history?.path, historyKey, measured.elapsedMs);
    }
    return measured.failing;
  } catch (error) {
    for (const sample of pending) reject(sample, error);
    throw error;
  }
}

const STEP_LITERAL_RE = /(?:\bstep\s*===|\bcase|\blog\w*\s*\(|\bstep\s*:)\s*(["'`])([^"'`\r\n$]+)\1/g;
const ENV_NAME_RE = /\b(?:RMD|REMUDERO)_[A-Z0-9_]+\b/g;
const ERROR_CLASS_RE = /\bclass\s+([\w$]+)\s+extends\s+Error\b/g;

function addsLiteral({ changed, readHead, readBase }, pattern, group) {
  if (typeof readHead !== "function" || typeof readBase !== "function") return false;
  const literals = (text) => new Set([...String(text ?? "").matchAll(pattern)].map((m) => m[group]));
  return changed.filter((path) => CLOCK_SCOPE_RE.test(path)).some((path) => {
    const base = literals(readBase(path));
    return [...literals(readHead(path))].some((literal) => !base.has(literal));
  });
}

const IMPORT_SPECIFIER_RE = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(["'])([^"'\r\n]+)\1/g;
const BAKED_CATALOG_PATHS = ["deploy/install-host-units.sh", "src/lib/baked-runtime-inputs.ts", ".github/workflows/acr-build.yml"];

/** Both sides matter: removing an import or detaching a module also moves the catalogued closure. */
function closureImportTrigger(seed, additionalPaths = BAKED_CATALOG_PATHS) {
  return ({ changed, readHead, readBase }) => {
    if (changed.some((p) => p === seed || additionalPaths.includes(p))) return true;
    if (typeof readHead !== "function" || typeof readBase !== "function") return false;
    const specifiers = (text) => new Set([...String(text ?? "").matchAll(IMPORT_SPECIFIER_RE)].map((m) => m[2]));
    const importChanges = changed.filter((path) => {
      const head = specifiers(readHead(path));
      const base = specifiers(readBase(path));
      return head.size !== base.size || [...head].some((spec) => !base.has(spec));
    });
    if (importChanges.length === 0) return false;
    const closure = (read) => {
      const seen = new Set();
      const queue = [seed];
      while (queue.length > 0) {
        const path = queue.pop();
        if (seen.has(path)) continue;
        seen.add(path);
        for (const spec of specifiers(read(path))) {
          if (spec.startsWith(".")) queue.push(posix.normalize(posix.join(posix.dirname(path), spec)).replace(/\.js$/, ".ts"));
        }
      }
      return seen;
    };
    const reachable = new Set([...closure(readHead), ...closure(readBase)]);
    return importChanges.some((path) => reachable.has(path));
  };
}
const IMPORT_SCOPE_RE = /^(?:src|scripts)\/.+\.(?:[cm]?[jt]sx?)$/;
const LIB_SCOPE_RE = /^src\/lib\/.+\.[cm]?[jt]sx?$/;
/** What `src/lib` may never import (.dependency-cruiser.cjs): the CLI layer, the spike and the task runner. */
const LAYER_ABOVE_LIB_RE = /^src\/(?:cli(?:\/|\.|$)|spike\.|run-task\.)/;

/** W1-T5693: a changed file in `inScope` whose head imports a specifier (kept by `keep(specifier, path)`) its
 *  merge-base text did not. A new file's every import is new. */
function addsImport({ changed, readHead, readBase }, inScope, keep = () => true) {
  if (typeof readHead !== "function" || typeof readBase !== "function") return false;
  const specifiers = (text, path) =>
    new Set([...String(text ?? "").matchAll(IMPORT_SPECIFIER_RE)].map((m) => m[2]).filter((spec) => keep(spec, path)));
  return changed.filter((path) => inScope.test(path)).some((path) => {
    const base = specifiers(readBase(path), path);
    return [...specifiers(readHead(path), path)].some((spec) => !base.has(spec));
  });
}

const importsLayerAboveLib = (spec, path) =>
  spec.startsWith(".") && LAYER_ABOVE_LIB_RE.test(posix.normalize(posix.join(posix.dirname(path), spec)));

function stepTrigger(input) {
  return input.changed.some((path) => path === "src/lib/ledger.ts" || path === "src/lib/spend-rows.ts") ||
    addsLiteral(input, STEP_LITERAL_RE, 2);
}

/** W1-T19926: what test/every-live-ledger-decision-step-survives-rotation.test.ts reads of one source: each ledger step
 *  read, and each reader that opens the archives, with its top-level declaration. A quoted `row.step === "x"` is stepTrigger's. */
const STEP_CENSUS = "test/every-live-ledger-decision-step-survives-rotation.test.ts";
const TOP_LEVEL_RE = /^(?:export\s+)?(?:async\s+)?(?:function\*?|const|let|class)\s+([\w$]+)/gm;
const STEP_READ_RE = new RegExp([
  /(?<![\w$.]|typeof\s)step\s*[!=]==\s*["'][^"']+["']/, /\bstep\s*[!=]==\s*(?:[\w$]+\.)?[A-Z][A-Z0-9_]{2,}\b/,
  /\bcase\s+(?:"[^"]+"|[A-Z][A-Z0-9_]{2,})\s*:/,
  /\b(?:\w*LedgerUnion\w*|ledgerRowsFor(?:Sync)?|createFixRoundUnionReader|createEscalationTriageHistoryReader|ledgerRotationEntries)(?=\s*[(),;])/,
].map((re) => re.source).join("|"), "g");

function stepReads(text) {
  const source = String(text ?? "").replace(/^import [\s\S]*?;$|^\s*(?:\*|\/\*|\/\/).*$/gm, "");
  const owners = [...source.matchAll(TOP_LEVEL_RE)];
  const switches = /switch\s*\([^)\n]*\bstep\s*\)/.test(source);
  return new Set([...source.matchAll(STEP_READ_RE)].filter(([read]) => switches || !read.startsWith("case"))
    .map((m) => `${owners.findLast((d) => d.index <= m.index)?.[1]}: ${m[0]}`));
}

/** Both sides matter: a read that goes, or moves to a new name, leaves an entry of the suite that is no longer true. */
function stepReadTrigger({ changed, readHead, readBase }) {
  if (typeof readHead !== "function" || typeof readBase !== "function") return false;
  return changed.some((path) => {
    if (path === STEP_CENSUS || path === "src/lib/ledger.ts") return true;
    if (!/^src\/.+\.ts$/.test(path)) return false;
    return stepReads(readHead(path)).symmetricDifference(stepReads(readBase(path))).size > 0;
  }) && readHead(STEP_CENSUS) != null; // A fixture tree that never had the suite starts no child.
}

/** W1-T5882: a changed src/, scripts/ or bin/ file that adds a nested `node --test` argv or hands a Worker
 *  process.execArgv — the two Node 24 behaviours test/node-24-runtime-compatibility.test.ts guards. */
const NODE24_RUNTIME_RE = /(["'])--test\1|execArgv:\s*process\.execArgv/g;
const NODE24_SCOPE_RE = /^(?:src|scripts|bin)\/.+\.[cm]?[jt]s$/;
function node24RuntimeTrigger({ changed, readHead, readBase }) {
  if (changed.includes("test/node-24-runtime-compatibility.test.ts")) return true;
  if (typeof readHead !== "function" || typeof readBase !== "function") return false;
  const count = (text) => [...String(text ?? "").matchAll(NODE24_RUNTIME_RE)].length;
  return changed.filter((path) => NODE24_SCOPE_RE.test(path)).some((path) => count(readHead(path)) > count(readBase(path)));
}

const HOST_CAPABILITY_RE = /chmod|process\.platform|getuid|hostname|\/usr\/bin\//;
const NESTED_PREFLIGHT_RE = /\bpreflightCommand\(|["']preflight["']/;
const TEST_TS_SCOPE_RE = /^test\/.+\.ts$/;
function changesTestText({ changed, readHead, readBase }, pattern) {
  if (typeof readHead !== "function" || typeof readBase !== "function") return false;
  return changed.filter((path) => TEST_TS_SCOPE_RE.test(path)).some((path) =>
    pattern.test(readHead(path) ?? "") || pattern.test(readBase(path) ?? ""));
}
const PRICE_RE = /\b(?:pr_url|cost_usd)\b/;
const PRICED_WRITE_RE = /\blog\w*\(\s*(?:(["'])[A-Za-z0-9_.:-]+\1|[A-Z][A-Z0-9_]*)\s*,|\bstep:\s*(?:(["'])[A-Za-z0-9_.:-]+\2|[A-Z][A-Z0-9_]*\b)/g;

// Match the census's call/object boundaries, including nested and multiline payloads.
function pricedWrites(text) {
  return [...text.matchAll(PRICED_WRITE_RE)].flatMap((match) => {
    const call = match[0].startsWith("log");
    let open = call ? text.indexOf("(", match.index) : match.index;
    let depth = 0;
    if (!call) {
      for (; open >= 0; open--) {
        if (text[open] === "}") depth++;
        else if (text[open] === "{" && depth-- === 0) break;
      }
      if (open < 0) return [];
    }
    const up = call ? "(" : "{";
    const down = call ? ")" : "}";
    depth = 0;
    let end = open;
    for (; end < text.length; end++) {
      if (text[end] === up) depth++;
      else if (text[end] === down && --depth === 0) break;
    }
    const payload = text.slice(open, end + 1);
    return PRICE_RE.test(payload) ? [payload] : [];
  });
}

function addsMatch({ changed, readHead, readBase }, scope, scan) {
  if (typeof readHead !== "function" || typeof readBase !== "function") return false;
  return changed.filter((path) => scope.test(path)).some((path) => {
    const remaining = new Map();
    for (const match of scan(String(readBase(path) ?? ""))) remaining.set(match, (remaining.get(match) ?? 0) + 1);
    return scan(String(readHead(path) ?? "")).some((match) => {
      const count = remaining.get(match) ?? 0;
      remaining.set(match, count - 1);
      return count === 0;
    });
  });
}

/**
 * W1-T6137: the host-worktree-git trigger reads the census's own git-spawn shapes from
 * scripts/lib/git-spawn-shapes.mjs (one definition, no copied regex). The module is loaded once, and a load
 * failure is kept rather than thrown here so one broken module cannot take the whole precheck down: the trigger
 * rethrows it, and evaluateAdmittedCensusSuites reports that as `unmeasured` with its reason.
 */
let gitSpawnShapesModule = null;
let gitSpawnShapesError = null;
try {
  gitSpawnShapesModule = await import("./lib/git-spawn-shapes.mjs");
} catch (e) {
  gitSpawnShapesError = e;
}

function loadGitSpawnShapes() {
  if (gitSpawnShapesModule === null) {
    throw new Error(`git-spawn shapes (scripts/lib/git-spawn-shapes.mjs) could not be loaded: ${gitSpawnShapesError?.message ?? gitSpawnShapesError}`);
  }
  return gitSpawnShapesModule;
}

/** True when the diff touches the leaf, the census, or the shared shapes, or adds a src/ git spawn of any shape the census counts. */
export function gitSpawnTrigger(input, load = loadGitSpawnShapes) {
  const shapes = load();
  if (input.changed.some((p) => GIT_LEAF_CENSUS_PATHS.includes(p))) return true;
  return addsMatch(input, CLOCK_SCOPE_RE, shapes.gitSpawnShapeMatches);
}

const GIT_LEAF_CENSUS_PATHS = [
  "src/lib/worktree-git.ts",
  "scripts/lib/git-spawn-shapes.mjs",
  "test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf.test.ts",
];

/**
 * #11677 (2026-10-14): a build adding a raw `git worktree add` site (src/lib/engine-tree.ts::buildEngine) was
 * refused by test/worktree-creation-census.test.ts only in CI's rule-checks, costing a fix round. The census
 * keys each raw site by its enclosing declaration, so the trigger reads the same key: the shape is
 * src/lib/worktree-sites.ts's RAW_WORKTREE_ADD_RE and the two declaration patterns its enclosingSiteName scans
 * upward for (test/the-precheck-asks-the-worktree-creation-census.test.ts holds both copies equal on the real tree).
 */
export const RAW_WORKTREE_ADD_SHAPE = /["']worktree["']\s*,\s*["']add["']/;
const SITE_FUNCTION_RE = /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(/;
const SITE_METHOD_RE = /^\s*(\w+)\s*:\s*\(/;
const WORKTREE_CENSUS_PATHS = ["src/lib/worktree-sites.ts", "src/lib/worker.ts", "test/worktree-creation-census.test.ts"];

/** The census key of each raw site in `text`: its enclosing declaration's name, sorted, comment lines skipped. */
export function rawWorktreeAddSiteKeys(text) {
  const lines = String(text ?? "").split("\n");
  const keys = [];
  lines.forEach((line, i) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
    if (!RAW_WORKTREE_ADD_SHAPE.test(line)) return;
    let site = "";
    for (let j = i; j >= 0 && site === ""; j--) {
      site = SITE_FUNCTION_RE.exec(lines[j])?.[1] ?? SITE_METHOD_RE.exec(lines[j])?.[1] ?? "";
    }
    keys.push(site);
  });
  return keys.sort();
}

/** True when the diff touches the registry, the canonical sites or the census, or moves a src/ raw site's key. */
export function worktreeCreationTrigger({ changed, readHead, readBase }) {
  if (changed.some((p) => WORKTREE_CENSUS_PATHS.includes(p))) return true;
  if (typeof readHead !== "function" || typeof readBase !== "function") return false;
  return changed.filter((p) => CLOCK_SCOPE_RE.test(p)).some((p) =>
    rawWorktreeAddSiteKeys(readHead(p)).join("\n") !== rawWorktreeAddSiteKeys(readBase(p)).join("\n"));
}

function childCoverageFindings(text) {
  const { defects, suspects } = scanChildCoverage(text, "test/changed.ts");
  return [...defects.map((finding) => `delete:${finding.expr}`), ...suspects.map((finding) => `strip:${finding.ident}`)];
}

/** Where a suite gets a function src/run-task.ts itself defines: the helper re-exports it, and only a suite's own import counts. */
export const RUN_TASK_TEST_HELPER = "#test/helpers/run-task-test.js";

/** W1-T5692: these slower censuses join the same child when changed source adds a literal. */
export const PRECHECK_TRIGGERED_SUITES = [
  { testFile: "test/ledger-rotation.test.ts",
    gateRegex: STEP_LITERAL_RE,
    recognizer: "src/lib/ledger.ts", ownFiles: ["src/lib/ledger.ts"], script: "census:ledger-rotation", trigger: stepTrigger,
    remedy: "register DECISION_RELEVANT_LEDGER_STEPS in src/lib/ledger.ts" },
  { testFile: "test/a-union-read-of-an-unretained-step-is-refused.test.ts",
    gateRegex: STEP_LITERAL_RE,
    recognizer: "src/lib/ledger.ts", ownFiles: ["src/lib/ledger.ts"], script: "census:unretained-step", trigger: stepTrigger,
    remedy: "register DECISION_RELEVANT_LEDGER_STEPS in src/lib/ledger.ts" },
  { testFile: "test/spend-is-counted-once-at-its-producer.test.ts",
    gateRegex: STEP_LITERAL_RE,
    recognizer: "src/lib/spend-rows.ts", ownFiles: ["src/lib/spend-rows.ts"], script: "census:spend", trigger: stepTrigger,
    remedy: "declare SPEND_STEP_ROLES in src/lib/spend-rows.ts" },
  { testFile: "test/env-var-registry.test.ts",
    recognizer: "test/env-var-registry.test.ts", symbol: "harnessEnvNamesInSource", gateRegex: ENV_NAME_RE,
    ownFiles: ["src/lib/config-schema.ts"], script: "census:env-var-registry",
    trigger: (input) => input.changed.includes("src/lib/config-schema.ts") || addsLiteral(input, ENV_NAME_RE, 0),
    remedy: "register ENV_REGISTRY in src/lib/config-schema.ts" },
  { testFile: "test/error-subclass-census.test.ts",
    gateRegex: ERROR_CLASS_RE,
    recognizer: "test/error-subclass-census.test.ts", ownFiles: ["scripts/error-subclass-baseline.json"], script: "census:error-subclass",
    trigger: (input) => input.changed.includes("scripts/error-subclass-baseline.json") || addsLiteral(input, ERROR_CLASS_RE, 1),
    remedy: "adopt RmdError in src/lib/errors.ts or record the reviewed ceiling in scripts/error-subclass-baseline.json" },
  // W1-T5693: whole-tree structural censuses, 4-13 s each alone; `structural` runs each in its OWN child.
  { testFile: "test/cycle-ratchet.test.ts",
    gateRegex: IMPORT_SPECIFIER_RE,
    recognizer: "scripts/cycle-ratchet.mjs", ownFiles: ["scripts/cycle-baseline.json", ".dependency-cruiser.cjs"], gitFree: true, script: "census:cycle-ratchet", structural: true,
    trigger: (input) => input.changed.some((p) => [".dependency-cruiser.cjs", "scripts/cycle-baseline.json", "scripts/cycle-ratchet.mjs"].includes(p)) ||
      addsImport(input, IMPORT_SCOPE_RE),
    remedy: "break the import ring or record the reviewed ceiling in scripts/cycle-baseline.json" },
  { testFile: "test/source-size-baseline-is-enforced.test.ts",
    gateRegex: IMPORT_SPECIFIER_RE,
    recognizer: ".dependency-cruiser.cjs", ownFiles: [".dependency-cruiser.cjs"], script: "census:source-size", structural: true,
    trigger: (input) => input.changed.some((p) => ["scripts/source-size-ratchet.mjs", "src/lib/ci-parity.ts", ".dependency-cruiser.cjs"].includes(p)) ||
      addsImport(input, LIB_SCOPE_RE, importsLayerAboveLib),
    remedy: "src/lib must not import src/cli, src/spike.ts or src/run-task.ts (.dependency-cruiser.cjs)" },
  { testFile: "test/citation-anchor-census.test.ts",
    gateRegex: null, // Path-triggered; no source-token predicate.
    recognizer: "scripts/citation-anchor-census.mjs", ownFiles: ["scripts/citation-anchor-census.mjs"], gitFree: true, script: "census:citation-anchor", structural: true,
    trigger: ({ changed }) => changed.some((p) => p.startsWith("plan/tasks.d/") || p === "MASTER-PLAN.md" || p === "scripts/citation-anchor-census.mjs"),
    remedy: "anchor each #NNNN citation the shard or MASTER-PLAN.md adds (scripts/citation-anchor-census.mjs)" },
  // Deletions can grow median reach by shrinking its denominator; removed helper edges also move reach.
  { testFile: "test/the-affected-suite-reach-ratchet.test.ts",
    gateRegex: IMPORT_SPECIFIER_RE,
    recognizer: "src/lib/affected-suites.ts", ownFiles: ["scripts/affected-reach-baseline.json"], script: "census:affected-reach", structural: true,
    trigger: (input) =>
      input.changed.some((p) => ["src/lib/affected-suites.ts", "scripts/affected-reach-baseline.json",
        "test/the-affected-suite-reach-ratchet.test.ts", "package.json"].includes(p)) ||
      addsImport(input, TEST_TS_SCOPE_RE, (spec) => /(?:^|\/)run-task\.[jt]s$/.test(spec)) ||
      addsImport({ ...input, readHead: input.readBase, readBase: input.readHead }, TEST_TS_SCOPE_RE) ||
      (typeof input.readHead === "function" && typeof input.readBase === "function" &&
        input.changed.some((p) => /^(?:src|scripts|bin|test)\/.+\.(?:ts|mts|mjs|js|cjs)$/.test(p) &&
          input.readHead(p) === null && input.readBase(p) !== null)),
    remedy: `import the module the suite tests rather than src/run-task.ts, or ${RUN_TASK_TEST_HELPER} when src/run-task.ts defines the function; ` +
      "a recorded reach count can only fall, so the ceiling is never the repair" },
  { testFile: "test/node-24-runtime-compatibility.test.ts",
    gateRegex: NODE24_RUNTIME_RE,
    recognizer: "scripts/census-precheck.mjs", ownFiles: ["test/node-24-runtime-compatibility.test.ts"], script: "census:node24-runtime", trigger: node24RuntimeTrigger,
    remedy: "name --test-reporter=tap on the spawn (or mark it `node-test-reporter: exempt`) and let the Worker inherit execArgv" },
  { testFile: "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts",
    gateRegex: PRICED_WRITE_RE,
    recognizer: "src/lib/config-gardener.ts", gitFree: true, script: "census:every-priced-ledger-step",
    ownFiles: ["src/lib/config-gardener.ts", "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts"],
    trigger: (input) => input.changed.includes("src/lib/config-gardener.ts") || addsMatch(input, CLOCK_SCOPE_RE, pricedWrites),
    remedy: "register CONFIG_GARDEN_LEDGER_STEPS in src/lib/config-gardener.ts or a reasoned exemption in test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts" },
  { testFile: "test/host-capability-fixtures.test.ts",
    gateRegex: HOST_CAPABILITY_RE,
    recognizer: "test/host-capability-fixtures.test.ts", ownFiles: ["test/host-capability-fixtures.test.ts"], script: "census:host-capability-fixtures",
    trigger: (input) => addsMatch(input, TEST_TS_SCOPE_RE, (text) => text.split("\n").filter((line) => HOST_CAPABILITY_RE.test(line))),
    remedy: "own the fixture's host condition or declare its reason in test/host-capability-fixtures.test.ts" },
  { testFile: "test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts",
    gateRegex: NESTED_PREFLIGHT_RE,
    recognizer: "test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts", ownFiles: ["test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts"], script: "census:no-nested-preflight",
    trigger: (input) =>
      input.changed.includes("test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts") ||
      addsMatch(input, TEST_TS_SCOPE_RE, (text) => text.split("\n").filter((line) => NESTED_PREFLIGHT_RE.test(line))),
    remedy: "inject `spawn` into preflightCommand / `dispatch` into main, or prove the invariant through preflightSummaryTarget" },
  // W1-T7812: changes to the measured fixture-crossing runner or its proof rerun that proof before push.
  { testFile: "test/a-near-fixture-crossing-blocks-only-once-a-shifted-run-proves-it-red.test.ts",
    gateRegex: null, // Path-triggered; the gate measures shifted executions.
    recognizer: "scripts/expiring-fixture-census.mjs", ownFiles: ["scripts/expiring-fixture-census.mjs"], gitFree: true, script: "census:near-fixture-crossing",
    trigger: ({ changed }) => changed.some((p) => [
      "scripts/expiring-fixture-census.mjs", "src/lib/gate-gardener.ts", "scripts/clock-shift.mjs",
      "src/lib/ci-parity.ts", "scripts/census-precheck.mjs",
      "test/a-near-fixture-crossing-blocks-only-once-a-shifted-run-proves-it-red.test.ts",
    ].includes(p)),
    remedy: "preserve the 24 h control/shifted verdict and the private TMPDIR proof" },
  // W1-T6106: a host git spawn into a worker worktree must go through src/lib/worktree-git.ts.
  { testFile: "test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf.test.ts",
    gateRegex: /["'`](?:git|-C)["'`]/,
    recognizer: "test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf.test.ts", ownFiles: ["test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf.test.ts"], gitFree: true, script: "census:host-worktree-git",
    trigger: (input) => gitSpawnTrigger(input),
    remedy: "route the spawn through hostWorktreeGit (src/lib/worktree-git.ts), or name it in that suite's RAW_SITE_EXCEPTIONS with its reason" },
  { testFile: "test/worktree-creation-census.test.ts",
    gateRegex: RAW_WORKTREE_ADD_SHAPE,
    recognizer: "src/lib/worktree-sites.ts", ownFiles: ["src/lib/worktree-sites.ts"], gitFree: true, script: "census:worktree-creation", trigger: worktreeCreationTrigger,
    remedy: "route the site through worktreeAdd (src/lib/worker.ts), or add a NAMED exempt row with its reason to WORKTREE_SITE_REGISTRY (src/lib/worktree-sites.ts)" },
];

const CENSUS_FIXTURE_SMOKE = "test/ci/gates/ci-friction-remedy-f8ac7f1fb15abc0b.test.ts";
const censusFixtureSmokeTrigger = closureImportTrigger("scripts/census-precheck.mjs", [
  CENSUS_FIXTURE_SMOKE, "test/a-census-this-branch-grows-is-refused-before-the-push.test.ts",
  "package.json", "package-lock.json",
]);

/** Suites a diff joins by path with no npm script of their own (W1-T9565): evaluateAdmittedCensusSuites runs each by
 *  testFile and models it in PRECHECK_PARITY as `modeled`. A row is `{ testFile, trigger, remedy }`. */
export const PRECHECK_PATH_TRIGGERED_SUITES = [
  // W1-T19926: three pull requests in one week read a ledger step that rotation does not retain, and heard it from CI.
  { testFile: "test/every-live-ledger-decision-step-survives-rotation.test.ts", trigger: stepReadTrigger,
    remedy: "name the step in DECISION_RELEVANT_LEDGER_STEPS (src/lib/ledger.ts) when a decision reads it from the live file, " +
      "else give its reader an EXEMPTIONS entry with its class and reason; remove an entry whose read is gone" },
  { testFile: "test/rules/a-script-ci-runs-before-npm-ci-imports-only-builtins.test.ts", gitFree: true,
    trigger: ({ changed, readHead, readBase }) => {
      // Keep the load form: moving import('pkg') into import ... from 'pkg' changes
      // installation requirements even though the package name stays the same.
      const specifiers = (text) => new Set([...String(text ?? "").matchAll(IMPORT_SPECIFIER_RE)].map((m) => m[0]));
      return changed.some((p) => {
        if (p === "test/rules/a-script-ci-runs-before-npm-ci-imports-only-builtins.test.ts" ||
            /^\.github\/workflows\/.*\.yml$/.test(p)) return true;
        if (!/^(?:scripts|src|packages)\//.test(p)) return false;
        const head = specifiers(readHead?.(p)), base = specifiers(readBase?.(p));
        return head.size !== base.size || [...head].some((spec) => !base.has(spec));
      }) && readHead?.("test/rules/a-script-ci-runs-before-npm-ci-imports-only-builtins.test.ts") != null;
    },
    remedy: "load packages lazily inside functions in CI scripts that can run before installation" },
  // A changed test file with an await can put it below its first test; ask the rule suite before the push.
  { testFile: "test/rules/no-top-level-await-follows-a-registered-test.test.ts",
    // A fixture tree that never had the suite starts no child.
    trigger: ({ changed, readHead }) => changed.some((p) => p.endsWith(".test.ts") && readHead?.(p)?.includes("await"))
      && readHead?.("test/rules/no-top-level-await-follows-a-registered-test.test.ts") != null,
    remedy: "move the await above the file's first test" },
  // W1-T19901: a changed file that reads git's file list can read it without an output limit.
  { testFile: "test/rules/a-wide-file-list-names-its-output-limit.test.ts",
    // A fixture tree that never had the suite starts no child.
    trigger: ({ changed, readHead }) => changed.some((p) => /^(?:src|scripts|test)\/.*\.(?:ts|mts|mjs)$/.test(p) && /["']ls-(?:files|tree)["']/.test(readHead?.(p) ?? ""))
      && readHead?.("test/rules/a-wide-file-list-names-its-output-limit.test.ts") != null,
    remedy: "add `maxBuffer: 1 << 28` to the read it names" },
  // W1-T11158: a fixed timeout around a cold tsx child fails on a loaded host.
  { testFile: "test/rules/a-cold-tsx-spawn-in-a-test-has-no-fixed-timeout-census.test.ts",
    // A fixture tree that never had the suite starts no child.
    trigger: ({ changed, readHead }) => changed.some((p) => p === "scripts/cold-tsx-spawn-timeout-baseline.json" ||
      (/^test\/.*\.[cm]?[jt]s$/.test(p) && /tsx[\s\S]*timeout|timeout[\s\S]*tsx/.test(readHead?.(p) ?? "")))
      && readHead?.("test/rules/a-cold-tsx-spawn-in-a-test-has-no-fixed-timeout-census.test.ts") != null,
    remedy: "drop the timeout or compute it from a measured spawn; the baseline only shrinks" },
  // W1-T17701: the leak-search handoff spans the pool runner and two workflows; run its suite when any of them changes.
  { testFile: "test/rules/a-passed-shard-reports-before-its-leak-search.test.ts",
    // A fixture tree that never had the suite starts no child.
    trigger: ({ changed, readHead }) => changed.some((p) => [
      ".github/workflows/ci.yml", ".github/workflows/pool-leak-search.yml", "scripts/pool-leak-search.mjs",
      "scripts/pure-test-pool.mjs", "scripts/test-tier-manifest.mjs",
      "test/rules/a-passed-shard-reports-before-its-leak-search.test.ts",
    ].includes(p)) && readHead?.("test/rules/a-passed-shard-reports-before-its-leak-search.test.ts") != null,
    remedy: "keep a passed shard's leak search handed off, with the pooled run's own node arguments" },
  // W1-T19769: the suite compares the daemon's optional ports with the command that sets them.
  { testFile: "test/rules/a-daemon-part-that-nothing-starts-fails-its-pull-request.test.ts", gitFree: true,
    // A fixture tree that never had the suite starts no child.
    trigger: ({ changed, readHead }) => changed.some((p) => [
      "src/lib/daemon.ts", "src/cli/commands/daemon.ts", "test/rules/a-daemon-part-that-nothing-starts-fails-its-pull-request.test.ts",
    ].includes(p)) && readHead?.("test/rules/a-daemon-part-that-nothing-starts-fails-its-pull-request.test.ts") != null,
    remedy: "set the port in src/cli/commands/daemon.ts or remove it; an entry goes when its port is set or gone" },
  // W1-T19438: the suite walks every tracked Python file, so any branch that changes one can turn it red.
  { testFile: "test/rules/python-closes-its-files-and-explains-ignored-errors.test.ts",
    // A fixture tree that never had the suite starts no child.
    trigger: ({ changed, readHead }) => changed.some((p) => p.endsWith(".py")
      || p === "test/rules/python-closes-its-files-and-explains-ignored-errors.test.ts")
      && readHead?.("test/rules/python-closes-its-files-and-explains-ignored-errors.test.ts") != null,
    remedy: "open the file in a with statement, and say beside an ignored error why that is safe" },
  // W1-T17161: the locked-minimatch rule suite reads package-lock.json; run it when the lock, the manifest or it changes.
  { testFile: "test/rules/the-open-dependency-alerts-stay-cleared.test.ts", gitFree: true,
    // A fixture tree that never had the suite starts no child.
    trigger: ({ changed, readHead }) => changed.some((p) => [
      "package.json", "package-lock.json", "test/rules/the-open-dependency-alerts-stay-cleared.test.ts",
    ].includes(p)) && readHead?.("test/rules/the-open-dependency-alerts-stay-cleared.test.ts") != null,
    remedy: "keep every locked minimatch at 7.0.0 or later out of every range its suite names (11.0.25 or later today)" },
  // W1-T68: compiling all of src/ takes seconds, so a src/ change leaves this suite to CI, which selects it by its `@census-reads`.
  { testFile: "test/rules/no-source-file-declares-an-unused-local.test.ts",
    trigger: ({ changed }) => changed.includes("test/rules/no-source-file-declares-an-unused-local.test.ts"),
    remedy: "remove the unused local or import it names" },
  // W1-T17111: run the deny-floor lock and shell-variable regression suite when its rule changes.
  { testFile: "test/rules/a-test-run-behind-a-lock-needs-the-setup-preload.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "hooks/deny-floor.sh",
      "test/rules/a-test-run-behind-a-lock-needs-the-setup-preload.test.ts",
    ].includes(p)),
    remedy: "keep locked and variable-named hand-run tests behind the setup preload" },
  // W1-T16698: the binding rewrite refusal is a census guard; run its regression suite before the push.
  { testFile: "test/fix-lane/a-fix-round-that-rebinds-a-census-matched-expression-is-refused-before-push.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "src/lib/fix-round-rename-dodge.ts",
      "test/fix-lane/a-fix-round-that-rebinds-a-census-matched-expression-is-refused-before-push.test.ts",
    ].includes(p)),
    remedy: "preserve refusal when a binding rewrite blinds an unchanged census reader" },
  // W1-T14832: this census walks src/ for plan readers, so a source file that names loadPlan, planInventory or
  // tasks.yaml at head or base, the baseline, or the suite asks it. A fixture tree that never had the suite starts no child.
  { testFile: "test/rules/every-plan-reader-names-the-catalog-it-reads.test.ts", gitFree: true,
    trigger: ({ changed, readHead, readBase }) => changed.some((p) => [
      "scripts/plan-reader-catalog-baseline.json", "test/rules/every-plan-reader-names-the-catalog-it-reads.test.ts",
    ].includes(p) || (p.startsWith("src/") && p.endsWith(".ts") &&
      [readHead?.(p), readBase?.(p)].some((text) => /loadPlan|planInventory|tasks\.yaml/.test(text ?? ""))))
      && readHead?.("test/rules/every-plan-reader-names-the-catalog-it-reads.test.ts") != null,
    remedy: "classify every plan reader in scripts/plan-reader-catalog-baseline.json" },
  { testFile: "test/rules/a-generic-or-async-fixture-builder-is-counted-by-the-fixture-copy-census.test.ts", gitFree: true,
    trigger: ({ changed }) => changed.some((p) =>
      [FIXTURE_BUILDER_FORMS_SUITE, FIXTURE_COPY_BASELINE, "scripts/fixture-copy-census.mjs"].includes(p)),
    remedy: "count generic and async fixture builder declarations and remeasure the fixture-copy baseline" },
  { testFile: "test/ci/gates/ci-friction-remedy-f8ac7f1fb15abc0b.test.ts",
    // Minimal fixture trees may have a package.json without ever having this suite.
    trigger: (input) => censusFixtureSmokeTrigger(input) &&
      (input.readHead?.(CENSUS_FIXTURE_SMOKE) !== null || input.readBase?.(CENSUS_FIXTURE_SMOKE) !== null),
    remedy: "keep the linked-worktree fixture's precheck dependencies in sync with its imports" },
  // W1-T10820: the alias suite's real-tree check reddens when the imports map it reads, or coverage-narrow, moves.
  // A change to src/lib/affected-suites.ts starts the reach ratchet alone (W1-T5702); CI still runs this suite.
  { testFile: "test/ci/suites/the-affected-suite-graph-resolves-package-import-aliases.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "src/lib/coverage-narrow.ts", "package.json",
      "test/ci/suites/the-affected-suite-graph-resolves-package-import-aliases.test.ts",
    ].includes(p)),
    remedy: "resolve every #src/run-task.js importer to src/run-task.ts through package.json imports (src/lib/affected-suites.ts)" },
  { testFile: "test/rules/compress-src-lib-compaction-ts.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "src/lib/compaction.ts", "test/rules/compress-src-lib-compaction-ts.test.ts",
    ].includes(p)),
    remedy: "keep compaction.ts executable tokens and emitted JavaScript identical to the PR base" },
  { testFile: "test/rules/compress-src-lib-status-ts-w1-t12285.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "src/lib/status.ts", "test/rules/compress-src-lib-status-ts-w1-t12285.test.ts",
    ].includes(p)),
    remedy: "keep status.ts executable tokens and emitted JavaScript identical to the PR base while reducing comments" },
  { testFile: "test/rules/compress-src-lib-inbox-ts-w1-t12324.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "src/lib/inbox.ts", "test/rules/compress-src-lib-inbox-ts-w1-t12324.test.ts",
    ].includes(p)),
    remedy: "keep inbox.ts executable tokens identical to the PR base while reducing comments" },
  // W1-T16491: the guard mutation's own job reads ci.yml and ci-gate.yml's REQUIRED list as text.
  // A fixture tree that never had the suite starts no child.
  { testFile: "test/rules/the-guard-mutation-has-its-own-job.test.ts", gitFree: true,
    trigger: ({ changed, readHead }) => changed.some((p) => [
      ".github/workflows/ci.yml", ".github/workflows/ci-gate.yml", "test/rules/the-guard-mutation-has-its-own-job.test.ts",
    ].includes(p)) && readHead?.("test/rules/the-guard-mutation-has-its-own-job.test.ts") != null,
    remedy: "keep the workflow guard mutation in its own ci-gate-required job, on a ci.yml diff, with an unmasked exit" },
  { testFile: "test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts", gitFree: true,
    trigger: ({ changed }) => changed.length > 0,
    remedy: "run the approved-skill conformance census over the current tracked-file match domain" },
  { testFile: "test/rules/private-improvement-worker-registration.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "scripts/console-parity-ratchet.mjs", "scripts/console-parity-baseline.json",
      "scripts/census-precheck.mjs", "test/rules/private-improvement-worker-registration.test.ts",
    ].includes(p)),
    remedy: "preserve the named private-worker reason, real route distinction and recorded-set guard" },
  { testFile: "test/a-gate-that-fired-wrongly-is-filed-against-the-gate.test.ts", gitFree: true,
    trigger: ({ changed }) => changed.some((p) => [
      "src/lib/gate-gardener.ts", "scripts/census-precheck.mjs",
      "test/a-gate-that-fired-wrongly-is-filed-against-the-gate.test.ts",
    ].includes(p)),
    remedy: "classify suspect repairs through production gate metadata and file against the gate recognizer" },
  { testFile: "test/coverage-session-blanking.test.ts",
    trigger: (input) => input.changed.some((path) => ["scripts/coverage-session-blanking-check.mjs",
      "test/coverage-session-blanking.test.ts"].includes(path)) || addsMatch(input, TEST_TS_SCOPE_RE, childCoverageFindings),
    remedy: "explicitly blank NODE_V8_COVERAGE on the child environment when stripping NODE_TEST_CONTEXT; deleting the coverage variable is ineffective" },
  // W1-T13353: a -latest runner label moves every job to a new image the day GitHub flips it (ubuntu-26.04, 2026-11-17).
  // A workflow edit joins only when its head text carries a -latest runs-on label, so an unrelated workflow edit
  // starts no child.
  { testFile: "test/rules/every-workflow-job-runs-on-a-pinned-runner-image.test.ts", gitFree: true,
    trigger: ({ changed, readHead }) => changed.some((p) => [
      "scripts/census-precheck.mjs", "test/rules/every-workflow-job-runs-on-a-pinned-runner-image.test.ts",
    ].includes(p) || (p.startsWith(".github/workflows/") && /^\s*runs-on:.*-latest\b/m.test(readHead?.(p) ?? ""))),
    remedy: "pin each runs-on to a versioned image such as ubuntu-26.04" },
  // W1-T13825: the stalled-checkout suite reads ci.yml's two shard lanes, so a ci.yml edit asks it before the push.
  // A fixture tree that never had the suite starts no child.
  { testFile: "test/rules/a-stalled-shard-checkout-times-out-and-retries.test.ts", gitFree: true,
    trigger: ({ changed, readHead }) => changed.some((p) => [
      ".github/workflows/ci.yml", "scripts/census-precheck.mjs",
      "test/rules/a-stalled-shard-checkout-times-out-and-retries.test.ts",
    ].includes(p)) && readHead?.("test/rules/a-stalled-shard-checkout-times-out-and-retries.test.ts") != null,
    remedy: "keep each shard lane's first checkout bounded at 3 minutes with continue-on-error, followed by one retry checkout" },
  // W1-T15950: the mutation-ratchet split suite reads ci.yml, ci-gate.yml, stryker.conf.json, classify.ts and the split
  // script, so an edit to any of them asks the suite before the push. A fixture tree that never had the suite starts no child.
  { testFile: "test/rules/the-mutation-ratchet-timeout-fits-the-current-stryker-command.test.ts", gitFree: true,
    trigger: ({ changed, readHead }) => changed.some((p) => [
      ".github/workflows/ci.yml", ".github/workflows/ci-gate.yml", "stryker.conf.json", "src/lib/classify.ts",
      "scripts/mutation-split.mjs", "scripts/census-precheck.mjs",
      "test/rules/the-mutation-ratchet-timeout-fits-the-current-stryker-command.test.ts",
    ].includes(p)) && readHead?.("test/rules/the-mutation-ratchet-timeout-fits-the-current-stryker-command.test.ts") != null,
    remedy: "keep both mutation-ratchet halves inside 32m at the measured cold pace, and keep both halves taking their split from scripts/mutation-split.mjs" },
  // W1-T15177: the proof-discrimination concurrency suite reads that one workflow, so an edit to it asks the suite
  // before the push. A fixture tree that never had the suite starts no child.
  { testFile: "test/rules/a-newer-proof-discrimination-run-cancels-the-older-one.test.ts", gitFree: true,
    trigger: ({ changed, readHead }) => changed.some((p) => [
      ".github/workflows/proof-discrimination-gate.yml", "scripts/census-precheck.mjs",
      "test/rules/a-newer-proof-discrimination-run-cancels-the-older-one.test.ts",
    ].includes(p)) && readHead?.("test/rules/a-newer-proof-discrimination-run-cancels-the-older-one.test.ts") != null,
    remedy: "keep proof-discrimination-gate.yml's per-PR concurrency group with cancel-in-progress, its four pull_request trigger types and its 20-minute bound" },
  // W1-T18572: a suite that follows imports by reading files has to say where it starts. A fixture tree that never had the
  // suite starts no child.
  { testFile: "test/rules/a-suite-that-follows-imports-is-selected-by-what-it-reaches.test.ts",
    trigger: ({ changed, readHead }) => changed.some((p) => [
      "src/lib/affected-suites.ts", "test/rules/a-suite-that-follows-imports-is-selected-by-what-it-reaches.test.ts",
    ].includes(p) || (/^test\/.*\.test\.ts$/.test(p) && /\bruntimeSpecifiers\s*\(|\.[mc]?js\$\//.test(readHead?.(p) ?? "")))
      && readHead?.("test/rules/a-suite-that-follows-imports-is-selected-by-what-it-reaches.test.ts") != null,
    remedy: "name the files where the suite's import walk starts in a `// @census-closure: src/lib/x.ts` line, or `none` with the reason" },
  { testFile: "test/rules/the-root-scratch-ignore-stays-root-only.test.ts",
    trigger: ({ changed }) => changed.some((p) => [".gitignore", "scripts/census-precheck.mjs",
      "test/rules/the-root-scratch-ignore-stays-root-only.test.ts"].includes(p)),
    remedy: "preserve the operator-approved root-only scratch ignore and existing or tracked contents" },
  // W1-T18829: only a push that adds or changes a protected name, or the list of them, can make the answer differ.
  { testFile: "test/rules/no-empty-sandbox-file-is-tracked.test.ts",
    trigger: ({ changed }) => changed.some((p) => /^(\.[a-z_]+|\.mcp\.json|\.claude\/[^/]+)$/.test(p) || [
      "src/lib/porcelain-status.ts", "test/rules/no-empty-sandbox-file-is-tracked.test.ts"].includes(p)),
    remedy: "delete the empty file that an agent's sandbox left at this name" },
  { testFile: "test/ci/gates/the-pre-commit-hook-refuses-a-staged-empty-sandbox-placeholder.test.ts",
    trigger: ({ changed }) => changed.some((p) => ["hooks/pre-commit", "src/lib/porcelain-status.ts",
      "test/ci/gates/the-pre-commit-hook-refuses-a-staged-empty-sandbox-placeholder.test.ts"].includes(p)),
    remedy: "refuse empty staged sandbox placeholders before the hook's early exits, using the harness's placeholder names" },
  // The trust-root census joins a push that changes the scanner, or a file that instructs an agent whose new text the
  // same scanner refuses. A clean plan or doctrine push starts no child.
  { testFile: "test/rules/trust-root-hidden-text-census.test.ts",
    trigger: ({ changed, readHead }) => {
      let root;
      return changed.some((p) => {
        if (["src/lib/trust-root-text.ts", "test/rules/trust-root-hidden-text-census.test.ts"].includes(p)) return true;
        // The house layout, which test/repo-layout.test.ts pins as what resolveRepoLayout returns here: the hook's
        // plain-node runtime cannot load repo-layout.ts, whose relative imports name `.js`.
        const house = fileURLToPath(new URL("..", import.meta.url));
        root ??= trustRootFor({ root: house, planDir: join(house, "plan"), masterPlan: join(house, "MASTER-PLAN.md"),
          learningsDir: join(house, "learnings") });
        if (!isTrustRootPath(root, p)) return false;
        const text = readHead?.(p);
        return typeof text === "string" && scanTrustRootText(p, text).length > 0;
      });
    },
    remedy: "delete the hidden character, or retype the mixed-script word in one script; a file that instructs an agent needs neither" },
  { testFile: "test/every-ci-census-is-asked-before-the-push.test.ts",
    recognizer: "src/lib/ci-parity.ts", symbol: "censusCandidateWalks", gateRegex: /ls-files|readdirSync|globSync/,
    ownFiles: ["scripts/census-precheck-parity-baseline.json", "src/lib/rule-suites.ts", "scripts/census-precheck.mjs"],
    trigger: ({ changed, readHead, readBase }) => changed.some((p) => [
      "scripts/census-precheck.mjs", "scripts/census-precheck-parity-baseline.json",
      "scripts/list-rule-suites.mjs", "src/lib/ci-parity.ts", "src/lib/rule-suites.ts",
    ].includes(p) || isRuleSuitePath(p, readHead?.(p) ?? readBase?.(p) ?? "")),
    remedy: "register each new CI census in an actual pre-push execution path; the CI-only baseline may only shrink" },
  { testFile: "test/rules/no-file-names-the-retired-legacy-sweeper-tool.test.ts", gitFree: true,
    trigger: ({ changed, readHead }) => changed.some((p) => p.startsWith("deploy/") || p.startsWith("test/"))
      && readHead?.("test/rules/no-file-names-the-retired-legacy-sweeper-tool.test.ts")?.includes("W1-T13761") === true,
    remedy: "remove references to the retired legacy sweeper tool from deploy/ and test/" },
  { testFile: "test/rules/the-janitor-preserves-tracked-artifacts.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "deploy/mac/remudero-janitor.sh", "deploy/workspace-retirement-guard.sh", "scripts/census-precheck.mjs",
      "test/rules/the-janitor-preserves-tracked-artifacts.test.ts",
    ].includes(p)),
    remedy: "preserve tracked source and unreadable Git indexes before generated-artifact deletion" },
  { testFile: "test/rules/scout-config-gardener-failed.test.ts", gitFree: true,
    trigger: ({ changed }) => changed.some((p) => [
      "src/run-task.ts", "src/lib/config-gardener.ts", "scripts/build-child-entries.mjs",
      "test/rules/scout-config-gardener-failed.test.ts",
    ].includes(p)),
    remedy: "load the config garden and bundled measurement worker with the TypeScript loader" },
  { testFile: "test/ci/a-rejected-census-measurement-retains-its-complete-capture.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "scripts/census-precheck.mjs", "scripts/lib/author-step-capture.mjs", "scripts/lib/retained-fixtures.mjs",
      "test/setup/retained-fixtures.ts", "test/setup/tmp-hygiene.ts",
      "test/ci/a-rejected-census-measurement-retains-its-complete-capture.test.ts",
    ].includes(p)),
    remedy: "retain rejected complete census evidence through qualification and the actual producer exit" },
  { testFile: "test/ci/census-parent-budget.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "scripts/census-precheck.mjs", "scripts/lib/census-parent-budget.mjs", "test/ci/census-parent-budget.test.ts",
    ].includes(p)),
    remedy: "defer only a census suite that never started; a failed, stopped or incomplete suite keeps its own result" },
  { testFile: "test/ci/gates/an-incomplete-census-capture-survives-its-producer-exit.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "scripts/census-precheck.mjs", "scripts/lib/retained-fixtures.mjs", "scripts/lib/retained-fixtures.d.mts",
      "test/setup/retained-fixtures.ts", "test/setup/tmp-hygiene.ts",
      "test/ci/gates/an-incomplete-census-capture-survives-its-producer-exit.test.ts",
    ].includes(p)),
    remedy: "retain the actual incomplete census capture through the shared fixture registry until its producer exits" },
  ...[
    { testFile: "test/baked-supervisor-inputs.test.ts", seed: "src/lib/serve-supervisor-main.ts",
      remedy: "catalog each module the closure gains or loses in BAKED_RUNTIME_SOURCE_PATHS (src/lib/baked-runtime-inputs.ts) and in .github/workflows/acr-build.yml's on.push.paths and drift loop" },
    { testFile: "test/a-busy-primary-reaches-its-image-recycle.test.ts", seed: "src/lib/deployer.ts",
      remedy: "catalog each module the closure gains or loses in DEPLOY_LOGIC_PATHS (deploy/install-host-units.sh)" },
    { testFile: "test/acr-build-trigger.test.ts", seed: "src/lib/serve-supervisor-main.ts",
      remedy: "update .github/workflows/acr-build.yml's on.push.paths and drift loop against BAKED_RUNTIME_SOURCE_PATHS (src/lib/baked-runtime-inputs.ts)" },
  ].map(({ seed, ...row }) => ({ ...row, trigger: (input) =>
    input.changed.includes(row.testFile) || closureImportTrigger(seed)(input) })),
  // W1-T9872: these test/ censuses now join listRuleSuites through their recursive Git enumeration.
  // Read both sides: removing a package scope or sweep lock can break a census without adding a token.
  { testFile: "test/architecture-fitness.test.ts", structural: true,
    trigger: (input) => input.changed.some((p) => ["test/architecture-fitness.test.ts", ".dependency-cruiser.cjs"].includes(p)) ||
      changesTestText(input, /return\s+(?:await\s+)?page\.|\b(?:tmpdir|writeFileSync|writeFile|put)\s*\(|await\s+import\s*\(/),
    remedy: "keep test module copies in an ESM scope under the project root and await page calls before teardown" },
  { testFile: "test/orphan-sweep-names-the-third-party.test.ts",
    trigger: (input) => input.changed.some((p) => ["test/orphan-sweep-names-the-third-party.test.ts", "src/lib/worker-containment.ts"].includes(p)) ||
      changesTestText(input, /withRealSweepLock|\[RUN_ID_ENV\]/),
    remedy: "hold withRealSweepLock in every fixture that sends an ended-run stray into a real sweep" },
  { testFile: "test/the-mutant-loader-resolves-every-relative-import.test.ts",
    trigger: (input) => input.changed.some((p) => ["test/the-mutant-loader-resolves-every-relative-import.test.ts", "test/helpers/mutant-module.ts", "scripts/satisfied-task-census.mjs"].includes(p)) ||
      changesTestText(input, /\.replace\s*\(/),
    remedy: "rewrite copied module imports through rewriteRelativeSpecifiers / writeMutantModule" },
  { testFile: "test/a-near-crossing-check-loads-the-gate-gardener-as-esm.test.ts", gitFree: true,
    trigger: ({ changed }) => changed.some((p) => [
      "scripts/expiring-fixture-census.mjs", "src/lib/gate-gardener.ts", "scripts/census-precheck.mjs",
      "test/a-near-crossing-check-loads-the-gate-gardener-as-esm.test.ts",
    ].includes(p)),
    remedy: "load src/lib/gate-gardener.ts through tsImport (ESM), never tsx/cjs/api" },
  // W1-T9860: the basename-uniqueness check, asked when its rule (the resolver) or the check itself changes. A new
  // test that takes a held basename is refused by the same suite in CI's rule-checks.
  { testFile: "test/every-test-basename-is-unique.test.ts",
    trigger: ({ changed }) => changed.some((p) =>
      ["src/lib/test-path-resolver.ts", "test/every-test-basename-is-unique.test.ts"].includes(p)),
    remedy: "rename one test of each pair: resolveTestPath (src/lib/test-path-resolver.ts) finds a moved test by its unique basename" },
  { testFile: "test/gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts",
    trigger: ({ changed }) => changed.some((p) => [
      "test/a-squeezed-page-cache-grows-its-memory-high.test.ts", "test/the-beat-publishes-each-daemons-memory-high.test.ts",
      "test/the-sweep-reads-the-reviewers-own-summary.test.ts", "test/gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts",
    ].includes(p)),
    remedy: "run the measured clock-control regressions when their physical fixture inputs change" },
  { testFile: "test/sandbox-subject-generator.test.ts",
    trigger: ({ changed }) => changed.some((p) => (p.startsWith("learnings/") && /\.ya?ml$/.test(p)) || [
      "learnings/index.json", "src/lib/learnings.ts", "src/lib/wipe-test.ts",
      "test/sandbox-subject-generator.test.ts",
    ].includes(p)),
    remedy: "preserve isolating sandbox subjects when learning bindings change" },
  // W1-T15786: the overBound census walks src/ for a reader of the flag, so a source file that now names overBound,
  // the rung itself, or the suite asks it before the push. A fixture tree that never had the suite starts no child.
  { testFile: "test/rules/the-over-bound-flag-claims-no-deferral-no-reader-performs.test.ts", gitFree: true,
    trigger: ({ changed, readHead }) => changed.some((p) => [
      "src/lib/ledger-compaction-rung.ts", "scripts/census-precheck.mjs",
      "test/rules/the-over-bound-flag-claims-no-deferral-no-reader-performs.test.ts",
    ].includes(p) || (p.startsWith("src/") && p.endsWith(".ts") && /\boverBound\b/.test(readHead?.(p) ?? "")))
      && readHead?.("test/rules/the-over-bound-flag-claims-no-deferral-no-reader-performs.test.ts") != null,
    remedy: "keep the overBound doc comment a measurement, or update it in ledger-compaction-rung.ts when a reader consults the flag" },
];

export const GATE_REPAIR_RULES = [...PRECHECK_TRIGGERED_SUITES, ...PRECHECK_PATH_TRIGGERED_SUITES]
  .filter((entry) => entry.recognizer && entry.ownFiles)
  .map((entry) => ({ gate: entry.testFile, recognizer: entry.recognizer,
    symbol: entry.symbol ?? entry.script ?? entry.testFile, ownFiles: entry.ownFiles,
    gateRegex: entry.gateRegex, trigger: entry.trigger }));


/**
 * Admitted suites join by `walks` prefixes; triggered suites join by new literals or registry changes.
 * They run through `runSuites` (the structural ones each in their own call); each failure is one row in the shape censusPushRefusal reads.
 * A diff joining none starts no child. Every failure
 * to read the table or run the suites is `unmeasured` with its reason, never an empty violation list.
 *
 * W1-T10948: `admitSuite`, given only with a parent's budget, is asked before each suite starts. Every suite then has
 * its own child, so a refusal defers that one suite and no other. A refused suite is in `overCapacity`.
 * The CLI supplies its measured concurrency; synchronous callers retain sequential execution.
 *
 * @param {{ changed: string[], loadMembers: () => { testFile: string, script: string, walks: string[] }[],
 *   runSuites: (files: string[], options?: object) => string[] | Promise<string[]>, readHead?: (p: string) => string | null,
 *   readBase?: (p: string) => string | null, concurrency?: { width: number },
 *   admitSuite?: (files: string[], options: object) => { needMs: number, remainingMs: number } | undefined }} input
 * @returns {{ violations: string[], unmeasured: string | null, overCapacity?: { file: string, needMs: number, remainingMs: number }[] }}
 */
export function evaluateAdmittedCensusSuites({ changed, loadMembers, runSuites, readHead, readBase, admitSuite, concurrency }) {
  if (changed.length === 0) return { violations: [], unmeasured: null };
  let members;
  let triggered;
  try {
    members = loadMembers();
    triggered = [...PRECHECK_TRIGGERED_SUITES, ...PRECHECK_PATH_TRIGGERED_SUITES]
      .filter((m) => m.trigger({ changed, readHead, readBase }));
  } catch (e) {
    return { violations: [], unmeasured: String(e?.message ?? e) };
  }
  const admitted = members.filter((m) => changed.some((p) => m.walks.some((w) => p.startsWith(w))));
  const byFile = new Map();
  for (const member of [...admitted, ...triggered]) {
    const prior = byFile.get(member.testFile);
    byFile.set(member.testFile, {
      ...prior, ...member,
      script: member.script || prior?.script || "",
      structural: member.structural || prior?.structural,
      timeoutMs: member.timeoutMs ?? prior?.timeoutMs,
      readerRuntimePolicy: member.readerRuntimePolicy ?? prior?.readerRuntimePolicy,
    });
  }
  const joined = [...byFile.values()];
  if (joined.length === 0) return { violations: [], unmeasured: null };
  // W1-T5693: the slow whole-tree suites each run in their OWN child, so one that exceeds its time bound reads
  // NOT MEASURED alone and cannot turn the others' verdicts into a silent pass.
  const groups = admitSuite ? joined.map((m) => [m]) : [joined.filter((m) => !m.structural), ...joined.filter((m) => m.structural).map((m) => [m])]
    .filter((group) => group.length > 0);
  const evaluateGroup = function* (group) {
    const violations = [];
    const unmeasured = [];
    const deferred = [];
    const overCapacity = [];
    let failing;
    try {
      const files = [...new Set(group.map((m) => m.testFile))];
      const { readerRuntimePolicy, timeoutMs } = group[0];
      const options = readerRuntimePolicy !== undefined ? { readerRuntimePolicy } : timeoutMs === undefined ? undefined : { timeoutMs };
      const refusal = admitSuite?.(files, options ?? {});
      if (refusal) {
        overCapacity.push({ file: files[0], ...refusal });
        return { violations, unmeasured, deferred, overCapacity };
      }
      failing = new Set(yield (options === undefined ? runSuites(files) : runSuites(files, options)));
    } catch (e) {
      if (e?.censusPlatformDeferred === true) {
        deferred.push(String(e.message));
        return { violations, unmeasured, deferred, overCapacity };
      }
      const reason = String(e?.message ?? e);
      unmeasured.push(!group[0].structural ? reason : `${group[0].testFile}: ${reason}`);
      return { violations, unmeasured, deferred, overCapacity };
    }
    violations.push(
      ...group
        .filter((m) => failing.has(m.testFile))
        .map((m) => `census-suite: ${m.testFile} fails — run ${m.script ? `npm run ${m.script}` : `node --test --import tsx ${m.testFile}`}${m.remedy ? `; ${m.remedy}` : ""}`),
    );
    return { violations, unmeasured, deferred, overCapacity };
  };
  const fold = results => {
    const violations = results.flatMap(result => result.violations);
    const unmeasured = results.flatMap(result => result.unmeasured);
    const deferred = results.flatMap(result => result.deferred);
    const overCapacity = results.flatMap(result => result.overCapacity);
    return { violations, unmeasured: unmeasured.length === 0 ? null : unmeasured.join("; "),
      ...(deferred.length === 0 ? {} : { deferred }), ...(overCapacity.length === 0 ? {} : { overCapacity }) };
  };
  if (concurrency === undefined) return censusOperation((function* () {
    const results = [];
    for (const group of groups) results.push(yield censusOperation(evaluateGroup(group)));
    return fold(results);
  })());
  const results = new Array(groups.length);
  let next = 0;
  const worker = async () => {
    while (next < groups.length) {
      const index = next++;
      results[index] = await censusOperation(evaluateGroup(groups[index]));
    }
  };
  return Promise.all(Array.from({ length: Math.min(concurrency.width, groups.length) }, worker)).then(() => fold(results));
}

// src/lib/source-text-readers.ts's markers and walk rule, restated: the hook copies this script's import closure.
const CENSUS_READS_MARKER = "@census-reads:";
const CENSUS_CLOSURE_MARKER = "@census-closure:";

function declaredWalk(token, roots) {
  const cleaned = token.replaceAll("\\", "/").replace(/^(?:\.{1,2}\/)+/, "").replace(/^\/+/, "").replace(/\/+/g, "/");
  const first = cleaned.split("/")[0];
  if (!first || !roots.has(first)) return undefined;
  if (cleaned === first) return /^[^.].*\.[A-Za-z0-9]+$/.test(first) ? first : `${first}/`;
  const wildcard = cleaned.search(/[*?[]/);
  return wildcard >= 0 ? cleaned.slice(0, wildcard) : cleaned;
}

/** The walks one marker's comment lines name (leading path tokens only), or null when the text carries none. */
function markerWalks(text, marker, roots) {
  let walks = null;
  let none = false;
  for (const line of text.split("\n")) {
    const comment = /^\s*(?:\/\/|\/?\*+)\s*(.*)$/.exec(line)?.[1];
    if (comment === undefined || !comment.startsWith(marker)) continue;
    walks ??= [];
    for (const token of comment.slice(marker.length).trim().split(/\s+/)) {
      const bare = token.replace(/[,;]$/, "");
      const walk = declaredWalk(bare, roots);
      if (bare === "none") none = true;
      else if (walk) walks.push(walk);
      else break;
    }
  }
  return walks === null ? null : { walks, none };
}

/** W1-T11940: a suite's `@census-reads:` walks, or null when undeclared. An unresolvable declaration is unknown,
 *  so it reads as undeclared: an unknown read is never a skip. A suite that also seeds an import closure
 *  (`@census-closure:`) is declared only when each seed sits under a DIRECTORY the declaration names, because the
 *  closure it walks is then inside that directory; a seed the declaration does not contain widens past it. */
export function censusReadsDeclaration(text, roots) {
  if (typeof text !== "string") return null;
  const reads = markerWalks(text, CENSUS_READS_MARKER, roots);
  if (reads === null || (reads.walks.length === 0 && !reads.none)) return null;
  const seeds = markerWalks(text, CENSUS_CLOSURE_MARKER, roots);
  if (seeds === null && !text.includes(CENSUS_CLOSURE_MARKER)) return reads.walks;
  const contained = seeds !== null && seeds.walks.length > 0 &&
    seeds.walks.every((seed) => reads.walks.some((w) => w.endsWith("/") && seed.startsWith(w)));
  return contained ? reads.walks : null;
}

/** True when a changed path falls under a declared walk. A bare root dotfile (`.gitignore`) parses as the walk
 *  `.gitignore/`, as in src/lib/source-text-readers.ts, so the file itself is named by that walk's own name. */
function walkReadsPath(walk, path) {
  return path.startsWith(walk) || (walk.endsWith("/") && path === walk.slice(0, -1));
}

/** W1-T11940: a suite named in a trigger table joins a diff by its trigger alone. Declaring its reads
 *  (`@census-reads:`) must not also start it on every diff that touches a path it reads, which would run the
 *  slow whole-tree suites on every src/ or test/ diff; a declaration only says what the suite reads. */
export function withoutTriggerJoinedSuites(members,
  triggered = [...PRECHECK_TRIGGERED_SUITES, ...PRECHECK_PATH_TRIGGERED_SUITES]) {
  const named = new Set(triggered.map((m) => m.testFile));
  return members.filter((m) => !named.has(m.testFile));
}

/** The suites the full pass would run (evaluateAdmittedCensusSuites's join), each with its declaration.
 *  A walk-joined member keeps its walks, so it always reads a changed file; a throwing trigger is unknown. */
export function censusFullPassSuites({ changed, members, readHead, readBase, roots,
  triggered = [...PRECHECK_TRIGGERED_SUITES, ...PRECHECK_PATH_TRIGGERED_SUITES] }) {
  const byFile = new Map();
  const join = (testFile, walks, unknown = null) => {
    const prior = byFile.get(testFile) ?? { testFile, walks: [], unknown: null };
    byFile.set(testFile, { testFile, walks: [...prior.walks, ...walks], unknown: prior.unknown ?? unknown });
  };
  for (const m of members) if (changed.some((p) => m.walks.some((w) => p.startsWith(w)))) join(m.testFile, m.walks);
  for (const m of triggered) {
    let fired;
    try {
      fired = m.trigger({ changed, readHead, readBase });
    } catch (e) {
      join(m.testFile, [], `its trigger could not be evaluated: ${String(e?.message ?? e)}`);
      continue;
    }
    if (fired) join(m.testFile, []);
  }
  return [...byFile.values()].map(({ testFile, walks, unknown }) => {
    if (unknown !== null) return { testFile, declared: null, unknown };
    const declared = censusReadsDeclaration(readHead(testFile), roots);
    return { testFile, declared: declared === null ? null : [...new Set([...declared, ...walks])].sort() };
  });
}

/** PURE: the full pass is skipped only when the counts pass, the instrument census is out of scope, and
 *  every suite it would run declares `@census-reads:` with none of those reads changed. */
export function censusFullPassDecision({ changed, countsOk, instrumentInScope = false, suites, unlisted }) {
  const run = (reason) => ({ skip: false, reason, reliedOn: [] });
  if (!countsOk) return run("the counts-only pass refused this branch");
  if (suites === null) return run(`the census suites could not be listed: ${unlisted ?? "no reason given"}`);
  if (instrumentInScope) return run("the diff touches a path the instrument-surface census reads");
  const undeclared = suites.filter((s) => s.declared === null).map((s) => s.testFile);
  if (undeclared.length > 0) {
    return run(`${undeclared.length} census suite(s) declare no @census-reads: ${undeclared.slice(0, 5).join(", ")}${undeclared.length > 5 ? ", ..." : ""}`);
  }
  const touched = suites.filter((s) => changed.some((p) => s.declared.some((w) => walkReadsPath(w, p)))).map((s) => s.testFile);
  if (touched.length > 0) {
    return run(`the diff touches a file ${touched.length} census suite(s) declare they read: ${touched.slice(0, 5).join(", ")}${touched.length > 5 ? ", ..." : ""}`);
  }
  return { skip: true, reason: `none of the ${suites.length} census suite(s) the full pass would run reads a changed file`,
    reliedOn: suites.map((s) => s.testFile) };
}

export const PRECHECK_PARITY_BASELINE = "scripts/census-precheck-parity-baseline.json";
export const PRECHECK_AUTO_RULE_DIR = "test/rules/";

/** Unregistered rules run conservatively on every diff, each in its own bounded child. */
export function discoveredRuleCensusMembers({ population, baseline, parity, autoRuleDir = PRECHECK_AUTO_RULE_DIR }) {
  return population.filter((path) => autoRuleDir && path.startsWith(autoRuleDir) &&
    !Object.hasOwn(parity, path) && !baseline.includes(path)).map((testFile) => ({
    testFile, walks: [""], structural: true, automatic: true,
  }));
}

/** Explicit pre-push proof runs that are rostered but are not admitted census populations. */
export const PRECHECK_ADDITIONAL_RUNS = [
  // W1-T7719: listRuleSuites includes this rostered proof, so pre-push asks it directly as well.
  { testFile: "test/a-stale-dirty-fix-owner-is-preserved-and-reclaimed.test.ts", script: "test:fix-owner-recovery" },
  // W1-T7853: the same for the two suites its disclosed census-shaped rows put in listRuleSuites.
  { testFile: "test/ci-filed-fold-debt-reaches-the-daemon.test.ts", script: "test:fold-debt-pull" },
  { testFile: "test/the-merge-queue-runs-the-recorded-literal-gates.test.ts", script: "test:merge-queue-gates" },
];

/** Every census suite this script asks before the push, and how: `modeled` names the check that asks its
 *  question here, `run` an npm script that runs it. test/every-ci-census-is-asked-before-the-push.test.ts
 *  fails on a CI census on neither this nor the shrink-only baseline above (W1-T5616). */
export const PRECHECK_PARITY = {
  "test/clock-signature-census.test.ts": { modeled: clockViolations },
  "test/comment-load-ratchet.test.ts": { modeled: commentLoadViolations },
  "test/fixture-copy-census.test.ts": { modeled: fixtureCopyViolations },
  "test/deps-interface-census.test.ts": { modeled: depsInterfaceViolations },
  "test/repo-layout.test.ts": { modeled: houseLayoutViolations },
  "test/every-test-finds-the-repo-root-through-one-helper.test.ts": { modeled: testRepoRootViolations },
  "test/rules/no-source-statement-is-a-bare-identifier-that-does-nothing.test.ts": { modeled: bareIdentifierViolations },
  "test/instrument-surface-completeness.test.ts": { modeled: evaluateInstrumentSurface },
  // W1-T5737: the script gates ci.yml runs, read out of ci.yml whenever a push edits it or the parity baseline.
  "test/every-ci-script-ratchet-has-a-pre-push-verdict.test.ts": { modeled: scriptRatchetViolations },
  "test/census-precheck-runs-the-admitted-census-suites.test.ts": { modeled: evaluateAdmittedCensusSuites },
  "test/the-census-precheck-runs-the-source-text-censuses-a-diff-joins.test.ts": { modeled: evaluateAdmittedCensusSuites },
  "test/a-suite-that-walks-an-import-closure-joins-its-diffs.test.ts": { modeled: evaluateAdmittedCensusSuites },
  "test/census-reader-runtime-calibration.test.ts": { modeled: runCensusSuitesViaChild },
  // W1-T11100: the history budget is a path inside the same reader child runner.
  "test/ci/gates/a-census-reader-with-history-runs-once-under-its-learned-budget.test.ts": { modeled: runCensusSuitesViaChild },
  "test/a-census-suite-main-already-fails-does-not-refuse-a-joining-push.test.ts": { modeled: runCausedCensusSuites },
  // W1-T5692: the literal-triggered suites join the same evaluateAdmittedCensusSuites child.
  "test/census-precheck-runs-the-suites-a-new-literal-joins.test.ts": { modeled: evaluateAdmittedCensusSuites },
  // W1-T5693: the whole-tree structural suites join the same evaluateAdmittedCensusSuites, each in its own child.
  "test/census-precheck-runs-the-whole-tree-suites-a-diff-can-move.test.ts": { modeled: evaluateAdmittedCensusSuites },
  "test/the-precheck-asks-the-census-suites-a-test-or-priced-step-moves.test.ts": { modeled: evaluateAdmittedCensusSuites },
  "test/the-precheck-asks-the-worktree-creation-census.test.ts": { modeled: evaluateAdmittedCensusSuites },
  // W1-T5617: CENSUS_ADMITTED_MEMBERS, run through each one's own npm script's suite.
  "test/bound-kind-declared.test.ts": { run: "census:bound-kind" },
  "test/ledger-literal-census.test.ts": { run: "census:ledger-literal" },
  "test/catch-erasure-ratchet.test.ts": { run: "census:catch-erasure" },
  // negative-reachability-ratchet.test.ts uses an untracked-included census population.
  "test/negative-reachability-ratchet.test.ts": { run: "census:negative-reachability" },
  "test/authority-ratchet.test.ts": { run: "census:authority" },
  "test/no-shallowing-of-the-canonical-checkout.test.ts": { run: "census:no-shallowing" },
  "test/no-draft-pull-request-ever-sits-on-the-board.test.ts": { run: "census:no-draft-pr" },
  "test/enforcement-data-carveout.test.ts": { run: "census:enforcement-data-carveout" },
  ...Object.fromEntries(PRECHECK_ADDITIONAL_RUNS.map((m) => [m.testFile, { run: m.script }])),
  ...Object.fromEntries(PRECHECK_TRIGGERED_SUITES.map((m) => [m.testFile, { run: m.script }])),
  ...Object.fromEntries(PRECHECK_PATH_TRIGGERED_SUITES.map((m) => [m.testFile, { modeled: evaluateAdmittedCensusSuites }])),
};

/** Census suites CI runs only in its ci/coverage shards, because no census name puts them in
 *  `listRuleSuites`; each with the incident that showed a push was blind to it. */
export const PRECHECK_EXTRA_CI_CENSUSES = {
  "test/spend-is-counted-once-at-its-producer.test.ts": "SPEND_STEP_ROLES — #8988 #9041",
  "test/ledger-rotation.test.ts": "DECISION_RELEVANT_LEDGER_STEPS — #8988 #9041",
  "test/a-union-read-of-an-unretained-step-is-refused.test.ts": "DECISION_RELEVANT_LEDGER_STEPS — #8988 #9041",
  "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts": "CONFIG_GARDEN_LEDGER_STEPS — #9179 #9181",
};

/** CI's census population: the rule-check suites plus the extras, once each, sorted. */
export function ciCensusPopulation(ruleSuites, extras = PRECHECK_EXTRA_CI_CENSUSES) {
  return [...new Set([...ruleSuites, ...Object.keys(extras)])].sort();
}

/** Read the worker's selector data as syntax, without executing worktree TypeScript in the managed hook. */
function workerRuleSuiteSelector(text) {
  const unreadable = () => { throw new Error("worker rule-suite selector is not statically readable"); };
  const declaration = (name) => {
    const match = new RegExp(`^\\s*(?:export\\s+)?const ${name}(?:\\s*:[^=]+)?\\s*=\\s*`, "m").exec(text);
    if (!match) return unreadable();
    try { return parseExpressionAt(text, match.index + match[0].length, { ecmaVersion: "latest" }); }
    catch { return unreadable(); }
  };
  const string = (node) => node?.type === "Literal" && typeof node.value === "string" ? node.value : unreadable();
  const array = (name) => {
    const node = declaration(name);
    return node.type === "ArrayExpression" ? node.elements : unreadable();
  };
  const roster = new Set();
  for (const row of array("CENSUS_POPULATION")) {
    if (row?.type === "ObjectExpression") {
      const field = row.properties.find((p) => p.type === "Property" && (p.key.name ?? p.key.value) === "testFile");
      roster.add(string(field?.value).split("/").at(-1));
    } else if (row?.type === "CallExpression" && row.callee.name === "refusedForPredicate") {
      roster.add(string(row.arguments[0]).split("/").at(-1));
    } else unreadable();
  }
  for (const row of array("RETAINED_RULE_SUITES")) roster.add(string(row).split("/").at(-1));
  const namePattern = declaration("RULE_SUITE_NAME_RE");
  const ruleDir = string(declaration("RULE_SUITE_DIR"));
  if (namePattern.type !== "Literal" || !(namePattern.value instanceof RegExp)) unreadable();
  return { roster, ruleDir, namePattern: namePattern.value };
}

/** Mirror ci-parity's rule-suite selection using the worker tree's selector data. */
export function listCiRuleSuites(root) {
  const selector = workerRuleSuiteSelector(readFileSync(join(root, "src/lib/rule-suites.ts"), "utf8"));
  const tracked = gitOut(root, ["ls-files", "--", "test"]).split(/\r?\n/).filter(Boolean);
  const suites = tracked.filter((path) => {
    if (!path.startsWith("test/") || !path.endsWith(".test.ts")) return false;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (path.startsWith(selector.ruleDir) || selector.roster.has(name)) return true;
    if (!selector.namePattern.test(name)) return false;
    const source = readFileSync(join(root, path), "utf8");
    const header = source.match(/^\s*(?:(?:\/\/[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)\s*)*/)[0];
    const markers = [...header.matchAll(/@not-a-rule-suite\b([^\r\n]*)/g)];
    for (const marker of markers) {
      if (!/^[ \t]*:[ \t]*\S/.test(marker[1].replace(/\*\/.*$/, "").trimEnd())) {
        throw new Error(`${path}: @not-a-rule-suite requires a reason`);
      }
    }
    return markers.length === 0;
  }).sort();
  if (suites.length < 20) throw new Error(`rule-check population too small: found ${suites.length}, expected at least 20`);
  return suites;
}

/**
 * The parity verdict. `unasked`: a member neither registered, baselined nor automatically run. `stale`: a
 * baseline row `parity` now asks or the population no longer holds, which must leave the baseline.
 * `grown`: a row `baseBaseline` (the merge base's rows, null when it had no baseline) did not carry.
 */
export function precheckParityVerdict({ population, baseline, baseBaseline = null, parity = PRECHECK_PARITY,
  autoRuleDir = parity === PRECHECK_PARITY ? PRECHECK_AUTO_RULE_DIR : null }) {
  const members = new Set(population);
  const baselined = new Set(baseline);
  const carried = new Set(baseBaseline ?? baseline);
  const automatic = new Set(discoveredRuleCensusMembers({ population, baseline, parity, autoRuleDir }).map((m) => m.testFile));
  return {
    unasked: population.filter((p) => !Object.hasOwn(parity, p) && !baselined.has(p) && !automatic.has(p)).sort(),
    stale: baseline.filter((p) => Object.hasOwn(parity, p) || !members.has(p)).sort(),
    grown: baseline.filter((p) => !carried.has(p)).sort(),
  };
}

/** Read the worker's literal parity keys, table-map spreads and extra census keys without running worker code.
 * Unsupported declarations are unmeasured, never replaced with the harness's registrations. */
function workerCensusDeclarations(text) {
  const tree = parse(text, { ecmaVersion: "latest", sourceType: "module" });
  const declarations = new Map();
  for (const statement of tree.body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const entry of declaration.declarations) {
      if (entry.id.type === "Identifier") declarations.set(entry.id.name, entry.init);
    }
  }
  const unsupported = () => { throw new Error("worker PRECHECK_PARITY declaration is not statically readable"); };
  const member = (node, object, property) => node?.type === "MemberExpression" && !node.computed &&
    node.object.type === "Identifier" && node.object.name === object && node.property.name === property;
  const literal = (node) => node?.type === "Literal" && typeof node.value === "string" ? node.value : unsupported();
  const rowsOf = (node) => {
    if (node?.type !== "ArrayExpression") return unsupported();
    return node.elements.flatMap((row) => {
      if (row?.type === "ObjectExpression" && row.properties.every((p) => p.type === "Property" && !p.computed)) {
        const key = row.properties.findLast((p) => (p.key.name ?? p.key.value) === "testFile");
        return [literal(key?.value)];
      }
      const map = row?.argument;
      const arrow = map?.arguments?.[0];
      const pattern = arrow?.params?.[0];
      const rest = pattern?.properties?.find((p) => p.type === "RestElement");
      if (row?.type !== "SpreadElement" || map?.type !== "CallExpression" || map.arguments.length !== 1 ||
          map.callee.type !== "MemberExpression" || map.callee.computed || map.callee.property.name !== "map" ||
          arrow?.type !== "ArrowFunctionExpression" || arrow.params.length !== 1 || pattern.type !== "ObjectPattern" ||
          !rest || rest.argument.type !== "Identifier" || pattern.properties.some((p) => p.type !== "RestElement" &&
            (p.type !== "Property" || p.computed || (p.key.name ?? p.key.value) === "testFile")) ||
          arrow.body.type !== "ObjectExpression" || arrow.body.properties.length === 0 ||
          !arrow.body.properties.every((p, i) => i === 0
            ? p.type === "SpreadElement" && p.argument.type === "Identifier" && p.argument.name === rest.argument.name
            : p.type === "Property" && !p.computed && (p.key.name ?? p.key.value) !== "testFile")) return unsupported();
      return rowsOf(map.callee.object);
    });
  };
  const parity = Object.create(null);
  const table = declarations.get("PRECHECK_PARITY");
  if (table?.type !== "ObjectExpression") return unsupported();
  for (const property of table.properties) {
    if (property.type === "Property" && !property.computed && property.kind === "init") {
      parity[literal(property.key)] = true;
      continue;
    }
    const call = property.argument;
    if (property.type !== "SpreadElement" || call?.type !== "CallExpression" ||
        !member(call.callee, "Object", "fromEntries") || call.arguments.length !== 1) return unsupported();
    const map = call.arguments[0];
    const arrow = map?.arguments?.[0];
    if (map?.type !== "CallExpression" || map.arguments.length !== 1 ||
        map.callee.type !== "MemberExpression" || map.callee.computed || map.callee.property.name !== "map" ||
        map.callee.object.type !== "Identifier" || arrow?.type !== "ArrowFunctionExpression" ||
        arrow.params.length !== 1 || arrow.params[0].type !== "Identifier" ||
        arrow.body.type !== "ArrayExpression" || arrow.body.elements.length !== 2 ||
        !member(arrow.body.elements[0], arrow.params[0].name, "testFile")) return unsupported();
    for (const path of rowsOf(declarations.get(map.callee.object.name))) parity[path] = true;
  }
  const extras = Object.create(null);
  const extraTable = declarations.get("PRECHECK_EXTRA_CI_CENSUSES");
  if (extraTable?.type !== "ObjectExpression") {
    throw new Error("worker PRECHECK_EXTRA_CI_CENSUSES declaration is not statically readable");
  }
  for (const property of extraTable.properties) {
    if (property.type !== "Property" || property.computed || property.kind !== "init" || property.method ||
        property.key.type !== "Literal" || typeof property.key.value !== "string" ||
        property.value.type !== "Literal" || typeof property.value.value !== "string") {
      throw new Error("worker PRECHECK_EXTRA_CI_CENSUSES declaration is not statically readable");
    }
    extras[property.key.value] = property.value.value;
  }
  const autoRuleDir = declarations.get("PRECHECK_AUTO_RULE_DIR");
  return { parity, extras, autoRuleDir: autoRuleDir === undefined ? null : literal(autoRuleDir) };
}

/** W1-T10798: test/every-ci-census-is-asked-before-the-push.test.ts, asked before the push. A diff that moves a test,
 *  PRECHECK_PARITY or the shrink-only baseline must leave no CI census unasked and no stale or grown baseline row. `population`
 *  is CI's census population on this tree; absent (snapshot mode) the check is not measured and returns []. */
export function censusParityViolations({ changed, readHead, readBase = () => null, population, countsOnly = false }) {
  if (!population) return [];
  if (!changed.some((p) => p === PRECHECK_PARITY_BASELINE || p === "scripts/census-precheck.mjs" || p === "src/lib/rule-suites.ts" || p.startsWith("test/"))) return [];
  const text = readHead(PRECHECK_PARITY_BASELINE);
  if (text === null) return [];
  let baseline;
  try {
    baseline = JSON.parse(text).ciOnly;
  } catch {
    return [];
  }
  if (!Array.isArray(baseline)) return [];
  const baseText = readBase(PRECHECK_PARITY_BASELINE);
  const baseBaseline = baseText === null ? null : JSON.parse(baseText).ciOnly;
  if (baseBaseline !== null && !Array.isArray(baseBaseline)) throw new Error("base CI census baseline is not an array");
  const worker = readHead("scripts/census-precheck.mjs");
  if (worker === null) throw new Error("worker PRECHECK_PARITY source is unavailable");
  const { parity, extras, autoRuleDir } = workerCensusDeclarations(worker);
  // Counts-only starts no suite child, so automatic execution cannot answer its parity check.
  const verdict = precheckParityVerdict({ population: typeof population === "function" ? population(extras) : population,
    baseline, baseBaseline, parity, autoRuleDir: countsOnly ? null : autoRuleDir });
  return [
    ...verdict.unasked.map((p) => `census-parity: ${p} is a CI census nothing asks before the push — model it in PRECHECK_PARITY (scripts/census-precheck.mjs); ${PRECHECK_PARITY_BASELINE} may only shrink`),
    ...verdict.stale.map((p) => `census-parity: ${p} is baselined but precheck now asks it or CI no longer runs it — delete the row from ${PRECHECK_PARITY_BASELINE}`),
    ...verdict.grown.map((p) => `census-parity: ${p} is new in ${PRECHECK_PARITY_BASELINE} — model it in PRECHECK_PARITY; the baseline may only shrink`),
  ];
}

/** The script-level gates CI runs as their own steps (W1-T5737). The question W1-T5616 asked of every census
 *  SUITE, asked of every ci.yml script: `npm run [--silent] <script>` or `node scripts/<name>.mjs`, counted when the
 *  enclosing step's id, the script's own name, or (W1-T14250) the scripts/*.mjs file an npm script runs says
 *  ratchet, census, budget, monotonic, parity or signal. Each is keyed `script:<name>` and counted once however many
 *  places ci.yml invokes it. Only .github/workflows/ci.yml, read beside package.json's scripts. */
const SCRIPT_GATE_NAME = /ratchet|census|budget|monotonic|parity|signal/;
const PACKAGE_JSON = "package.json";

/** package.json's `scripts`. A file that cannot be read fails the census: names alone would hide a gate (W1-T14250). */
export function npmScripts(packageJsonText) {
  if (typeof packageJsonText !== "string") throw new Error(`${PACKAGE_JSON} cannot be read, so no npm script can be followed to its file`);
  let doc;
  try {
    doc = JSON.parse(packageJsonText);
  } catch (e) {
    throw new Error(`${PACKAGE_JSON} is not JSON (${String(e?.message ?? e)}), so no npm script can be followed to its file`);
  }
  const scripts = doc?.scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) throw new Error(`${PACKAGE_JSON} has no "scripts" object`);
  return scripts;
}

export function ciScriptRatchetPopulation(ciYamlText, packageJsonText) {
  const scripts = npmScripts(packageJsonText);
  const keys = new Set();
  let stepId = "";
  for (const line of String(ciYamlText).split("\n")) {
    if (/^\s*-\s+\S/.test(line)) stepId = "";
    const id = line.match(/^\s*(?:-\s+)?id:\s*([\w-]+)/);
    if (id) stepId = id[1];
    for (const m of line.matchAll(/npm run (?:--silent\s+)?([\w:-]+)|\bnode\s+(?:\S+\s+)*?scripts\/([\w-]+)\.mjs/g)) {
      const name = m[1] ?? m[2];
      const command = m[1] !== undefined && Object.hasOwn(scripts, name) ? String(scripts[name]) : "";
      const file = /\bscripts\/([\w-]+)\.mjs\b/.exec(command)?.[1] ?? "";
      if (SCRIPT_GATE_NAME.test(`${stepId} ${name} ${file}`)) keys.add(`script:${name}`);
    }
  }
  return [...keys].sort();
}

const WRITE_ONLY_LEDGER_STEP_BASELINE = "scripts/write-only-ledger-step-baseline.json";
const WRITE_ONLY_LEDGER_STEP_SCRIPT = "scripts/write-only-ledger-step-ratchet.mjs";
const WRITE_ONLY_LEDGER_STEP_CLI = fileURLToPath(new URL("./write-only-ledger-step-ratchet.mjs", import.meta.url));
const WRITE_ONLY_LEDGER_SOURCE = /^src\/.+\.(?:ts|mts|mjs)$/;
// BACKSTOP only: this ends a hung child as not measured. A healthy run took 7.1-7.9 s on a 4-core host at load 0.6
// (2026-11-22, W1-T14250); 120 s is CENSUS_SUITE_CHILD_TIME_BOUND_MS, the operator's bound for a census child.
const WRITE_ONLY_LEDGER_STEP_TIME_BOUND_MS = 120_000;

/** W1-T14250: the write-only ledger step ratchet asked before the push, as CI asks it: its own CLI against the merge
 *  base, when the push can move it (a src/ module, its baseline or its script) and the tree carries its baseline.
 *  `runRatchet` measures either the git checkout or the saved snapshot; with none, it is not asked here. */
export function writeOnlyLedgerStepViolations({ changed, readHead, runRatchet }) {
  if (typeof runRatchet !== "function" || readHead(WRITE_ONLY_LEDGER_STEP_BASELINE) === null) return [];
  if (!changed.some((p) => WRITE_ONLY_LEDGER_SOURCE.test(p) || p === WRITE_ONLY_LEDGER_STEP_BASELINE || p === WRITE_ONLY_LEDGER_STEP_SCRIPT)) return [];
  const { status, stdout } = runRatchet();
  if (status === 0) return [];
  if (status !== 1) throw new Error(`write-only-ledger-step could not measure (exit ${status}): ${String(stdout).trim().split("\n").pop()}`);
  // The report's FELL and INHERITED sections refuse nothing, and a worker told a step from them repairs what it did not break.
  const lines = String(stdout).split(/^(?:FELL|INHERITED) — /m)[0].split("\n");
  const headline = lines.find((l) => l.includes("BLOCKED")) ?? "write-only-ledger-step: BLOCKED";
  return [`${headline.trim()} — run \`npm run write-only-ledger-step\`; steps: ${lines.filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim()).join(", ")}`];
}

/** The real child: the ratchet's own CLI over `root` against `mergeBase`, bounded by the backstop above. */
export function runWriteOnlyLedgerStepChild({ root, mergeBase, facts, run = spawnSync }) {
  const res = run(process.execPath, [WRITE_ONLY_LEDGER_STEP_CLI, "--root", root, "--base", mergeBase, ...(facts ? ["--facts", facts] : [])],
    { encoding: "utf8", timeout: WRITE_ONLY_LEDGER_STEP_TIME_BOUND_MS });
  return { status: res.status, stdout: `${res.stdout ?? ""}${res.error ? `\n${res.error.message}` : ""}` };
}

// Loaded on use: the ratchet brings two parsers, which only a snapshot that can move it needs.
function runSnapshotWriteOnlyLedgerStep(snapshot, headPaths, { readHead, readBase }, facts) {
  const { GATE, baselineOrderViolations, formatOrderReport, formatReport, parseBaseline, ratchetVerdict, readFacts, scanLedgerSteps } =
    require("./write-only-ledger-step-ratchet.mjs");
  const known = facts ? readFacts(facts) : null;
  const scanSources = (paths, read) => scanLedgerSteps(paths.filter((path) => WRITE_ONLY_LEDGER_SOURCE.test(path))
    .map((path) => ({ path, text: read(path) })), known);
  const scan = scanSources(headPaths, readHead);
  if (scan.emitted.size === 0) throw new Error(`${GATE}: the snapshot scan found no emitted ledger step in src/`);
  const baseline = parseBaseline(readHead(WRITE_ONLY_LEDGER_STEP_BASELINE), WRITE_ONLY_LEDGER_STEP_BASELINE);
  const disorder = baselineOrderViolations(baseline);
  if (disorder.length > 0) return { status: 1, stdout: formatOrderReport(disorder, WRITE_ONLY_LEDGER_STEP_BASELINE) };
  const baseText = readBase(WRITE_ONLY_LEDGER_STEP_BASELINE);
  const baseBaseline = baseText === null ? null : parseBaseline(baseText, `${snapshot.mergeBase}:${WRITE_ONLY_LEDGER_STEP_BASELINE}`);
  let verdict = ratchetVerdict({ writeOnly: scan.writeOnly, baseline, baseBaseline });
  if (baseBaseline === null || (verdict.unrecorded.length + verdict.stale.length > 0 && snapshot.mergeBase !== snapshot.headSha)) {
    const baseWriteOnly = scanSources(snapshot.basePaths, readBase).writeOnly;
    verdict = ratchetVerdict({ writeOnly: scan.writeOnly, baseline, baseBaseline, baseWriteOnly });
  }
  return {
    status: verdict.ok ? 0 : 1,
    stdout: formatReport({ scan, verdict, baselinePath: WRITE_ONLY_LEDGER_STEP_BASELINE, base: baseBaseline === null ? null : snapshot.mergeBase }),
  };
}

/** Every ci.yml script gate this script asks before the push: `modeled` names the check, `run` an npm script
 *  that runs the gate's own census suite. A script gate on neither this nor `ciOnlyScripts` in
 *  scripts/census-precheck-parity-baseline.json is named by test/every-ci-script-ratchet-has-a-pre-push-verdict.test.ts. */
export const PRECHECK_SCRIPT_PARITY = {
  "script:comment-load-signal": { modeled: commentLoadViolations },
  "script:cycle-ratchet": { run: "census:cycle-ratchet" },
  "script:write-only-ledger-step": { modeled: writeOnlyLedgerStepViolations },
};

/** The verdict for the script gates: `precheckParityVerdict` over `script:<name>` keys. `baseline` and
 *  `baseBaseline` are the `ciOnlyScripts` objects (the merge base's, or null when it had none). */
export function scriptRatchetParityVerdict({ population, baseline, baseBaseline = null, parity = PRECHECK_SCRIPT_PARITY }) {
  return precheckParityVerdict({
    population,
    baseline: Object.keys(baseline),
    baseBaseline: baseBaseline === null ? null : Object.keys(baseBaseline),
    parity,
  });
}

/**
 * Reads a path's text at the merge base, or null where it had none. The checkout's copy answers only when its bytes hash to
 * the very blob the merge base records, so no flag, link, filter or uncommitted edit can pass for it; git is asked for every
 * other path, once each. MEASURED 2026-12-28: a branch that added one import started 3,340 `git show` programs here, because
 * four suites are joined by a walk over some 1,000 modules at the merge base.
 *
 * @param {{ root: string, mergeBase: string, run?: typeof git }} input
 * @returns {(path: string) => string | null}
 */
export function mergeBaseReader({ root, mergeBase, run = git }) {
  const texts = new Map();
  let blobs;
  const fromGit = (path) => {
    const res = run(["show", `${mergeBase}:${path}`], { cwd: root });
    return res.status === 0 ? res.stdout : null;
  };
  const textOf = (path) => {
    blobs ??= new Map(gitOut(root, ["ls-tree", "-r", "-z", mergeBase]).split("\0")
      .flatMap((row) => { const entry = /^\d+ blob ([0-9a-f]+)\t([^]+)$/.exec(row); return entry ? [[entry[2], entry[1]]] : []; }));
    const blob = blobs.get(path);
    if (blob === undefined) return fromGit(path);
    // One descriptor for the look and the read: a path swapped between the two cannot pass, and a pipe cannot hold the open.
    let fd;
    try {
      fd = openSync(join(root, path), constants.O_RDONLY | constants.O_NONBLOCK);
    } catch {
      return fromGit(path);
    }
    let bytes;
    try {
      bytes = fstatSync(fd).isFile() ? readFileSync(fd) : null;
    } finally {
      closeSync(fd);
    }
    if (bytes === null) return fromGit(path);
    const id = createHash(blob.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return id === blob ? bytes.toString("utf8") : fromGit(path);
  };
  return (path) => {
    if (!texts.has(path)) texts.set(path, textOf(path));
    return texts.get(path);
  };
}

function gitOut(root, args, options = {}) {
  const res = git(args, { cwd: root, ...options });
  if (res.status !== 0) throw new Error(`git ${args[0]}: ${(res.stderr || "no diagnostic").trim()}`);
  return res.stdout;
}

function runCausedCensusSuites(input) {
  return censusOperation(runCausedCensusSuitesSteps(input));
}

function* runCausedCensusSuitesSteps({ root, files, mergeBase, runSuites, newFiles = [], admitSuite, ...optionsForSuites }) {
  const failing = [...new Set(yield runSuites({ root, files, ...optionsForSuites }))];
  if (failing.length === 0) return [];
  // A newly discovered rule absent at the base cannot carry an inherited failure.
  const carried = failing.filter((file) => !newFiles.includes(file));
  if (carried.length === 0) return failing;
  // W1-T10948: the suite already ran and failed, so a budget too small for the merge base defers nothing: it is not measured.
  const refusal = admitSuite?.(carried, optionsForSuites);
  if (refusal) {
    throw new Error(`${carried.join(", ")} failed at the head, and the parent's budget has ${refusal.remainingMs} ms left for a ` +
      `merge-base run that may take ${refusal.needMs} ms`);
  }
  const temporary = mkdtempSync(join(tmpdir(), "rmd-census-base-"));
  const baseRoot = join(temporary, "tree");
  // Hook GIT_* variables must not redirect the private checkout into the pushing checkout.
  const options = { env: Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith("GIT_")).map((k) => [k, undefined])) };
  try {
    mkdirSync(baseRoot);
    gitOut(baseRoot, ["init", "--quiet"], options);
    const objects = gitOut(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], options).trim();
    writeFileSync(join(baseRoot, ".git", "objects", "info", "alternates"), `${objects}\n`);
    writeFileSync(join(baseRoot, ".git", "packed-refs"), gitOut(root, ["for-each-ref", "--format=%(objectname) %(refname)"], options));
    writeFileSync(join(baseRoot, ".git", "HEAD"), `${mergeBase}\n`);
    // Census children need the base index, HEAD and refs for baseline comparisons. checkout-index
    // uses the source repo's checkout settings and keeps export-ignore/export-subst files intact.
    options.env.GIT_INDEX_FILE = join(baseRoot, ".git", "index");
    gitOut(root, ["-c", "core.sparseCheckout=false", "-c", "core.splitIndex=false", "read-tree", mergeBase], options);
    gitOut(root, ["--work-tree", baseRoot, "checkout-index", "--all"], options);
    if (!existsSync(join(baseRoot, "node_modules"))) {
      symlinkSync(join(existsSync(join(root, "node_modules")) ? root : SCRIPT_REPO, "node_modules"), join(baseRoot, "node_modules"), "dir");
    }
    for (const file of carried) {
      if (!existsSync(join(baseRoot, file))) throw new Error(`merge-base suite ${file} is absent`);
    }
    const baseFailing = new Set(yield runSuites({ root: baseRoot, files: carried, ...optionsForSuites }));
    return failing.filter((file) => !baseFailing.has(file));
  } catch (e) {
    throw new Error(`merge-base census run could not be measured: ${String(e?.message ?? e)}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** W1-T17263: one line as each part of a snapshot round's check STARTS, so a check its controller stops still says which part
 *  it was in and what the parts before it took. `atMs` counts from this process's start. */
const censusStage = (stage, files = []) => console.log(`census-stage: ${JSON.stringify({ stage, atMs: Math.round(performance.now()),
  ...(files.length > 0 ? { suites: files.length, first: files[0] } : {}) })}`);

const SNAPSHOT_REACH = "test/the-affected-suite-reach-ratchet.test.ts";
const GIT_NAME_RE = /^git(?:[-.]|$)/;

/** W1-T9484: the suites a snapshot-mode round can run with no git, declared `gitFree: true` on their census row. */
export function gitFreeCensusSuites() {
  return [...PRECHECK_TRIGGERED_SUITES, ...PRECHECK_PATH_TRIGGERED_SUITES].filter((m) => m.gitFree === true).map((m) => m.testFile);
}

/**
 * W1-T9484: a directory of symlinks to every executable on `pathValue` except git (and its `git-*` helpers), so a
 * child run with it as PATH finds every tool but git and a git spawn dies ENOENT. Returns `{ bin, cleanup }`.
 */
export function makeGitAbsentBin(pathValue = process.env.PATH ?? "") {
  const parent = mkdtempSync(join(tmpdir(), "rmd-census-nogit-"));
  const bin = join(parent, "bin");
  mkdirSync(bin);
  const linked = new Set();
  for (const dir of pathValue.split(delimiter).filter(Boolean)) {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      continue; // a PATH entry that is not a readable directory contributes no tool
    }
    for (const name of names) {
      if (GIT_NAME_RE.test(name) || linked.has(name)) continue;
      linked.add(name);
      try {
        symlinkSync(join(dir, name), join(bin, name));
      } catch {
        linked.delete(name); // a later PATH entry may still supply this tool
      }
    }
  }
  return { bin, cleanup: () => rmSync(parent, { recursive: true, force: true }) };
}

function runSnapshotReach(snapshot, files, root, execution) {
  return censusOperation(runSnapshotReachSteps(snapshot, files, root, execution));
}

function* runSnapshotReachSteps(snapshot, files, root, execution = {}) {
  if (!existsSync(join(root, "node_modules"))) throw new Error(`${root} has no node_modules, so ${files.join(", ")} cannot run from it`);
  const run = (cwd, snapshotPath) => (execution.run ?? runCensusSuitesViaChild)({ root: cwd, files, snapshotPath, width: execution.width,
    priority: { wrap: (file, args) => ({ file, args }) } });
  const failing = yield run(root);
  if (failing.length === 0) return [];
  censusStage("merge-base", failing);
  const temporary = mkdtempSync(join(tmpdir(), "rmd-census-snapshot-base-"));
  try {
    for (const path of snapshot.basePaths) {
      if (typeof snapshot.baseBlobs[path] !== "string") throw new Error(`snapshot lacks base blob ${path}`);
      mkdirSync(dirname(join(temporary, path)), { recursive: true });
      writeFileSync(join(temporary, path), snapshot.baseBlobs[path]);
    }
    // Execute the frozen base suite and selector together, with only the existing dependency donor shared.
    symlinkSync(join(root, "node_modules"), join(temporary, "node_modules"));
    for (const file of failing) {
      if (!existsSync(join(temporary, file))) throw new Error(`merge-base suite ${file} is absent`);
    }
    const path = join(temporary, "snapshot.json");
    writeFileSync(path, JSON.stringify({ ...snapshot, root: temporary, headPaths: snapshot.basePaths }), { mode: 0o444 });
    const baseFailing = new Set(yield run(temporary, path));
    return failing.filter((file) => !baseFailing.has(file));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/**
 * W1-T9484: the `gitFree` suites run in ONE child over the round's own tree (`root`, not the harness's), with git
 * absent from PATH. A red one re-runs over a base tree rebuilt from the snapshot's frozen base blobs, with every other
 * top-level entry (node_modules, docs, .github) linked from `root`; only head-red/base-green is returned.
 */
function runSnapshotGitFree(snapshot, files, root, execution) {
  return censusOperation(runSnapshotGitFreeSteps(snapshot, files, root, execution));
}

function* runSnapshotGitFreeSteps(snapshot, files, root, execution = {}) {
  if (!existsSync(join(root, "node_modules"))) throw new Error(`${root} has no node_modules, so ${files.join(", ")} cannot run from it`);
  const noGit = makeGitAbsentBin();
  const identity = { wrap: (file, args) => ({ file, args }) };
  try {
    const run = (cwd) => (execution.run ?? runCensusSuitesViaChild)({ root: cwd, files, width: execution.width, priority: identity, pathOverride: noGit.bin });
    const failing = yield run(root);
    if (failing.length === 0) return [];
    censusStage("merge-base", failing);
    return yield withSnapshotGitFreeBase(snapshot, root, (temporary) => censusOperation((function* () {
      for (const file of failing) {
        if (!existsSync(join(temporary, file))) throw new Error(`merge-base suite ${file} is absent`);
      }
      const baseFailing = new Set(yield run(temporary));
      return failing.filter((file) => !baseFailing.has(file));
    })()));
  } finally {
    noGit.cleanup();
  }
}

function withSnapshotGitFreeBase(snapshot, root, useBase) {
  return censusOperation(withSnapshotGitFreeBaseSteps(snapshot, root, useBase));
}

function* withSnapshotGitFreeBaseSteps(snapshot, root, useBase) {
  const temporary = mkdtempSync(join(tmpdir(), "rmd-census-snapshot-base-"));
  try {
    for (const path of snapshot.basePaths) {
      if (typeof snapshot.baseBlobs[path] !== "string") throw new Error(`snapshot lacks base blob ${path}`);
      mkdirSync(dirname(join(temporary, path)), { recursive: true });
      writeFileSync(join(temporary, path), snapshot.baseBlobs[path]);
    }
    const owned = new Set([...snapshot.basePaths.map((path) => path.split("/")[0]), ".git", "state"]);
    for (const entry of readdirSync(root)) {
      if (!owned.has(entry)) symlinkSync(join(root, entry), join(temporary, entry));
    }
    return yield useBase(temporary);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

const GIT_ABSENT_OUTPUT_RE = /\bspawn(?:Sync)?\s+git\s+ENOENT\b|\bgit: (?:command )?not found\b|\bENOENT\b[^\n]*\bgit\b/;
const GIT_SPAWN_SOURCE_RE = /\b(?:spawnSync|execFileSync|execSync|spawn|execFile|exec)\s*\(\s*(["'`])git\b|helpers\/git-repo\b/;

// Record direct Node spawns even if the reader catches ENOENT and exits green. W1-T17814: the first attempt also ends the
// test file, because whatever it would go on to print, its result is already NOT MEASURED.
function snapshotReaderPriority(attempt) {
  const preload = `
    import childProcess from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { basename } from "node:path";
    const record = (file) => {
      if (typeof file !== "string" || !${GIT_NAME_RE}.test(basename(file))) return;
      writeFileSync(${JSON.stringify(attempt)}, "");
      process.exit(1);
    };
    const wrap = (target, name, fileOf) => {
      const spawn = target[name];
      target[name] = function (...args) {
        record(fileOf(args[0]));
        return Reflect.apply(spawn, this, args);
      };
    };
    wrap(childProcess.ChildProcess.prototype, "spawn", (options) => options?.file);
    for (const name of ["spawnSync", "execFileSync"]) wrap(childProcess, name, (file) => file);
    const firstWord = (command) => typeof command === "string" ? command.trimStart().split(/\\s/, 1)[0] : undefined;
    for (const name of ["exec", "execSync"]) wrap(childProcess, name, firstWord);
    syncBuiltinESMExports();
  `;
  const url = `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`;
  return { wrap: (file, args) => ({ file, args: ["--import", url, ...args] }) };
}

/**
 * W1-T16147: run each reader on the round's tree and compare a measured failure to the frozen base.
 * W1-T17814: each reader runs once. The runtime verdict of a second run could only ever make a reader NOT MEASURED here,
 * which stops no fix round. A reader whose source spawns git is not started: its red is never a refusal, so a run of it
 * cannot change what the round does.
 */
export function runSnapshotReaders(input) {
  return censusOperation(runSnapshotReadersSteps(input));
}

function* runSnapshotReadersSteps({ files, root, readerRuntimePolicy, snapshotPath, snapshot = readCensusSnapshot(snapshotPath),
  platform = process.platform, run = runCensusSuitesViaChild, width = 1 }) {
  if (!existsSync(join(root, "node_modules"))) throw new Error(`${root} has no node_modules, so ${files.join(", ")} cannot run from it`);
  const noGit = makeGitAbsentBin();
  const failing = [];
  const notMeasured = [];
  try {
    for (const file of files) {
      const unavailable = (reason) => new Error(`git-free snapshot cannot tell its red from git's absence (${reason})`);
      const refuseGitSource = (dir) => {
        if (GIT_SPAWN_SOURCE_RE.test(readFileSync(join(dir, file), "utf8"))) throw unavailable("its source spawns git");
      };
      const measure = (dir, path) => {
        const attempt = join(dirname(noGit.bin), randomUUID());
        return run({ root: dir, files: [file], width, readerRuntimePolicy, judgeRuntime: false, snapshotPath: path, platform,
          pathOverride: noGit.bin, priority: snapshotReaderPriority(attempt),
          observe: (res) => {
            if (existsSync(attempt)) throw unavailable("its child attempted to spawn git");
            if (GIT_ABSENT_OUTPUT_RE.test(`${res.stdout ?? ""}\n${res.stderr ?? ""}`)) {
              throw unavailable("its output reports a git spawn that failed");
            }
          } });
      };
      try {
        refuseGitSource(root);
        if ((yield measure(root, snapshotPath)).length === 0) continue;
        if (!snapshot.basePaths.includes(file)) throw new Error(`merge-base suite ${file} is absent`);
        censusStage("merge-base", [file]);
        const baseRed = yield withSnapshotGitFreeBase(snapshot, root, (temporary) => censusOperation((function* () {
          const state = join(temporary, "state");
          mkdirSync(state);
          const path = join(state, "snapshot.json");
          writeFileSync(path, JSON.stringify({ ...snapshot, root: temporary, headPaths: snapshot.basePaths }), { mode: 0o444 });
          const red = yield measure(temporary, path);
          if (red.length > 0) refuseGitSource(temporary);
          return red;
        })()));
        if (baseRed.length === 0) failing.push(file);
      } catch (e) {
        notMeasured.push(`${file}: ${String(e?.message ?? e)}`);
      }
    }
  } finally {
    noGit.cleanup();
  }
  return { failing, notMeasured };
}

/**
 * W1-T9484: what a snapshot-mode round measures of `files`. The reach ratchet reads the snapshot itself; a
 * `gitFree` suite runs over `root` with git absent; any other suite needs git, so it is returned in `notMeasured`
 * (a reason string naming it) and never as a pass. A gitFree run that cannot be measured is a reason too, so one
 * unrunnable kind cannot drop the verdict of the other.
 */
function runSnapshotSuites(snapshot, files, root, execution) {
  return censusOperation(runSnapshotSuitesSteps(snapshot, files, root, execution));
}

function* runSnapshotSuitesSteps(snapshot, files, root, execution) {
  const gitFree = new Set(gitFreeCensusSuites());
  const free = files.filter((file) => file !== SNAPSHOT_REACH && gitFree.has(file));
  const needGit = files.filter((file) => file !== SNAPSHOT_REACH && !gitFree.has(file));
  const failing = files.includes(SNAPSHOT_REACH) ? yield runSnapshotReach(snapshot, [SNAPSHOT_REACH], root, execution) : [];
  const notMeasured = needGit.length === 0 ? [] : [`git-free snapshot reader unavailable for ${needGit.join(", ")}`];
  if (free.length > 0) {
    try {
      failing.push(...yield runSnapshotGitFree(snapshot, free, root, execution));
    } catch (e) {
      notMeasured.push(String(e?.message ?? e));
    }
  }
  return { failing, notMeasured };
}

/** The fixed stages of snapshot controller work include setup, admission, and head/base children
 * for reach, the joined git-free group and each static structural git-free suite. */
export function snapshotControllerBudget({ suiteHistory } = {}) {
  const gitFree = [...PRECHECK_TRIGGERED_SUITES, ...PRECHECK_PATH_TRIGGERED_SUITES].filter(member => member.gitFree === true);
  const structural = new Set(gitFree.filter(member => member.structural === true).map(member => member.testFile));
  const stages = { setup: 1, admission: 1, reach: 2, joinedGitFree: 2, structuralGitFree: structural.size * 2 };
  // W1-T13146: each stage is priced by the bound of the suites its child runs, asked of censusSuiteChildBound with the
  // history the snapshot children are started with (the CLI passes none: a snapshot-mode child is bounded by the
  // backstop, which src/run-task.ts's pin multiplies). A caller that gives its children a history gives it here too.
  const boundOf = (files) => censusSuiteChildBound({ files, suiteHistory }).ms;
  const joined = [...new Set(gitFree.map(member => member.testFile))].filter(file => file !== SNAPSHOT_REACH);
  const stageMs = { setup: boundOf([]), admission: boundOf([]), reach: boundOf([SNAPSHOT_REACH]), joinedGitFree: boundOf(joined),
    structuralGitFree: [...structural].reduce((sum, file) => sum + boundOf([file]), 0) };
  const timeoutMs = stageMs.setup * stages.setup + stageMs.admission * stages.admission + stageMs.reach * stages.reach +
    stageMs.joinedGitFree * stages.joinedGitFree + stageMs.structuralGitFree * 2;
  return { version: 1, childTimeBoundMs: censusSuiteChildBound().ms, stages, timeoutMs };
}

/**
 * W1-T11105: with RMD_CENSUS_COUNTS_LOG set (by the fast gate's census-precheck leaf), append this run's counts verdict
 * to the preflight step log the moment it is known, before any census suite starts, so a gate killed later in this
 * script still records it. A failed write is reported and never changes the exit status.
 */
function logCensusCounts(path, ok, ms) {
  if (!path) return;
  try {
    appendFileSync(path, `${JSON.stringify({ job: "census-precheck:counts", ok, ms: Math.round(ms) })}\n`);
  } catch (e) {
    console.error(`census-precheck: counts verdict NOT logged to ${path}: ${String(e?.message ?? e)}`);
  }
}

function reportCensusCounts(violations, changed, base, unmeasured) {
  const reportUnmeasured = () => { if (unmeasured !== null) console.error(`census-precheck: affected-reach count NOT MEASURED - ${unmeasured}`); };
  if (violations.length > 0) {
    console.error(`census-precheck: this branch grows ${violations.length} census count(s) CI will refuse:`);
    for (const v of violations) console.error(`  ${v}`);
    reportUnmeasured(); // after the rows, as in the full pass: censusPushRefusal stops at the first line that is not a row
    return 1;
  }
  if (unmeasured !== null) {
    reportUnmeasured();
    return 2;
  }
  console.log(`census-precheck: counts OK — ${changed.length} changed file(s) checked against ${base}; census suites not run (--counts-only)`);
  return 0;
}

const REACH_BASELINE = "scripts/affected-reach-baseline.json";
const SUITE_PATH_RE = /^test\/.*\.test\.ts$/;
// Built from two parts: the selector reads a whole quoted source path in a script as an edge.
const RUN_TASK = "src/run-task" + ".ts";
/** The end of any quoted specifier that can resolve to {@link RUN_TASK}: `#`-aliased or relative, with or without an extension. */
const RUN_TASK_QUOTED_RE = /run-task(?:\.[cm]?[jt]s)?["']/g;

/** Every place a text names the task runner in quotes: its line (and the one before, when the line starts with the
 *  quote) and whether a block comment is open there. Equal places at head and base cannot move an import edge, so a
 *  suite that gained none is settled without loading the selector. */
function runTaskMentions(text) {
  return new Set([...String(text ?? "").matchAll(RUN_TASK_QUOTED_RE)].map(({ index }) => {
    const before = text.slice(0, index);
    const start = before.lastIndexOf("\n") + 1;
    const end = text.indexOf("\n", index);
    const line = text.slice(start, end < 0 ? text.length : end).trim();
    const previous = /^["']/.test(line) ? before.slice(0, start).trimEnd().split("\n").pop().trim() : "";
    return `${before.lastIndexOf("/*") > before.lastIndexOf("*/")} ${previous} ${line}`;
  }));
}

/**
 * The reach ratchet's own counter (scripts/affected-reach-count.mjs) over each of `trees`, as a child under tsx: the
 * counter loads the selector's TypeScript, which plain `node scripts/census-precheck.mjs` cannot. A tree is `paths`
 * read from `root`, then `texts` laid over them (null removes a path). THROWS, naming why, on every way it can fail.
 */
function measureReachViaChild({ root, trees, run, ring = false }) {
  const code = `
    const { readFileSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { counter, root, trees, ring } = JSON.parse(readFileSync(0, "utf8"));
    const { importRing, measureReach, REACH_CODE_RE } = await import(counter);
    console.log(JSON.stringify(trees.map(({ paths, texts }) => {
      const files = new Map(paths.filter((p) => REACH_CODE_RE.test(p) && existsSync(join(root, p)))
        .map((p) => [p, readFileSync(join(root, p), "utf8")]));
      for (const [path, text] of Object.entries(texts)) text === null ? files.delete(path) : files.set(path, text);
      if (ring) return importRing(files, { root });
      const { importerCount, importers } = measureReach(files, { root });
      return { importerCount, importers };
    })));
  `;
  const counter = new URL("./affected-reach-count.mjs", import.meta.url).href;
  const res = (run ?? spawnSync)(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", code],
    { ...childOptions(SCRIPT_REPO), input: JSON.stringify({ counter, root, trees, ring }) });
  assertChildFinished(res, "reach count");
  if (res.status !== 0) {
    const stderr = String(res.stderr || "no diagnostic").trim();
    throw new Error(`the reach count child exited ${res.status}: ${(/^\w*Error.*$/m.exec(stderr)?.[0] ?? stderr).slice(0, 300)}`);
  }
  const counts = JSON.parse(String(res.stdout).trim());
  const shaped = (c) => ring ? c !== null && typeof c === "object" && Object.values(c).every(Array.isArray)
    : Number.isInteger(c?.importerCount) && Array.isArray(c.importers);
  if (!Array.isArray(counts) || counts.length !== trees.length || !counts.every(shaped)) {
    throw new Error(`the reach count child printed JSON that is not one ${ring ? "ring" : "{ importerCount, importers }"} per tree`);
  }
  return counts;
}

function reachCeiling(text, where, field = "importerCount") {
  if (text === null) throw new Error(`${REACH_BASELINE} is missing ${where}`);
  const { [field]: ceiling } = JSON.parse(text);
  if (!Number.isFinite(ceiling)) throw new Error(`${REACH_BASELINE} records no ${field} ${where}`);
  return ceiling;
}

/** What main changed since the merge base that this branch did not: the suites' texts at `ref` (null: deleted) and
 *  main's reach baseline. CI tests the merge, so a branch cut before main dropped an importer is counted with it dropped. */
function mainSuitesSince({ root, changed, mergeBase, ref }) {
  const own = new Set(changed);
  const moved = gitOut(root, ["diff", "--name-only", "--no-renames", "-z", mergeBase, ref, "--", "test", REACH_BASELINE])
    .split("\0").filter((p) => !own.has(p) && (SUITE_PATH_RE.test(p) || p === REACH_BASELINE));
  if (moved.length === 0) return {};
  // latin1 keeps one character per byte, which is the unit `--batch` gives each blob's size in.
  const output = Buffer.from(gitOut(root, ["cat-file", "--batch"],
    { input: moved.map((p) => `${ref}:${p}\n`).join(""), encoding: "latin1", maxBuffer: Infinity }), "latin1");
  let at = 0;
  return Object.fromEntries(moved.map((path) => {
    const end = output.indexOf(10, at);
    const size = /^[a-f0-9]+ blob (\d+)$/.exec(output.toString("latin1", at, end))?.[1];
    at = end + 1;
    if (size === undefined) return [path, null];
    const text = output.toString("utf8", at, at + Number(size));
    at += Number(size) + 1;
    return [path, text];
  }));
}

/**
 * W1-T17061: test/the-affected-suite-reach-ratchet.test.ts's importerCount, asked by the counts-only pass, which
 * starts no suite. It is asked only when a changed suite imports src/run-task.ts at the head and did not at the base,
 * and only then is the tree read. A suite this branch moved is not a new importer.
 *
 * THE TREE IS THE ONE CI TESTS: this tree, with main's version of each suite only main changed, against the ceiling of
 * that same tree. So neither a ceiling main tightened nor an importer main dropped since the merge base is charged to
 * this branch. A snapshot run has no main tree, so it counts the round's own tree against that tree's ceiling.
 *
 * @param {{ root: string, changed: string[], readHead: (p: string) => string | null, readBase: (p: string) => string | null,
 *   snapshot?: object, mainSince?: { mergeBase: string, ref: string }, run?: typeof spawnSync }} input
 * @returns {{ violations: string[], unmeasured: string | null }} `unmeasured` is the reason no count was made.
 */
export function runTaskImporterCount({ root, changed, readHead, readBase, snapshot, mainSince, run }) {
  const none = { violations: [], unmeasured: null };
  try {
    const suites = changed.filter((p) => SUITE_PATH_RE.test(p))
      .map((path) => ({ path, head: readHead(path), mentions: runTaskMentions(readHead(path)) }));
    const gains = suites.some(({ path, mentions }) => {
      if (mentions.size === 0) return false;
      const base = runTaskMentions(readBase(path));
      return [...mentions].some((m) => !base.has(m));
    });
    // A tree that records no ceiling on either side has no such ratchet to ask.
    if (!gains || (readHead(REACH_BASELINE) === null && readBase(REACH_BASELINE) === null)) return none;

    // The changed suites alone, judged by the counter itself: what it calls an importer is what the ratchet counts.
    const sides = [suites.map(({ path, head }) => [path, head]), suites.map(({ path }) => [path, readBase(path)])]
      .map((side) => side.filter(([, text]) => text !== null));
    const measured = sides.filter((side) => side.length > 0);
    const importers = measureReachViaChild({ root, run,
      trees: measured.map((side) => ({ paths: [], texts: { [RUN_TASK]: "", ...Object.fromEntries(side) } })) });
    const [headSide, baseSide] = sides.map((side) => importers[measured.indexOf(side)]?.importers ?? []);
    const gained = headSide.filter((p) => !baseSide.includes(p));
    const dropped = baseSide.filter((p) => !headSide.includes(p));
    const added = new Set(gained);
    for (const from of dropped.filter((p) => readHead(p) === null)) {
      const to = [...added].find((p) => readBase(p) === null && (basename(p) === basename(from) || readHead(p) === readBase(from)));
      added.delete(to);
    }
    if (added.size === 0) return none;

    const main = mainSince ? mainSuitesSince({ root, changed, ...mainSince }) : {};
    const { [REACH_BASELINE]: movedBaseline, ...texts } = main;
    const paths = snapshot ? censusSnapshotPaths(snapshot)
      : gitOut(root, ["ls-files", "-z", "--", "src", "scripts", "bin", "test"]).split("\0").filter(Boolean);
    const [{ importerCount }] = measureReachViaChild({ root, trees: [{ paths, texts }], run });
    const ceiling = reachCeiling(movedBaseline ?? readHead(REACH_BASELINE), "on this branch");
    const mainBaseline = movedBaseline ?? readBase(REACH_BASELINE);
    // Without this branch the count is its own, less the suites it gained, plus the ones it dropped.
    const without = importerCount - gained.length + dropped.length;
    if (!caused(importerCount, ceiling, without, mainBaseline === null ? ceiling : reachCeiling(mainBaseline, "on main"))) return none;
    return { unmeasured: null, violations: [`affected-reach: importerCount ${importerCount} > ceiling ${ceiling}: this branch makes ` +
      `${[...added].sort().join(", ")} import src/run-task.ts directly — import the function from the module that defines it, or, when that module is ` +
      `src/run-task.ts itself, from ${RUN_TASK_TEST_HELPER}; ` +
      "the ceiling can only fall, so raising it is never the repair"] };
  } catch (e) {
    return { violations: [], unmeasured: String(e?.message ?? e) };
  }
}

/**
 * The ring of files that all reach each other, which the same ratchet caps as `largestScc`. It is asked only when a
 * changed source file imports a repository module it did not, and first over the sources alone, before and after this
 * branch: about a second, where the whole tree takes four. The whole tree is read only once the ring has grown.
 *
 * @param {Omit<Parameters<typeof runTaskImporterCount>[0], "mainSince">} input
 * @returns {{ violations: string[], unmeasured: string | null }}
 */
export function importRingGrowth({ root, changed, readHead, readBase, snapshot, run }) {
  const none = { violations: [], unmeasured: null };
  if (!addsImport({ changed, readHead, readBase }, IMPORT_SCOPE_RE, (spec) => /^[.#]/.test(spec))) return none;
  const records = [readHead(REACH_BASELINE), readBase(REACH_BASELINE)].filter((text) => text !== null);
  if (records.length === 0) return none;
  try {
    const all = snapshot ? censusSnapshotPaths(snapshot)
      : gitOut(root, ["ls-files", "-z", "--", "src", "scripts", "bin", "test"]).split("\0").filter(Boolean);
    const paths = all.filter((p) => !p.startsWith("test/"));
    const own = changed.filter((p) => IMPORT_SCOPE_RE.test(p));
    const [after, before] = measureReachViaChild({ root, run, ring: true,
      trees: [{ paths, texts: {} }, { paths, texts: Object.fromEntries(own.map((p) => [p, readBase(p)])) }] });
    if (Object.keys(after).length <= Object.keys(before).length) return none;
    const [whole] = measureReachViaChild({ root, run, ring: true, trees: [{ paths: all, texts: {} }] });
    const size = Object.keys(whole).length;
    // The ceiling can only fall, so one this branch raised is no ceiling.
    const ceiling = Math.min(...records.map((text) => reachCeiling(text, "on this branch", "largestScc")));
    if (size <= ceiling) return none;
    const joined = Object.keys(after).filter((p) => !Object.hasOwn(before, p));
    const edges = own.flatMap((p) => (after[p] ?? []).filter((dep) => !(before[p] ?? []).includes(dep)).map((dep) => `${p} -> ${dep}`));
    const some = (list) => list.slice(0, 5).join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");
    return { unmeasured: null, violations: [`affected-reach: largestScc ${size} > ceiling ${ceiling}: this branch takes ${some(joined)} into the ring of ` +
      `files that import each other, through ${some(edges)} — a type import counts too, so take what is needed from a module outside the ring, or have the ` +
      "caller hand it in; the ceiling can only fall, so raising it is never the repair"] };
  } catch (e) {
    return { violations: [], unmeasured: String(e?.message ?? e) };
  }
}

/**
 * W1-T19382: runs `count` while git also lists the tree's new files, which `git diff` and `git ls-files` leave out until they
 * are added. A build worker saves its edits and the harness commits them later, so without this a count over them reads OK.
 * The names go into a copy of the index that this process and its children read. The checkout's own index is not written, nor
 * any object: each entry names the empty blob, and every counter reads the file itself.
 *
 * @template T
 * @param {string} root
 * @param {() => T} count
 * @returns {T}
 */
export function withNewFilesListed(root, count) {
  const added = gitOut(root, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0")
    .filter((p) => p && lstatSync(join(root, p)).isFile());
  if (added.length === 0) return count();
  const dir = mkdtempSync(join(tmpdir(), "rmd-census-index-"));
  const before = process.env.GIT_INDEX_FILE;
  try {
    const index = join(dir, "index");
    writeFileSync(index, readFileSync(resolve(root, gitOut(root, ["rev-parse", "--git-path", "index"]).trim())));
    process.env.GIT_INDEX_FILE = index;
    const empty = gitOut(root, ["hash-object", "--stdin"], { input: "" }).trim();
    gitOut(root, ["update-index", "-z", "--index-info"], { input: added.map((p) => `100644 ${empty}\t${p}\0`).join("") });
    return count();
  } finally {
    if (before === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** W1-T11940: the line census-precheck prints when --skip-when-unread skips the full pass. */
export const CENSUS_FULL_PASS_SKIPPED_LABEL = "census-precheck: full pass SKIPPED (no census-read file changed)";

function decideCensusFullPass({ root, changed, snapshot, readers, loadMembers, countsOk }) {
  let suites = null;
  let unlisted;
  if (snapshot) unlisted = "a git-free snapshot run is never skipped";
  else if (countsOk) {
    try {
      const roots = new Set(readdirSync(root).filter((name) => name !== ".git"));
      suites = censusFullPassSuites({ changed, members: loadMembers(), ...readers, roots });
    } catch (e) {
      unlisted = String(e?.message ?? e);
    }
  }
  return censusFullPassDecision({ changed, countsOk, suites, unlisted,
    instrumentInScope: changed.some((p) => INSTRUMENT_SCOPE_RE.test(p)) });
}

export function main(argv, options) {
  return censusOperation(mainSteps(argv, options));
}

function* mainSteps(argv, { measure = measureViaChild, admitted = listAdmittedCensusMembers, runSuites = runCensusSuitesViaChild,
  suiteHistoryPath = censusReaderHistoryPath(), platform = process.platform, now, concurrency } = {}) {
  let values;
  let parentBudget;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { root: { type: "string", default: "." }, base: { type: "string", default: "origin/main" }, "snapshot-budget": { type: "boolean", default: false },
        "counts-only": { type: "boolean", default: false }, "skip-when-unread": { type: "boolean", default: false },
        uncommitted: { type: "boolean", default: false }, "parent-budget-ms": { type: "string" } },
    }));
    parentBudget = parentBudgetFor(values["parent-budget-ms"], now);
    // A snapshot run has its controller's own budget (snapshotControllerBudget), and counts start no suite.
    if (parentBudget && (values["counts-only"] || process.env[CENSUS_SNAPSHOT_ENV])) throw new Error("--parent-budget-ms bounds census suites, which this run does not start from a checkout");
    // The suites run on what git holds, so only the counts can be asked of files it does not hold yet.
    if (values.uncommitted && !values["counts-only"]) throw new Error("--uncommitted needs --counts-only");
    // A snapshot already names the tree's new files.
    if (values.uncommitted && !process.env[CENSUS_SNAPSHOT_ENV]) {
      return withNewFilesListed(resolve(values.root), () => main(argv.filter((arg) => arg !== "--uncommitted"),
        { measure, admitted, runSuites, suiteHistoryPath, platform }));
    }
  } catch (e) {
    console.error(`census-precheck: could not measure — ${String(e.message ?? e)}`);
    return 2;
  }
  if (values["snapshot-budget"]) {
    console.log(JSON.stringify(snapshotControllerBudget()));
    return 0;
  }
  const root = resolve(values.root);
  let violations;
  let changed;
  const unmeasured = [];
  const snapshotUnmeasured = [];
  const suiteErrors = [];
  const countsStartedAt = performance.now();
  try {
    const snapshot = readCensusSnapshot();
    if (snapshot && resolve(snapshot.root) !== root) throw new Error("census snapshot belongs to another worktree");
    if (snapshot) censusStage("counts");
    const mergeBase = snapshot?.mergeBase ?? gitOut(root, ["merge-base", "HEAD", values.base]).trim();
    const snapshotPaths = snapshot ? censusSnapshotPaths(snapshot) : null;
    changed = snapshot
      ? [...new Set([...snapshot.basePaths, ...snapshotPaths])]
        .filter((p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : null) !== (snapshot.baseBlobs[p] ?? null))
      : gitOut(root, ["diff", "--name-only", "--no-renames", mergeBase]).split("\n").filter(Boolean);
    const readers = {
      readHead: (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : null),
      readBase: snapshot ? (p) => snapshot.baseBlobs[p] ?? null : mergeBaseReader({ root, mergeBase }),
    };
    violations = evaluateCensusPrecheck({
      changed,
      reportHouseLayoutSplit: (line) => console.log(line),
      reportCommentSignal: (finding) => console.log(`comment-load-signal-json: ${JSON.stringify(finding)}`),
      ...readers,
      ignoreBareIdentifierParseErrors: true,
      measuredFiles: snapshot ? snapshotPaths.filter((p) => MEASURED_ROOTS.some((dir) => p.startsWith(`${dir}/`))) : listMeasuredFiles(root),
      negativePaths: snapshot ? [...new Set([...snapshotPaths, ...snapshot.basePaths])]
        : gitOut(root, ["ls-files", "-z", "--", "src", "test"]).split("\0").filter(Boolean),
      testFiles: listFixtureCopyFiles(root),
      srcFiles: listHouseLayoutSrcFiles(root),
      runWriteOnlyLedgerStep: snapshot ? () => runSnapshotWriteOnlyLedgerStep(snapshot, snapshotPaths, readers, process.env[LEDGER_STEP_FACTS_ENV])
        : () => runWriteOnlyLedgerStepChild({ root, mergeBase, facts: process.env[LEDGER_STEP_FACTS_ENV] }),
    });
    if (!snapshot) {
      violations = [...violations, ...censusParityViolations({ changed, ...readers, countsOnly: values["counts-only"],
        population: (extras) => ciCensusPopulation(listCiRuleSuites(root), extras) })];
    }
    // The full pass runs the reach ratchet itself, so only the counts-only pass, which starts no suite, counts it here.
    const reaches = values["counts-only"] ? [runTaskImporterCount({ root, changed, ...readers, ...(snapshot
      ? { snapshot } : { mainSince: { mergeBase, ref: values.base } }) }), importRingGrowth({ root, changed, ...readers, snapshot })] : [];
    const reach = { unmeasured: reaches.map((r) => r.unmeasured).find((reason) => reason !== null) ?? null };
    violations = [...violations, ...reaches.flatMap((r) => r.violations)];
    // A snapshot has no history to compare with, and the run it was taken from has already asked.
    const unused = snapshot ? { violations: [], unmeasured: null } : unusedImportViolations({ root, changed, mergeBase });
    violations.push(...unused.violations);
    if (unused.unmeasured !== null) console.error(`census-precheck: unused imports not counted: ${unused.unmeasured}`);
    // A count that was not made leaves no verdict to log, as a precheck that could not measure does.
    if (violations.length > 0 || reach.unmeasured === null) {
      logCensusCounts(process.env.RMD_CENSUS_COUNTS_LOG, violations.length === 0, performance.now() - countsStartedAt);
    }
    if (values["counts-only"]) return reportCensusCounts(violations, changed, values.base, reach.unmeasured);
    let listedMembers;
    const loadMembers = () => {
      if (listedMembers) return listedMembers;
      const declared = withoutTriggerJoinedSuites(
        snapshot ? admitted(root, undefined, { snapshotPaths: censusSnapshotListedPaths(snapshot) }) : admitted(root));
      const source = readers.readHead("scripts/census-precheck.mjs");
      const baselineText = readers.readHead(PRECHECK_PARITY_BASELINE);
      if (source === null || baselineText === null) return (listedMembers = declared);
      const { parity, extras, autoRuleDir } = workerCensusDeclarations(source);
      const baseline = JSON.parse(baselineText).ciOnly;
      const population = snapshot ? censusSnapshotListedPaths(snapshot).filter((p) => p.endsWith(".test.ts"))
        : ciCensusPopulation(listCiRuleSuites(root), extras);
      const automatic = discoveredRuleCensusMembers({ population, baseline, parity, autoRuleDir });
      return (listedMembers = [...declared, ...automatic.filter((m) => !declared.some((d) => d.testFile === m.testFile))]);
    };
    if (values["skip-when-unread"]) {
      const decision = decideCensusFullPass({ root, changed, snapshot, readers, loadMembers, countsOk: violations.length === 0 });
      if (decision.skip) {
        console.log(`${CENSUS_FULL_PASS_SKIPPED_LABEL} - relied on counts OK over ${changed.length} changed file(s) against ${values.base} ` +
          `and ${decision.reliedOn.length} census suite(s) declaring @census-reads; ${decision.reason}; CI runs the full census`);
        return 0;
      }
      console.log(`census-precheck: full pass runs - ${decision.reason}`);
    }
    const countsRefuse = violations.length > 0;
    if (snapshot) censusStage("instrument-surface");
    const instrument = evaluateInstrumentSurface({
      changed,
      readHead: readers.readHead,
      reportExcused: (line) => console.log(line),
      measureInstrumentSurface: () => {
        if (snapshot) {
          if (!Array.isArray(snapshot.instrumentSurface) || !snapshot.instrumentExclusions) {
            throw new Error("snapshot lacks instrument-surface declarations");
          }
          return {
            head: measureTree({ tracked: new Set(censusSnapshotPaths(snapshot)), readText: readers.readHead },
              snapshot.instrumentSurface, snapshot.instrumentExclusions),
            base: measureTree({ tracked: new Set(snapshot.basePaths), readText: readers.readBase },
              snapshot.instrumentSurface, snapshot.instrumentExclusions),
          };
        }
        return measure({ root, mergeBase });
      },
    });
    violations.push(...instrument.violations);
    if (instrument.unmeasured !== null) unmeasured.push(`instrument-surface NOT MEASURED - ${instrument.unmeasured}`);
    if (countsRefuse) unmeasured.unshift("census suites NOT STARTED - the counts above already refuse this branch");
    if (snapshot && !countsRefuse) censusStage("admission");
    // W1-T13146: the policy is the one the admission table hands its readers (ci-parity's floor and multiple).
    const suiteHistory = () => {
      const policy = loadMembers().find((m) => m.readerRuntimePolicy !== undefined)?.readerRuntimePolicy;
      return policy === undefined ? {} : { suiteHistory: { path: suiteHistoryPath, policy } };
    };
    const admitSuite = parentBudget && ((files, options) =>
      parentBudget.refusal(censusSuiteReserveMs(files, { ...suiteHistory(), ...options, width: concurrency?.width ?? 1 })));
    if (!countsRefuse && concurrency) console.log(`census-precheck-width: ${JSON.stringify(concurrency)}`);
    const width = concurrency?.width ?? 1;
    const suites = countsRefuse ? { violations: [], unmeasured: null } : yield evaluateAdmittedCensusSuites({
      changed,
      ...readers,
      loadMembers,
      admitSuite,
      concurrency,
      runSuites: (files, options = {}) => censusOperation((function* () {
        if (!snapshot) {
          try {
            return yield runCausedCensusSuites({ root, files, mergeBase, runSuites, width, ...(admitSuite ? { admitSuite } : {}), ...options,
              newFiles: files.filter((file) => loadMembers().some((m) => m.testFile === file && m.automatic) && readers.readBase(file) === null),
              ...(options.readerRuntimePolicy === undefined ? {} : { platform }),
              ...suiteHistory() });
          } catch (e) {
            if (e?.censusPlatformDeferred !== true) suiteErrors.push(e);
            throw e;
          }
        }
        const snapshotGroup = [];
        snapshotUnmeasured.push(snapshotGroup);
        censusStage("suites", files);
        if (options.readerRuntimePolicy !== undefined) {
          const readers = yield runSnapshotReaders({ files, root, snapshot, width, run: concurrency ? runSuites : runCensusSuitesViaChild, readerRuntimePolicy: options.readerRuntimePolicy,
            snapshotPath: process.env[CENSUS_SNAPSHOT_ENV], platform });
          snapshotGroup.push(...readers.notMeasured);
          return readers.failing;
        }
        const measured = yield runSnapshotSuites(snapshot, files, root, { width, run: concurrency ? runSuites : runCensusSuitesViaChild });
        snapshotGroup.push(...measured.notMeasured);
        return measured.failing;
      })()),
    });
    if (snapshot) censusStage("end");
    violations.push(...suites.violations);
    for (const reason of suites.deferred ?? []) console.log(`census-precheck: census suites deferred to CI: ${reason}`);
    const snapshotReasons = snapshotUnmeasured.flat();
    const suiteReasons = [...(suites.unmeasured === null ? [] : [suites.unmeasured]), ...snapshotReasons];
    // W1-T9919: time-bound only when every unmeasured cause is a head child stopped on the backstop. A merge-base
    // run's stop is rewrapped without the mark: its head already failed a suite, so that stays a refusal.
    const timeBoundOnly = instrument.unmeasured === null && snapshotReasons.length === 0 && suiteErrors.length > 0 &&
      suiteErrors.every((e) => e?.censusTimeBound === true);
    if (suiteReasons.length > 0) {
      unmeasured.push(`${timeBoundOnly ? CENSUS_TIME_BOUND_LABEL : "census suites NOT MEASURED"} - ${suiteReasons.join("; ")}`);
    }
    if (suites.overCapacity) {
      const lines = parentBudgetModule.censusDeferredLines(suites.overCapacity, parentBudget.budgetMs);
      console.log(lines.json);
      unmeasured.push(lines.sentence);
    }
  } catch (e) {
    console.error(`census-precheck: could not measure — ${String(e.message ?? e)}`);
    return 2;
  }
  if (violations.length > 0) {
    console.error(`census-precheck: this branch grows ${violations.length} census count(s) CI will refuse:`);
    for (const v of violations) console.error(`  ${v}`);
    // AFTER the rows: censusPushRefusal stops at the first line that is not a row, so this cannot drop one.
    for (const u of unmeasured) console.error(`census-precheck: ${u}`);
    return 1;
  }
  if (unmeasured.length > 0) {
    for (const u of unmeasured) console.error(`census-precheck: ${u}`);
    return 2;
  }
  console.log(`census-precheck: OK — ${changed.length} changed file(s) checked against ${values.base}`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(await main(process.argv.slice(2), { concurrency: await censusPrecheckWidth(), runSuites: runCensusSuitesViaChildAsync }));
}
