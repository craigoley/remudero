/**
 * W1-T12508 — the author preflight runs from main's nightly per-test impact map: the suites that EXECUTED the change, in
 * relevance order, while each is worth more than it costs. CI's shadow selector keeps its selection.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { AffectedSelection } from "#src/lib/affected-suites.js";
import { gateFireRatesPath } from "#src/lib/gate-fire-rate.js";
import { wilsonInterval } from "#src/lib/model-drift.js";
import { RECENT_RED_RUN_MOST_SUITES, recentRedRunsPath } from "#src/lib/test-gardener.js";
import {
  executedSuites, IMPACT_MAP_FORMAT, IMPACT_MAP_STALENESS_BOUND, impactArmSelection, impactTouches, readImpactArmInput,
  type ImpactMap, type ImpactTier,
} from "#src/lib/test-impact-map.js";
import { enqueueTestSlot, type TestSlotLease } from "#src/lib/test-slot.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Fetched = { path?: string; problem?: string };
type Budget = { redCostMs: number; runs: number; reds: Record<string, number>; fleetRate: number; sources: Record<string, string>; problem?: undefined } | { problem: string };
type Left = { suite: string; tier: string; reason: string };
type Plan = { ran: Array<{ suite: string; tier: string; costMs: number; valueMs: number; redRate: number }>; leftToCi: Left[]; costMs: number;
  budget: { budgetMs: number; inputs: Array<{ name: string; value: unknown; source: string }> } };
type Receipt = Record<string, unknown> & { suites: string[]; suitesLeftToCi: Left[]; impactBudget: Plan["budget"]; steps: Array<{ name: string; ok: boolean }>;
  tiered?: { ran: string[]; skipped: string[] } };
type Ledger = () => { root?: string; reason?: string };
interface Deps {
  root: string; fetchImpactMap?: (request: { root: string }) => Fetched; readBudget?: (suites: string[]) => Budget;
  host?: () => object; enqueueTestSlot?: typeof enqueueTestSlot; verdictLedger?: { ledger: Ledger };
  select?: () => object;
}
// @ts-expect-error The script is outside the repository's TypeScript project.
const author = (await import("#scripts/preflight-author.mjs")) as {
  main: (argv: string[], deps: Deps) => number;
  authorSelection: (root: string, changed: string[], range: string, spawn?: unknown, deps?: Partial<Deps>) => AffectedSelection & { impactSha?: string };
  nightlyImpactMap: (request: { root: string; testRunner?: boolean; fetch?: (request: object) => Fetched }) => Fetched;
  readImpactBudgetInputs: (suites: string[], deps?: { ledger?: Ledger; read?: (path: string) => string }) => Exclude<Budget, { problem: string }> & { problem?: string };
  impactRunPlan: (tiers: Record<string, string>, manifest: object, inputs: object, opts?: object) => Plan;
  hostBudget: (host: object) => { budgetMs: number };
};
// @ts-expect-error The script is outside the repository's TypeScript project.
const ciSelector = (await import("#scripts/select-affected-suites.mjs")) as { main: (argv: string[], deps: { root: string; summaryPath?: string }) => number };

const LEAF = "src/leaf.ts";
/** used() is lines 5-8 and other() lines 10-12; line 3 is module scope. */
const LEAF_LINES = ["// leaf", "", "export const LIMIT = 1;", "", "export function used(n: number): number {", "  const total = n + LIMIT;",
  "  return total;", "}", "", "export function other(n: number): number {", "  return n;", "}", ""];
const leaf = (edit: (lines: string[]) => void = () => {}) => { const lines = [...LEAF_LINES]; edit(lines); return lines.join("\n"); };
const editUsed = (lines: string[]) => { lines[5] = "  const total = n + LIMIT + 1;"; };

const CHANGED = "test/changed.test.ts", SLOW = "test/slow.test.ts", QUICK = "test/quick.test.ts", OTHER = "test/other.test.ts", BLIND = "test/blind.test.ts";
const READERS = ["test/reader-a.test.ts", "test/reader-b.test.ts"];
const MAPPED = [CHANGED, SLOW, QUICK, OTHER, ...READERS];
const suiteText = (line = "") => `import { test } from "node:test";\n${line}\ntest("passes", () => {});\n`;
/** One import line, built from segments so this file holds no relative specifier. */
const loads = `import { used } from "${["..", "src", "leaf.js"].join("/")}";\nused(1);`;
const TREE: Record<string, string> = {
  [LEAF]: leaf(), [CHANGED]: suiteText(), [SLOW]: suiteText(loads), [QUICK]: suiteText(loads), [OTHER]: suiteText(loads), [BLIND]: suiteText(loads),
  ...Object.fromEntries(READERS.map((suite) => [suite, suiteText(`import { readFileSync } from "node:fs";\nreadFileSync("${LEAF}", "utf8");`)])),
};
/** The slow suite costs more than everything else together, and the readers are cheap. */
const COSTS = { [CHANGED]: 1000, [SLOW]: 60_000, [QUICK]: 1000, [OTHER]: 1000, [BLIND]: 1000, ...Object.fromEntries(READERS.map((suite) => [suite, 4000])) };

