import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T17138: one shard's reports, translated in several processes and folded, are the corpus one process writes.
// The V8 reports are real: a small TypeScript module run under plain node (type stripping) and under tsx (source maps).

const MERGER = join(REPO_ROOT, "scripts", "coverage-merge-ratchet.mjs");
const PROBE = "w1-t17138-probe.ts";
const PROBE_SOURCE = [
  "export interface Shape {", "  size: number;", "}", "",
  "export const grow = (n: number): number => {", "  return n + 1;", "};", "",
  "export async function settle(n: number): Promise<number> {", "  await null;", "  return n * 2;", "}", "",
].join("\n");
const SPAWNER = "test/ci/w1-t17138-spawner.test.ts";

type Report = { result: Array<{ url: string }>; "source-map-cache"?: Record<string, { data?: { sources?: string[]; sourcesContent?: string[] } }> };
const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17138-`));
after(() => rmSync(root, { recursive: true, force: true }));
symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
writeFileSync(join(root, PROBE), PROBE_SOURCE);

/** The probe's own V8 report from one process that calls `grow` this often and may call `settle`. */
function reportOf(name: string, loader: string[], grows: number, settles: boolean): Report {
  const raw = join(root, name);
  mkdirSync(raw);
  writeFileSync(join(root, `${name}.mjs`), `const probe = await import('${pathToFileURL(join(root, PROBE)).href}');\n` +
    `for (let i = 0; i < ${grows}; i++) probe.grow(i);\n${settles ? "await probe.settle(1);\n" : ""}`);
  // NODE_V8_COVERAGE is set on purpose: the pack under test needs real reports.
  const { NODE_TEST_CONTEXT: _context, NODE_OPTIONS: _options, ...env } = process.env;
  execFileSync(process.execPath, [...loader, `${name}.mjs`], { cwd: root, env: { ...env, NODE_V8_COVERAGE: raw }, stdio: "pipe" });
  const reports = readdirSync(raw).filter((file) => /^coverage-.*\.json$/.test(file))
    .map((file) => JSON.parse(readFileSync(join(raw, file), "utf8")) as Report)
    .filter((report) => report.result.some((script) => script.url.endsWith(`/${PROBE}`)));
  assert.equal(reports.length, 1, `${name} must leave one report of the probe`);
  return reports[0]!;
}

const TSX = ["--import", "tsx"];
const native = reportOf("native", [], 2, false);
const mapped = reportOf("mapped", TSX, 3, true);
const mappedAgain = reportOf("mapped-again", TSX, 7, false);
const idle = reportOf("idle", [], 0, false);
const probeMap = (report: Report) => Object.entries(report["source-map-cache"] ?? {}).find(([url]) => url.endsWith(`/${PROBE}`))?.[1]?.data;
assert.ok(probeMap(mapped)?.sourcesContent && !probeMap(native), "the tsx report carries the probe's source map and the plain one none");

/** One shard directory holding `reports` in this order, padded to one size so that each is a part of its own. */
function shard(name: string, reports: Report[]): string {
  const directory = join(root, name);
  mkdirSync(directory);
  const sources = reports.map((report) => JSON.stringify(report));
  const size = Math.max(...sources.map((source) => Buffer.byteLength(source)));
  sources.forEach((source, index) =>
    writeFileSync(join(directory, `coverage-${index + 1}-1797400000000-0.json`), source + " ".repeat(size - Buffer.byteLength(source))));
  return directory;
}

/** Each part waits until `expected` parts are running, so a pack that runs them one after another never finishes. */
const recorder = join(root, "recorder.mjs");
writeFileSync(recorder, `import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const run = process.argv[process.argv.indexOf('--premap-run') + 1];
const { PARTS_SEEN: seen, PARTS_EXPECTED: expected, PART_FAILS: fails } = process.env;
if (process.argv.includes('--premap-run')) {
  if (run === fails) { console.error('the fixture fails this part'); process.exit(3); }
  writeFileSync(join(seen, String(process.pid)), run);
  for (const end = Date.now() + 60_000; readdirSync(seen).length < Number(expected);) {
    if (Date.now() > end) { console.error('the other parts never started'); process.exit(4); }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}
`);

let packs = 0;
function pack(raw: string, parts: number, over: { expected?: number; fails?: string } = {}) {
  const id = ++packs;
  const output = join(root, `packed-${id}`);
  const seen = join(root, `seen-${id}`);
  mkdirSync(seen);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const done = spawnSync(process.execPath, ["--expose-internals", MERGER, "--premap-output", output, "--premap-parts", String(parts), raw], {
    cwd: REPO_ROOT, encoding: "utf8",
    env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(recorder).href}`, PARTS_SEEN: seen, PARTS_EXPECTED: String(over.expected ?? parts), PART_FAILS: over.fails ?? "" },
  });
  return { ...done, output, runs: readdirSync(seen).map((pid) => readFileSync(join(seen, pid), "utf8")).sort() };
}

