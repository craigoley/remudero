// W1-T17154. coverage-shard (3/16) of #22567 passed its 3,552 tests, then spent 17 minutes between node's exit and the
// coverage rebuild and was cancelled at its 49-minute limit. The repair searched the raw reports for deleted fixtures'
// source maps and then read them all again to drop what it found, looking for each of 547 scripts in every report.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error — plain .mjs, no declaration file.
import * as wrapper from "#scripts/test-with-retry.mjs";

const url = (path: string): string => pathToFileURL(path).href;
const cacheOf = (path: string): Record<string, unknown> =>
  (JSON.parse(readFileSync(path, "utf8")) as { "source-map-cache": Record<string, unknown> })["source-map-cache"];

/**
 * The coverage shard's wrapper over a real `node --test` run whose one test loads a mapped module from outside the
 * working directory, deletes it, and leaves `planted` more raw reports, each with its own deleted module. A preload
 * records every raw report the wrapper process itself reads, and how often.
 */
function runShard(t: Parameters<typeof ownedFixtureDir>[0], { planted = 0, truncated = false, env: extra = {} as Record<string, string> } = {}) {
  const dir = realpathSync(ownedFixtureDir(t, "one-read-repair").dir);
  const work = join(dir, "work");
  const gone = join(dir, "gone");
  const raw = join(work, "raw");
  const readLog = join(dir, "reads");
  mkdirSync(raw, { recursive: true });
  writeFileSync(readLog, "");
  writeFileSync(join(work, "source.mjs"), "export function covered() { return 1; }\n");
  writeFileSync(join(dir, "count-reads.mjs"), `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[2] === "--coverage-first-pass") {
  const real = fs.readFileSync;
  fs.readFileSync = (path, ...rest) => {
    if (/(?:^|\\/)raw\\/coverage-[^/]*\\.json$/.test(String(path))) fs.appendFileSync(${JSON.stringify(readLog)}, String(path) + "\\n");
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
}
`);
  const report = (n: number) => JSON.stringify({ result: [], "source-map-cache": { [url(join(gone, `planted-${n}.mjs`))]: { data: { sources: [url(join(gone, `planted-${n}.ts`))] } } } });
  for (let n = 1; n <= planted; n += 1) writeFileSync(join(raw, `coverage-${n}-1794859933719-${n}.json`), report(n));
  if (truncated) writeFileSync(join(raw, "coverage-4242-1794859933719-0.json"), '{"result":[{"url":"');
  const map = { version: 3, sources: [url(join(gone, "loaded.ts"))], names: [], mappings: "AAAA" };
  const module = `export const f = () => 1;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}\n`;
  writeFileSync(join(work, "fixture.test.mjs"), `import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
test("a suite that loads a mapped module and then deletes it", async () => {
  mkdirSync(${JSON.stringify(gone)}, { recursive: true });
  (await import(new URL("source.mjs", import.meta.url).href)).covered();
  writeFileSync(${JSON.stringify(join(gone, "loaded.mjs"))}, ${JSON.stringify(module)});
  (await import(${JSON.stringify(url(join(gone, "loaded.mjs")))})).f();
  rmSync(${JSON.stringify(gone)}, { recursive: true, force: true });
});
`);
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_STEP_SUMMARY: join(dir, "summary"), NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE ?? "" };
  for (const name of ["NODE_TEST_CONTEXT", "TEST_RETRY", "TEST_RETRY_BUDGET_SECONDS", "RMD_COVERAGE_HANG_MANIFEST"]) delete env[name];
  const run = spawnSync(process.execPath, ["--import", url(join(dir, "count-reads.mjs")), join(REPO_ROOT, "scripts/test-with-retry.mjs"),
    "--coverage-first-pass", "raw", process.execPath, "--enable-source-maps", "--experimental-test-coverage",
    "--test-reporter=tap", "--test-reporter-destination=stderr",
    "--test-reporter=lcov", "--test-reporter-destination=lcov.info", "--test", "fixture.test.mjs"],
  { cwd: work, env: { ...env, ...extra }, encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" });
  assert.ifError(run.error);
  const output = run.stdout + run.stderr;
  assert.match(output, /Could not report code coverage[^\n]*Cannot find '[^']*\.ts'/, `the first pass could not report\n${output}`);
  const reads = new Map<string, number>();
  for (const path of readFileSync(readLog, "utf8").split("\n").filter(Boolean)) reads.set(path, (reads.get(path) ?? 0) + 1);
  return { work, raw, code: run.status, output, reads };
}

test("W1-T17154 criterion 1: the wrapper reads each raw report once to repair a shard, however many deleted fixtures it drops", (t) => {
  const run = runShard(t, { planted: 12 });
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /^FLAKE-RETRY-RECOVERED: dropped the source maps of deleted fixture module/m, run.output);
  const reports = readdirSync(run.raw);
  assert.ok(reports.length >= 13, `positive control: the planted reports and the run's own (${reports.length})`);
  assert.equal(run.reads.size, reports.length, "every raw report was looked at");
  assert.deepEqual([...run.reads].filter(([, count]) => count !== 1), [], "and none was read twice");
  const line = /^test-with-retry: coverage repair read (\d+) raw report\(s\), \d+ MB, in \d+\.\d s and dropped (\d+) deleted fixture source map\(s\)$/m.exec(run.output);
  assert.ok(line, `the repair says what it read and how long that took\n${run.output}`);
  assert.equal(Number(line[1]), reports.length);
  assert.equal(Number(line[2]), 13);
  assert.match(readFileSync(join(run.work, "lcov.info"), "utf8"), /^SF:source\.mjs$/m, "and the lcov is rebuilt");
});

