/** @source-text-subject: runs the read-map shard's shell steps from coverage-nightly.yml. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";

// @ts-ignore the executable .mjs module has no declaration file.
import suiteResults, { keepPassingRecords, main, passingSuites } from "#scripts/build-read-map.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

interface Step { id?: string; name?: string; run?: string; if?: string; env?: Record<string, string> }

const steps = (parse(readFileSync(join(REPO_ROOT, ".github/workflows/coverage-nightly.yml"), "utf8")) as {
  jobs: Record<string, { steps: Step[] }>;
}).jobs["read-map-shards"]!.steps;
const RECORD = "Record the files each passing suite reads";
const KEEP = "Keep the passing suites' records";

const passing = (name: string) => `import { readFileSync } from "node:fs";\nimport { test } from "node:test";\n` +
  `test("${name}", () => { readFileSync("data.json", "utf8"); });\n`;
const SUITES: Record<string, string> = {
  "test/first-pass.test.ts": passing("first"),
  "test/second-pass.test.ts": passing("second"),
  "test/red.test.ts": `${passing("reads first")}test("then fails", () => { throw new Error("red"); });\n`,
  "test/red-in-helper.test.ts": `import { declare } from "#declare";\ndeclare();\n`,
  "test/red-at-load.test.ts": `throw new Error("the suite does not load");\n`,
};

/** A checkout holding `suites`, with this repository's own scripts, hooks and packages linked in. */
function checkout(t: TestContext, suites: Record<string, string>): string {
  const root = ownedFixtureDir(t, "read-map-shard").dir;
  mkdirSync(join(root, "test"));
  mkdirSync(join(root, "bin"));
  for (const path of ["scripts", "src", "node_modules", "test/setup"]) symlinkSync(join(REPO_ROOT, path), join(root, path));
  writeFileSync(join(root, "package.json"), '{"type":"module","imports":{"#declare":"./shared.ts"}}\n');
  writeFileSync(join(root, "data.json"), "{}\n");
  writeFileSync(join(root, "shared.ts"), 'import { test } from "node:test";\nexport const declare = () => test("declared elsewhere", () => { throw new Error("red"); });\n');
  for (const [path, text] of Object.entries(suites)) writeFileSync(join(root, path), text);
  // Only the shard selection is a stand-in: it would name this repository's own suites.
  writeFileSync(join(root, "bin", "node"), `#!/bin/bash\nif [ "$1" = scripts/test-tier-manifest.mjs ]; then\n  printf '%s\\n' ${
    Object.keys(suites).join(" ")}\nelse\n  exec "${process.execPath}" "$@"\nfi\n`, { mode: 0o755 });
  return root;
}

function runStep(root: string, name: string) {
  const step = steps.find((candidate) => candidate.name === name);
  assert.ok(step?.run, `coverage-nightly.yml has no step named ${name}`);
  const values: Record<string, string> = { "runner.temp": root, "github.workspace": root, "matrix.shard": "3" };
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: [join(root, "bin"), process.env.PATH].join(delimiter),
    GITHUB_STEP_SUMMARY: join(root, "summary"), GITHUB_OUTPUT: join(root, "output"), NODE_V8_COVERAGE: "" };
  for (const [key, value] of Object.entries(step.env ?? {})) {
    env[key] = value.replace(/\$\{\{ (\S+) \}\}/g, (_, expression: string) => values[expression]!);
  }
  // A test runner started inside a test answers for its parent unless this is cleared.
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run], { cwd: root, encoding: "utf8", env });
  assert.ifError(result.error);
  return result;
}

const recorded = (root: string): string[] => readdirSync(join(root, "read-map-records")).sort();

test("read map records criterion 1: a failing suite's record is dropped and the passing suites' records stay", (t) => {
  const root = checkout(t, SUITES);
  const shard = runStep(root, RECORD);
  assert.equal(shard.status, 1, `the shard keeps its own red result: ${shard.stderr}`);
  assert.match(shard.stdout, /^not ok \d+ - then fails$/m, "the log still shows the failing test");
  assert.ok(recorded(root).includes("test__red.test.ts.json"), `the red suite wrote a record: ${recorded(root).join(" ")}`);
  const { kept, dropped } = keepPassingRecords(join(root, "read-map-records"), join(root, "read-map-results.ndjson"));
  assert.equal(kept, 2);
  assert.deepEqual(dropped, ["test/red-at-load.test.ts", "test/red-in-helper.test.ts", "test/red.test.ts"]);
  assert.deepEqual(recorded(root), ["test__first-pass.test.ts.json", "test__second-pass.test.ts.json"]);
});

