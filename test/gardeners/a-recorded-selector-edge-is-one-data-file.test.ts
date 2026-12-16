/**
 * W1-T17022: a recorded selector edge is one data file per suite under scripts/selector-edges/.
 *
 * Each repair used to add a block at the same place in selectAffectedSuites, so two repairs for two suites conflicted.
 * The trees here are real git checkouts read by the production input readers, and the files are what the writer emits.
 */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";

import * as selector from "#src/lib/affected-suites.js";
import { runSelectorShadowGardener, SELECTOR_SHADOW_SHARDS, type SelectorShadowRun } from "#src/lib/selector-shadow-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const EDGES_DIR = "scripts/selector-edges";
const THIS_SUITE = "test/gardeners/a-recorded-selector-edge-is-one-data-file.test.ts";
const ROTATION = "test/ledger/rotation-keeps-every-row.test.ts";
const BOARD = "test/console/the-board-reads-one-snapshot.test.ts";
const ROTATION_FILE = `${EDGES_DIR}/rotation-keeps-every-row.json`;
const UNRELATED = "src/lib/unrelated.ts";
const ROTATION_EDGES = ["src/lib/sweep.ts", "docs/operator-guide.md", "test/sweep/a-sweep-drains.test.ts"];

const suiteText = "import { test } from \"node:test\";\ntest(\"reads\", () => {});\n";

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** Where each suite under `root` sits now, by basename: a cited suite may have moved since. */
function suitesOnDisk(root: string): (cited: string) => string | undefined {
  const at = new Map((readdirSync(join(root, "test"), { recursive: true }) as string[])
    .filter((path) => path.endsWith(".test.ts")).map((path) => [basename(path), `test/${path}`]));
  return (cited) => at.get(basename(cited));
}

/** A checkout whose suites import none of the recorded edges, so nothing but a recorded edge can select them. */
function checkout() {
  const repo = gitRepo({ kind: "selector-edges", seedCommit: false });
  for (const path of [ROTATION, BOARD, THIS_SUITE, ROTATION_EDGES[2]!]) put(repo.dir, path, suiteText);
  for (const path of [ROTATION_EDGES[0]!, UNRELATED, "src/lib/board.ts"]) put(repo.dir, path, "export const value = 1;\n");
  put(repo.dir, ROTATION_EDGES[1]!, "# Guide\n");
  const commit = (message: string): void => {
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", message);
  };
  commit("tree");
  return { root: repo.dir, commit, git: repo.git, cleanup: repo.cleanup };
}

/** One edge file exactly as the writer emits it. */
function edgeFile(suite: string, paths: readonly string[], recordedBy = "coverage run 39573110596"): string {
  return `${JSON.stringify({ suite, edges: [...paths].sort().map((path) => ({ path, recordedBy })) }, null, 2)}\n`;
}

/** What CI's lanes do: the production reader over the checkout, then the selector. */
function select(root: string, changed: readonly string[]) {
  return selector.affectedSelectionOrFull(changed, () => selector.readAffectedSuitesInput(root, changed, { symbolSuites: [] }));
}

function assertSelects(root: string, edge: string, suite: string): void {
  const selection = select(root, [edge]);
  assert.equal(selection.fullRun, false, `${edge}: ${selection.reasons[0]}`);
  assert.ok(selection.suites.includes(suite), `${edge} selects ${suite} in the floor`);
  assert.ok(selection.narrow?.includes(suite), `${edge} selects ${suite} in the narrow selection`);
}

test("W1-T17022 criterion 1: a recorded edge selects its suite in the floor and the narrow selection of the tree that holds it", async () => {
  const held = checkout();
  const bare = checkout();
  try {
    put(held.root, ROTATION_FILE, edgeFile(ROTATION, ROTATION_EDGES));
    held.commit("record the edges");
    for (const edge of ROTATION_EDGES) {
      assertSelects(held.root, edge, ROTATION);
      const without = select(bare.root, [edge]);
      assert.equal(without.fullRun, false);
      assert.ok(!without.suites.includes(ROTATION), `${edge}: only the recorded edge selects the suite`);
    }
    const other = select(held.root, [UNRELATED]);
    assert.equal(other.fullRun, false);
    assert.ok(!other.suites.includes(ROTATION), "an unrecorded path does not select it");
    const awaited = await selector.affectedSelectionOrFullAsync([ROTATION_EDGES[0]!],
      () => selector.readAffectedSuitesInputAsync(held.root, [ROTATION_EDGES[0]!], { symbolSuites: [] }));
    assert.ok(awaited.suites.includes(ROTATION) && awaited.narrow?.includes(ROTATION), "the daemon's awaited reader loads the same files");
  } finally {
    held.cleanup();
    bare.cleanup();
  }
});

