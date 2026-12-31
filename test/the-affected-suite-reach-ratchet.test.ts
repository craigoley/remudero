// @source-text-subject: this census measures the selector's graph over the tracked code tree.
// @census-reads: src/ scripts/ bin/ test/ package.json — the tracked code tree, the reach baseline and the imports map.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import * as selector from "../src/lib/affected-suites.js";
// @ts-ignore executable census module has no declaration file.
import { measureReach as measureTree, unreadableImports, unreadableImportSites } from "#scripts/affected-reach-count.mjs";
// @ts-ignore executable census module has no declaration file.
import { censusSnapshotPaths, readCensusSnapshot } from "../scripts/census-precheck.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SNAPSHOT = readCensusSnapshot();
const ROOT = SNAPSHOT?.root ?? REPO_ROOT;
const BASELINE_PATH = "scripts/affected-reach-baseline.json";
const BASELINE = `${ROOT}/${BASELINE_PATH}`;
const SUITE = /^test\/.*\.test\.ts$/;
const CODE = /\.(?:ts|mts|mjs|js|cjs)$/;

interface Reach {
  importerCount: number;
  largestScc: number;
  medianReachPercent: number;
}

interface Baseline extends Reach {
  importers: string[];
  /** W1-T10820: how the graph resolved specifiers. Absent on a record measured from relative imports only. */
  resolution?: string;
}

/** The one resolution the recorded baseline may name: `#` specifiers resolved through package.json `imports`. */
const RESOLUTION = "package-imports";

/** The selector's graph over this tree's own package.json imports map. */
function graph(files: ReadonlyMap<string, string>) {
  return selector.buildAffectedSuitesGraph(files, [], { root: ROOT });
}

/** The counter in scripts/affected-reach-count.mjs, over this tree's own package.json imports map. */
function measureReach(files: ReadonlyMap<string, string>): Baseline {
  return measureTree(files, { root: ROOT }) as Baseline;
}

export function reachVerdict(actual: Baseline, baseline: Baseline): { refused: string[]; tighter: string[] } {
  const refused: string[] = [];
  const tighter: string[] = [];
  const newcomers = actual.importers.filter((f) => !baseline.importers.includes(f));
  for (const metric of ["importerCount", "largestScc", "medianReachPercent"] as const) {
    assert.ok(Number.isFinite(baseline[metric]) && baseline[metric] >= 0, `invalid baseline ${metric}`);
    if (actual[metric] > baseline[metric]) {
      refused.push(`${metric}: ${actual[metric]} > ${baseline[metric]}; new importers: ${newcomers.join(", ") || "none"}`);
    } else if (actual[metric] < baseline[metric]) {
      tighter.push(`${metric}: ${actual[metric]}`);
    }
  }
  return { refused, tighter };
}

/** W1-T18415 — the live refusals a fix round's snapshot charges to its branch: a metric counts only when the merge base
 *  was within its own ceiling, or this tree grew it further. A ceiling main already broke is main's to repair, as in
 *  scripts/census-precheck.mjs. Only a snapshot asks this; CI refuses every metric over its ceiling. A record from
 *  before the package-imports measurement is not comparable with this one, so it keeps the plain refusal. */
export function branchRefusals(live: string[], actual: Baseline, recorded: Baseline, base: { measured: () => Baseline; recorded?: Baseline }): string[] {
  const ceiling = base.recorded;
  if (live.length === 0 || recorded.resolution !== RESOLUTION || ceiling?.resolution !== RESOLUTION) return live;
  const before = base.measured();
  return live.filter((row) => {
    const metric = row.slice(0, row.indexOf(":")) as keyof Reach;
    return before[metric] <= ceiling[metric] || actual[metric] > before[metric];
  });
}

/** W1-T10820 — the verdict on `recorded` against main's `previous` record. The ONE transition: a main record with no
 *  `resolution` to the alias-aware record, which must EQUAL the live measurement (it is a measurement correction, so
 *  the shrink-only comparison cannot apply across it). Any other change of the field is refused; with the field
 *  unchanged the metrics only shrink, as before. `live` is read lazily: only the transition needs it. */