test("W1-T17154 criterion 2: the one read drops only deleted fixtures' source maps and keeps each changed report's original", (t) => {
  const dir = ownedFixtureDir(t, "one-read-drop").dir;
  const at = (name: string): string => url(join(dir, name));
  const inTree = url(join(REPO_ROOT, "src", "x.mjs"));
  writeFileSync(join(dir, "kept.ts"), "");
  const raw = join(dir, "raw");
  mkdirSync(raw);
  const name = (n: number): string => `coverage-${n}-1794859933719-${n}.json`;
  const report = (cache: Record<string, string[]>): string => JSON.stringify({ result: [{ url: at("a.mjs") }],
    "source-map-cache": Object.fromEntries(Object.entries(cache).map(([script, sources]) => [script, { data: { sources } }])) });
  const written = [
    report({ [at("a.mjs")]: [at("a.ts")], [at("b.mjs")]: [at("b.ts")], [at("kept.mjs")]: [at("kept.ts")] }),
    report({ [at("c.mjs")]: [at("kept.ts"), at("c.ts")], [inTree]: [at("a.ts")] }),
    // Nothing in this report says its source is gone: only node's own warning names the script.
    report({ [at("named.mjs")]: ["named.ts"] }),
    report({ [at("kept.mjs")]: [at("kept.ts")] }),
    `{"source-map-cache":{${JSON.stringify(at("a.mjs"))}:`,
    JSON.stringify({ result: [{ url: at("a.mjs") }] }),
  ];
  for (const [index, text] of written.entries()) writeFileSync(join(raw, name(index + 1)), text);
  const dropMaps = wrapper.dropFixtureSourceMaps as (rawDir: string, scripts: string[], drop?: { scripts?: string[]; reports?: number }) => string[];

  const drop: { scripts?: string[]; reports?: number } = {};
  assert.deepEqual(dropMaps(raw, [at("named.mjs")], drop).sort(), [1, 2, 3].map((n) => join(raw, name(n))), "the changed reports");
  assert.deepEqual([...drop.scripts!].sort(), ["a.mjs", "b.mjs", "c.mjs", "named.mjs"].map(at), "every deleted fixture, and the named one");
  assert.equal(drop.reports, 6);
  assert.deepEqual(Object.keys(cacheOf(join(raw, name(1)))), [at("kept.mjs")], "a map whose source exists is kept");
  assert.deepEqual(Object.keys(cacheOf(join(raw, name(2)))), [inTree], "and so is one for a script inside the tree");
  assert.deepEqual(Object.keys(cacheOf(join(raw, name(3)))), []);
  for (const n of [4, 5, 6]) assert.equal(readFileSync(join(raw, name(n)), "utf8"), written[n - 1], `report ${n} is untouched`);
  const evidence = `${raw}-missing-source`;
  assert.deepEqual(readdirSync(evidence).sort(), [1, 2, 3].map(name), "each changed report's original is kept beside them");
  for (const n of [1, 2, 3]) assert.equal(readFileSync(join(evidence, name(n)), "utf8"), written[n - 1]);

  assert.throws(() => dropMaps(raw, [at("a.mjs")]), SyntaxError, "a report that holds a named script and cannot be parsed still stops the repair");
});

test("W1-T17154 criterion 3: a truncated raw report is still named when the repair cannot save the shard", (t) => {
  const named = /^COVERAGE-REPORT-FAILED: coverage-4242-1794859933719-0\.json bytes=19 pid=4242 /m;
  const failed = runShard(t, { truncated: true });
  assert.notEqual(failed.code, 0, failed.output);
  assert.match(failed.output, named, "after a repair that fails");
  assert.doesNotMatch(failed.output, /FLAKE-RETRY-RECOVERED/);
  assert.equal(existsSync(`${failed.raw}-missing-source`), true, "positive control: the repair ran");

  const unretried = runShard(t, { truncated: true, env: { TEST_RETRY: "0" } });
  assert.notEqual(unretried.code, 0, unretried.output);
  assert.match(unretried.output, named, "when no repair may run");

  const declined = runShard(t, { truncated: true, env: { TEST_RETRY_BUDGET_SECONDS: "0.001" } });
  assert.notEqual(declined.code, 0, declined.output);
  assert.match(declined.output, /declined retry/, declined.output);
  assert.match(declined.output, named, "and when the budget leaves no time for one");
});

test("a repair's memory does not grow with the number of raw reports it has read", (t) => {
  const { dir } = ownedFixtureDir(t, "one-read-memory");
  // Each report names one file no other report does, as a fixture in its own temporary folder does. On 2026-12-16 the
  // repair kept a slice of each such name, and so every report's text: hosted shards died at their 4 GB heap limit.
  const pad = "x".repeat(4 * 2 ** 20);
  for (let n = 1; n <= 40; n += 1) {
    writeFileSync(join(dir, `coverage-${n}-1794859933719-${n}.json`),
      JSON.stringify({ result: [{ url: url(join(dir, "gone", `only-in-${n}.mjs`)), pad }], "source-map-cache": {} }));
  }
  const run = spawnSync(process.execPath, ["--max-old-space-size=80", "--input-type=module", "-e", `
    import { dropFixtureSourceMaps } from ${JSON.stringify(url(join(REPO_ROOT, "scripts/test-with-retry.mjs")))};
    const drop = {};
    dropFixtureSourceMaps(${JSON.stringify(dir)}, [], drop);
    console.log(JSON.stringify({ reports: drop.reports, bytes: drop.bytes }));`], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr.slice(0, 2_000));
  const read = JSON.parse(run.stdout) as { reports: number; bytes: number };
  assert.equal(read.reports, 40, "every report was read");
  assert.ok(read.bytes > 80 * 2 ** 20, "control: the reports together do not fit in the heap");
});
