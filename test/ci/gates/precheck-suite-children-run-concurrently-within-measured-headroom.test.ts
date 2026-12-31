import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import * as slot from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { gitRepo } from "#test/helpers/git-repo.js";
// @ts-ignore executable gate module.
import * as precheck from "#scripts/census-precheck.mjs";

// @census-reads: none — the populations and runtime history are owned fixtures.
const SKILL = "test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts";
const SHARED = "test/shared.test.mjs";
const FIRST = "test/first.test.mjs";
const SECOND = "test/second.test.mjs";
const MEMBERS = [
  { testFile: SHARED, walks: ["docs/"], script: "census:shared" },
  { testFile: FIRST, walks: ["docs/"], structural: true, timeoutMs: 20000 },
  { testFile: SECOND, walks: ["docs/"], structural: true, timeoutMs: 25000 },
];
const POLICY = { floorMs: 1000, multiple: 4, remeasureMargin: 2 };
const PASS = "TAP version 13\nok 1 - reader\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";
const identity = { wrap: (file: string, args: string[]) => ({ file, args }) };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function capacity(load1: number, bytes: number | undefined) {
  return precheck.censusPrecheckWidth(async () => ({ ...slot,
    readHostLoad: () => ({ cores: 16, load1 }), readMemoryHeadroom: () => bytes,
    defaultTestSlots: (cores: number) => slot.defaultTestSlots(cores, {}),
  }));
}

const evaluate = (runSuites: unknown, concurrency?: unknown) => precheck.evaluateAdmittedCensusSuites({
  changed: ["docs/probe.md"], loadMembers: () => MEMBERS, runSuites, concurrency,
});

test("test/ci/gates/precheck-suite-children-run-concurrently-within-measured-headroom.test.ts: fresh load and memory size the separate child pool", async t => {
  const priorCoverage = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = "";
  t.after(() => { process.env.NODE_V8_COVERAGE = priorCoverage ?? ""; });
  const idle = await capacity(0, 8 * slot.TEST_FILE_PEAK_BYTES);
  assert.equal(idle.width, slot.testRunConcurrency({ cores: 16, load1: 0 }, slot.defaultTestSlots(16, {})));
  assert.ok(idle.width > 1);
  const limited = await capacity(0, 2 * slot.TEST_FILE_PEAK_BYTES);
  assert.equal(limited.width, 2);
  assert.equal(limited.memoryHeadroomMiB, 2 * slot.TEST_FILE_PEAK_BYTES / 1024 ** 2);
  for (const measured of [await capacity(100, 8 * slot.TEST_FILE_PEAK_BYTES), await capacity(0, undefined), await capacity(0, 0)]) {
    assert.equal(measured.width, 1);
  }
  const unreadable = await precheck.censusPrecheckWidth(async () => { throw new Error("module unavailable"); });
  assert.equal(unreadable.width, 1);
  assert.match(unreadable.reason, /module unavailable/);
  const live = await precheck.censusPrecheckWidth();
  assert.ok(Number.isInteger(live.width) && live.width >= 1, "the production producer reads this host");

  const { dir } = ownedFixtureDir(t, "precheck-child-pool");
  // The fixtures need only Node builtins and the production judge; keep its reporter and marker imports.
  const fixturePreloads = new Set([import.meta.resolve("tsx"), pathToFileURL(join(REPO_ROOT, "test/setup/tmp-hygiene.ts")).href]);
  const priority = { wrap: (file: string, args: string[]) => ({ file, args: args.filter((arg, index) =>
    !fixturePreloads.has(arg) && !(arg === "--import" && fixturePreloads.has(args[index + 1]))) }) };
  for (const file of [SKILL, SHARED, FIRST, SECOND]) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), file === SKILL ? 'import { test } from "node:test"; test("skill", () => {});' : `
      import { test } from "node:test";
      import { appendFileSync, readFileSync } from "node:fs";
      import { setTimeout } from "node:timers/promises";
      test("owned pool child", async () => {
        const event = type => appendFileSync("events", JSON.stringify({ type, file: ${JSON.stringify(file)} }) + "\\n");
        event("start");
        if (readFileSync("overlap", "utf8") === "yes") {
          for (let tries = 0; ; tries++) {
            const starts = readFileSync("events", "utf8").trim().split("\\n").map(JSON.parse).filter(e => e.type === "start");
            if (new Set(starts.map(e => e.file)).size >= 2) break;
            if (tries > 500) throw new Error("no sibling child started while this child was running");
            await setTimeout(20);
          }
        }
        await setTimeout(100);
        event("end");
      });
    `);
  }
  for (const measured of [await capacity(100, 8 * slot.TEST_FILE_PEAK_BYTES), limited]) {
    writeFileSync(join(dir, "events"), "");
    writeFileSync(join(dir, "overlap"), measured.width > 1 ? "yes" : "no");
    const started: string[][] = [];
    const found = await evaluate((files: string[], options = {}) => {
      started.push(files);
      return precheck.runCensusSuitesViaChildAsync({ root: dir, files, ...options, width: measured.width, priority, history: { path: null } });
    }, measured);
    assert.deepEqual(found, { violations: [], unmeasured: null });
    assert.deepEqual(started, [[SHARED, SKILL], [FIRST], [SECOND]], "the shared child and separate structural children retain their order");
    let active = 0, peak = 0;
    const events = readFileSync(join(dir, "events"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    for (const event of events) { active += event.type === "start" ? 1 : -1; peak = Math.max(peak, active); }
    assert.equal(active, 0);
    assert.equal(peak, measured.width, "real asynchronous native children overlap only within the measured width");
  }
});

