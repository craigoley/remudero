/**
 * W1-T17023: the selector-shadow gardener lands a missed suite's edges as data, in one pull request per pass.
 *
 * Each first miss used to file a task, and a worker then copied the suite and its changed paths into one data row.
 * The checkouts here are the ones the daemon opens, over real git and a bare origin; only GitHub is faked.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { parseSelectorEdgeFile, recordSelectorEdges } from "#src/lib/affected-suites.js";
import { clockFromMillisFn, systemClock } from "#src/lib/clock.js";
import type { GardenerDeps, PrState } from "#src/lib/gardener.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { parseAcceptanceBlock } from "#src/lib/review.js";
import {
  readSelectorShadowChangedPaths, runSelectorShadowGardener, SELECTOR_SHADOW_MISS_TEST_PATH, SELECTOR_SHADOW_READER_VERSION, SELECTOR_SHADOW_SHARDS,
  type SelectorEdgeLanding, type SelectorShadowRun,
} from "#src/lib/selector-shadow-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
// A namespace import: the edge checkout is new, so this suite still loads (and fails) on the source before it.
import * as daemon from "#test/helpers/run-task-test.js";
import type { GardenBuildContext } from "#test/helpers/run-task-test.js";

const BOARD = "test/console/the-board-reads-one-snapshot.test.ts";
const ROTATION = "test/ledger/rotation-keeps-every-row.test.ts";
const SWEEP = "test/sweep/a-sweep-drains.test.ts";
const SUITES = [BOARD, ROTATION, SWEEP];
const BOARD_FILE = "scripts/selector-edges/the-board-reads-one-snapshot.json";
const ROTATION_FILE = "scripts/selector-edges/rotation-keeps-every-row.json";
const SWEEP_FILE = "scripts/selector-edges/a-sweep-drains.json";
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const BASE = "b".repeat(40);
const sha = (n: number): string => n.toString(16).padStart(40, "0");
const pr = (n: number): string => `https://github.com/acme/remudero/pull/${n}`;

type Row = Record<string, unknown> & { step: string };
type Failure = { file: string; floor: string; narrow: string; retry?: string };
type PlanTask = { id: string; origin?: string; retirement?: string; status?: string };

/** A complete coverage run as the shard logs record it: its first shard failed `files`, which narrow missed. */
function missedLog(files: readonly string[], extra: Partial<Failure> = {}, retried: readonly string[] = []): string {
  const record = { fullRun: false, floorSize: 1, narrowSize: 0, failures: files.map((file): Failure => ({ file, floor: "selected", narrow: "missed", ...extra })) };
  return Array.from({ length: SELECTOR_SHADOW_SHARDS }, (_, shard) => [
    `AFFECTED-SUITES-SHADOW: ${JSON.stringify(shard === 0 ? record : { ...record, failures: [] })}`,
    ...(shard === 1 && retried.length > 0 ? [`FLAKE-RETRY-FILES: retrying ${retried.length} failed file(s) — ${retried.join(", ")}`, "FLAKE-RETRY-RECOVERED: every retried file passed"] : []),
    `SELECTOR-SHADOW-JOB: conclusion=${shard === 0 ? "failure" : "success"}`,
  ].map((line) => `coverage-shard (${shard + 1}/8)\t${line}`).join("\n")).join("\n");
}
const missedRun = (id: number, files: readonly string[], log = missedLog(files)): SelectorShadowRun =>
  ({ id, headSha: sha(id), baseSha: BASE, prNumber: 7000 + id, log });

const treeFiles = (): Record<string, string> => ({
  "plan/tasks.yaml": "[]\n", "plan/tasks.d/.gitkeep": "", "src/lib/affected-suites.ts": "// fixture\n", [SELECTOR_SHADOW_MISS_TEST_PATH]: "// fixture\n",
  "docs/notes.txt": "notes\n", ...Object.fromEntries(SUITES.map((suite) => [suite, "// fixture\n"])),
});