test("W1-T17022 criterion 1: an edge outlives a move of its suite and of a test it records", () => {
  const tree = checkout();
  try {
    put(tree.root, ROTATION_FILE, edgeFile(ROTATION, ROTATION_EDGES));
    const moved = "test/retention/rotation-keeps-every-row.test.ts";
    const movedEdge = "test/drains/a-sweep-drains.test.ts";
    for (const [from, to] of [[ROTATION, moved], [ROTATION_EDGES[2]!, movedEdge]] as const) {
      put(tree.root, to, suiteText);
      rmSync(join(tree.root, from));
    }
    tree.commit("move the tests");
    for (const edge of [ROTATION_EDGES[0]!, movedEdge]) assertSelects(tree.root, edge, moved);
  } finally {
    tree.cleanup();
  }
});

test("W1-T17022 criterion 1: a changed data file selects the suite it names and this suite, not a full run", () => {
  const tree = checkout();
  try {
    put(tree.root, ROTATION_FILE, edgeFile(ROTATION, ROTATION_EDGES));
    tree.commit("record the edges");
    for (const suite of [ROTATION, THIS_SUITE]) assertSelects(tree.root, ROTATION_FILE, suite);
    assert.ok(!select(tree.root, [ROTATION_FILE]).suites.includes(BOARD));

    rmSync(join(tree.root, ROTATION_FILE));
    tree.commit("remove the edges");
    const removed = select(tree.root, [ROTATION_FILE]);
    assert.equal(removed.fullRun, true, "a removed file no longer says which suite it held");
    assert.match(removed.reasons[0]!, /rotation-keeps-every-row\.json is absent/);
  } finally {
    tree.cleanup();
  }
});

test("W1-T17022 criterion 2: two branches that each record a different suite merge cleanly and the merged tree selects both", () => {
  const tree = checkout();
  try {
    for (const [branch, suite, edge] of [["rotation", ROTATION, ROTATION_EDGES[0]!], ["board", BOARD, "src/lib/board.ts"]] as const) {
      tree.git("checkout", "-q", "-b", branch, "main");
      assert.equal(selector.recordSelectorEdges(tree.root, suite, [{ path: edge, recordedBy: `coverage run of ${branch}` }]).changed, true);
      tree.commit(`record ${branch}`);
    }
    tree.git("merge", "-q", "--no-edit", "rotation");
    assert.equal(tree.git("status", "--porcelain").trim(), "", "the merge leaves nothing unresolved");
    assertSelects(tree.root, ROTATION_EDGES[0]!, ROTATION);
    assertSelects(tree.root, "src/lib/board.ts", BOARD);
  } finally {
    tree.cleanup();
  }
});