test("the reporter writes one row for each test file and one for the closing summary, and a half-written record is dropped by name", async (t) => {
  const file = (name: string) => join(process.cwd(), name);
  const events = [
    { type: "test:complete", data: { file: file("test/a.test.ts"), name: "a test", nesting: 0, details: { error: new Error("red") } } },
    { type: "test:summary", data: { file: file("test/a.test.ts"), success: false } },
    { type: "test:complete", data: { file: file("test/a.test.ts"), name: "test/a.test.ts", nesting: 0, details: { error: new Error("red") } } },
    { type: "test:complete", data: { file: file("test/b.test.ts"), name: "test/b.test.ts", nesting: 0, details: {} } },
    { type: "test:diagnostic", data: undefined },
    { type: "test:summary", data: { file: undefined, success: false } },
  ];
  let written = "";
  for await (const row of suiteResults((async function* () { yield* events; })())) written += row;
  assert.deepEqual(written.trim().split("\n").map((row) => JSON.parse(row)), [
    { suite: "test/a.test.ts", passed: false }, { suite: "test/b.test.ts", passed: true }, { finished: true, success: false },
  ]);
  const root = ownedFixtureDir(t, "read-map-half-written").dir;
  mkdirSync(join(root, "records"));
  writeFileSync(join(root, "records", "b.json"), JSON.stringify({ suite: "test/b.test.ts" }));
  writeFileSync(join(root, "records", "half-written.json"), '{"suite":"test/b');
  writeFileSync(join(root, "results"), written);
  assert.deepEqual(keepPassingRecords(join(root, "records"), join(root, "results")), { kept: 1, dropped: ["half-written.json"] });
});

test("read map records criterion 2: a red shard uploads what it kept and names what it dropped", (t) => {
  const root = checkout(t, { "test/first-pass.test.ts": SUITES["test/first-pass.test.ts"]!, "test/red.test.ts": SUITES["test/red.test.ts"]! });
  assert.equal(runStep(root, RECORD).status, 1);
  writeFileSync(join(root, "read-map-records", "half-written.json"), '{"suite":"test/fir');
  const keep = runStep(root, KEEP);
  assert.equal(keep.status, 0, keep.stderr);
  assert.equal(readFileSync(join(root, "output"), "utf8"), "upload=true\n");
  assert.match(readFileSync(join(root, "summary"), "utf8"),
    /kept the records of 1 passing suite\(s\) and dropped 2\.\n {2}- dropped `half-written\.json`\n {2}- dropped `test\/red\.test\.ts`\n/);
  assert.deepEqual(recorded(root), ["test__first-pass.test.ts.json"]);
  const at = (name: string) => steps.findIndex((step) => step.name === name);
  const upload = steps[at("Upload the passing shard's records")]!;
  assert.equal(steps[at(KEEP)]!.if, `\${{ !cancelled() && steps.${steps[at(RECORD)]!.id}.outcome != 'skipped' }}`, "it runs after a red test run too");
  assert.equal(upload.if, `\${{ !cancelled() && steps.${steps[at(KEEP)]!.id}.outputs.upload == 'true' }}`);
  assert.ok(at(RECORD) < at(KEEP) && at(KEEP) < at("Upload the passing shard's records"));
});

test("read map records criterion 3: a run with no readable outcome keeps no record", (t) => {
  const suite = "test/first-pass.test.ts";
  const record = JSON.stringify({ suite });
  const passed = JSON.stringify({ suite, passed: true });
  const summary = (success: boolean) => JSON.stringify({ finished: true, success });
  const outcomes: Array<[string, string | undefined, RegExp]> = [
    ["the test run never started", undefined, /ENOENT/],
    ["the test run ended early", `${passed}\n`, /ended before its summary/],
    ["the last line is cut off", `${passed}\n${summary(true).slice(0, -9)}`, /JSON/],
    ["a red run names no failing file", `${passed}\n${summary(false)}\n`, /no failure names a test file/],
  ];
  for (const [name, results, reason] of outcomes) {
    const root = ownedFixtureDir(t, "read-map-no-outcome").dir;
    mkdirSync(join(root, "records"));
    writeFileSync(join(root, "records", "test__first-pass.test.ts.json"), record);
    if (results !== undefined) writeFileSync(join(root, "results"), results);
    assert.equal(main(["--records", join(root, "records"), "--keep-passing", join(root, "results")],
      { GITHUB_OUTPUT: join(root, "output"), GITHUB_STEP_SUMMARY: join(root, "summary") }), 0, name);
    assert.equal(readFileSync(join(root, "output"), "utf8"), "upload=false\n", name);
    assert.match(readFileSync(join(root, "summary"), "utf8"), reason, name);
  }
  assert.deepEqual([...passingSuites(`${passed}\n${summary(true)}\n`)], [suite],
    "the same rows with a green summary do prove the suite passed");
});
