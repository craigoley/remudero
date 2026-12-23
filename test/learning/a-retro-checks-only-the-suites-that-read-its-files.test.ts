import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { traceSuiteReads, traceThisProcess } from "#scripts/trace-suite-reads.mjs";
import { fixedClock } from "#src/lib/clock.js";
import { RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS, RETRO_READERS_CHECK_MS, runRetroPrepublishPreflight, type RetroPrepublishRunner } from "#src/lib/retro-preflight.js";
import { loadSuiteReads, recordHostedOutcome, recordSuiteReads, splitByReads } from "#src/lib/retro-suite-reads.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DAY = 24 * 60 * 60 * 1000;
const READER = "test/reads-the-plan.test.ts", OTHER = "test/reads-nothing.test.ts", NEW = "test/new.test.ts";
const SUITES = [NEW, OTHER, READER];
const provenance = { provider: "claude" as const, model: "architect", servedModel: null, effort: "high", sessionId: "retro-18382" };
type Row = Record<string, unknown>;

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** One line of the trace file, as scripts/trace-suite-reads.mjs writes it. */
const traced = (suite: string, ...reads: string[]): string => `${JSON.stringify({ suite, reads })}\n`;

/** A worktree whose list already knows READER and OTHER. NEW has never been traced. */
function worktree(t: TestContext): { root: string; list: string } {
  const root = ownedFixtureDir(t, "retro-suite-reads").dir;
  for (const suite of SUITES) put(root, suite, `// ${suite}\n`);
  put(root, "scripts/test-tier-manifest.json", JSON.stringify({ files: { [NEW]: 1_000, [OTHER]: 1_000, [READER]: 9_000 } }));
  const list = join(root, "state", "reads.json");
  put(root, "seed.ndjson", traced(READER, "MASTER-PLAN.md") + traced(OTHER, "docs/other.md"));
  recordSuiteReads(list, root, join(root, "seed.ndjson"), SUITES, 0);
  return { root, list };
}

async function check(root: string, list: string | undefined, opts: { diffClass?: string; fails?: string; changed?: string[]; unwritable?: boolean; prices?: Record<string, number> | false } = {}) {
  const batches: { suites: string[]; limitMs: number; args: string[] }[] = [];
  const rows: Row[] = [];
  let clock = 0;
  const run: RetroPrepublishRunner = (_command, args, options) => {
    const done = (stdout: string, status = 0) => ({ status, signal: null, stdout, stderr: "" });
    if (args.some((arg) => arg.startsWith("--list-plan-"))) return done(SUITES.join("\n"));
    if (args.includes("scripts/diff-class.mjs")) return done(`${opts.diffClass ?? "PLAN_ONLY"}\n`);
    const suites = args.filter((arg) => SUITES.includes(arg));
    batches.push({ suites, limitMs: options.totalBackstopMs!, args });
    clock += 1_000;
    if (options.env.RMD_SUITE_READS_FILE) writeFileSync(options.env.RMD_SUITE_READS_FILE, suites.map((s) => traced(s, "MASTER-PLAN.md")).join(""));
    if (opts.unwritable) put(root, "state", "a file where the list's directory should be");
    return suites.includes(opts.fails ?? "") ? done("not ok 1 - the draft broke a header\n# tests 1\n# fail 1\n", 1) : done("# tests 1\n# pass 1\n");
  };
  if (opts.prices !== undefined) put(root, "scripts/test-tier-manifest.json", opts.prices ? JSON.stringify({ files: opts.prices }) : "{");
  const result = await runRetroPrepublishPreflight({
    worktreePath: root, provenance, remotePrExisted: false, repair: async () => {}, regenerateHarnessArtifacts: () => {},
    log: (step, extra) => rows.push({ step, ...extra }), ...(list ? { suiteReadsPath: list } : {}),
    deps: { run, now: () => clock, changedFiles: async () => ({ files: opts.changed ?? ["MASTER-PLAN.md"] }), startHeartbeat: () => ({ stop: () => {} }),
      testSlot: { dir: join(root, "slots"), slots: 1, load: () => ({ cores: 3, load1: 0 }), memoryHeadroom: () => undefined, binaryExists: () => false, log: () => {} } },
  });
  return { result, batches, rows, verdict: rows.find((r) => /preflight_(passed|failed)$/.test(String(r.step)))! };
}