test("W1-T17022 criterion 2: recording edges in any order writes the same bytes, and a held edge changes nothing", () => {
  const a = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selector-edges-a-`));
  const b = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selector-edges-b-`));
  const recordedBy = "coverage run 39573110596";
  const edges = ROTATION_EDGES.map((path) => ({ path, recordedBy }));
  const wrote = selector.recordSelectorEdges(a, ROTATION, edges);
  assert.deepEqual(wrote, { path: ROTATION_FILE, changed: true });
  for (const edge of [...edges].reverse()) selector.recordSelectorEdges(b, ROTATION, [edge]);
  const text = readFileSync(join(a, ROTATION_FILE), "utf8");
  assert.equal(text, edgeFile(ROTATION, ROTATION_EDGES), "sorted by path, two-space indent, one trailing newline");
  assert.equal(readFileSync(join(b, ROTATION_FILE), "utf8"), text);

  // The same edge from a later run, and the same test cited from a new folder, are already held.
  const later = [{ path: ROTATION_EDGES[0]!, recordedBy: "coverage run 2" }, { path: "test/drains/a-sweep-drains.test.ts", recordedBy: "coverage run 2" }];
  assert.equal(selector.recordSelectorEdges(a, ROTATION, later).changed, false);
  assert.equal(readFileSync(join(a, ROTATION_FILE), "utf8"), text);

  // Nothing is written over a file that does not validate, nor from an edge that would not.
  assert.throws(() => selector.recordSelectorEdges(a, ROTATION, [{ path: "../outside.ts", recordedBy }]), /repository-relative path/);
  assert.throws(() => selector.recordSelectorEdges(a, BOARD, []), /records no edges/);
  put(b, ROTATION_FILE, "{ not json");
  assert.throws(() => selector.recordSelectorEdges(b, ROTATION, edges), /is not valid JSON/);
  assert.equal(readFileSync(join(b, ROTATION_FILE), "utf8"), "{ not json");
});

const oneEdge = [{ path: "src/lib/sweep.ts", recordedBy: "coverage run 1" }];
/** Each way a file can be wrong: where it is, what it holds, and the refusal that names it. */
const REFUSED: ReadonlyArray<[why: string, path: string, text: string, refusal: RegExp]> = [
  ["not JSON", ROTATION_FILE, "{ not json", /rotation-keeps-every-row\.json is not valid JSON/],
  ["JSON null", ROTATION_FILE, "null", /names no test suite/],
  ["no suite", ROTATION_FILE, JSON.stringify({ edges: oneEdge }), /names no test suite/],
  ["a suite that is no test", ROTATION_FILE, JSON.stringify({ suite: "src/lib/sweep.ts", edges: oneEdge }), /names no test suite/],
  ["another suite's name", `${EDGES_DIR}/rotation.json`, edgeFile(ROTATION, ["src/lib/sweep.ts"]), /rotation\.json holds .* whose file is scripts\/selector-edges\/rotation-keeps-every-row\.json/],
  ["a nested file", `${EDGES_DIR}/ledger/rotation-keeps-every-row.json`, edgeFile(ROTATION, ["src/lib/sweep.ts"]), /ledger\/rotation-keeps-every-row\.json holds/],
  ["no edges", ROTATION_FILE, JSON.stringify({ suite: ROTATION, edges: [] }), /records no edges/],
  ["an edge with no path", ROTATION_FILE, JSON.stringify({ suite: ROTATION, edges: [...oneEdge, null] }), /edge 2 needs/],
  ["an absolute edge", ROTATION_FILE, edgeFile(ROTATION, ["/src/lib/sweep.ts"]), /edge 1 needs/],
  ["an unrecorded edge", ROTATION_FILE, edgeFile(ROTATION, ["src/lib/sweep.ts"], " "), /edge 1 needs/],
  ["a suite the tree does not track", `${EDGES_DIR}/gone.json`, edgeFile("test/ledger/gone.test.ts", ["src/lib/sweep.ts"]), /gone\.json names test\/ledger\/gone\.test\.ts, which is not a tracked test/],
];

