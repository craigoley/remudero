import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-expect-error This JavaScript CLI module has no declaration file; these tests cover its runtime path.
import { fittingSubset, main, OVER_CAPACITY_EXIT, partialFittingSubset, priceSelection, readRecentRedSuites } from "#scripts/preflight-author.mjs";
// @ts-expect-error This JavaScript CLI module has no declaration file.
import { calibrateAuthorRuntime } from "#scripts/calibrate-author-runtime.mjs";
import { fixedClock } from "#src/lib/clock.js";
import { runGardenAsync, type GardenLandOpts } from "#src/lib/gardener.js";
import {
  DURATION_ADOPTION_CADENCE_MS, loadTestManifestProbe, readRecentRedRuns, RECENT_RED_READS_PER_REFRESH, RECENT_RED_RUN_MOST_SUITES,
  RECENT_RED_SUITES_PATH, RECENT_RED_WINDOW_MS, recentRedRunsPath, recentRedSuites, refreshRecentRedRunsAsync, refreshTestManifestProposalAsync,
  testGardenInventory, testGardenSpec,
} from "#src/lib/test-gardener.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Subset = { ran: string[]; skipped: string[]; costMs: number; joinRefused?: string };
type Row = { conclusion: string | null; details_url: string | null; external_id: string | null };

const CHANGED = "test/changed.test.ts", RED = "test/recently-red.test.ts";
const CHEAP = ["a", "b", "c", "d", "e"].map((name) => `test/cheap-${name}.test.ts`);
const ALL = [CHANGED, RED, ...CHEAP].sort();
/** One worker and a 900 s wall: CHANGED and four CHEAP suites fit, or CHANGED, RED and three of them. */
const host = () => ({ cores: 8, load1: 7, headroomBytes: 600 * 1024 ** 2 });
const COSTS = { [CHANGED]: 1500, [RED]: 179_000, ...Object.fromEntries(CHEAP.map((suite) => [suite, 170_000])) };
const listText = (suites: Record<string, number>) => JSON.stringify({ as_of: "2026-12-22", suites }, null, 2) + "\n";

/** A committed checkout whose head changes one test, or that test and a path the selector does not model.
 *  `list` is the text of the list of recently red suites; absent, the tree holds none. */