test("W1-T18382 criterion 1: the readers run first, a new suite runs too, and the rest is left to hosted CI, inside ten minutes", async (t) => {
  const { root, list } = worktree(t);
  const { result, batches, verdict } = await check(root, list);
  assert.equal(result.ok, true);
  assert.deepEqual(batches.flatMap((b) => b.suites).sort(), [NEW, READER]);
  assert.ok(batches[0]!.suites.includes(READER), "the reader is not behind the cheaper new suite");
  assert.equal(batches[0]!.limitMs, RETRO_READERS_CHECK_MS);
  assert.equal(RETRO_READERS_CHECK_MS, 10 * 60 * 1000);
  assert.deepEqual(result.leftToCi, [OTHER]);
  assert.deepEqual([verdict.suites_readers, verdict.suites_untraced, verdict.suites_not_readers], [1, 1, 1]);
  assert.deepEqual(verdict.suites_left_to_ci_names, [OTHER]);
  assert.deepEqual(loadSuiteReads(list)[NEW]!.reads, ["MASTER-PLAN.md"], "the run itself taught the list what the new suite reads");
  // With no price list the same suites run in one go, inside the same time.
  const unpriced = await check(root, list, { prices: false });
  assert.deepEqual(unpriced.batches.map((b) => [b.suites, b.limitMs]), [[[NEW, READER], RETRO_READERS_CHECK_MS]]);
  assert.deepEqual(unpriced.result.leftToCi, [OTHER]);
  // Nothing reads the changed file and nothing is new: a check always runs something.
  const none = await check(root, list, { changed: ["plan/unread.yaml"] });
  assert.deepEqual(none.batches.flatMap((b) => b.suites).sort(), SUITES);
});

test("W1-T18382 criterion 1: a long reader does not wait behind the shorter suites that may read nothing", async (t) => {
  for (const [prices, order] of [
    // One suite is short enough to measure the host with, so it goes first.
    [{ [NEW]: 1_000, [OTHER]: 100_000, [READER]: 200_000 }, [NEW, READER, OTHER]],
    // None is: the first in order measures it.
    [{ [NEW]: 50_000, [OTHER]: 100_000, [READER]: 200_000 }, [READER, NEW, OTHER]],
  ] as const) {
    const { root, list } = worktree(t);
    put(root, OTHER, "// edited since it was traced\n");
    const { batches } = await check(root, list, { prices });
    assert.deepEqual(batches.flatMap((b) => b.suites.toSorted((a, b) => prices[a as typeof NEW] - prices[b as typeof NEW])), order);
  }
});

test("W1-T18382 criterion 2: a suite counts as a non-reader only while its source and its trace are current", (t) => {
  const { root, list } = worktree(t);
  const split = (now: number) => splitByReads(root, SUITES, ["MASTER-PLAN.md"], loadSuiteReads(list), now);
  assert.deepEqual(split(DAY), { readers: [READER], unknown: [NEW], others: [OTHER] });
  assert.deepEqual(split(14 * DAY).others, [], "a two-week-old trace proves nothing");
  put(root, OTHER, "// now it reads the plan\n");
  assert.deepEqual(split(DAY).unknown, [NEW, OTHER]);
  assert.deepEqual(splitByReads(root, ["test/gone.test.ts"], ["MASTER-PLAN.md"], loadSuiteReads(list), 0).unknown, ["test/gone.test.ts"]);
  assert.deepEqual(splitByReads(root, [READER], ["MASTER-PLAN.md"], { [READER]: { sha256: "", reads: ["."], at: 0 } }, 0).readers, [READER]);
  for (const damaged of ["{", "[]", "null", '{"test/x.test.ts":{"reads":1}}']) {
    writeFileSync(list, damaged);
    assert.deepEqual(split(DAY).unknown, SUITES, "a damaged list makes every suite unknown, so every suite runs");
  }
});