function origin(t: TestContext, dir: string, seed: Record<string, string>) {
  const made = originWithClone(dir, { seed });
  made.clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  made.clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  t.after(() => made.origin.cleanup());
  return { ...made, heads: () => made.origin.git("for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter((head) => head !== "main") };
}

/** The gardener over a public repository. `edges: false` is the pass as origin/main has it, with no edge landing. */
function world(t: TestContext, opts: { edges?: boolean; seed?: Record<string, string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17023-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const pub = origin(t, join(root, "public"), { ...treeFiles(), ...opts.seed });
  const taskRoot = join(root, "tasks");
  for (const [path, text] of Object.entries(treeFiles())) {
    mkdirSync(dirname(join(taskRoot, path)), { recursive: true });
    writeFileSync(join(taskRoot, path), text);
  }
  const rows: Row[] = [];
  const opened: Array<{ url: string; title: string; body: string; head: string }> = [];
  const filed: Array<{ title: string; text: string }> = [];
  const states = new Map<string, PrState>();
  const asked: string[] = [];
  const fail: { create?: Error; task?: Error; preflight?: PlanPrPreflightResult } = {};
  const log = (step: string, extra: Record<string, unknown> = {}): void => void rows.push({ ...extra, step });
  let tick = systemClock.now();
  const field = (args: readonly string[], name: string): string => args.find((arg) => arg.startsWith(`${name}=`))!.slice(name.length + 1);
  const deps: GardenerDeps & { edgeLanding?: SelectorEdgeLanding } = {
    stateDir: join(root, "state"), repoRoot: pub.clone.dir, log,
    openWorkspace: () => ({
      root: taskRoot, branch: "selector-shadow-garden-1", dispose: () => {},
      land: (o) => {
        if (fail.task) throw fail.task;
        filed.push({ title: o.title, text: readFileSync(join(taskRoot, o.paths[0]!), "utf8") });
        return pr(100 + filed.length);
      },
    }),
    ...(opts.edges === false ? {} : { edgeLanding: {
      openWorkspace: () => daemon.gardenCheckoutAsync({
        name: "selector-shadow", repoDir: pub.clone.dir, worktreesRoot: join(root, "worktrees"), owner: "acme", repo: "remudero", log,
        clock: clockFromMillisFn(() => (tick += 1000)), landsOnlyUnder: "scripts/selector-edges/", preflight: () => fail.preflight ?? GREEN,
        fetcher: async (args) => {
          if (!args.includes("POST")) return [];
          if (fail.create) throw fail.create;
          const number = 501 + opened.length;
          opened.push({ url: pr(number), title: field(args, "title"), body: field(args, "body"), head: field(args, "head") });
          states.set(pr(number), "open");
          return { html_url: pr(number), number };
        },
      }),
      prState: async (url) => (asked.push(url), states.get(url) ?? "unknown"),
    } }),
  };
  let minted = 0;
  /** One pass. `changed` answers GitHub's compare for each run's head; a run it does not name cannot be compared. */
  const pass = (runs: SelectorShadowRun[], changed: Record<number, string[]>, at: {
    plan?: PlanTask[]; ops?: OpsCatalogSnapshot; mainRed?: string[];
  } = {}) => withLiveWritesAllowed(() => runSelectorShadowGardener(deps, () => runs,
    (miss) => readSelectorShadowChangedPaths("acme", "remudero", miss, (args) => {
      const paths = changed[Number.parseInt(args[1]!.split("...")[1]!, 16)];
      if (paths === undefined) throw new Error("compare unavailable");
      return { files: paths.map((filename) => ({ filename })) };
    }),
    () => `W1-T90${String(++minted).padStart(2, "0")}`, () => at.plan ?? [], undefined, () => at.mainRed ?? [], { opsSnapshot: () => at.ops }));
  const show = (head: string, path: string): { suite: string; edges: Array<{ path: string; recordedBy: string }> } => {
    const parsed = parseSelectorEdgeFile(path, `${pub.origin.git("show", `${head}:${path}`)}\n`);
    assert.ok("edges" in parsed, JSON.stringify(parsed));
    return parsed;
  };
  const changedIn = (head: string): string[] => pub.origin.git("diff", "--name-only", "main", head).split("\n").filter(Boolean);
  const settle = (url: string, to: PrState): void => {
    if (to === "merged") pub.origin.git("update-ref", "refs/heads/main", `refs/heads/${opened.find((o) => o.url === url)!.head}`);
    states.set(url, to);
  };
  const steps = (step: string): Row[] => rows.filter((row) => row.step === step);
  const state = () => JSON.parse(readFileSync(join(root, "state", "selector-shadow-gardener.json"), "utf8")) as Record<string, unknown>;
  return { root, pub, pass, opened, filed, states, asked, fail, rows, steps, show, changedIn, settle, state };
}

const taskOf = (text: string): Task => loadPlanFromYaml(text, "w1-t9001-selector-shadow-miss.yaml").tasks[0]!;

test("W1-T17023 criterion 1: a pass that reads several missed suites opens one pull request with one edge file per suite and files no task", async (t) => {
  const w = world(t);
  await w.pass([missedRun(1, [BOARD, ROTATION]), missedRun(2, [SWEEP]), missedRun(3, [BOARD])],
    { 1: ["src/lib/status.ts", "docs/guide.md"], 2: ["src/lib/sweep.ts"], 3: ["src/lib/board.ts", "src/lib/status.ts"] });
  assert.equal(w.opened.length, 1, "three suites, one pull request");
  assert.deepEqual(w.filed, [], "no plan task is filed");
  const [only] = w.opened;
  assert.deepEqual(w.pub.heads(), [only!.head]);
  assert.match(only!.head, /^selector-shadow-garden-\d+$/);
  assert.deepEqual(w.changedIn(only!.head), [SWEEP_FILE, ROTATION_FILE, BOARD_FILE], "one file per suite and nothing else");
  assert.deepEqual(w.show(only!.head, BOARD_FILE), { suite: BOARD, edges: [
    { path: "docs/guide.md", recordedBy: "coverage run 1" }, { path: "src/lib/board.ts", recordedBy: "coverage run 3" },
    { path: "src/lib/status.ts", recordedBy: "coverage run 1" },
  ] });
  assert.deepEqual(w.show(only!.head, SWEEP_FILE).edges, [{ path: "src/lib/sweep.ts", recordedBy: "coverage run 2" }]);

  // The same runs with no edge landing file one task for one suite, as on origin/main.
  const before = world(t, { edges: false });
  await before.pass([missedRun(1, [BOARD, ROTATION]), missedRun(2, [SWEEP])], { 1: ["src/lib/status.ts"], 2: ["src/lib/sweep.ts"] });
  assert.equal(before.filed.length, 1);
  assert.equal(before.opened.length, 0);
});

test("W1-T17023 criterion 1: the pull request proves each suite by a path its file did not hold, and extends a file main has", async (t) => {
  const held = `${JSON.stringify({ suite: ROTATION, edges: [{ path: "docs/a.md", recordedBy: "coverage run 9" }] }, null, 2)}\n`;
  const w = world(t, { seed: { [ROTATION_FILE]: held } });
  await w.pass([missedRun(1, [ROTATION, BOARD])], { 1: ["docs/a.md", "src/app/[id]/page.tsx"] });
  const [only] = w.opened;
  assert.deepEqual(w.show(only!.head, ROTATION_FILE).edges, [
    { path: "docs/a.md", recordedBy: "coverage run 9" }, { path: "src/app/[id]/page.tsx", recordedBy: "coverage run 1" },
  ], "the edge main held keeps its recorder");
  const proofs = parseAcceptanceBlock(only!.body);
  assert.deepEqual(proofs.map((c) => c.proof), [
    `grep: "path": "src/app/\\[id\\]/page\\.tsx" in ${ROTATION_FILE}`, `grep: "path": "docs/a\\.md" in ${BOARD_FILE}`,
  ]);
  // The proof is grep's own basic regex: it matches the line at the head and nothing at the base.
  for (const { proof } of proofs) {
    const [, pattern, path] = /^grep: (.*) in (\S+)$/.exec(proof!)!;
    assert.equal(w.pub.origin.git("grep", "-c", "-e", pattern!, only!.head, "--", path!), `${only!.head}:${path}:1`);
    assert.throws(() => w.pub.origin.git("grep", "-c", "-e", pattern!, "main", "--", path!), "the base does not hold the edge");
  }
  assert.equal(only!.title, "chore(selector): record the missed edges into 2 suites");
  const single = world(t);
  await single.pass([missedRun(1, [SWEEP])], { 1: ["src/lib/sweep.ts"] });
  assert.equal(single.opened[0]!.title, "chore(selector): record the missed edges into a-sweep-drains.test.ts");
});

test("W1-T17023 criterion 2: while the pull request is open a later pass opens no second one, and lands the held misses after it merges", async (t) => {
  const w = world(t);
  const first = missedRun(1, [BOARD]);
  await w.pass([first], { 1: ["src/lib/board.ts"] });
  const later = [first, missedRun(2, [ROTATION]), missedRun(3, [BOARD])];
  const changed = { 1: ["src/lib/board.ts"], 2: ["src/lib/ledger.ts"], 3: ["src/lib/status.ts"] };
  await w.pass(later, changed);
  await w.pass(later, changed);
  assert.equal(w.opened.length, 1, "an open pull request holds every later miss");
  assert.deepEqual(w.filed, []);
  assert.deepEqual(w.steps("selector-shadow.miss_evidence").map((row) => [row.file, row.ci_run_id, row.edge_pr_url]),
    [[BOARD, 1, undefined], [ROTATION, 2, pr(501)], [BOARD, 3, pr(501)]], "each miss is evidence once, and names the open pull request");

  w.settle(pr(501), "merged");
  await w.pass(later, changed);
  assert.equal(w.opened.length, 2, "the held misses land once it settled");
  assert.deepEqual(w.changedIn(w.opened[1]!.head), [ROTATION_FILE, BOARD_FILE]);
  assert.deepEqual(w.show(w.opened[1]!.head, BOARD_FILE).edges.map((e) => e.path), ["src/lib/board.ts", "src/lib/status.ts"], "the suite's file is extended");
  assert.deepEqual(w.filed, [], "a miss held before the merge is no repeat");
  // Nothing new and nothing held: the open pull request is not even asked about.
  w.asked.length = 0;
  await w.pass(later, changed);
  assert.deepEqual(w.asked, []);
  assert.equal(w.opened.length, 2);
});

test("W1-T17023 criterion 2: an unread pull request state holds as an open one does", async (t) => {
  const w = world(t);
  await w.pass([missedRun(1, [BOARD])], { 1: ["src/lib/board.ts"] });
  w.settle(pr(501), "unknown");
  await w.pass([missedRun(2, [ROTATION])], { 2: ["src/lib/ledger.ts"] });
  assert.equal(w.opened.length, 1, "an unread state never opens a second pull request");
  assert.equal(w.steps("selector-shadow.miss_filed").at(-1)!.edge_pr_state, "unknown");
  assert.deepEqual(Object.keys(w.state().heldEdges as object), [ROTATION], "the evidence waits");
  w.settle(pr(501), "merged");
  await w.pass([], {});
  assert.deepEqual(w.changedIn(w.opened[1]!.head), [ROTATION_FILE], "held evidence lands with no new miss in the window");
});

test("W1-T17023 criterion 2: a pull request closed unmerged is not opened again, and its suite's next miss files the narrow task", async (t) => {
  const w = world(t);
  await w.pass([missedRun(1, [BOARD])], { 1: ["src/lib/board.ts"] });
  await w.pass([missedRun(2, [BOARD, ROTATION])], { 2: ["src/lib/status.ts"] });
  w.settle(pr(501), "closed");
  await w.pass([], {});
  assert.equal(w.opened.length, 2);
  assert.deepEqual(w.changedIn(w.opened[1]!.head), [ROTATION_FILE], "the declined suite is not landed again");
  assert.equal(w.filed.length, 1, "its held miss files the one narrow task");
  assert.equal(taskOf(w.filed[0]!.text).origin, `selector-shadow-miss:${BOARD}`);
  await w.pass([missedRun(3, [BOARD])], { 3: ["src/lib/cards.ts"] });
  assert.equal(w.opened.length, 2);
  assert.equal(w.filed.length, 1, "the next miss is evidence for that task");
  assert.equal(w.steps("selector-shadow.miss_evidence").at(-1)!.task_id, "W1-T9001");
});

test("W1-T17023 criterion 2: edges whose pull request was not opened wait for the next pass", async (t) => {
  const w = world(t);
  for (const broken of [{ create: new Error("HTTP 502") }, { preflight: { ok: false, failures: [{ check: "pr-title" as const, firstLine: "refused" }], unreadable: [] } }]) {
    Object.assign(w.fail, broken);
    await w.pass([missedRun(1, [BOARD])], { 1: ["src/lib/board.ts"] });
    assert.deepEqual(w.opened, []);
    assert.match(String(w.steps("selector-shadow.gardener_failed").at(-1)!.error), /the edge pull request was not opened/);
    delete w.fail.create;
    delete w.fail.preflight;
  }
  await w.pass([], {});
  assert.deepEqual(w.changedIn(w.opened[0]!.head), [BOARD_FILE]);
});

test("W1-T17023 criterion 2: a task filing that throws does not lose the pull request the same pass opened", async (t) => {
  const w = world(t);
  w.fail.task = new Error("the filing was refused");
  const runs = [missedRun(1, [BOARD]), missedRun(2, [SWEEP])];
  const merged = [{ id: "W1-T4715", origin: `selector-shadow-miss:${SWEEP}`, status: "done" }];
  const changed = { 1: ["src/lib/board.ts"], 2: ["src/lib/sweep.ts"] };
  await assert.rejects(w.pass(runs, changed, { plan: merged }), /the filing was refused/);
  assert.equal(w.opened.length, 1);
  delete w.fail.task;
  await w.pass([...runs, missedRun(3, [ROTATION])], { ...changed, 3: ["src/lib/ledger.ts"] }, { plan: merged });
  assert.equal(w.opened.length, 1, "the next pass still knows the open pull request");
  assert.match(w.filed[0]!.title, /structural repair for a-sweep-drains/);
});

test("W1-T17023 criterion 2: a suite main no longer has, one whose file holds the edge, and one whose file is unreadable open nothing", async (t) => {
  const gone = "test/a-suite-main-removed.test.ts";
  const held = `${JSON.stringify({ suite: ROTATION, edges: [{ path: "src/lib/ledger.ts", recordedBy: "coverage run 9" }] }, null, 2)}\n`;
  const w = world(t, { seed: { [ROTATION_FILE]: held, [SWEEP_FILE]: "{ not json" } });
  await w.pass([missedRun(1, [gone, ROTATION, SWEEP])], { 1: ["src/lib/ledger.ts"] });
  assert.deepEqual([w.opened, w.filed], [[], []]);
  const evidence = w.steps("selector-shadow.miss_evidence");
  assert.ok(evidence.some((row) => row.file === gone && row.suite_absent === true));
  assert.ok(evidence.some((row) => row.file === ROTATION && row.recorded_in === ROTATION_FILE));
  // The unreadable file is never written over: that suite goes back to a task.
  await w.pass([], {});
  assert.deepEqual(w.opened, []);
  assert.equal(taskOf(w.filed[0]!.text).origin, `selector-shadow-miss:${SWEEP}`);
  // A miss the recorded edge did not prevent is a repeat.
  await w.pass([missedRun(2, [ROTATION])], { 2: ["src/lib/board.ts"] });
  assert.equal(taskOf(w.filed[1]!.text).origin, `selector-shadow-structural:${ROTATION}`);
});

test("W1-T17023 criterion 3: a suite with a filed, unmerged narrow task gains evidence on it and no edge file, and its record stays out of the pull request", async (t) => {
  const PRIVATE = "the operator's private reason";
  const opsTask = { id: "W1-T88101", title: PRIVATE, repo: "remudero", depends_on: [], type: "implement", verify: "human", risk: "low",
    status: "queued", attempts: 0, origin: `selector-shadow-miss:${ROTATION}`, rationale: PRIVATE } as unknown as Task;
  const ops: OpsCatalogSnapshot = { outcome: "ok", counts: { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 },
    plan: { tasks: [opsTask], byId: new Map([[opsTask.id, opsTask]]) } };
  const plan = [{ id: "W1-T4715", origin: `selector-shadow-miss:${SWEEP}`, status: "queued" }];
  const w = world(t);
  await w.pass([missedRun(1, [BOARD, ROTATION, SWEEP])], { 1: ["src/lib/status.ts"] }, { plan, ops });
  assert.deepEqual(w.changedIn(w.opened[0]!.head), [BOARD_FILE], "only the suite with no task lands as data");
  assert.deepEqual(w.filed, []);
  const withTask = w.steps("selector-shadow.miss_evidence").filter((row) => row.task_id !== undefined);
  assert.deepEqual(withTask.map((row) => [row.task_id, row.file]), [["W1-T88101", ROTATION], ["W1-T4715", SWEEP]]);
  const published = `${w.opened[0]!.title}\n${w.opened[0]!.body}\n${w.pub.origin.git("show", w.opened[0]!.head)}`;
  for (const text of [PRIVATE, opsTask.id, "rotation-keeps-every-row"]) assert.ok(!published.includes(text), `${text} is not published`);
});

test("W1-T17023 criterion 3: a task filed while a suite's edges waited takes them as evidence", async (t) => {
  const w = world(t);
  await w.pass([missedRun(1, [BOARD])], { 1: ["src/lib/board.ts"] });
  await w.pass([missedRun(2, [ROTATION])], { 2: ["src/lib/ledger.ts"] });
  w.settle(pr(501), "merged");
  await w.pass([], {}, { plan: [{ id: "W1-T4716", origin: `selector-shadow-miss:${ROTATION}`, status: "queued" }] });
  assert.equal(w.opened.length, 1, "the suite is never repaired twice");
  assert.equal(w.steps("selector-shadow.miss_evidence").at(-1)!.task_id, "W1-T4716");
  assert.deepEqual(w.state().heldEdges, {});
});

test("W1-T17023 criterion 4: a mass failure, a base red, a flake, a miss with no readable path and a repeat after a merged task are handled as on origin/main", async (t) => {
  const many = Array.from({ length: 6 }, (_, i) => `test/mass-${i}.test.ts`);
  const merged = [{ id: "W1-T4715", origin: `selector-shadow-miss:${BOARD}`, status: "done" }];
  const cases: Array<{ name: string; runs: SelectorShadowRun[]; changed: Record<number, string[]>; at?: Parameters<ReturnType<typeof world>["pass"]>[2]; step: string; filed: number }> = [
    { name: "mass", runs: [missedRun(1, many)], changed: { 1: ["src/lib/a.ts"] }, step: "selector-shadow.mass_failure_skipped", filed: 0 },
    { name: "base red", runs: [missedRun(1, [BOARD])], changed: { 1: ["src/lib/a.ts"] }, at: { mainRed: [BOARD] }, step: "selector-shadow.mass_failure_skipped", filed: 0 },
    { name: "flake", runs: [missedRun(1, [BOARD]), missedRun(2, [], missedLog([], {}, [BOARD]))], changed: { 1: ["src/lib/a.ts"] }, step: "selector-shadow.miss_unattributed", filed: 0 },
    { name: "unread compare", runs: [missedRun(1, [BOARD])], changed: {}, step: "selector-shadow.edge_unreplayable", filed: 0 },
    { name: "no changed path", runs: [missedRun(1, [BOARD])], changed: { 1: [] }, step: "selector-shadow.miss_filed", filed: 1 },
    { name: "repeat after a merged task", runs: [missedRun(1, [BOARD])], changed: { 1: ["src/lib/a.ts"] }, at: { plan: merged }, step: "selector-shadow.structural_filed", filed: 1 },
  ];
  for (const { name, runs, changed, at, step, filed } of cases) {
    const now = world(t);
    const main = world(t, { edges: false });
    await now.pass(runs, changed, at);
    await main.pass(runs, changed, at);
    assert.equal(main.steps(step).length, 1, `${name}: origin/main's own outcome is reached`);
    assert.equal(now.filed.length, filed, name);
    assert.deepEqual(now.opened, [], `${name} lands no edge file`);
    assert.deepEqual(now.rows, main.rows, `${name} writes the rows origin/main writes`);
    assert.deepEqual(now.filed, main.filed, `${name} files what origin/main files`);
  }
});

test("W1-T17023 criterion 4: a suite missed again after its edges merged files its one structural task", async (t) => {
  const w = world(t);
  await w.pass([missedRun(1, [BOARD])], { 1: ["src/lib/board.ts"] });
  w.settle(pr(501), "merged");
  await w.pass([missedRun(2, [BOARD])], { 2: ["src/lib/status.ts"] });
  assert.equal(w.opened.length, 1, "a repeat is never landed as data");
  assert.equal(w.filed.length, 1);
  const task = taskOf(w.filed[0]!.text);
  assert.equal(task.origin, `selector-shadow-structural:${BOARD}`);
  for (const text of [`src/lib/board.ts -> ${BOARD}`, `src/lib/status.ts -> ${BOARD}`, "PR #501"]) assert.ok(task.note!.includes(text), text);
  await w.pass([missedRun(3, [BOARD])], { 3: ["src/lib/cards.ts"] });
  assert.equal(w.filed.length, 1, "the structural task is filed once");
  assert.equal(w.opened.length, 1);
});

for (const destination of ["off", "on"] as const) {
  test(`W1-T17023 criterion 5: the daemon's registered pass lands edge files in the public repository with the task destination ${destination}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17023-daemon-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const pub = origin(t, join(root, "public"), treeFiles());
    const ops = origin(t, join(root, "repos", "remudero-ops"), { "plan/tasks.yaml": "[]\n" });
    mkdirSync(join(root, "state"));
    if (destination === "on") writeFileSync(planDestinationPath(join(root, "state")), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
    const nowMs = systemClock.now();
    // The run's evidence is in the daemon's log cache, as it is after the pass that first read it.
    writeFileSync(join(root, "state", "selector-shadow-log-cache.json"), JSON.stringify({
      8001: { headSha: sha(8001), log: missedLog([BOARD, ROTATION]), fetchedAt: nowMs, complete: true, readerVersion: SELECTOR_SHADOW_READER_VERSION },
    }));
    const rows: Row[] = [];
    const ctx: GardenBuildContext = {
      config: { claudeBin: "/bin/true", root } as GardenBuildContext["config"], repoRoot: pub.clone.dir, owner: "acme", repo: "remudero",
      log: (step, extra = {}) => void rows.push({ ...extra, step }), raiseDuplicate: () => "",
    };
    const run = { id: 8001, head_sha: sha(8001), status: "completed", conclusion: "failure", created_at: clockFromMillisFn(() => nowMs).iso(),
      pull_requests: [{ number: 7001, base: { sha: BASE } }] };
    await withGhShim([
      { when: "created=%3E", stdout: JSON.stringify({ workflow_runs: [run] }) },
      { when: "created=%3C", stdout: JSON.stringify({ workflow_runs: [] }) },
      { when: "runs?branch=main", stdout: JSON.stringify({ workflow_runs: [{ id: 9001, status: "completed", conclusion: "success" }] }) },
      { when: "/compare/", stdout: JSON.stringify({ files: [{ filename: "src/lib/status.ts" }] }) },
      { when: "--method POST repos/acme/remudero/pulls", stdout: JSON.stringify({ html_url: pr(601), number: 601 }) },
      { when: "", exit: 1, stderr: "unexpected gh call" },
    ], async (shim) => {
      const pass = await daemon.buildRegisteredGarden("selector-shadow", ctx);
      await withLiveWritesAllowed(() => pass());
      assert.deepEqual(rows.filter((row) => row.step === "selector-shadow.gardener_failed"), []);
      assert.equal(shim.calls().filter((call) => call.includes("--method POST")).length, 1, "one pull request, and no task filing");
    });
    assert.deepEqual(ops.heads(), [], "the private repository gets no branch");
    assert.equal(pub.heads().length, 1);
    assert.deepEqual(pub.origin.git("diff", "--name-only", "main", pub.heads()[0]!).split("\n"), [ROTATION_FILE, BOARD_FILE]);

    // The edge checkout lands nothing else, however the path is spelled.
    const edge = await daemon.selectorEdgeWorkspace(ctx)();
    try {
      const { path } = recordSelectorEdges(edge.root, SWEEP, [{ path: "src/lib/sweep.ts", recordedBy: "coverage run 1" }]);
      writeFileSync(join(edge.root, "src/lib/affected-suites.ts"), "// changed\n");
      for (const other of ["src/lib/affected-suites.ts", "scripts/selector-edges/../../src/lib/affected-suites.ts", "plan/tasks.d/w1-t9001.yaml"]) {
        assert.equal(await withLiveWritesAllowed(() => edge.land({ paths: [path, other], title: "chore(selector): record edges", body: "" })), undefined, other);
        const refused = rows.at(-1)!;
        assert.equal(refused.step, "selector-shadow.garden_sealed_landing");
        assert.equal(refused.outcome, "refused");
        assert.match(String(refused.error), /lands only files under scripts\/selector-edges\//);
      }
    } finally {
      await edge.dispose();
    }
    // The checkout it files tasks through still refuses an edge file.
    const tasks = await daemon.daemonGardenWorkspace(ctx, "selector-shadow")();
    try {
      const { path } = recordSelectorEdges(tasks.root, SWEEP, [{ path: "src/lib/sweep.ts", recordedBy: "coverage run 1" }]);
      assert.equal(await withLiveWritesAllowed(() => tasks.land({ paths: [path], title: "chore(selector): record edges", body: "" })), undefined);
      assert.match(String(rows.at(-1)!.error), /files only task files/);
    } finally {
      await tasks.dispose();
    }
    assert.equal(pub.heads().length, 1, "no refused land pushed anything");
  });
}