test("W1-T11220 criterion 2: out-of-order groups retain isolated failures, time bounds and today's joined order", async () => {
  const concurrentCapacity = { width: slot.memoryTestConcurrency(3 * slot.TEST_FILE_PEAK_BYTES)! };
  const serialCapacity = { width: slot.testRunConcurrency({ cores: 16, load1: 100 }) };
  const outcomes = (files: string[]) => {
    if (files.includes(FIRST)) throw Object.assign(new Error("native step exceeded its bound"), { censusTimeBound: true });
    return files.filter(file => file !== SKILL);
  };
  const alone = evaluate(outcomes);
  const calls: Array<{ files: string[]; options: unknown }> = [];
  const completed: string[] = [];
  const concurrent = await evaluate(async (files: string[], options: unknown) => {
    calls.push({ files, options });
    await delay(files.includes(SHARED) ? 60 : files.includes(FIRST) ? 30 : 1);
    completed.push(files[0]);
    return outcomes(files);
  }, concurrentCapacity);
  assert.deepEqual(concurrent, alone);
  assert.deepEqual(completed, [SECOND, FIRST, SHARED]);
  assert.deepEqual(calls.map(call => call.options), [undefined, { timeoutMs: 20000 }, { timeoutMs: 25000 }]);
  assert.deepEqual(concurrent.violations, [
    `census-suite: ${SHARED} fails — run npm run census:shared`,
    `census-suite: ${SECOND} fails — run node --test --import tsx ${SECOND}`,
  ]);
  assert.equal(concurrent.unmeasured, `${FIRST}: native step exceeded its bound`);
  const ordered: string[] = [];
  assert.deepEqual(await evaluate(async (files: string[]) => { ordered.push(files[0]); return outcomes(files); }, serialCapacity), alone);
  assert.deepEqual(ordered, [SHARED, FIRST, SECOND]);
  const deferred = await evaluate(async (files: string[]) => {
    if (files.includes(FIRST)) throw Object.assign(new Error("platform-gated on darwin"), { censusPlatformDeferred: true });
    if (files.includes(SECOND)) throw new Error("could not spawn child");
    return [];
  }, concurrentCapacity);
  assert.deepEqual(deferred, { violations: [], unmeasured: `${SECOND}: could not spawn child`, deferred: ["platform-gated on darwin"] });
  const allUnmeasured = await evaluate(async (files: string[]) => {
    await delay(files.includes(SHARED) ? 20 : 1);
    throw new Error(`unavailable ${files[0]}`);
  }, concurrentCapacity);
  assert.equal(allUnmeasured.unmeasured, `unavailable ${SHARED}; ${FIRST}: unavailable ${FIRST}; ${SECOND}: unavailable ${SECOND}`);
});

function readerFixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "precheck-width-history");
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, FIRST), 'import { test } from "node:test"; test("reader", () => {});');
  return { root: dir, path: join(dir, "history.json") };
}

test("W1-T11220 criterion 3: runtime lines and history keys carry width and budgets use only that width", async t => {
  const { root, path } = readerFixture(t);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const serialKey = precheck.censusReaderHistoryKey(FIRST, undefined, 1);
  const parallelKey = precheck.censusReaderHistoryKey(FIRST, undefined, 2);
  assert.match(parallelKey, /width=2$/);
  assert.notEqual(serialKey, parallelKey);
  const legacyKey = serialKey.slice(0, serialKey.lastIndexOf("|"));
  writeFileSync(path, JSON.stringify({ version: 1, runs: { [serialKey]: [25], [legacyKey]: [25] } }));
  const drive = async (width: number, times: number[]) => {
    const bounds: number[] = [];
    const failing = await precheck.runCensusSuitesViaChildAsync({ root, files: [FIRST], width, priority: identity,
      readerRuntimePolicy: POLICY, history: { path, mode: "act" }, readContext: () => "same-input",
      now: () => times.shift()!, run: async (_file: string, _args: string[], options: { timeout: number }) => {
        bounds.push(options.timeout); return { status: 0, stdout: PASS };
      } });
    assert.deepEqual(failing, []);
    return bounds;
  };
  assert.deepEqual(await drive(2, [0, 9000, 9001, 9002, 18002]), [120000, 36000]);
  assert.deepEqual(precheck.readCensusReaderHistory(path).runs, { [serialKey]: [25], [legacyKey]: [25], [parallelKey]: [9000] });
  assert.deepEqual(await drive(2, [0, 9000]), [36000], "a same-width history qualifies once");
  assert.deepEqual(await drive(1, [0, 100]), [4000], "serial keeps its own median");
  const records = lines.filter(line => line.startsWith("census-reader-runtime: ")).map(line => JSON.parse(line.slice(line.indexOf(": ") + 2)));
  assert.deepEqual(records.map(record => record.width), [2, 2, 1]);
  assert.deepEqual(records.map(record => record.budgetSource), [undefined, "history", "history"]);
  const suiteHistory = { path, policy: POLICY };
  precheck.recordCensusReaderRuntime(path, precheck.censusSuiteChildHistoryKey([FIRST], undefined, 1), 25);
  assert.equal(precheck.censusSuiteChildBound({ files: [FIRST], suiteHistory, width: 1 }).ms, 4000);
  assert.equal(precheck.censusSuiteChildBound({ files: [FIRST], suiteHistory, width: 2 }).source, "backstop");
});

test("the main caller passes its measured width to every child's reader and suite runtime", async t => {
  const repo = gitRepo({ kind: "precheck-main-width", scope: t });
  mkdirSync(join(repo.dir, "docs"));
  writeFileSync(join(repo.dir, "docs/probe.md"), "base\n");
  repo.git("add", "."); repo.git("commit", "-qm", "base");
  const base = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "docs/probe.md"), "head\n");
  const concurrency = await capacity(0, 2 * slot.TEST_FILE_PEAK_BYTES);
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const widths: number[] = [];
  const code = await precheck.main(["--root", repo.dir, "--base", base], { concurrency, admitted: () => MEMBERS,
    runSuites: async (input: { width: number }) => { widths.push(input.width); return []; } });
  assert.equal(code, 0);
  assert.deepEqual(widths, [2, 2, 2]);
  assert.deepEqual(JSON.parse(lines.find(line => line.startsWith("census-precheck-width: "))!.split(": ")[1]), concurrency);
});

test("asynchronous native capture reports transport errors and signals independently", async t => {
  const { dir } = ownedFixtureDir(t, "precheck-async-errors");
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  await assert.rejects(() => precheck.runCensusSuitesViaChildAsync({ root: join(dir, "gone"), files: [FIRST], history: { path: null } }), /ENOENT/);
  await assert.rejects(() => precheck.runCensusSuitesViaChildAsync({ root: dir, files: [FIRST], history: { path: null },
    priority: { wrap: () => ({ file: process.execPath, args: ["-e", 'process.kill(process.pid, "SIGTERM")'] }) } }), /SIGTERM/);
});