function checkout(t: TestContext, { list, changes = [CHANGED] }: { list?: string; changes?: string[] } = {}) {
  const repo = gitRepo({ kind: "recent-red-author", seedCommit: false });
  t.after(() => repo.cleanup());
  const root = repo.dir;
  const put = (path: string, text: string) => writeFileSync(join(root, path), text);
  for (const dir of ["scripts", "test/setup", "src"]) mkdirSync(join(root, dir), { recursive: true });
  put(".nvmrc", process.versions.node + "\n");
  put(".gitignore", "coverage\nnode_modules\n");
  for (const path of ["package-lock.json", "scripts/test-duration-reporter.mjs"]) put(path, readFileSync(join(REPO_ROOT, path), "utf8"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  put("scripts/test-tier-manifest.json", JSON.stringify({ version: 1, thresholdMs: 10_000, files: COSTS }));
  put("scripts/diff-class.mjs", "// No census readers in this fixture.\n");
  put("scripts/census-precheck.mjs", "console.log('fixture census passed');\n");
  put("test/setup/tmp-hygiene.ts", "export {};\n");
  put("src/run-task.ts", "console.log('fixture static preflight passed');\n");
  if (list !== undefined) put(RECENT_RED_SUITES_PATH, list);
  for (const suite of ALL) put(suite, `import { test } from 'node:test'; test('${suite}', () => {});\n`);
  repo.git("add", "."); repo.git("commit", "-m", "test: recently red baseline");
  repo.git("remote", "add", "origin", root);
  repo.git("checkout", "-b", "run-unfiled-recent-red-author");
  if (changes.includes(CHANGED)) put(CHANGED, "import { test } from 'node:test'; test('changed again', () => {});\n");
  if (changes.includes(".gitignore")) put(".gitignore", "coverage\nnode_modules\n*.swp\n");
  repo.git("add", "."); repo.git("commit", "-m", "fix: recently red head");
  return root;
}

/** The author preflight over `root`: the selector's floor is every suite unless `floor` says less, or a full run once `.gitignore` changed. */
function preflight(t: TestContext, root: string, argv: string[] = [], floor = ALL) {
  const runs: string[][] = [], printed: string[] = [];
  const spawn = (file: string, args: string[], opts: object) => {
    if (args.includes("--test")) runs.push(args.filter((arg) => ALL.includes(arg)));
    return spawnSync(file, args, opts as never);
  };
  let fellBack = false;
  const select = (changed: string[]) => {
    fellBack ||= changed.includes(".gitignore");
    if (changed.includes(".gitignore")) return { fullRun: true, suites: [], reasons: ["full run: .gitignore is outside what the selector models"], recentOnly: { floor: [] } };
    // What is left of a full fallback reaches only the changed test; any other selection's floor is every suite.
    return { fullRun: false, suites: fellBack ? [CHANGED] : floor, reasons: ["fixture affected floor"], recentOnly: { floor } };
  };
  const log = t.mock.method(console, "log", (...line: unknown[]) => { printed.push(line.join(" ")); });
  const status = main(argv, { root, host, spawn, select }) as number;
  log.mock.restore();
  const receipt = JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8"));
  assert.equal(status, OVER_CAPACITY_EXIT, JSON.stringify(receipt.error ?? receipt.steps));
  return { runs, receipt, printed: printed.join("\n") };
}

test("W1-T17921 criterion 1: a recently red suite runs before a cheaper suite that has not failed", (t) => {
  const { runs, receipt } = preflight(t, checkout(t, { list: listText({ [RED]: 6, "test/since-deleted.test.ts": 9 }) }));
  assert.deepEqual(runs, [[CHANGED, ...CHEAP.slice(0, 3), RED].sort()], "the red suite ran; two cheaper ones were left to CI");
  assert.deepEqual(receipt.tiered.skipped, CHEAP.slice(3));
  assert.deepEqual(receipt.recentRed, { listed: 2, ran: 1 }, "a suite that is gone from the tree is listed and never run");
  assert.deepEqual(preflight(t, checkout(t, { list: listText({}) })).runs, [[CHANGED, ...CHEAP.slice(0, 4)].sort()],
    "control: with nothing listed the cheaper suites come first");

  // Over this repository's own recorded durations, with a suite pull requests really went red on.
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/test-tier-manifest.json"), "utf8"));
  const suites = Object.keys(manifest.files), red = "test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts";
  assert.ok(suites.length > 1000 && suites.includes(red), "control: the real corpus was read");
  const price = (suite: string): number => priceSelection([suite], manifest).costMs;
  const budget = { budgetMs: 5 * price(red) };
  const cheaper = suites.find((suite) => price(suite) < price(red) && !fittingSubset(suites, manifest, budget).ran.includes(suite));
  assert.ok(cheaper, "control: the budget leaves out suites cheaper than the red one");
  assert.ok(!fittingSubset(suites, manifest, budget).ran.includes(red));
  assert.ok(fittingSubset(suites, manifest, budget, { recentRed: { [red]: 6 } }).ran.includes(red));

  // Most branches per second first: with room for one of two equal suites, the one red on more branches runs.
  const [few, many] = CHEAP as [string, string];
  assert.ok(fittingSubset(ALL, { files: COSTS }, { budgetMs: 900_000 }, { recentRed: { [few]: 1, [many]: 3 }, includeRest: false }).ran.includes(many));
  assert.deepEqual(fittingSubset(ALL, { files: COSTS }, { budgetMs: 900_000 }, { recentRed: { [few]: 1, [many]: 3 }, includeRest: false }).ran, [many],
    "the second does not fit the quarter of the budget");
});

test("W1-T17921 criterion 2: a recently red suite outside the partial set joins it", (t) => {
  const list = listText({ [RED]: 2 });
  const both = preflight(t, checkout(t, { list, changes: [CHANGED, ".gitignore"] }));
  assert.deepEqual(both.runs, [[CHANGED, RED]]);
  assert.deepEqual(both.receipt.partial.ran, [CHANGED, RED]);
  assert.deepEqual(both.receipt.recentRed, { listed: 1, ran: 1 });
  // A change nothing reaches has an empty partial set: the listed suite still takes its turn and runs.
  assert.deepEqual(preflight(t, checkout(t, { list, changes: [".gitignore"] })).runs, [[RED]]);
  assert.deepEqual(preflight(t, checkout(t, { list: listText({}), changes: [CHANGED, ".gitignore"] })).runs, [[CHANGED]],
    "control: only a listed suite joins");

  // Under a runtime deadline the joined suite runs when it fits, and is dropped, not refused, when it does not.
  const root = checkout(t, { list, changes: [CHANGED, ".gitignore"] });
  const profile = calibrateAuthorRuntime({ root }) as { path: string };
  const timed = preflight(t, root, ["--deadline", new Date(Date.now() + 3 * 3_600_000).toISOString(), "--runtime-profile", profile.path]);
  assert.deepEqual(timed.runs, [[CHANGED, RED]]);
  const partial = { suites: [CHANGED], tiers: { changed: [CHANGED], setAsideReaders: [], modelled: [] } };
  const joinedUnder = (meetsDeadline: (files: string[]) => boolean) => partialFittingSubset(partial, { files: COSTS }, { budgetMs: 900_000 },
    { recentRed: { [RED]: 2 }, joining: [RED], meetsDeadline }) as Subset;
  assert.deepEqual(joinedUnder(() => true).ran, [CHANGED, RED]);
  assert.deepEqual(joinedUnder((files) => !files.includes(RED)).ran, [CHANGED]);
  assert.match(joinedUnder((files) => !files.includes(RED)).joinRefused ?? "", /do not fit the runtime deadline/);

  // Joined suites stay inside their quarter, so a long list never grows a partial set to the whole budget.
  const joining = [RED, ...CHEAP];
  assert.deepEqual((partialFittingSubset(partial, { files: COSTS }, { budgetMs: 900_000 },
    { recentRed: Object.fromEntries(joining.map((suite) => [suite, 1])), joining }) as Subset).ran, [CHANGED, CHEAP[0]].sort());
});

test("W1-T17921 criterion 3: a missing or unreadable list keeps today's order and the receipt names the reason", (t) => {
  const today = [[CHANGED, ...CHEAP.slice(0, 4)].sort()];
  for (const [list, reason] of [
    [undefined, /^scripts\/recent-red-suites\.json is missing$/],
    [listText({ [RED]: 6 }).slice(0, -8), /is unreadable: .*JSON/],
    [JSON.stringify([RED]), /is unreadable: it does not map suites to branch counts/],
    [listText({ [RED]: "6" as never }), /is unreadable: it does not map suites to branch counts/],
  ] as const) {
    const { runs, receipt, printed } = preflight(t, checkout(t, { list }));
    assert.deepEqual(runs, today, "today's order");
    assert.match(receipt.recentRed.reason, reason);
    assert.deepEqual([receipt.recentRed.listed, receipt.recentRed.ran], [0, 0]);
    assert.ok(printed.includes(`recently red suites: not used; ${receipt.recentRed.reason}`), printed);
  }
  const committed = readRecentRedSuites(REPO_ROOT) as { suites: Record<string, number>; reason?: string };
  assert.equal(committed.reason, undefined, "the list this repository ships can be read");
});

const NOW = Date.UTC(2026, 11, 22, 12);
const RUNNER = "/home/runner/work/remudero/remudero";
const COUNT_SUITE = "test/a-count-suite.test.ts", UNIT_SUITE = "test/ci/a-unit-suite.test.ts", OTHER_SUITE = "test/an-unfailed-suite.test.ts";
const stamped = (lines: string[]) => lines.map((line, i) => `2026-12-22T10:59:${String(i % 60).padStart(2, "0")}.1234567Z ${line}`);

/** A coverage shard's log as GitHub serves it: spec lines and TAP merged, a pass, and a failure whose own
 *  output quotes another suite's `not ok` deeper in its block. */
const shardLog = (failed: string) => stamped([
  "##[group]Run set -euo pipefail", "COVERAGE-SELECTION: all", "TAP version 13", "# Subtest: a passing test", "ok 1 - a passing test", "  ---",
  "  duration_ms: 12.5", "  type: 'test'", "  ...", "# Subtest: the counted total holds", "not ok 2 - the counted total holds",
  "✖ the counted total holds (31.5ms)", "  ---", "  duration_ms: 31.5", "  type: 'test'", `  location: '${RUNNER}/${failed}:14:1'`,
  "  failureType: 'testCodeFailure'", "  error: |-", "    TAP version 13", "    not ok 1 - quoted", "      ---",
  `      location: '${RUNNER}/${OTHER_SUITE}:1:1'`, "      ...", "  code: 'ERR_ASSERTION'", "  ...", "1..2", "# tests 2", "# fail 1",
  "FLAKE-RETRY: retry ALSO failed — the counted total holds", "##[error]Process completed with exit code 1."]);
/** The light-gates job's log: the rule-suite launcher names every suite it runs, and then those that failed. */
const rulesLog = stamped([`rule-checks: ${OTHER_SUITE}`, `rule-checks: ${OTHER_SUITE}: 812 ms`, `rule-checks: ${COUNT_SUITE}`,
  "✖ the tree holds no more than its count (6.1ms)", `rule-checks: ${COUNT_SUITE}: 2210 ms`, `rule-checks: ${COUNT_SUITE}: failed (1)`,
  `rule-checks: failed suites: ${COUNT_SUITE}`]);

interface FixtureRun { id: number; branch: string; conclusion: string; daysAgo?: number; rules?: "failure" | "success"; shards?: Record<string, string[]>; status?: string }

/** GitHub's answers for a set of pull request runs. Every read is recorded; a log a fixture does not hold is an error. */
function actionsApi(runs: FixtureRun[], logs: Record<string, string[] | Error> = {}) {
  const calls: string[] = [];
  const answer = (path: string): unknown => {
    if (path.includes("event=push")) return [];
    if (path.includes("event=pull_request")) {
      const page = Number(/&page=(\d+)/.exec(path)![1]);
      return runs.slice((page - 1) * 100, page * 100).map((run) => ({ id: run.id, status: run.status ?? "completed", conclusion: run.conclusion,
        head_branch: run.branch, head_sha: `sha${run.id}`, created_at: new Date(NOW - (run.daysAgo ?? 1) * 24 * 3_600_000).toISOString() }));
    }
    const sha = /commits\/sha(\d+)\/check-runs\?check_name=rule-checks/.exec(path);
    if (sha) return [{ conclusion: runs.find((run) => run.id === Number(sha[1]))!.rules ?? "success",
      // As GitHub returns the row: its own page as details_url, whatever link ci.yml posted.
      details_url: `https://github.com/acme/remudero/runs/9${sha[1]}`, external_id: `run:${sha[1]}:1:job:${sha[1]}00` }] satisfies Row[];
    const jobs = /actions\/runs\/(\d+)\/jobs/.exec(path);
    assert.ok(jobs, `unexpected read ${path}`);
    return [{ id: Number(`${jobs[1]}00`), name: "light-gates", conclusion: "success" }, { id: 1, name: "coverage-shard (24/24)", conclusion: "success" },
      { id: 2, name: "coverage-ratchet", conclusion: "failure" },
      ...Object.keys(runs.find((run) => run.id === Number(jobs[1]))!.shards ?? {}).map((name, i) => ({ id: Number(`${jobs[1]}1${i}`), name, conclusion: "failure" }))];
  };
  return {
    calls,
    clock: fixedClock(NOW),
    download: async () => "",
    readJson: async (args: string[]) => { calls.push(args[1]!); return answer(args[1]!); },
    readLines: async (args: string[], onLine: (line: string) => void) => {
      calls.push(args[1]!);
      const job = /actions\/jobs\/(\d+)\/logs/.exec(args[1]!)![1]!;
      const run = runs.find((candidate) => job.startsWith(String(candidate.id)))!;
      const log = logs[job] ?? (job.endsWith("00") ? rulesLog : Object.values(run.shards!)[Number(job.slice(-1))]!);
      if (log instanceof Error) throw log;
      log.forEach(onLine);
    },
  };
}

function gardenFixture(t: TestContext, list = listText({})) {
  const repo = gitRepo({ kind: "recent-red-garden" });
  t.after(() => repo.cleanup());
  const suites = [COUNT_SUITE, UNIT_SUITE, OTHER_SUITE];
  for (const dir of ["scripts", "test/ci", "state"]) mkdirSync(join(repo.dir, dir), { recursive: true });
  for (const suite of suites) writeFileSync(join(repo.dir, suite), "export {};\n");
  for (const path of ["scripts/test-tier-manifest.json", "scripts/test-tier-coverage-manifest.json"]) {
    writeFileSync(join(repo.dir, path), JSON.stringify({ thresholdMs: 5000, files: Object.fromEntries(suites.map((suite) => [suite, 100])) }));
  }
  writeFileSync(join(repo.dir, RECENT_RED_SUITES_PATH), list);
  return { root: repo.dir, stateDir: join(repo.dir, "state") };
}

const WEEK: FixtureRun[] = [
  { id: 71, branch: "run-W1-T1-1", conclusion: "success", rules: "failure" }, // red only in a tree-wide suite: the run still concludes success
  { id: 72, branch: "run-W1-T2-1", conclusion: "failure", rules: "failure", shards: { "coverage-shard (3/24)": shardLog(UNIT_SUITE), "coverage-shard (9/24)": shardLog(COUNT_SUITE) } },
  { id: 73, branch: "run-W1-T2-1", conclusion: "failure", shards: { "coverage-shard (3/24)": shardLog(UNIT_SUITE) } }, // the same branch again
  { id: 74, branch: "run-W1-T3-1", conclusion: "success" },
  // Cancelled after its rule-checks had failed: that failure counts, and a shard the cancel cut off does not.
  { id: 75, branch: "run-W1-T4-1", conclusion: "cancelled", rules: "failure", shards: { "coverage-shard (3/24)": shardLog(OTHER_SUITE) } },
  { id: 76, branch: "run-W1-T5-1", conclusion: "", status: "in_progress" },
  { id: 77, branch: "run-W1-T6-1", conclusion: "failure", daysAgo: 8, shards: { "coverage-shard (3/24)": shardLog(OTHER_SUITE) } },
];

test("W1-T17921 criterion 4: the gardener counts distinct branches and proposes nothing when the suites are unchanged", async (t) => {
  const { root, stateDir } = gardenFixture(t);
  const probe = await loadTestManifestProbe(REPO_ROOT);
  const landed: GardenLandOpts[] = [];
  const deps = (now = NOW) => ({ stateDir, repoRoot: root, log: () => {}, seed: 1, clock: fixedClock(now), prState: () => "merged" as const,
    openWorkspace: () => ({ root, land: (opts: GardenLandOpts) => { landed.push(opts); return `https://github.com/acme/remudero/pull/${landed.length}`; }, dispose: () => {} }) });

  // The daemon's own two calls, in its order: the hourly evidence read, then the pass.
  const io = actionsApi(WEEK);
  const feed = await refreshTestManifestProposalAsync("acme", "remudero", stateDir, io);
  assert.deepEqual(feed.reds, { read: 5, runs: 5 }, "the five finished runs of the week were read");
  assert.match(io.calls.find((path) => path.includes("event=pull_request"))!, /^repos\/acme\/remudero\/actions\/workflows\/ci\.yml\/runs\?.*&created=%3E%3D2026-12-15T12%3A00%3A00\.000Z$/);
  const pass = await runGardenAsync(testGardenSpec(deps(), probe), deps());
  assert.deepEqual(pass.plan?.acting, ["list-recent-reds"]);
  assert.equal(landed.length, 1);
  assert.deepEqual(landed[0]!.paths, [RECENT_RED_SUITES_PATH]);
  assert.deepEqual(readRecentRedSuites(root), { suites: { [COUNT_SUITE]: 3, [UNIT_SUITE]: 1 } }, "the preflight reads the counts the gardener wrote");
  assert.match(landed[0]!.body, /proof: grep: "as_of": "2026-12-22" in scripts\/recent-red-suites\.json/);
  assert.match(landed[0]!.body, /proof: grep: "test\/a-count-suite\.test\.ts": 3 in scripts\/recent-red-suites\.json/);
  assert.match(readFileSync(join(root, RECENT_RED_SUITES_PATH), "utf8"), /"as_of": "2026-12-22"/);

  // A later run raises a count on a third branch. The set of suites is the same, so nothing is proposed.
  const later = actionsApi([{ id: 81, branch: "run-W1-T9-1", conclusion: "success", rules: "failure" }, ...WEEK]);
  assert.deepEqual((await refreshTestManifestProposalAsync("acme", "remudero", stateDir, later)).reds, { read: 1, runs: 6 });
  assert.equal(later.calls.filter((path) => path.includes("/sha7")).length, 0, "a run once read is never read again");
  const inventory = (changedAt?: number, now = NOW) => testGardenInventory(root, stateDir, probe, { clock: fixedClock(now), manifestChangedAtMs: () => changedAt }).candidates;
  const next = NOW + 2 * DURATION_ADOPTION_CADENCE_MS;
  assert.deepEqual(inventory(undefined, next), [], "nothing holds the list back by then: the unchanged suites alone propose nothing");
  assert.deepEqual((await runGardenAsync(testGardenSpec(deps(next), probe), deps(next))).plan?.actions ?? [], []);
  assert.equal(landed.length, 1);

  // A suite that leaves the list is a change; so is a new one, and either waits out the day since the last draft or landing.
  writeFileSync(join(root, RECENT_RED_SUITES_PATH), listText({ [COUNT_SUITE]: 1, [UNIT_SUITE]: 1, [OTHER_SUITE]: 4 }));
  assert.deepEqual(inventory(), [], "a second list is not drafted on the same day, whatever became of the first PR");
  const tomorrow = NOW + DURATION_ADOPTION_CADENCE_MS;
  assert.deepEqual(inventory(tomorrow - 3_600_000, tomorrow), [], "nor within a day of the list's last change on main");
  const dropped = inventory(undefined, tomorrow);
  assert.deepEqual(dropped.map((a) => [a.edit.key, a.edit.to]), [[COUNT_SUITE, 4], [UNIT_SUITE, 1], [OTHER_SUITE, 0]]);
  const apply = () => testGardenSpec(deps(), probe).apply(deps().openWorkspace(), { actions: dropped, acting: ["list-recent-reds"] }, {});
  assert.ok(apply());
  assert.deepEqual(readRecentRedSuites(root), { suites: { [COUNT_SUITE]: 4, [UNIT_SUITE]: 1 } });
  assert.equal(apply(), undefined, "a tree that already lists these suites drafts nothing");
  assert.deepEqual(inventory(undefined, NOW + 2 * RECENT_RED_WINDOW_MS), [], "a week with nothing read is not a week with nothing red");
});

test("a run whose change broke most suites lists none of them, and a suite it shares with other branches keeps their count", () => {
  const many = Array.from({ length: RECENT_RED_RUN_MOST_SUITES + 1 }, (_, i) => `test/broken-${i}.test.ts`);
  const at = fixedClock(NOW).iso();
  const wide = { runId: 1, branch: "run-W1-T1-1", at, suites: many };
  const usual = { runId: 2, branch: "run-W1-T2-1", at, suites: many.slice(0, 1) };
  assert.deepEqual(recentRedSuites([wide], many, NOW), {}, "the broken change says nothing about a suite");
  assert.deepEqual(recentRedSuites([wide, usual], many, NOW), { [many[0]!]: 1 }, "the other branch's failure still counts, and only that one");
  assert.equal(Object.keys(recentRedSuites([{ ...wide, suites: many.slice(1) }], many, NOW)).length, RECENT_RED_RUN_MOST_SUITES,
    "a run at the limit is an ordinary run");
});

test("the red-suite read is bounded, resumes after a failed read, and passes over a log GitHub deleted", async (t) => {
  const { root, stateDir } = gardenFixture(t);
  const passed = Array.from({ length: 150 }, (_, i): FixtureRun => ({ id: 1000 - i, branch: `run-W1-T${i}-1`, conclusion: "success" }));
  const busy = actionsApi(passed);
  assert.deepEqual(await refreshRecentRedRunsAsync("acme", "remudero", stateDir, busy), { read: RECENT_RED_READS_PER_REFRESH - 1, runs: RECENT_RED_READS_PER_REFRESH - 1 });
  assert.equal(busy.calls.length, RECENT_RED_READS_PER_REFRESH);
  for (let hour = 0; hour < 2; hour++) await refreshRecentRedRunsAsync("acme", "remudero", stateDir, busy);
  assert.equal(readRecentRedRuns(stateDir).length, 150, "later hours work off the rest, past the first page");

  rmSync(recentRedRunsPath(stateDir));
  const failure = new Error("Command failed: gh api\ngh: Bad Gateway (HTTP 502)");
  const cut = actionsApi(WEEK, { 7210: failure });
  await assert.rejects(refreshRecentRedRunsAsync("acme", "remudero", stateDir, cut), (error) => error === failure);
  assert.deepEqual(readRecentRedRuns(stateDir).map((run) => run.runId), [71], "the run read before it is kept");
  const gone = Object.assign(new Error("Command failed: gh api"), { stderr: "gh: Not Found (HTTP 404)" });
  await refreshRecentRedRunsAsync("acme", "remudero", stateDir, actionsApi(WEEK, { 7210: gone }));
  assert.deepEqual(readRecentRedRuns(stateDir).find((run) => run.runId === 72)!.suites, [COUNT_SUITE]);
  // A hung file leaves only the judge's verdict, and a rule-checks launcher that was cut off leaves only its per-suite line.
  rmSync(recentRedRunsPath(stateDir));
  await refreshRecentRedRunsAsync("acme", "remudero", stateDir, actionsApi(WEEK.slice(0, 2), {
    7100: rulesLog.slice(0, -1),
    7210: stamped([`test-judge: NODE --TEST RUN FAILED (status 1): # fail 1. 1/1 file(s) reported, # tests 4, # fail 1. Last test started: ${UNIT_SUITE} > a title. Slowest file: 9 s`]),
    7211: stamped([`test-judge: NODE --TEST RUN FAILED (status 1): # fail 1. 9/12 file(s) reported, # tests 90, # fail 1. Last test started: ${OTHER_SUITE} > a title.`]) }));
  assert.deepEqual(readRecentRedRuns(stateDir).map((run) => run.suites), [[COUNT_SUITE], [COUNT_SUITE, UNIT_SUITE]]);
  await assert.rejects(refreshRecentRedRunsAsync("acme", "remudero", stateDir, { readJson: async () => ({ message: "Bad credentials" }) }), /GitHub returned no list for/);

  // A tree without the file lists nothing, so its first list is every red suite.
  rmSync(join(root, RECENT_RED_SUITES_PATH));
  const first = testGardenInventory(root, stateDir, await loadTestManifestProbe(REPO_ROOT), { clock: fixedClock(NOW), manifestChangedAtMs: () => undefined }).candidates;
  assert.deepEqual(first.map((a) => a.edit.key), [COUNT_SUITE, UNIT_SUITE]);
});

test("the red-suite read shells out through the default GitHub transports", async (t) => {
  const { root, stateDir } = gardenFixture(t);
  const shim = ghShim([
    { when: "check-runs?check_name=rule-checks", stdout: "[]" },
    { when: "actions/runs/501/jobs", stdout: '[{"id":9001,"name":"test-slow-shard (1/4)","conclusion":"failure"}]' },
    { when: "actions/jobs/9001/logs", stdout: shardLog(UNIT_SUITE).join("\n") },
    { when: "event=pull_request", stdout: JSON.stringify([{ id: 501, status: "completed", conclusion: "failure", head_branch: "run-W1-T1-1",
      head_sha: "abc", created_at: new Date().toISOString() }]) },
    { when: "event=push", stdout: "[]" },
  ]);
  const before = Object.fromEntries(["PATH", "RMD_GH_TRANSPORT_FLOOR", "RMD_GH_CACHE_HOME"].map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(shim.dir, { recursive: true, force: true });
  });
  Object.assign(process.env, { PATH: `${shim.dir}:${before.PATH ?? ""}`, RMD_GH_TRANSPORT_FLOOR: "advisory", RMD_GH_CACHE_HOME: root });
  assert.deepEqual((await refreshTestManifestProposalAsync("acme", "remudero", stateDir)).reds, { read: 1, runs: 1 });
  assert.deepEqual(readRecentRedRuns(stateDir).map((run) => [run.branch, run.suites]), [["run-W1-T1-1", [UNIT_SUITE]]]);
});

test("a recently red suite has its turn even when the suites nearest the change fill the budget alone", () => {
  const under = (narrow: string[], recentRed: Record<string, number>): Subset =>
    fittingSubset(ALL, { files: COSTS }, { budgetMs: 900_000 }, { changed: [CHANGED], narrow, recentRed });
  assert.deepEqual(under(CHEAP, {}).ran, [CHANGED, ...CHEAP.slice(0, 4)].sort(), "control: the nearest suites alone are over the budget");
  assert.deepEqual(under(CHEAP, { [RED]: 6 }).ran, [CHANGED, ...CHEAP.slice(0, 3), RED].sort());
  // One of the nearest suites that is also recently red goes before its cheaper neighbours.
  assert.ok(under([...CHEAP, RED], { [RED]: 6 }).ran.includes(RED));
  assert.ok(!under([...CHEAP, RED], {}).ran.includes(RED));

  // Over the real list and the real durations, with every other suite as near as the next.
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/test-tier-manifest.json"), "utf8"));
  const { suites: reds } = readRecentRedSuites(REPO_ROOT) as { suites: Record<string, number> };
  const near = Object.keys(manifest.files), ran = (recentRed: Record<string, number>) =>
    (fittingSubset(near, manifest, { budgetMs: 900_000 }, { narrow: near, recentRed }) as Subset).ran.filter((suite) => reds[suite]! > 0).length;
  assert.ok(ran(reds) > ran({}), `${ran(reds)} recently red suites run, ${ran({})} without the list`);
});

test("a recently red suite that no import leads to joins an ordinary selection that is over budget", (t) => {
  const floor = ALL.filter((suite) => suite !== RED);
  const { runs, receipt } = preflight(t, checkout(t, { list: listText({ [RED]: 2, "test/since-deleted.test.ts": 9 }) }), [], floor);
  assert.deepEqual(runs, [[CHANGED, ...CHEAP.slice(0, 3), RED].sort()]);
  assert.deepEqual([receipt.selection, receipt.recentRed], ["over-capacity", { listed: 2, ran: 1 }]);
  assert.deepEqual(receipt.tiered.skipped, CHEAP.slice(3), "only the selection's own suites are named as left to CI");
  assert.deepEqual(preflight(t, checkout(t, { list: listText({}) }), [], floor).runs, [[CHANGED, ...CHEAP.slice(0, 4)].sort()], "control: only a listed suite joins");
});

test("invariant:author-budget-unchanged — changed suites run first, narrow ones give up at most a quarter, and the planned cost never passes the budget", () => {
  const suites = Array.from({ length: 90 }, (_, i) => `test/s${String(i).padStart(3, "0")}.test.ts`);
  const manifest = { files: Object.fromEntries(suites.map((suite, i) => [suite, 900 + (i * 7919) % 60_000])) };
  const price = (some: string[]): number => some.reduce((sum, suite) => sum + priceSelection([suite], manifest).costMs, 0);
  const changed = suites.slice(0, 4), narrow = suites.slice(20, 40);
  const recentRed = Object.fromEntries(suites.filter((_, i) => i % 3 === 0).map((suite, i) => [suite, 1 + i % 5]));
  let reordered = 0, gaveUp = 0;
  for (const budgetMs of [0, 1_000, 60_000, 400_000, 900_000, 1_600_000, 3_000_000, Number.MAX_SAFE_INTEGER]) {
    const today = fittingSubset(suites, manifest, { budgetMs }, { changed, narrow }) as Subset;
    const now = fittingSubset(suites, manifest, { budgetMs }, { changed, narrow, recentRed }) as Subset;
    const some = (subset: Subset, of: string[]) => subset.ran.filter((suite) => of.includes(suite));
    assert.deepEqual(some(now, changed), some(today, changed), `the changed suites that run at ${budgetMs} ms are the same`);
    const lost = some(today, narrow).filter((suite) => !now.ran.includes(suite));
    // Whole suites are given up, so the last one may reach past the quarter.
    assert.ok(price(lost.slice(1)) <= budgetMs / 4, `narrow suites worth ${price(lost)} ms were given up of ${budgetMs} ms`);
    if (lost.length > 0) gaveUp++;
    assert.equal(now.costMs, price(now.ran));
    assert.ok(now.costMs <= budgetMs, `${now.costMs} ms planned in ${budgetMs} ms`);
    assert.deepEqual([...now.ran, ...now.skipped].sort(), suites, "every suite runs here or is left to CI");
    const { ran } = fittingSubset(suites, manifest, { budgetMs }, { changed, narrow, recentRed, includeRest: false }) as Subset;
    assert.ok(price(ran.filter((suite) => !changed.includes(suite) && !narrow.includes(suite))) <= budgetMs / 4, "the red suites keep to a quarter");
    if (now.ran.join() !== today.ran.join()) reordered++;
  }
  assert.ok(reordered > 0 && gaveUp > 0, "control: the list did change what runs at some budget, and took from the narrow suites");
});
