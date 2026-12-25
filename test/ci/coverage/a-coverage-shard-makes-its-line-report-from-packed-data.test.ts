import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T17155: after the last test, Node source-mapped every raw report serially to write the shard's lcov, and the
// shard then source-mapped the same reports again to pack them. With RMD_COVERAGE_PACKED set, the wrapper runs the
// tests without Node's report, packs once, and reads the lcov back from the pack. Each case below runs the shipped
// wrapper, with the flags of ci.yml's coverage step, over a small repository whose coverage is really recorded.

const WRAPPER = join(REPO_ROOT, "scripts", "test-with-retry.mjs");
const MERGER = join(REPO_ROOT, "scripts", "coverage-merge-ratchet.mjs");
const TSX = import.meta.resolve("tsx");

const ALPHA = [
  "export interface Shape { n: number }", //            1
  "export function used(s: Shape): number {", //        2
  "  return s.n + 1;", //                               3
  "}", //                                               4
  "export function unused(s: Shape): number {", //      5
  "  const twice = s.n * 2;", //                        6
  "  return twice;", //                                 7
  "}", //                                               8
  "",
].join("\n");
/** Loaded through tsx's CommonJS transform in the test and by plain node in a child, so the merge sees two shapes of
 *  it. That transform gives each export an accessor with the function's own name, which Node merges with the function. */
const BOTH = [
  "export const limit = 3;", //                         1
  "", //                                                2
  "export function called(n) {", //                     3
  "  return n > limit;", //                             4
  "}", //                                               5
  "", //                                                6
  "export function neverCalled(n) {", //                7
  "  const halved = n / 2;", //                         8
  "  return halved;", //                                9
  "}", //                                              10
  "",
].join("\n");

const suite = (body: string) => [
  'import { test } from "node:test";',
  'import { spawnSync } from "node:child_process";',
  'import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";',
  'import { tmpdir } from "node:os";',
  'import { join } from "node:path";',
  'import { pathToFileURL } from "node:url";',
  'import { used } from "#fixture/alpha.ts";',
  'import { createRequire } from "node:module";',
  'const { called } = createRequire(import.meta.url)("#fixture/both.mjs");',
  'const raw = process.env.NODE_V8_COVERAGE ?? "";',
  body,
  "",
].join("\n");

const ONE = suite([
  'test("one", () => {',
  '  if (process.env.RMD_COVERAGE_PACKED !== undefined) throw new Error("a test that runs the wrapper would inherit the shard\'s setting");',
  '  if (used({ n: 1 }) !== 2 || called(1)) throw new Error("alpha or both is wrong");',
  '  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(pathToFileURL("src/both.mjs").href)}); m.called(9);`], { encoding: "utf8" });',
  "  if (child.status !== 0) throw new Error(child.stderr);",
  "});",
].join("\n"));
const TWO = suite('test("two", () => { if (!called(9)) throw new Error("both is wrong"); });');
/** Writes a module with a source map, loads it, and deletes the map's source: `where` says in or out of the tree. */
const deletesItsSource = (where: string) => suite([
  'test("deletes", async () => {',
  `  const dir = ${where};`,
  '  mkdirSync(dir, { recursive: true });',
  '  const gone = pathToFileURL(join(dir, "gone.ts")).href;',
  '  const map = Buffer.from(JSON.stringify({ version: 3, sources: [gone], names: [], mappings: "AAAA" })).toString("base64");',
  '  writeFileSync(join(dir, "gone.ts"), "export const a = 1;\\n");',
  '  writeFileSync(join(dir, "made.mjs"), `export const a = 1;\\n//# sourceMappingURL=data:application/json;base64,${map}\\n`);',
  '  const child = spawnSync(process.execPath, ["--enable-source-maps", join(dir, "made.mjs")], { encoding: "utf8" });',
  "  if (child.status !== 0) throw new Error(child.stderr);",
  '  rmSync(join(dir, "gone.ts"));',
  "});",
].join("\n"));
/** What a killed child leaves behind: an empty report and one cut part-way. The two large good reports sort before
 *  them, so the first pack has already written a full 64 MiB chunk when it fails. */