test("W1-T18382 criterion 2: the recorder notes what each test file really opened", (t) => {
  const { dir } = ownedFixtureDir(t, "retro-suite-trace");
  for (const path of ["MASTER-PLAN.md", "docs/ORIENTATION.md", "plan/proposals.d/P1.yaml", "scripts/code.mjs"]) put(dir, path, "x\n");
  put(dir, "test/a.test.mjs", `import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs"; import { readFile } from "node:fs/promises"; import { test } from "node:test";
    test("reads", async () => { readFileSync("MASTER-PLAN.md"); await readFile(new URL("../docs/ORIENTATION.md", import.meta.url)); existsSync(Buffer.from("plan/proposals.d/P1.yaml"));
      readFileSync("scripts/code.mjs"); statSync("."); existsSync("/"); existsSync(""); copyFileSync("MASTER-PLAN.md", "copy.txt"); });\n`);
  put(dir, "test/b.test.mjs", 'import { readdirSync } from "node:fs"; import { test } from "node:test"; test("lists", () => { readdirSync("."); });\n');
  put(dir, "test/c.test.mjs", 'import { test } from "node:test"; test("reads nothing", () => {});\n');
  const suites = ["test/a.test.mjs", "test/b.test.mjs", "test/c.test.mjs"];
  const traceFile = join(dir, "trace.ndjson");
  const env: NodeJS.ProcessEnv = { ...process.env, RMD_SUITE_READS_ROOT: dir, RMD_SUITE_READS_FILE: traceFile, NODE_V8_COVERAGE: "" };
  delete env.NODE_TEST_CONTEXT;
  const ran = spawnSync(process.execPath, ["--require", join(REPO_ROOT, "scripts/trace-suite-reads.mjs"), "--test", ...suites], { cwd: dir, env, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const seen = readFileSync(traceFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { suite: string; reads: string[] })
    .sort((a, b) => (a.suite < b.suite ? -1 : 1));
  assert.deepEqual(seen.map(({ suite }) => suite), suites, "one line for each test file, none for the runner");
  assert.deepEqual(seen[0]!.reads.filter((r) => r !== "copy.txt"), ["MASTER-PLAN.md", "docs/ORIENTATION.md", "plan/proposals.d"]);
  assert.ok(seen[1]!.reads.includes("."), "listing the checkout reads everything");
  assert.ok(!seen[2]!.reads.some((read) => /^(MASTER-PLAN|docs|plan)/.test(read)));
  // The same wrapping in this process, on a copy of node's fs, passes every call through.
  const seenHere = new Set<string>();
  const api = { ...fs, promises: { ...fs.promises } };
  traceSuiteReads(dir, seenHere, api);
  assert.equal(api.readFileSync(join(dir, "MASTER-PLAN.md"), "utf8"), "x\n");
  assert.equal(api.realpathSync.native(join(dir, "docs/ORIENTATION.md")).endsWith("ORIENTATION.md"), true);
  api.existsSync(pathToFileURL(join(dir, "plan/proposals.d/P1.yaml")));
  api.existsSync(Buffer.from(join(dir, "scripts/code.mjs")));
  api.existsSync(dirname(dir));
  assert.throws(() => api.readFileSync(""));
  assert.deepEqual([...seenHere].sort(), ["MASTER-PLAN.md", "docs/ORIENTATION.md", "plan/proposals.d"]);
  const ends: (() => void)[] = [];
  const ownFile = join(dir, "own.ndjson");
  const own = { RMD_SUITE_READS_ROOT: dir, RMD_SUITE_READS_FILE: ownFile, NODE_TEST_CONTEXT: "child-v8" };
  for (const [off, entry] of [[{ ...own, NODE_TEST_CONTEXT: undefined }, "x"], [{ ...own, RMD_SUITE_READS_FILE: "" }, "x"], [own, undefined]] as const) {
    traceThisProcess(off, entry, api, (done) => ends.push(done));
  }
  assert.equal(ends.length, 0, "the runner itself and a run nobody asked to trace report nothing");
  const mine = { ...fs, promises: { ...fs.promises } };
  traceThisProcess(own, join(dir, suites[2]!), mine, (done) => ends.push(done));
  mine.readFileSync(join(dir, "MASTER-PLAN.md"));
  ends[0]!();
  assert.equal(readFileSync(ownFile, "utf8"), traced(suites[2]!, "MASTER-PLAN.md"));
  // Only suites the caller says passed are taken, and a missing trace changes nothing.
  const list = join(dir, "reads.json");
  recordSuiteReads(list, dir, traceFile, ["test/a.test.mjs"], 5);
  assert.deepEqual(Object.keys(loadSuiteReads(list)), ["test/a.test.mjs"]);
  recordSuiteReads(list, dir, join(dir, "no-trace"), suites, 9);
  assert.equal(loadSuiteReads(list)["test/a.test.mjs"]!.at, 5);
});

test("W1-T18382 criterion 3: a failed reader still stops the retro, and a source draft still runs every suite for the full hour", async (t) => {
  const { root, list } = worktree(t);
  const failed = await check(root, list, { fails: READER });
  assert.equal(failed.result.ok, false);
  assert.equal(failed.verdict.exit_class, "tests_failed");
  assert.deepEqual(loadSuiteReads(list)[READER]!.at, 0, "a failed run teaches nothing");
  for (const [path, diffClass] of [[list, "SOURCE"], [undefined, "PLAN_ONLY"]] as const) {
    const full = await check(root, path, { diffClass });
    assert.deepEqual(full.batches.flatMap((b) => b.suites).sort(), SUITES);
    assert.equal(full.batches[0]!.limitMs, RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS);
    assert.ok(!full.batches[0]!.args.includes("--require"));
    assert.equal("suites_readers" in full.verdict, false);
  }
});

test("W1-T18382 criterion 3: a list that cannot be written never changes the verdict, and a row says so", async (t) => {
  const { root } = worktree(t);
  const { result, rows } = await check(root, join(root, "slots-list", "x", "..", "..", "scripts", "test-tier-manifest.json", "reads.json"));
  assert.equal(result.ok, true);
  assert.ok(rows.some((row) => /ENOTDIR|EEXIST/.test(String(row.error))), JSON.stringify(rows));
});

test("W1-T18382 criterion 4: a suite hosted CI fails after the check left it out is logged and runs in the next check", async (t) => {
  const { root, list } = worktree(t);
  const rows: Row[] = [];
  const outcome = (ci: "green" | "red" | "timeout", readFailures: () => Promise<{ name: string; logTail: string }[]>) => recordHostedOutcome({ path: list, worktreePath: root,
    leftToCi: [OTHER], prUrl: "https://github.com/acme/remudero/pull/9", ci, readFailures, clock: fixedClock(DAY), log: (step, extra) => rows.push({ step, ...extra }) });
  await outcome("green", async () => assert.fail("a green verdict has no failure to read"));
  await outcome("red", async () => [{ name: "ci", logTail: `location: '/home/runner/work/remudero/remudero/${READER}:4:1'` }]);
  assert.deepEqual(rows.map((r) => r.missed_suites), [[], []], "a failure this check did run is no miss of the choice");
  assert.deepEqual(splitByReads(root, SUITES, ["MASTER-PLAN.md"], loadSuiteReads(list), DAY).others, [OTHER]);
  await outcome("red", async () => [{ name: "ci", logTail: `location: '/home/runner/work/remudero/remudero/${OTHER}:4:1'` }]);
  assert.deepEqual([rows[2]!.step, rows[2]!.ci, rows[2]!.failed_checks, rows[2]!.missed_suites], ["retro.hosted_outcome", "red", ["ci"], [OTHER]]);
  assert.ok((await check(root, list)).batches.flatMap((b) => b.suites).includes(OTHER));
  // A later trace that sees no read does not undo the lesson; a new version of the suite does.
  put(root, "again.ndjson", traced(OTHER, "docs/other.md"));
  recordSuiteReads(list, root, join(root, "again.ndjson"), SUITES, DAY);
  assert.ok(loadSuiteReads(list)[OTHER]!.reads.includes("."));
  put(root, OTHER, "// rewritten\n");
  recordSuiteReads(list, root, join(root, "again.ndjson"), SUITES, DAY);
  assert.deepEqual(loadSuiteReads(list)[OTHER]!.reads, ["docs/other.md"]);
  await outcome("red", async () => { throw new Error("HTTP 502"); });
  assert.equal(rows[3]!.unread, "HTTP 502");
  await outcome("timeout", async () => assert.fail("no verdict has no failure to read"));
  assert.match(String(rows[4]!.unread), /no verdict/);
  assert.ok(!rows.slice(3).some((row) => "missed_suites" in row), "unread is never logged as nothing missed");
});