/** Every problem in a checkout's directory, read from disk: the refusals, and any file the writer would rewrite. */
function directoryProblems(root: string): string[] {
  const names = readdirSync(join(root, EDGES_DIR), { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
    .filter((path) => path !== `${EDGES_DIR}/README.md`);
  const trackedSuite = suitesOnDisk(root);
  const copy = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selector-edges-copy-`));
  cpSync(join(root, EDGES_DIR), join(copy, EDGES_DIR), { recursive: true });
  return names.sort().flatMap((path) => {
    const parsed = selector.parseSelectorEdgeFile(path, readFileSync(join(root, path), "utf8"), trackedSuite);
    if ("problem" in parsed) return [parsed.problem];
    return selector.recordSelectorEdges(copy, parsed.suite, []).changed ? [`${path} is not in the form recordSelectorEdges writes`] : [];
  });
}

test("W1-T17022 criterion 3: every file of this repository's directory validates and is in the writer's form", () => {
  assert.ok(existsSync(join(REPO_ROOT, EDGES_DIR, "README.md")), "the directory under test exists");
  assert.deepEqual(directoryProblems(REPO_ROOT), []);
});

test("W1-T17022 criterion 3: a malformed file or an untracked suite is refused by name and makes the selection a full run", () => {
  const tree = checkout();
  try {
    for (const [why, path, text, refusal] of REFUSED) {
      put(tree.root, path, text);
      tree.commit(why);
      const problems = directoryProblems(tree.root);
      assert.equal(problems.length, 1, why);
      assert.match(problems[0]!, refusal, why);
      // Even a change no edge names runs in full: which suites the file would have added is unknown.
      const selection = select(tree.root, [UNRELATED]);
      assert.equal(selection.fullRun, true, why);
      assert.match(selection.reasons[0]!, refusal, why);
      rmSync(join(tree.root, path));
    }
    put(tree.root, ROTATION_FILE, JSON.stringify({ suite: ROTATION, edges: oneEdge }));
    assert.deepEqual(directoryProblems(tree.root), [`${ROTATION_FILE} is not in the form recordSelectorEdges writes`]);
  } finally {
    tree.cleanup();
  }
});

test("W1-T17022 criterion 3: a changed data file the input never read is a full run", () => {
  const files = new Map([[ROTATION, suiteText]]);
  const unread = selector.selectAffectedSuites([ROTATION_FILE], { files, pathReaders: [], symbolSuites: [] });
  assert.equal(unread.fullRun, true);
  assert.match(unread.reasons[0]!, /rotation-keeps-every-row\.json is absent from the current selector input/);
});

/** A complete coverage run whose first shard failed `file` and whose narrow selection missed it. */
function missedRun(id: number, file: string): SelectorShadowRun {
  const record = { fullRun: false, floorSize: 1, narrowSize: 0, failures: [{ file, floor: "selected", narrow: "missed" }] };
  const log = Array.from({ length: SELECTOR_SHADOW_SHARDS }, (_, shard) =>
    `coverage-shard (${shard + 1}/8)\tAFFECTED-SUITES-SHADOW: ${JSON.stringify(shard === 0 ? record : { ...record, failures: [] })}\n` +
    `coverage-shard (${shard + 1}/8)\tSELECTOR-SHADOW-JOB: conclusion=${shard === 0 ? "failure" : "success"}`,
  ).join("\n");
  return { id, headSha: id.toString(16).padStart(40, "0"), log };
}

/** One gardener pass over a miss of `file` whose narrow task is queued, in a daemon checkout `arrange` prepared. */
async function gardenerPass(file: string, arrange: (root: string) => void): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}selector-edges-gardener-`));
  put(root, "src/lib/affected-suites.ts", "// no recorded edge\n");
  put(root, file, suiteText);
  mkdirSync(join(root, "state"), { recursive: true });
  arrange(root);
  const steps: string[] = [];
  await runSelectorShadowGardener({
    stateDir: join(root, "state"), repoRoot: root,
    openWorkspace: () => ({ root, branch: "selector-shadow-garden-test", land: () => "https://github.com/acme/remudero/pull/101", dispose: () => {} }),
    log: (step: string) => { steps.push(step); },
  }, () => [missedRun(1, file)], () => ["src/lib/status.ts"], () => "W1-T9001",
  () => [{ id: "W1-T4715", origin: `selector-shadow-miss:${file}`, status: "queued" }]);
  return steps.filter((step) => step === "selector-shadow.structural_filed" || step === "selector-shadow.miss_evidence");
}