const ids = (...suites: string[]) => suites.map((suite) => MAPPED.indexOf(suite));
/** Every mapped suite loaded the module, so each ran its wrapper row (1-12); SLOW and QUICK executed used(). */
const mapOf = (sha: string): ImpactMap => ({ format: IMPACT_MAP_FORMAT, sha, suites: MAPPED, orphanReports: 0, spawnCredited: [],
  files: { [LEAF]: { loadedBy: ids(...MAPPED), functions: [[1, 12, ...ids(...MAPPED)], [5, 8, ...ids(SLOW, QUICK)], [10, 12, ...ids(OTHER)]] } } });
const budget = (over: object = {}): Budget => ({ redCostMs: 80_000, runs: 100, reds: {}, fleetRate: 0.99,
  sources: { redCostMs: "fixture red cost", suiteRedRate: "fixture runs", fleetRate: "fixture fleet" }, ...over });

/** A real repository: `main` holds TREE, then `drift`; the branch makes `change`. The map is of the first commit. */
function fixture(t: TestContext, change: (write: (path: string, text: string) => void) => void, drift?: string) {
  const repo = gitRepo({ kind: "author-impact-map", seedCommit: false, scope: t });
  const root = repo.dir;
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries({ ...TREE, ".nvmrc": `${process.versions.node}\n`, ".gitignore": "node_modules\ncoverage\n",
    "package-lock.json": readFileSync(join(REPO_ROOT, "package-lock.json"), "utf8"), "test/setup/tmp-hygiene.ts": "export {};\n",
    "scripts/test-tier-manifest.json": JSON.stringify({ thresholdMs: 10_000, files: COSTS }),
    "scripts/census-precheck.mjs": "console.log('fixture census passed');\n", "src/run-task.ts": "console.log('fixture static preflight passed');\n" })) write(path, text);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  const commit = (message: string) => { repo.git("add", "-A", "."); repo.git("commit", "-m", message); return repo.git("rev-parse", "HEAD").trim(); };
  const mapped = commit("test: baseline");
  if (drift !== undefined) { write(LEAF, drift); commit("fix: main moved on"); }
  const base = repo.git("rev-parse", "HEAD").trim();
  repo.git("remote", "add", "origin", root);
  repo.git("checkout", "-b", "run-unfiled-1");
  change(write);
  commit("fix: change");
  const mapPath = join(ownedFixtureDir(t, "impact-map-cache").dir, "test-impact-map.json");
  const map = (sha = mapped) => { writeFileSync(mapPath, JSON.stringify(mapOf(sha))); return mapPath; };
  const run = (argv: string[], deps: Partial<Deps> = {}) => {
    const logged = t.mock.method(console, "log", () => {});
    const status = author.main(argv, { root, fetchImpactMap: () => ({ path: map() }), readBudget: () => budget(), ...deps });
    const output = logged.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
    logged.mock.restore();
    return { status, output, receipt: JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8")) as Receipt };
  };
  return { root, base, mapped, map, run, write, commit, git: repo.git };
}
const editsUsed = (write: (path: string, text: string) => void) => {
  write(LEAF, leaf(editUsed));
  write(CHANGED, suiteText("// changed"));
};

/** The arm over the fixture's own texts, with a `-U0` diff section of LEAF. */
const diffOf = (...hunks: string[]) => `diff --git a/${LEAF} b/${LEAF}\n--- a/${LEAF}\n+++ b/${LEAF}\n${hunks.join("\n")}\n`;
const touchesOf = (head: string, ...hunks: string[]) => impactTouches(diffOf(...hunks), mapOf("s"), { base: () => leaf(), head: () => head });