const KILLED = suite([
  'test("killed", () => {',
  '  const functions = [{ functionName: "f".repeat(40 * 2 ** 20), isBlockCoverage: false, ranges: [{ startOffset: 0, endOffset: 1, count: 1 }] }];',
  '  const large = JSON.stringify({ result: [{ scriptId: "1", url: pathToFileURL("src/both.mjs").href, functions }] });',
  '  for (const pid of [99801, 99802]) writeFileSync(join(raw, `coverage-${pid}-1797000000000-0.json`), large);',
  '  writeFileSync(join(raw, "coverage-99901-1797000000000-0.json"), "");',
  '  writeFileSync(join(raw, "coverage-99902-1797000000000-0.json"), \'{"result":[{"scriptId":"1","url":"file:///x\');',
  "});",
].join("\n"));

interface Shard { dir: string; code: number | null; output: string; lcov: string; packed: string }

/** Run the shipped wrapper over a fixture repository, as ci.yml's coverage step does. */
function shard(files: Record<string, string>, t: { after(fn: () => void): void }, env: Record<string, string> = { RMD_COVERAGE_PACKED: "coverage/packed" }): Shard {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rmd-w1t17155-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ["src", "test", "coverage/raw"]) mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{ "name": "fixture", "type": "module", "imports": { "#fixture/*": "./src/*" } }\n');
  copyFileSync(join(REPO_ROOT, ".nvmrc"), join(dir, ".nvmrc"));
  writeFileSync(join(dir, "src", "alpha.ts"), ALPHA);
  writeFileSync(join(dir, "src", "both.mjs"), BOTH);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, "test", `${name}.test.ts`), text);
  const run = spawnSync(process.execPath, [WRAPPER, "--coverage-first-pass", "coverage/raw",
    process.execPath, "--enable-source-maps", "--experimental-test-coverage", "--test-coverage-exclude=test/**",
    "--test-reporter=tap", "--test-reporter-destination=stderr", "--test-reporter=lcov", "--test-reporter-destination=coverage/lcov.info",
    "--test", "--import", TSX, ...Object.keys(files).map((name) => `test/${name}.test.ts`)],
  { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, GITHUB_STEP_SUMMARY: "", ...env } });
  const lcovPath = join(dir, "coverage", "lcov.info");
  return { dir, code: run.status, output: `${run.stdout}\n${run.stderr}`, lcov: existsSync(lcovPath) ? readFileSync(lcovPath, "utf8") : "", packed: join(dir, "coverage", "packed") };
}