test("W1-T17022 criterion 4: the gardener reads a suite held by a data file as repaired, as it reads one named in the selector's source", async () => {
  const repaired = ["selector-shadow.structural_filed"];
  const unrepaired = ["selector-shadow.miss_evidence"];
  const record = (root: string, suite: string) => put(root, `${EDGES_DIR}/${suite.split("/").at(-1)!.replace(".test.ts", "")}.json`, edgeFile(suite, ["src/lib/sweep.ts"]));
  assert.deepEqual(await gardenerPass(ROTATION, () => {}), unrepaired, "nothing records the suite");
  assert.deepEqual(await gardenerPass(ROTATION, (root) => put(root, "src/lib/affected-suites.ts", `const suite = "${ROTATION}";\n`)), repaired);
  assert.deepEqual(await gardenerPass(ROTATION, (root) => record(root, ROTATION)), repaired);
  assert.deepEqual(await gardenerPass(ROTATION, (root) => record(root, "test/old/rotation-keeps-every-row.test.ts")), repaired, "recorded before the suite moved");
  assert.deepEqual(await gardenerPass(ROTATION, (root) => record(root, BOARD)), unrepaired, "another suite's file");
  assert.deepEqual(await gardenerPass(ROTATION, (root) => put(root, ROTATION_FILE, "{ not json")), unrepaired, "a malformed file records no edge");
});

// @source-text-subject: the edges recorded in affected-suites.ts are the input corpus; each is then run through the selector.
/** The suites and edges the selector's source records today, read from its blocks of a suite, its edge list and an `if`. */
function edgesInSource(): Array<{ suite: string; edge: string }> {
  const source = readFileSync(join(REPO_ROOT, "src/lib/affected-suites.ts"), "utf8");
  const suites = new Map([...source.matchAll(/const (\w+) = suitePath\("(test\/[^"]+)"\);/g)].map((m) => [m[1]!, m[2]!]));
  const lists = new Map([...source.matchAll(/const (\w+) = \[([^\]]*)\];/g)].map((m) => [m[1]!, [...m[2]!.matchAll(/"([^"]+)"/g)].map((p) => p[1]!)]));
  return [...source.matchAll(/if \(input\.files\.has\((\w+)\)([^{]*)\{\s*pathReaders\.push\(\1\);/g)].flatMap((m) => {
    const suite = suites.get(m[1]!);
    const edges = [...m[2]!.matchAll(/\w+/g)].flatMap((word) => lists.get(word[0]) ?? []);
    return suite === undefined ? [] : edges.map((edge) => ({ suite, edge }));
  });
}

test("W1-T17022 criterion 5: every edge recorded in code still selects its suite, and a data file only adds to a selection", () => {
  const recorded = edgesInSource();
  assert.ok(recorded.length > 0, "the selector's source records edges");
  const suiteAt = suitesOnDisk(REPO_ROOT);
  const here = (cited: string): string => cited.endsWith(".test.ts") ? suiteAt(cited) ?? cited : cited;
  const text = (path: string): string => existsSync(join(REPO_ROOT, path)) ? readFileSync(join(REPO_ROOT, path), "utf8") : "";
  const census = "test/error-subclass-census.test.ts";
  const paths = new Set([...recorded.flatMap(({ suite, edge }) => [here(suite), here(edge)]), here(census), ROTATION]);
  const files = new Map([...paths].map((path) => [path, path === ROTATION ? suiteText : text(path)]));
  const input = { files, pathReaders: [here(census)], symbolSuites: [], packageRoot: REPO_ROOT };
  const selectorEdges = new Map([[ROTATION_FILE, edgeFile(ROTATION, [...new Set(recorded.map(({ edge }) => here(edge)))])]]);
  for (const { suite, edge } of recorded) {
    const changed = [here(edge)];
    const before = selector.selectAffectedSuites(changed, input);
    assert.equal(before.fullRun, false, edge);
    assert.ok(before.suites.includes(here(suite)) && before.narrow?.includes(here(suite)), `${edge} selects ${suite}`);
    assert.deepEqual(selector.selectAffectedSuites(changed, { ...input, selectorEdges: new Map() }), before, `${edge}: an empty directory changes nothing`);
    const after = selector.selectAffectedSuites(changed, { ...input, selectorEdges });
    for (const prior of before.suites) assert.ok(after.suites.includes(prior), `${edge}: the floor keeps ${prior}`);
    for (const prior of before.narrow ?? []) assert.ok(after.narrow?.includes(prior), `${edge}: the narrow selection keeps ${prior}`);
  }
});