test("W1-T12508 criterion 1: the preflight fetches the newest test-impact-map artifact as it fetches the read map and hands it to the selector", (t) => {
  const f = fixture(t, editsUsed);
  const asked: string[] = [];
  const { receipt } = f.run(["--dry-run"], { fetchImpactMap: ({ root }) => { asked.push(root); return { path: f.map() }; } });
  assert.deepEqual(asked, [f.root], "fetched once, for this checkout");
  assert.equal(receipt.impactSha, f.mapped);

  // The default fetch asks the read map's own bounded fetch for the nightly artifact, and is off under the test runner.
  let request: object = {};
  assert.deepEqual(author.nightlyImpactMap({ root: f.root, testRunner: false, fetch: (r) => { request = r; return { path: "p" }; } }), { path: "p" });
  assert.deepEqual(request, { root: f.root, artifact: "test-impact-map", file: "test-impact-map.json" });
  assert.match(author.nightlyImpactMap({ root: f.root }).problem!, /off under the test runner/);
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/coverage-nightly.yml"), "utf8");
  assert.match(workflow, /name: test-impact-map\n\s+path: test-impact-map\.json/, "control: the nightly uploads that name and file");

  // A branch cut before main moved on is placed against its own merge base, where its diff's old lines are.
  f.git("checkout", "-q", "-b", "ahead", f.base);
  f.write(LEAF, leaf((lines) => { lines.splice(0, 0, "// one", "// two"); }));
  f.commit("fix: main moves the function down");
  const behind = author.authorSelection(f.root, [LEAF, CHANGED], "ahead...run-unfiled-1", undefined,
    { fetchImpactMap: () => ({ path: f.map() }), readBudget: () => budget() });
  assert.deepEqual([behind.impactFallback, behind.impactSha, behind.impactDistance], [undefined, f.mapped, 0]);
});

test("W1-T12508 criterion 2: a speaking arm runs the changed tests and the impact suites, and the receipt names the map and the floor left to CI", (t) => {
  const f = fixture(t, editsUsed);
  const { status, receipt, output } = f.run([], {
    host: () => ({ cores: 8, load1: 0, headroomBytes: 16 * 1024 ** 3 }), readBudget: () => budget({ redCostMs: 5_000_000 }),
  });
  assert.equal(status, 0, JSON.stringify(receipt.error ?? receipt.steps));
  assert.equal(receipt.selection, "affected-impact");
  assert.deepEqual([receipt.impactSha, receipt.impactDistance, receipt.floorLeftToCi], [f.mapped, 0, true]);
  assert.deepEqual(receipt.tiered!.ran, [CHANGED, QUICK, SLOW, ...READERS].sort());
  assert.ok(!receipt.suites.includes(OTHER), "a suite that only executed another function is the floor's, which is CI's");
  assert.equal(receipt.floorSize, 7, "control: the module floor holds every suite of the fixture");
  assert.match(output, new RegExp(`author impact map: ${f.mapped}, 0 commit\\(s\\) behind the base, chose the suites; the module floor of 7 suite\\(s\\) is left to CI`));
  assert.deepEqual(receipt.steps.map((step) => [step.name, step.ok]), [["census-precheck", true], ["static-preflight", true], ["affected-tests-subset", true]]);
  assert.deepEqual([receipt.verdict, receipt.pushEligible], ["passed", true]);
});

test("W1-T12508 criterion 3: a map that cannot speak leaves today's selection and the receipt names the reason", (t) => {
  const f = fixture(t, editsUsed);
  const { receipt: spoken } = f.run(["--dry-run"]);
  assert.equal(spoken.selection, "affected-impact", "control: this change is placed when the map can speak");
  const orphan = f.git("commit-tree", "HEAD^{tree}", "-m", "unrelated").trim();
  const cases: Array<[Partial<Deps>, RegExp]> = [
    [{ fetchImpactMap: () => ({ problem: "GitHub did not answer" }) }, /^no impact map \(GitHub did not answer\)$/],
    [{ fetchImpactMap: () => ({ path: join(f.root, "absent.json") }) }, /^no impact map \(no impact map at .*absent\.json\)$/],
    [{ fetchImpactMap: () => ({ path: f.map(orphan) }) }, /is not an ancestor of the base/],
    [{ readBudget: () => ({ problem: "the cost of a CI red is not measured here: no record" }), fetchImpactMap: () => assert.fail("no fetch for an arm that cannot run") },
      /^no impact map \(the cost of a CI red is not measured here: no record\)$/],
  ];
  for (const [deps, why] of cases) {
    const { receipt, output } = f.run(["--dry-run"], deps);
    assert.equal(receipt.selection, "affected-narrow");
    assert.equal(receipt.suites.length, receipt.narrowSize);
    assert.match(String(receipt.impactFallback), why);
    assert.match(output, /author impact map: not used; /);
    assert.deepEqual([receipt.impactSha, receipt.floorLeftToCi, receipt.suitesLeftToCi], [undefined, undefined, undefined]);
  }

  // Past the bound, through the same reader the author uses.
  const input = readImpactArmInput(f.root, f.map(), f.base, diffOf("@@ -6 +6 @@"));
  const files = new Map(Object.entries(TREE));
  const arm = impactArmSelection({ ...input, drift: { distance: IMPACT_MAP_STALENESS_BOUND + 1, changedSinceMap: [] } },
    { changed: [LEAF], files, floor: [], pathReaders: [], pathNamers: [], recent: [], fallback: [QUICK] });
  assert.match(arm.fallback!, /past its bound of/);
  assert.deepEqual([arm.suites, arm.tiers], [[QUICK], undefined]);

  // A path the map does not model, or no code at all, is known before the map is asked for.
  const none = { fetchImpactMap: () => assert.fail("no fetch for a change the map cannot place"), readBudget: () => budget() };
  const range = `${f.base}...HEAD`;
  assert.match(author.authorSelection(f.root, [LEAF, "docs/x.md"], range, undefined, none).impactFallback!, /non-code input docs\/x\.md/);
  assert.match(author.authorSelection(f.root, [CHANGED], range, undefined, none).impactFallback!, /the change edits no code file/);
  assert.match(author.authorSelection(f.root, [LEAF], "absent...HEAD", undefined, none).reasons[0]!, /git diff -U0 absent\.\.\.HEAD exited/);

  // An arm of suites the map cannot place is not a green run of nothing: today's floor runs.
  const blind = { fullRun: false, suites: [BLIND], reasons: [], recentOnly: { floor: [] }, impact: [BLIND], impactTiers: { [BLIND]: "map-blind" }, impactBudget: budget() };
  const { receipt } = f.run(["--dry-run"], { select: () => blind });
  assert.deepEqual([receipt.selection, receipt.suites, receipt.impactFallback], ["affected-floor", [BLIND], "the impact arm names no suite this run could place"]);
});