export function recordedVerdict(previous: Baseline, recorded: Baseline, live: () => Baseline): string[] {
  if (previous.resolution === undefined && recorded.resolution === RESOLUTION) {
    const measured = live();
    const same = recorded.importerCount === measured.importerCount && recorded.largestScc === measured.largestScc &&
      recorded.medianReachPercent === measured.medianReachPercent &&
      JSON.stringify(recorded.importers) === JSON.stringify(measured.importers);
    return same ? [] : [`the re-measured record must equal the live measurement exactly, with no slack: recorded ${recorded.importerCount}/${recorded.largestScc}/${recorded.medianReachPercent}, measured ${measured.importerCount}/${measured.largestScc}/${measured.medianReachPercent}`];
  }
  if (previous.resolution !== recorded.resolution) {
    return [`resolution may change only from none to "${RESOLUTION}", once: main has ${JSON.stringify(previous.resolution)}, recorded ${JSON.stringify(recorded.resolution)}`];
  }
  return reachVerdict(recorded, previous).refused;
}

export function readCodeTree(): Map<string, string> {
  const paths: string[] = (SNAPSHOT ? censusSnapshotPaths(SNAPSHOT) :
    execFileSync("git", ["ls-files", "--", "src", "scripts", "bin", "test"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 })
      .trim().split("\n")).filter((p: string) => /^(?:src|scripts|bin|test)\//.test(p) && CODE.test(p));
  // Include this new suite before the harness stages it; git lists it after the commit too.
  const own = "test/the-affected-suite-reach-ratchet.test.ts";
  return new Map([...new Set([...paths, own])].map((p) => [p, readFileSync(`${ROOT}/${p}`, "utf8")]));
}

function unreadableImportRefusals(current: ReadonlyMap<string, string>, previous: ReadonlyMap<string, string>): string[] {
  const remaining = new Map<string, number>();
  for (const { key } of unreadableImportSites(previous) as Array<{ site: string; key: string }>) {
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const refused: string[] = [];
  for (const { site, key } of unreadableImportSites(current) as Array<{ site: string; key: string }>) {
    const inherited = remaining.get(key) ?? 0;
    if (inherited > 0) remaining.set(key, inherited - 1);
    else refused.push(`${site} has an unreadable module specifier. Import the module literally.`);
  }
  return refused;
}

function unreadableImportsAgainstMain(tree: ReadonlyMap<string, string>): string[] {
  const current = new Map<string, string>();
  const previous = new Map<string, string>();
  if (SNAPSHOT) {
    // The snapshot's full source baseline is the frozen merge base. Its main blobs contain only baseline JSON.
    for (const [path, text] of tree) {
      const base = SNAPSHOT.baseBlobs[path];
      if (base === text) continue;
      current.set(path, text);
      if (base !== undefined) previous.set(path, base);
    }
  } else {
    // Compare the branch's changes from main. A later main can move an inherited call before this checkout merges it.
    const git = (args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], {
      cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    });
    const base = git(["merge-base", "HEAD", "origin/main"]).trim();
    const changes = git(["diff", "--name-status", "--no-renames", "-z", base, "--", "src", "test"]).split("\0");
    for (let index = 0; index + 1 < changes.length; index += 2) {
      const status = changes[index]!;
      const path = changes[index + 1]!;
      const text = tree.get(path);
      if (text === undefined) continue;
      current.set(path, text);
      if (status !== "A") previous.set(path, git(["show", `${base}:${path}`]));
    }
  }
  return unreadableImportRefusals(current, previous);
}

test("W1-T17597 criterion 1: an inherited unreadable import moved by lines added above it is not refused", () => {
  const previous = new Map(FIXTURE).set("test/inherited.test.ts", "const a = 1;\nawait import(data.viewsModule);\nrequire(name);");
  const moved = new Map(FIXTURE).set("test/inherited.test.ts", "import { b } from \"./b.js\";\nconst a = 1;\n\nawait import(data.viewsModule);\nrequire(name);");
  assert.deepEqual(unreadableImports(moved), ["test/inherited.test.ts:4 import()", "test/inherited.test.ts:5 require()"],
    "positive control: both inherited sites are found, on their new lines");
  assert.deepEqual(unreadableImportRefusals(moved, previous), []);
});

test("W1-T17597 criterion 2: invariant:no-new-unreadable-import — a second copy of an inherited specifier or a new specifier is refused, wherever it sits", () => {
  const previous = new Map(FIXTURE).set("test/inherited.test.ts", "const a = 1;\nawait import(data.viewsModule);");
  const copied = new Map(FIXTURE).set("test/inherited.test.ts", "await import(data.viewsModule);\nconst a = 1;\nawait import(data.viewsModule);");
  assert.deepEqual(unreadableImportRefusals(copied, previous),
    ["test/inherited.test.ts:3 import() has an unreadable module specifier. Import the module literally."]);
  const swapped = new Map(FIXTURE).set("test/inherited.test.ts", "const a = 1;\nawait import(data.otherModule);");
  assert.deepEqual(unreadableImportRefusals(swapped, previous),
    ["test/inherited.test.ts:2 import() has an unreadable module specifier. Import the module literally."],
    "a new specifier on the inherited line is still new");
  const required = new Map(FIXTURE).set("test/inherited.test.ts", "const a = 1;\nrequire(data.viewsModule);");
  assert.equal(unreadableImportRefusals(required, previous).length, 1, "the same text under another call is new");
});

const FIXTURE = new Map([
  ["src/run-task.ts", 'export { a } from "./a.js";'],
  ["src/a.ts", "export const a = 1;"],
  ["src/isolated.ts", "export {};"],
  ["test/old.test.ts", 'import "../src/run-task.js";'],
  ["test/isolated.test.ts", 'import "../src/isolated.js";'],
]);

test("W1-T14488 criterion 1: a new computed import is refused with its file and line", () => {
  const previous = new Map(FIXTURE).set("test/inherited.test.ts", "import(modulePath);");
  const added = new Map(previous)
    .set("test/new.test.ts", 'const modulePath = "#src/" + "run-task.js";\nawait import(modulePath);')
    .set("src/new.cjs", '// π\nrequire(\n  "./" + name\n);')
    .set("scripts/ignored.mjs", "import(modulePath);");
  assert.deepEqual(unreadableImportRefusals(added, previous), [
    "test/new.test.ts:2 import() has an unreadable module specifier. Import the module literally.",
    "src/new.cjs:2 require() has an unreadable module specifier. Import the module literally.",
  ]);
  const duplicated = new Map(previous).set("test/inherited.test.ts", "import(modulePath); import(modulePath);");
  assert.equal(unreadableImportRefusals(duplicated, previous).length, 1);
  assert.deepEqual(unreadableImportRefusals(FIXTURE, previous), []);
  assert.equal(unreadableImportRefusals(previous, FIXTURE).length, 1);
});

test("W1-T14488 criterion 2: a literal-only tree retains its origin/main importer count", () => {
  const literals = new Map(FIXTURE)
    .set("test/alias.test.ts", 'import { main } from "#src/run-task.js";')
    .set("test/dynamic.test.ts", 'import(\n  "#src/run-task.js"\n);')
    .set("test/require.test.ts", 'require("#src/run-task.js");')
    .set("test/prose.test.ts", '// require(specifier)\nconst example = "import(specifier)";');
  const actual = measureReach(literals);
  assert.deepEqual(actual.importers, ["test/alias.test.ts", "test/dynamic.test.ts", "test/old.test.ts", "test/require.test.ts"]);
  assert.equal(actual.importerCount, 4);
  assert.deepEqual(unreadableImports(literals), []);
});

test("unit test: test/the-affected-suite-reach-ratchet.test.ts", () => {
  const baseline = measureReach(FIXTURE);
  assert.deepEqual(baseline, { importerCount: 1, largestScc: 1, medianReachPercent: 50, importers: ["test/old.test.ts"] });
  const grown = new Map(FIXTURE).set("test/new.test.ts", 'import "../src/run-task.js";');
  const verdict = reachVerdict(measureReach(grown), baseline);
  assert.ok(verdict.refused.some((r) => r.startsWith("importerCount:") && r.includes("test/new.test.ts")), verdict.refused.join("\n"));
  const recorded = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  const recordedFixture = new Map(recorded.importers.map((f) => [f,
    `import "${"../".repeat(f.split("/").length - 1)}src/run-task.js";`]));
  recordedFixture.set("src/run-task.ts", "export {};");
  recordedFixture.set("test/new.test.ts", 'import "../src/run-task.js";');
  const recordedRefusal = reachVerdict(measureReach(recordedFixture), recorded);
  assert.ok(recordedRefusal.refused.some((r) => r.startsWith("importerCount:") && r.includes("test/new.test.ts")),
    "the recorded ceiling must refuse the next importer and name it");
  const tree = readCodeTree();
  assert.ok(tree.has("src/lib/affected-suites.ts") && tree.has("test/the-affected-suite-reach-ratchet.test.ts"),
    "control: the selector and its census suite must be read");
  const unreadable = unreadableImportsAgainstMain(tree);
  assert.deepEqual(unreadable, [], unreadable.join("\n"));
  const actual = measureReach(tree);
  const live = reachVerdict(actual, recorded);
  const refused = SNAPSHOT ? branchRefusals(live.refused, actual, recorded, {
    measured: () => measureReach(new Map(Object.entries<string>(SNAPSHOT.baseBlobs)
      .filter(([p]) => /^(?:src|scripts|bin|test)\//.test(p) && CODE.test(p)))),
    recorded: SNAPSHOT.baseBlobs[BASELINE_PATH] === undefined ? undefined : JSON.parse(SNAPSHOT.baseBlobs[BASELINE_PATH]) as Baseline,
  }) : live.refused;
  assert.deepEqual(refused, [], refused.join("\n"));
  if (live.tighter.length > 0) console.log(`affected reach tighter — record in scripts/affected-reach-baseline.json: ${live.tighter.join("; ")}`);
});

test("the recorded reach baseline may only shrink against origin/main", () => {
  const path = BASELINE_PATH;
  const exists = SNAPSHOT ? (SNAPSHOT.mainBlobs[path] === undefined ? "" : path) :
    execFileSync("git", ["ls-tree", "--name-only", "origin/main", "--", path], { cwd: ROOT, encoding: "utf8" }).trim();
  if (exists === "") return; // Initial capture has no previous ceiling.
  const previous = JSON.parse(SNAPSHOT ? SNAPSHOT.mainBlobs[path] :
    execFileSync("git", ["show", `origin/main:${path}`], { cwd: ROOT, encoding: "utf8" })) as Baseline;
  const recorded = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  assert.deepEqual(recordedVerdict(previous, recorded, () => measureReach(readCodeTree())), [], "a recorded reach ceiling may only shrink");
});

test("W1-T10820: the reach baseline is re-measured once from the alias-aware graph", () => {
  const measured: Baseline = { importerCount: 3, largestScc: 5, medianReachPercent: 40, importers: ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"] };
  const before: Baseline = { importerCount: 2, largestScc: 5, medianReachPercent: 45, importers: ["test/a.test.ts", "test/b.test.ts"] };
  const after: Baseline = { ...measured, resolution: RESOLUTION };
  const live = () => measured;
  assert.deepEqual(recordedVerdict(before, after, live), [], "the one transition: equal to the live measurement, even though importers grew");
  for (const slack of [{ importerCount: 4 }, { largestScc: 6 }, { medianReachPercent: 41 }, { importers: [...measured.importers, "test/d.test.ts"] }]) {
    assert.match(recordedVerdict(before, { ...after, ...slack }, live)[0]!, /must equal the live measurement exactly/, JSON.stringify(slack));
  }
  assert.match(recordedVerdict(before, { ...after, importerCount: 2 }, live)[0]!, /exactly/, "a lower record than the measurement is no measurement either");
  // After the transition: a second resolution change is refused, and the metrics only shrink.
  assert.match(recordedVerdict(after, { ...after, resolution: "other" }, live)[0]!, /resolution may change only from none/);
  assert.match(recordedVerdict(after, { ...after, resolution: undefined }, live)[0]!, /resolution may change only from none/);
  assert.match(recordedVerdict(before, { ...before, resolution: "other" }, live)[0]!, /resolution may change only from none/);
  assert.deepEqual(recordedVerdict(after, { ...after, importerCount: 2 }, live), []);
  assert.match(recordedVerdict(after, { ...after, importerCount: 4 }, live)[0]!, /^importerCount: 4 > 3/);
  assert.match(recordedVerdict(before, { ...before, importerCount: 3 }, live)[0]!, /^importerCount: 3 > 2/, "no field on either side keeps the shrink-only rule");
  const recorded = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  assert.equal(recorded.resolution, RESOLUTION, "the committed record names the alias-aware resolution");
});

test("W1-T10820: an alias importer of src/run-task.ts counts against the reach ceiling", () => {
  const baseline = measureReach(FIXTURE);
  const grown = new Map(FIXTURE).set("test/aliased.test.ts", 'import "#src/run-task.js";');
  const actual = measureReach(grown);
  assert.deepEqual(actual.importers, ["test/aliased.test.ts", "test/old.test.ts"]);
  assert.equal(actual.importerCount, baseline.importerCount + 1);
  const verdict = reachVerdict(actual, baseline);
  assert.ok(verdict.refused.some((r) => r.startsWith("importerCount: 2 > 1") && r.includes("test/aliased.test.ts")), verdict.refused.join("\n"));
  const recorded = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  const withAlias = readCodeTree();
  assert.ok([...withAlias.entries()].some(([f, text]) => /^test\//.test(f) && /from\s*["']#src\/run-task\.js["']/.test(text)), "control: the tree has an alias importer");
  assert.ok(recorded.importers.some((f) => /from\s*["']#src\/run-task\.js["']/.test(withAlias.get(f) ?? "")), "the recorded ceiling counts the alias importers");
});

test("reach ratchet refuses SCC and median growth and prints shrink-only measurements", () => {
  const baseline = measureReach(FIXTURE);
  const cycle = new Map(FIXTURE).set("src/a.ts", 'import "./run-task.js";');
  assert.ok(reachVerdict(measureReach(cycle), baseline).refused.some((r) => r.startsWith("largestScc: 2 > 1")));
  const wider = new Map(FIXTURE).set("test/isolated.test.ts", 'import "../src/run-task.js"; import "../src/isolated.js";');
  assert.ok(reachVerdict(measureReach(wider), baseline).refused.some((r) => r.startsWith("medianReachPercent: 100 > 50")));
  const shrunk = new Map(FIXTURE).set("test/old.test.ts", "export {};");
  assert.deepEqual(reachVerdict(measureReach(shrunk), baseline), { refused: [], tighter: ["importerCount: 0", "medianReachPercent: 0"] });
  assert.deepEqual(reachVerdict(baseline, baseline), { refused: [], tighter: [] });
  assert.throws(() => reachVerdict(baseline, { ...baseline, largestScc: NaN }), /invalid baseline largestScc/);
  assert.throws(() => measureReach(new Map()), /needs source modules and suites/);
  assert.deepEqual(reachVerdict(baseline, { ...baseline, largestScc: 2 }).tighter, ["largestScc: 1"]);
  const even = new Map(FIXTURE).set("src/other.ts", "export {};");
  assert.equal(measureReach(even).medianReachPercent, 50);
});

test("W1-T18415: a snapshot charges its branch only with reach it grew, and an unlike record keeps the plain refusal", () => {
  const like = { largestScc: 1, medianReachPercent: 1, importers: [], resolution: RESOLUTION };
  const at = (importerCount: number, resolution: string | undefined = RESOLUTION): Baseline => ({ ...like, importerCount, resolution });
  const judged = (head: number, measured: number, ceiling: Baseline | undefined, recorded = at(10)) =>
    branchRefusals(reachVerdict(at(head), recorded).refused, at(head), recorded, { measured: () => at(measured), recorded: ceiling }).length;
  assert.equal(judged(11, 11, at(10)), 0, "main was already over: not this branch");
  assert.equal(judged(12, 11, at(10)), 1, "this branch grew it further");
  assert.equal(judged(11, 10, at(10)), 1, "main was at its ceiling");
  assert.equal(judged(11, 11, at(11)), 1, "this branch lowered the ceiling below its own count");
  assert.equal(judged(11, 11, undefined), 1, "a base with no record");
  assert.equal(judged(11, 11, { ...at(10), resolution: undefined }), 1, "a base measured another way");
  assert.equal(judged(10, 10, at(10)), 0);
});

test("exported graph preserves selector edges, deleted targets, and literal path readers", () => {
  const files = new Map(FIXTURE).set("src/a.ts", '/* import "./run-task.js"; */ export const a = 1;')
    .set("test/path.test.ts", 'readFileSync("src/run-task.ts");')
    .set("test/deleted.test.ts", 'import "../src/deleted.js";')
    .set("test/self.test.ts", 'import "./self.test.js";');
  const built = graph(files);
  assert.deepEqual([...built.importers.get("src/run-task.ts")!].sort(), ["test/old.test.ts", "test/path.test.ts"]);
  assert.deepEqual([...built.directImports.get("test/path.test.ts")!], []);
  assert.deepEqual([...built.dependencies.get("src/a.ts")!], []);
  assert.deepEqual([...built.dependencies.get("test/self.test.ts")!], []);
  assert.deepEqual(selector.selectAffectedSuites(["src/a.ts"], { files, pathReaders: [] }).suites, ["test/old.test.ts", "test/path.test.ts"]);
  assert.deepEqual(selector.selectAffectedSuites(["src/deleted.ts"], { files, pathReaders: [] }).suites, ["test/deleted.test.ts"]);
});