function lcov(...directories: string[]): string {
  const output = join(root, `merged-${++packs}.info`);
  execFileSync(process.execPath, ["--expose-internals", MERGER, "--output", output, ...directories], { cwd: REPO_ROOT, stdio: "pipe" });
  return readFileSync(output, "utf8");
}

/** A packed directory's content without its process id and time; hit records are keyed by file, so their order says nothing. */
function corpus(directory: string) {
  const manifests = readdirSync(directory).filter((file) => file.startsWith("coverage-premapped-"));
  assert.equal(manifests.length, 1, "one manifest");
  const manifest = JSON.parse(readFileSync(join(directory, manifests[0]!), "utf8"));
  const chunks = [...manifest.lineChunks, ...manifest.reportChunks, ...manifest.hitChunks].map((chunk: { file: string }) => chunk.file);
  assert.deepEqual(readdirSync(directory).sort(), [...manifests, ...chunks].sort(), "nothing but the manifest and the chunks it names");
  const read = (list: Array<{ file: string }>, key: string) =>
    list.flatMap(({ file }) => JSON.parse(readFileSync(join(directory, file), "utf8"))[key]);
  const { lineChunks, reportChunks, hitChunks, ...counts } = manifest;
  return {
    counts, lines: read(lineChunks, "lines"), reports: read(reportChunks, "reports"),
    places: read(reportChunks, "places") as number[][],
    hits: (read(hitChunks, "hits") as Array<{ url: string }>).sort((a, b) => a.url.localeCompare(b.url)),
  };
}

const REPORTS = [native, mapped, mappedAgain, idle];
const whole = shard("whole", REPORTS.map((report, index) => index !== 2 ? report : {
  ...report, "source-map-cache": { ...report["source-map-cache"], "file:///planted.js": { data: { sources: ["<define:import.meta>"] } } },
}));
writeFileSync(join(whole, "rmd-v8-children-9-1797400000000.json"),
  JSON.stringify({ format: "rmd-v8-child-suites-v1", suite: SPAWNER, reports: ["coverage-3-1797400000000-0.json"] }));

/** tsx compiles two modules of one directory as CommonJS: both maps name one `<define:import.meta>`, with a text each. */
const DEFINE = pathToFileURL(join(root, "<define:import.meta>")).href;
function planting(report: Report, text: string | null): Report {
  const copy = structuredClone(report);
  Object.assign(probeMap(copy)!, { sources: [DEFINE], sourcesContent: [text] });
  return copy;
}
const SINGLE_RUNS = ["0:1:4", "1:2:4", "2:3:4", "3:4:4"];