test("W1-T12508 criterion 4: only the author adopts the arm; CI's shadow selector records it and selects as before", (t) => {
  const f = fixture(t, editsUsed);
  assert.equal(f.run(["--dry-run"]).receipt.selection, "affected-impact", "the author runs from the arm");
  const dir = ownedFixtureDir(t, "ci-selector").dir;
  writeFileSync(join(dir, "changed.txt"), `${LEAF}\n${CHANGED}\n`);
  writeFileSync(join(dir, "affected.diff"), `${f.git("diff", "-U0", `${f.base}...HEAD`)}\n`);
  const shadow = (...flags: string[]) => {
    const logged = t.mock.method(console, "log", () => {});
    assert.equal(ciSelector.main(["--changed-files", join(dir, "changed.txt"), "--diff", join(dir, "affected.diff"), ...flags], { root: f.root, summaryPath: undefined }), 0);
    const output = logged.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
    logged.mock.restore();
    return { output, record: JSON.parse(/AFFECTED-SUITES-SHADOW: (.*)/.exec(output)![1]!) as Record<string, unknown> };
  };
  const without = shadow(), beside = shadow("--impact-map", f.map(), "--base", f.base);
  assert.match(beside.output, /SHADOW — nothing skipped/);
  assert.equal(without.record.impactSize, undefined);
  assert.deepEqual([beside.record.impactSize, beside.record.impactFallback], [6, undefined], "the arm is recorded as evidence");
  assert.deepEqual([beside.record.fullRun, beside.record.floorSize], [without.record.fullRun, without.record.floorSize]);

  // The live rule that adds suites to a short CI run still takes a new declaration's loaders and the wrapper row's suites.
  const added = leaf((lines) => { lines.splice(3, 0, "export const NEW = 2;"); });
  const text = { base: () => leaf(), head: () => added };
  assert.deepEqual(executedSuites(diffOf("@@ -3,0 +4 @@"), mapOf("s"), text), [...MAPPED].sort());
  const few = mapOf("s");
  few.files[LEAF]!.functions[0] = [1, 12, ...ids(QUICK)];
  assert.deepEqual(executedSuites(diffOf("@@ -3 +3 @@"), few, text), [QUICK]);
});

test("W1-T12508 criterion 5: a hunk that only adds a top-level declaration is inert, and an edit to a module-scope statement is not", () => {
  const nothing = [{ path: LEAF, moduleScope: false, functions: [] }], loaders = [{ path: LEAF, moduleScope: true, functions: [] }];
  const adding = (...added: string[]) => touchesOf(leaf((lines) => { lines.splice(3, 0, ...added); }), `@@ -3,0 +4,${added.length} @@`);
  for (const added of [
    ["export const NEW = 2;"],
    ["", "/** What it does. */", "export function fresh(a: { b: number }): { c: number } {", "  const x = a.b;", "  return { c: x };", "}"],
    ["export async function fresh() {", "  return {};", "}"], ["class Fresh {", "  value = 1;", "}"], ["export enum Fresh {", "  A,", "}"],
    ["const table = {", "  a: 1,", "} as const;", "", "export let next = () => {", "  return table;", "};"],
  ]) assert.deepEqual(adding(...added), nothing, added.join("\n"));

  // A statement runs in every loader, alone or beside a declaration.
  for (const added of [["register();"], ["const x = 1; register();"], ["function f() {} register();"], ["export const NEW = 2;", "register(NEW);"]]) {
    assert.deepEqual(adding(...added), loaders, added.join("\n"));
  }
  assert.deepEqual(touchesOf(leaf((lines) => { lines[2] = "export const LIMIT = 2;"; }), "@@ -3 +3 @@"), loaders, "an existing statement edited");
  // A line added to a declaration the base has is an edit of it, at module scope and in a function.
  const table = ["// t", "const table = {", "  a: 1,", "};", ""], grown = [...table.slice(0, 3), "  b: 2,", ...table.slice(3)];
  assert.equal(impactTouches(diffOf("@@ -3,0 +4 @@"), mapOf("s"), { base: () => table.join("\n"), head: () => grown.join("\n") })[0]!.moduleScope, true);
  assert.deepEqual(touchesOf(leaf((lines) => { lines.splice(6, 0, "  const extra = 1;"); }), "@@ -6,0 +7 @@"), [{ path: LEAF, moduleScope: false, functions: ["5:8"] }]);
  // Without the head's text nothing says the hunk is a declaration.
  assert.deepEqual(impactTouches(diffOf("@@ -3,0 +4 @@"), mapOf("s"), { base: () => leaf(), head: () => undefined }), loaders);
});