function merger(dir: string, ...args: string[]): void {
  const run = spawnSync(process.execPath, ["--expose-internals", MERGER, ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(run.status, 0, `${args[0]}: ${run.stderr}`);
}

/** `file:line` of every line an lcov text calls covered, in files of the fixture repository. */
function covered(lcov: string): string[] {
  let file = "";
  const lines: string[] = [];
  for (const line of lcov.split("\n")) {
    if (line.startsWith("SF:")) file = line.slice(3);
    const hit = /^DA:(\d+),(\d+)$/.exec(line);
    if (hit && Number(hit[2]) > 0 && !file.startsWith("../")) lines.push(`${file}:${hit[1]}`);
  }
  return lines.sort();
}

/** Raw report names, each with one that sorts the test's own process before the child it started. Real names sort by
 *  process id as text, so ids that pass 9999 swap the two, and which shape of a file the merge meets first decides
 *  what its combined ranges cover. The child ends first, so its report has the earlier time. */
function testProcessFirst(names: string[]): [string, string][] {
  const parts = names.map((name) => ({ name, pid: name.split("-")[1]!, at: Number(name.split("-")[2]) }));
  const ended = (pid: string) => Math.max(...parts.filter((part) => part.pid === pid).map((part) => part.at));
  const pids = [...new Set(parts.map((part) => part.pid))].sort((a, b) => ended(b) - ended(a));
  return parts.map(({ name, pid }) => [name, name.replace(/^coverage-\d+/, `coverage-${1000 + pids.indexOf(pid)}`)]);
}

/** `file:line` of every line one process of a packed shard ran, read from the pack's own records. */
function ranInOneProcess(dir: string, packed: string): Set<string> {
  const ran = new Set<string>();
  for (const name of readdirSync(packed).filter((file) => file.startsWith("coverage-hits-"))) {
    const chunk = JSON.parse(readFileSync(join(packed, name), "utf8")) as { hits: { url: string; hits: [number, number][] }[] };
    for (const { url, hits } of chunk.hits) {
      const file = url.split(`${dir}/`)[1]; // undefined for tsx's own modules, which no report names
      if (file !== undefined) for (const [line] of hits) ran.add(`${file}:${line}`);
    }
  }
  assert.ok(ran.size > 0, "the pack records the lines its processes ran");
  return ran;
}

test("W1-T17155 criterion 1: a coverage shard's line report comes from the data it packs, and Node builds none of its own", (t) => {
  const made = shard({ one: ONE }, t);
  assert.equal(made.code, 0, made.output);
  assert.doesNotMatch(made.output, /start of coverage report/, "Node printed a coverage report, so it built one");
  assert.match(made.output, /packed \d+ raw report\(s\), \d+ MB, and wrote coverage\/lcov\.info from the pack in [\d.]+ s/);
  assert.ok(readdirSync(made.packed).some((name) => name.startsWith("coverage-premapped-")), "the shard is packed");
  const lines = covered(made.lcov);
  assert.ok(lines.includes("src/alpha.ts:3"), "the line the test ran is covered");
  assert.ok(!lines.includes("src/alpha.ts:6"), "the line no test ran is not");
  assert.match(shard({ one: ONE }, t, {}).output, /start of coverage report/, "control: without the variable Node still builds its report");

  const workflow = parse(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, { steps: { name?: string; run?: string }[] }> };
  const steps = workflow.jobs["coverage-ratchet"]!.steps.map((step) => step.run ?? "");
  const run = steps.find((text) => text.includes("--coverage-first-pass coverage/raw"))!;
  assert.ok(run.indexOf("export RMD_COVERAGE_PACKED=coverage/packed\n") >= 0 &&
    run.indexOf("export RMD_COVERAGE_PACKED=") < run.indexOf("--coverage-first-pass"), "the shard's test step turns it on");
  assert.ok(steps.some((text) => text.includes("cp -R coverage/packed/. coverage-artifact/raw/")), "the shard ships that same pack");
});

test("W1-T17155 criterion 2: the final merge covers every line some process ran, as with Node's reports, and a shard report adds none that no process ran", (t) => {
  const shards = [shard({ one: ONE }, t), shard({ two: TWO }, t)];
  for (const made of shards) assert.equal(made.code, 0, made.output);
  // One directory, so both shards name the same files: the second shard's paths are the first's.
  const { dir } = shards[0]!;
  const reports = { packed: [] as string[], node: [] as string[] };
  const packs: string[] = [];
  const ran = new Set<string>();
  for (const [index, made] of shards.entries()) {
    const raw = join(dir, `raw-${index}`);
    mkdirSync(raw);
    for (const [name, ordered] of testProcessFirst(readdirSync(join(made.dir, "coverage", "raw")))) {
      writeFileSync(join(raw, ordered), readFileSync(join(made.dir, "coverage", "raw", name), "utf8").replaceAll(made.dir, dir));
    }
    const pack = join(dir, `pack-${index}`);
    merger(dir, "--premap-output", pack, raw);
    packs.push(pack);
    for (const line of ranInOneProcess(dir, pack)) ran.add(line);
    // The report the wrapper itself wrote; its paths are relative to the repository, so they hold in either shard.
    reports.packed.push(join(made.dir, "coverage", "lcov.info"));
    const copy = join(dir, `node-raw-${index}`), lcov = join(dir, `node-${index}.info`);
    cpSync(raw, copy, { recursive: true });
    const run = spawnSync(process.execPath, ["--expose-internals", WRAPPER, "--rebuild-coverage", copy, "--enable-source-maps",
      "--test-coverage-exclude=test/**", "--test-reporter=lcov", `--test-reporter-destination=${lcov}`], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    reports.node.push(lcov);
  }
  const final = (name: string, lcovs: string[]) => {
    merger(dir, "--output", join(dir, name), ...lcovs.flatMap((lcov) => ["--line-lcov", lcov]), ...packs);
    return covered(readFileSync(join(dir, name), "utf8"));
  };
  const withPacked = final("final-packed.info", reports.packed);
  const withNode = final("final-node.info", reports.node);
  assert.ok(withPacked.includes("src/alpha.ts:3") && withPacked.includes("src/both.mjs:4"), "control: the merge covers what the tests ran");
  assert.deepEqual([...ran].filter((line) => !withPacked.includes(line)), [], "every line some process ran is covered");
  assert.deepEqual(withNode.filter((line) => ran.has(line) && !withPacked.includes(line)), []);
  assert.deepEqual(reports.packed.flatMap((lcov) => covered(readFileSync(lcov, "utf8"))).filter((line) => !ran.has(line)), [],
    "a shard report covers only lines one process ran");
  merger(dir, "--output", join(dir, "process-lines.info"), "--process-lines", packs[0]!);
  const own = covered(readFileSync(join(dir, "process-lines.info"), "utf8"));
  assert.ok(own.includes("src/alpha.ts:3") && own.every((line) => ran.has(line)), "a report made from process lines keeps only those");
  merger(dir, "--output", join(dir, "combined.info"), packs[0]!);
  assert.notDeepEqual(covered(readFileSync(join(dir, "combined.info"), "utf8")).filter((line) => !ran.has(line)), [],
    "control: the combined ranges of the first shard do cover a line no process ran");
});

test("raw reports are merged test process first when their process ids pass 9999", () => {
  // The child is 10012 and its report is the earlier one; by name alone it would sort before 9998's.
  const ordered = testProcessFirst(["coverage-10012-1798178875289-0.json", "coverage-9998-1798178876919-1.json", "coverage-9998-1798178876934-0.json"]);
  assert.deepEqual(ordered.sort(([, a], [, b]) => (a < b ? -1 : 1)).map(([name]) => name),
    ["coverage-9998-1798178876919-1.json", "coverage-9998-1798178876934-0.json", "coverage-10012-1798178875289-0.json"]);
});

test("W1-T17155 criterion 3: bad raw reports and deleted fixtures are set aside as before, and an in-tree missing source or a failing test still fails the shard", (t) => {
  const killed = shard({ one: ONE, killed: KILLED }, t);
  assert.equal(killed.code, 0, killed.output);
  assert.match(killed.output, /^FLAKE-RETRY-RECOVERED: dropped unreportable coverage file\(s\) — .*99901.*99902.*truncated, kept in/m);
  assert.deepEqual(readdirSync(join(killed.dir, "coverage", "raw-unparseable")), ["coverage-99902-1797000000000-0.json"], "the truncated report is kept as evidence");
  assert.ok(covered(killed.lcov).includes("src/alpha.ts:3"), "the good reports still count");

  const fixture = shard({ one: ONE, deletes: deletesItsSource('mkdtempSync(join(tmpdir(), "rmd-w1t17155-gone-"))') }, t);
  assert.equal(fixture.code, 0, fixture.output);
  assert.match(fixture.output, /^FLAKE-RETRY-RECOVERED: dropped the source maps of deleted fixture module\(s\) outside the tree — .*made\.mjs/m);
  assert.ok(covered(fixture.lcov).includes("src/alpha.ts:3"));

  const inTree = shard({ one: ONE, deletes: deletesItsSource('join(process.cwd(), "src", "made")') }, t);
  assert.notEqual(inTree.code, 0, "a source missing inside the tree fails the shard");
  assert.equal(inTree.lcov, "", "and leaves no line report");

  // On its own: a second suite would still be writing its report into the folder this one removes.
  const lost = shard({ loses: suite('test("loses", () => { rmSync(raw, { recursive: true, force: true }); writeFileSync(raw, ""); });') }, t);
  assert.notEqual(lost.code, 0, "a shard whose raw reports cannot be read fails");
  assert.match(lost.output, /could not pack the raw coverage: /);

  const failing = shard({ one: ONE, fails: suite('test("fails", () => { throw new Error("red"); });') }, t);
  assert.notEqual(failing.code, 0, "a failing test fails the shard");
  assert.ok(covered(failing.lcov).includes("src/alpha.ts:3"), "and the gates still have its line report");
});