test("W1-T17138 criterion 1: a shard's reports are translated side by side, one run each, and merge to the single pass's LCOV", () => {
  const parted = pack(whole, 4);
  assert.equal(parted.status, 0, parted.stderr);
  assert.deepEqual(parted.runs, SINGLE_RUNS, "four processes, each with its own run of the reports");
  assert.match(parted.stdout, / parts=4 /);

  const single = pack(whole, 1);
  assert.deepEqual(single.runs, [], "one part starts no process");
  const reference = lcov(whole);
  assert.match(reference, new RegExp(`^SF:.*${PROBE}$`, "m"));
  assert.match(reference, /^DA:6,[1-9]/m, "the reference carries real hits");
  assert.equal(lcov(single.output), reference);
  assert.equal(lcov(parted.output), reference);

  const halves = pack(whole, 2);
  assert.deepEqual(halves.runs, ["0:2:4", "2:4:4"]);
  assert.equal(lcov(halves.output), reference);

  // Asked in plain node: loading the script through tsx here would hide the hits of the processes above.
  const counts = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { premapPartCount as count } from '${pathToFileURL(MERGER).href}';\n` +
    "console.log([count(4, 16 * 1024 ** 3), count(10, 5 * 1024 ** 3), count(4, 0), count() >= 1].join());"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(counts.trim(), "4,2,1,true", "a hosted runner's four cores, never more parts than free memory holds, and never none");
});

test("W1-T17138 criterion 2: invariant one-corpus-per-shard, the folded parts are the single pass's corpus and leave nothing behind", () => {
  const single = corpus(pack(whole, 1).output);
  const parted = pack(whole, 4);
  assert.deepEqual(corpus(parted.output), single);
  assert.deepEqual(single.counts.definePlanters, [SPAWNER], "a part still reads which suite spawned a report");
  assert.deepEqual([...new Set(single.places.map(([report]) => report))].sort(), [0, 1, 2, 3]);
  assert.deepEqual(readdirSync(root).filter((name) => name.includes("-parts-")), []);

  // The fixture is worth folding: a later process wrote other counts, and tsx ignores type lines that plain node ran.
  const probe = single.lines.find((line: { url: string }) => line.url.endsWith(`/${PROBE}`));
  const first = corpus(pack(shard("first-mapped", [mapped]), 1).output).lines.find((line: { url: string }) => line.url.endsWith(`/${PROBE}`));
  assert.notDeepEqual(probe.written, first.written);
  assert.ok(probe.ignored.length > 0);
  const nativeHits = corpus(pack(shard("only-native", [native]), 1).output).hits[0] as unknown as { hits: Array<[number, number]> };
  assert.ok(nativeHits.hits.some(([line]) => probe.ignored.includes(line - 1)));
});

test("W1-T17138 criterion 2: a generated source that two reports give different text keeps the single pass's first text", () => {
  const longer = PROBE_SOURCE.replace("{", "{ // the other module's text");
  for (const [name, texts] of [["longer-second", [PROBE_SOURCE, longer]], ["longer-first", [longer, PROBE_SOURCE]]] as const) {
    const raw = shard(name, [native, planting(mapped, texts[0]), planting(mappedAgain, texts[1]), idle]);
    const single = pack(raw, 1);
    const parted = pack(raw, 4);
    assert.equal(parted.status, 0, parted.stderr);
    assert.doesNotMatch(parted.stderr, /in one pass/);
    assert.match(parted.stdout, / parts=4 /);
    assert.deepEqual(corpus(parted.output), corpus(single.output));
    assert.equal(lcov(parted.output), lcov(raw));
    const define = corpus(parted.output).lines.find((line: { url: string }) => line.url === DEFINE);
    assert.equal(define.source, texts[0]);
  }
});

test("W1-T17138 criterion 3: invariant an-unfoldable-part-never-ships, the single pass answers and says why", () => {
  const answersAsOnePass = (raw: string, over: Parameters<typeof pack>[2], why: RegExp) => {
    const reference = corpus(pack(raw, 1).output);
    const parted = pack(raw, 4, over);
    assert.equal(parted.status, 0, parted.stderr);
    assert.match(parted.stderr, why);
    assert.match(parted.stdout, / parts=1 /);
    assert.deepEqual(corpus(parted.output), reference);
    assert.deepEqual(readdirSync(root).filter((name) => name.includes("-parts-")), []);
  };
  answersAsOnePass(whole, { fails: "2:3:4", expected: 3 }, /premapped in one pass: a part failed: the fixture fails this part/);

  const other = structuredClone(mappedAgain);
  probeMap(other)!.sourcesContent = [`${PROBE_SOURCE}// another text\n`];
  answersAsOnePass(shard("two-texts", [native, mapped, other, idle]), {}, /premapped in one pass: two parts read different text for .*w1-t17138-probe\.ts/);

  writeFileSync(join(root, PROBE), `// moved\n${PROBE_SOURCE}`);
  try {
    answersAsOnePass(whole, {}, /premapped in one pass: two parts read different text for .*w1-t17138-probe\.ts/);
  } finally {
    writeFileSync(join(root, PROBE), PROBE_SOURCE);
  }

  // The first report's map carries no text, so Node reads the file; the parts were told the second report's text.
  writeFileSync(join(root, "<define:import.meta>"), PROBE_SOURCE);
  answersAsOnePass(shard("text-on-disk", [planting(mapped, null), planting(mappedAgain, `// moved\n${PROBE_SOURCE}`), native, idle]), {},
    /premapped in one pass: the parts were given the wrong first text for .*define:import\.meta/);

  const broken = shard("broken", REPORTS);
  writeFileSync(join(broken, "coverage-2-1797400000000-0.json"), "{");
  const refusal = (parts: number) => pack(broken, parts, { expected: 1 });
  assert.equal(refusal(4).status, 1);
  assert.equal(refusal(4).stderr.trim().split("\n").at(-1), refusal(1).stderr.trim().split("\n").at(-1));
});