test("W1-T12508 criterion 6: a line is credited to the function that holds it and never to the module's wrapper row", () => {
  const edited = leaf((lines) => { lines[2] = "export const LIMIT = 2;"; lines[5] = "  const total = n;"; });
  assert.deepEqual(touchesOf(edited, "@@ -6 +6 @@"), [{ path: LEAF, moduleScope: false, functions: ["5:8"] }]);
  assert.deepEqual(touchesOf(edited, "@@ -3 +3 @@"), [{ path: LEAF, moduleScope: true, functions: [] }], "module scope is not the body 1:12");

  // The few suites V8 saw run the wrapper are not the ones that executed the change, so none is ranked as such.
  const map = mapOf("s");
  map.files[LEAF]!.functions[0] = [1, 12, ...ids(OTHER)];
  const arm = impactArmSelection({ map, diffText: diffOf("@@ -3 +3 @@"), drift: { distance: 0, changedSinceMap: [] }, baseText: () => leaf() },
    { changed: [LEAF], files: new Map([[LEAF, edited]]), floor: [], pathReaders: [], pathNamers: [], recent: [], fallback: [] });
  assert.deepEqual(arm.tiers, Object.fromEntries([...MAPPED].sort().map((suite) => [suite, "loader"])));

  // A bundler's helper starts at line 1 and ends inside the file; a real function may start there too.
  const touch = (first: string, row: number[], base: string | undefined = [first, ...LEAF_LINES.slice(1)].join("\n")) => {
    const held = { ...mapOf("s"), files: { [LEAF]: { loadedBy: ids(...MAPPED), functions: [row, [10, 12, 0]] } } };
    return impactTouches(diffOf("@@ -3 +3 @@"), held, { base: () => base, head: () => edited })[0]!.functions;
  };
  assert.deepEqual(touch("// leaf", [1, 9, 0]), []);
  assert.deepEqual(touch("export function first() {", [1, 9, 0]), ["1:9"]);
  assert.deepEqual(impactTouches(diffOf("@@ -3 +3 @@"), mapOf("s"), { base: () => undefined, head: () => undefined })[0]!.functions, [], "an unreadable text leaves the longest row");
});

test("W1-T12508 criterion 7: a file that moved since the map is translated, and only a hunk on a line changed since falls back", (t) => {
  // Main added two lines above used() and removed other()'s blank line; the branch then edits used().
  const moved = leaf((lines) => { lines.splice(8, 1); lines.splice(3, 0, "// one", "// two"); });
  const f = fixture(t, (write) => write(LEAF, moved.replace("n + LIMIT", "n + LIMIT + 1")), moved);
  const arm = (extra: object = {}) => author.authorSelection(f.root, [LEAF], `${f.base}...HEAD`, undefined,
    { fetchImpactMap: () => ({ path: f.map() }), readBudget: () => budget(), ...extra }) as AffectedSelection & { impactTiers?: Record<string, ImpactTier> };
  const placed = arm();
  assert.deepEqual([placed.impactFallback, placed.impactDistance], [undefined, 1]);
  assert.deepEqual(Object.keys(placed.impactTiers!).filter((suite) => placed.impactTiers![suite] === "executed"), [QUICK, SLOW], "line 8 of the base is line 6 of the map");

  // The branch edits a line main itself wrote after the map: that line has no place, and the file is named.
  f.write(LEAF, moved.replace("// one", "register();"));
  f.commit("fix: edit a line main added");
  assert.match(arm().impactFallback!, /^src\/leaf\.ts changed after the impact map's sha on a line this change edits/);

  // Each kind of place, over one drift: map lines 3 and 9 changed, and map line 7 deleted.
  const since = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -3 +3,2 @@\n@@ -7 +7,0 @@\n@@ -9 +9 @@\n";
  const at = (hunk: string, sinceMap: string | undefined = since) =>
    impactTouches(diffOf(hunk), mapOf("s"), { base: () => undefined, head: () => undefined, sinceMap: () => sinceMap })[0]!;
  const body = { path: LEAF, moduleScope: false, functions: ["5:8"] };
  assert.deepEqual(at("@@ -7 +7 @@"), body, "base line 7 is the map's line 6");
  assert.deepEqual(at("@@ -6,0 +7 @@"), body, "an insertion after an unchanged line");
  assert.equal(at("@@ -7,0 +8 @@").overlapsDrift, true, "an insertion where main deleted a line");
  assert.equal(at("@@ -4 +4 @@").overlapsDrift, true, "a line main rewrote");
  assert.equal(at("@@ -3,0 +4 @@").overlapsDrift, true, "an insertion between two lines main wrote");
  assert.deepEqual(at("@@ -4,0 +5 @@"), { path: LEAF, moduleScope: true, functions: [] }, "an insertion with one unchanged neighbour is placed by it");
  assert.deepEqual(at("@@ -0,0 +1 @@"), { path: LEAF, moduleScope: true, functions: [] }, "an insertion at the top");
  assert.equal(at("@@ -0,0 +1 @@", "diff --git a/x b/x\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,3 @@\n").overlapsDrift, true, "a file newer than the map");

  // When git gives no diff to translate through, the arm falls back as it did.
  const unread = readImpactArmInput(f.root, f.map(), f.base, "x", (_cmd, args) => ({ status: args.includes("-U0") ? 128 : 0, stdout: args[0] === "diff" ? `${LEAF}\n` : "1\n", stderr: "" }));
  assert.match(impactArmSelection(unread, { changed: [LEAF], files: new Map(), floor: [], pathReaders: [], pathNamers: [], recent: [], fallback: [] }).fallback!,
    /its line positions are not the map's/);
});

test("W1-T12508 criterion 8: changed tests, then suites that executed the change, then path readers, and each suite left out is listed with its reason", (t) => {
  // The budget holds the changed test and both executing suites, and no reader beside them. Cheapest first would take the
  // readers and leave SLOW, the suite that executed the change.
  const f = fixture(t, editsUsed);
  const { receipt, status } = f.run([], { host: () => ({ cores: 8, load1: 0, headroomBytes: 16 * 1024 ** 3 }), enqueueTestSlot: waited(0) });
  assert.equal(status, 0, JSON.stringify(receipt.error ?? receipt.steps));
  assert.deepEqual(receipt.tiered!.ran, [CHANGED, QUICK, SLOW]);
  assert.deepEqual(receipt.tiered!.skipped.sort(), [BLIND, ...READERS]);
  const left = Object.fromEntries(receipt.suitesLeftToCi.map((row) => [row.suite, row.reason]));
  assert.match(left[BLIND]!, /^map-blind: /);
  for (const suite of READERS) assert.match(left[suite]!, /^path-reader only, over budget: its 5000 ms do not fit the 2500 ms left/);

  const tiers = { a: "path-reader", b: "executed", c: "changed", d: "executed", e: "loader", f: "loader", g: "executed", h: "recent" };
  const files = { a: 1000, b: 8000, c: 9000, d: 2000, e: 1000, f: 1000, g: 1000, h: 1000 };
  const plan = (over: object = {}, opts: object = {}) => author.impactRunPlan(tiers, { files }, budget({ reds: { b: 100 }, runs: 100, fleetRate: 0.2, ...over }),
    { narrow: ["e"], present: (suite: string) => suite !== "g", ...opts });
  assert.deepEqual(plan().ran.map((row) => row.suite), ["c", "b", "d", "a", "e"]);
  assert.deepEqual(plan({ reds: {} }).ran.map((row) => row.suite), ["c", "d", "b", "a", "e"], "with equal reds the cheaper one of a tier is first");
  assert.deepEqual(Object.fromEntries(plan().leftToCi.map((row) => [row.suite, row.reason])), {
    f: "only loads a changed module and names nothing that changed", g: "not in this tree: it was moved or deleted", h: "only failed recently" });
  // Once a worthwhile suite of a tier does not fit, no later tier takes its place.
  const tight = plan({ redCostMs: 20_000, fleetRate: 0.9 });
  assert.deepEqual(tight.ran.map((row) => row.suite), ["c", "d"], "b does not fit, and a would");
  assert.match(tight.leftToCi.find((row) => row.suite === "a")!.reason, /path-reader only, over budget: a worthwhile suite of the tier "executed" did not fit/);
});

/** The real queue, with the wait its admission reports set to `waitedMs`. */
function waited(waitedMs: number): typeof enqueueTestSlot {
  return (label, opts) => {
    const hold = enqueueTestSlot(label, opts);
    return { ...hold, admit: (): TestSlotLease => Object.assign(hold.admit(), { waitedMs }) };
  };
}

/** An instance's state/ directory holding the two records the budget reads, where their writers put them. */
function measuredState(t: TestContext, over: { rates?: string; runs?: string } = {}) {
  const root = ownedFixtureDir(t, "impact-budget").dir, state = join(root, "state");
  mkdirSync(state);
  const gate = (name: string, redMinutes: number, redPrNumbers: number[]) => ({ gate: name, redMinutes, redPrNumbers });
  writeFileSync(gateFireRatesPath(state), over.rates ?? JSON.stringify({ status: "measured", measuredAt: "2026-12-30T00:00:00Z", gates: [
    gate("ci-shard (1/8)", 30, [1, 2]), gate("coverage-shard (3/24)", 50, [2, 3]), gate("test-slow-shard (1/16)", 10, [4]), gate("ci-gate", 900, [5]), gate("ci-shard (2/8)", 0, []),
  ] }));
  const runs = [...Array.from({ length: 98 }, () => ({ suites: [] as string[] })), { suites: [SLOW] }, { suites: [SLOW, QUICK] },
    { suites: Array.from({ length: RECENT_RED_RUN_MOST_SUITES + 1 }, () => QUICK) }];
  writeFileSync(recentRedRunsPath(state), over.runs ?? JSON.stringify({ runs }));
  return () => ({ root });
}

test("W1-T12508 criterion 9: the budget comes from the measured cost of a CI red, each suite's own reds and this run's wait, and the receipt names each source", (t) => {
  const suites = [...MAPPED, BLIND], ledger = measuredState(t);
  const inputs = author.readImpactBudgetInputs(suites, { ledger });
  assert.equal(inputs.problem, undefined);
  assert.equal(inputs.redCostMs, 90 * 60_000 / 4, "90 red test-check minutes over four red pull requests");
  assert.deepEqual([inputs.runs, inputs.reds], [100, { [SLOW]: 2, [QUICK]: 1 }], "a run that broke more than the most suites says nothing of one");
  assert.equal(inputs.fleetRate, wilsonInterval(3 / suites.length, 100, 1.96).upper);

  // The default reader is the one a run uses, over the ledger it is configured with; a dry run writes nothing there.
  const f = fixture(t, editsUsed);
  const defaults = { host: () => ({ cores: 8, load1: 0, headroomBytes: 16 * 1024 ** 3 }), verdictLedger: { ledger }, readBudget: undefined };
  const dry = f.run(["--dry-run"], defaults);
  assert.equal(dry.receipt.selection, "affected-impact");
  assert.equal(dry.receipt.impactBudget.budgetMs, inputs.redCostMs);

  const { receipt } = f.run([], { ...defaults, enqueueTestSlot: waited(33_750) });
  const named = Object.fromEntries(receipt.impactBudget.inputs.map((row) => [row.name, row]));
  assert.deepEqual(Object.keys(named), ["ci-red-cost-ms", "suite-red-rate", "no-history-red-rate", "suite-runtime-ms", "lock-queue-wait-ms", "host-capacity-ms"]);
  assert.match(named["ci-red-cost-ms"]!.source, /gate-fire-rates\.json at 2026-12-30T00:00:00Z: 90 red test-check minutes over 4 red pull request/);
  assert.match(named["suite-red-rate"]!.source, /recent-red-suites\.runs\.json: 3 red\(s\) of 2 suite\(s\) over 100 recorded run/);
  assert.match(named["no-history-red-rate"]!.source, /upper Wilson bound/);
  assert.deepEqual([named["lock-queue-wait-ms"]!.value, named["lock-queue-wait-ms"]!.source], [33_750, "this run's own wait for the host test slot"]);
  assert.equal(named["no-history-red-rate"]!.value, inputs.fleetRate);
  assert.ok(receipt.impactBudget.inputs.every((row) => row.source.length > 0));
  // Its fixed share of the step's time is not the bound: that budget would run every suite of the arm.
  const share = author.hostBudget({ cores: 8, load1: 0, headroomBytes: 16 * 1024 ** 3 }).budgetMs;
  assert.ok(share > Object.values(COSTS).reduce((sum, ms) => sum + ms * 1.25, 0));
  assert.match(receipt.suitesLeftToCi.find((row) => row.suite === SLOW)!.reason, /its expected catch value of \d+ ms is not above its cost of \d+ ms/);

  const rows = (over: object = {}, opts: object = {}) => author.impactRunPlan({ [CHANGED]: "changed", [SLOW]: "executed", [QUICK]: "executed" }, { files: COSTS },
    { ...inputs, fleetRate: 0.001, reds: { [QUICK]: 1 }, ...over }, opts);
  const quick = (plan: Plan) => plan.ran.find((row) => row.suite === QUICK);
  assert.deepEqual([quick(rows())!.redRate, quick(rows())!.valueMs, quick(rows())!.costMs], [0.01, 13_500, 1250], "its own reds over the recorded runs");
  assert.equal(quick(rows({ reds: {} }))!.redRate, 0.001, "no red yet: the fleet's bound");
  assert.equal(quick(rows({ fleetRate: 0.02 }))!.redRate, 0.02, "a red never makes a suite worth less than none");
  assert.equal(quick(rows({ redCostMs: 100_000 })), undefined, "a cheaper red is worth fewer suites");
  // The wait is shared by runtime: five times the 77,500 ms of suites makes each cost six times its own.
  assert.equal(quick(rows({}, { waitMs: 5 * 77_500 }))!.costMs, 7500);
  assert.equal(quick(rows({}, { waitMs: 10 * 77_500 })), undefined, "a longer queue is worth fewer suites");
});

test("W1-T12508: a host whose records cannot price a red says which one, and the arm is not used", (t) => {
  const problem = (ledger: Ledger) => author.readImpactBudgetInputs([QUICK], { ledger }).problem!;
  assert.match(problem(() => ({ reason: "no instance config" })), /not measured here: no instance config$/);
  assert.match(problem(() => ({})), /no ledger root is configured/);
  assert.match(problem(() => ({ root: join(REPO_ROOT, "absent-instance") })), /ENOENT.*gate-fire-rates\.json/);
  assert.match(problem(measuredState(t, { rates: '{"status":"empty","gates":[]}' })), /prices no red test check \(empty\)/);
  assert.match(problem(measuredState(t, { runs: '{"runs":[]}' })), /records no usable run/);
});

test("W1-T12508 criterion 10: invariant:every-executing-suite-runs-or-is-named, whatever the budget, the wait and the host", () => {
  const executing = Array.from({ length: 40 }, (_, i) => `test/executes-${i}.test.ts`), gone = "test/gone.test.ts";
  const map: ImpactMap = { ...mapOf("s"), suites: [...executing, gone], files: { [LEAF]: { loadedBy: [0], functions: [[5, 8, ...executing.map((_, i) => i), 40]] } } };
  const arm = impactArmSelection({ map, diffText: diffOf("@@ -6 +6 @@"), drift: { distance: 0, changedSinceMap: [] }, baseText: () => leaf() },
    { changed: [LEAF], files: new Map([[LEAF, leaf(editUsed)]]), floor: [], pathReaders: executing.slice(0, 5), pathNamers: [], recent: [], fallback: [] });
  assert.equal(Object.values(arm.tiers!).filter((tier) => tier === "executed").length, 41, "control: one that also reads the file by path executed it");
  const files = Object.fromEntries(executing.map((suite, i) => [suite, 500 * (i + 1)]));
  for (const redCostMs of [1, 5000, 60_000, 10_000_000]) for (const waitMs of [0, 1_000_000]) for (const capacityMs of [0, 20_000, Infinity]) {
    const plan = author.impactRunPlan(arm.tiers!, { files }, budget({ redCostMs }), { present: (suite: string) => suite !== gone, waitMs, capacityMs });
    const at = `red ${redCostMs}, wait ${waitMs}, capacity ${capacityMs}`;
    assert.deepEqual([...plan.ran, ...plan.leftToCi].map((row) => row.suite).sort(), [...executing, gone].sort(), at);
    assert.ok(plan.leftToCi.every((row) => row.reason.length > 0), at);
    assert.equal(plan.ran.length === 0, capacityMs === 0, `${at}: a run that can hold a suite never runs nothing`);
  }
});

test("W1-T12508: a host that can hold no suite of the arm runs none and is over capacity, never green", (t) => {
  const f = fixture(t, editsUsed);
  const huge = 10 * 60 * 60_000 * 24;
  f.write("scripts/test-tier-manifest.json", JSON.stringify({ thresholdMs: 10_000, files: Object.fromEntries(Object.keys(COSTS).map((suite) => [suite, huge])) }));
  f.git("add", "-A", ".");
  f.git("commit", "--amend", "--no-edit");
  // The changed manifest is an input the map does not model, so the arm is given to the run as it was selected.
  const range = `${f.base}...HEAD`;
  const selected = author.authorSelection(f.root, [LEAF, CHANGED], range, undefined, { fetchImpactMap: () => ({ path: f.map() }), readBudget: () => budget() });
  const { status, receipt, output } = f.run([], { select: () => selected, host: () => ({ cores: 8, load1: 0, headroomBytes: 16 * 1024 ** 3 }) });
  assert.equal(status, 3, JSON.stringify(receipt.error));
  assert.deepEqual([receipt.selection, receipt.selectedArm, receipt.pushEligible], ["over-capacity", "affected-impact", false]);
  assert.match(output, /affected-tests: NOT RUN — CI is the check \(over capacity: no suite of the impact arm fits/);
  assert.ok(receipt.suitesLeftToCi.some((row) => row.suite === SLOW));
});
