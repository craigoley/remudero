import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The final coverage merge splits every shard by source file and merges the pieces in several processes. Its lcov must be
// the one that a single process writes from the same reports. That process reads the raw reports here, so it splits nothing.

const MERGER = join(REPO_ROOT, "scripts", "coverage-merge-ratchet.mjs");
const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}merge-by-file-`));
after(() => rmSync(root, { recursive: true, force: true }));

const MODULES = 10;
const SHARDS = 3;
const REPORTS = 4;
const urlOf = (name: string) => pathToFileURL(join(root, name)).href;
const block = (name: string) => `export function ${name}(n) {\n  return n > 1\n    ? "many"\n    : "few";\n}\n`;
const NAMES = ["one", "two", "three"];
const SOURCE = NAMES.map(block).join("");
const MAPPED = "typed.ts";
/** From 4 on, two neighbours have one name in two spellings: Node's sort calls them equal, so the first one seen comes first. */
const moduleName = (index: number) => index < 4 ? `m${index}.mjs` : `pair${index >> 1}${index % 2 === 0 ? "\u00e9" : "e\u0301"}.mjs`;
for (let index = 0; index < MODULES; index++) writeFileSync(join(root, moduleName(index)), `${SOURCE}// module ${index}\n`);

/** What one process says of one module. Each `seed` sees the functions in another order and misses another stretch of them. */
function script(url: string, length: number, seed: number) {
  const functions = NAMES.map((functionName, index) => {
    const start = SOURCE.indexOf(block(functionName));
    const end = start + block(functionName).length - 1;
    const missed = start + 20 + ((seed * 7 + index) % 30);
    return { functionName, isBlockCoverage: (seed + index) % 5 !== 0, ranges: [{ startOffset: start, endOffset: end, count: seed % 4 }, { startOffset: missed, endOffset: missed + 18, count: 0 }] };
  });
  const seen = [...functions.slice(seed % 3), ...functions.slice(0, seed % 3)].slice(seed % 2);
  return { scriptId: "1", url, functions: [{ functionName: "", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: length, count: 1 }] }, ...seen] };
}

/** A script with a source map. Its second source is on another host, so it has a text but no path. */
function mappedScript(seed: number) {
  const url = urlOf("typed.js");
  const lines = SOURCE.split("\n");
  const data = { version: 3, sources: [urlOf(MAPPED), "file://elsewhere/typed.ts"], sourcesContent: [SOURCE, "// not here\n"], names: [],
    mappings: lines.map((_line, index) => index === 0 ? "AAAA" : "AACA").join(";") };
  return { script: script(url, SOURCE.length, seed), cache: { [url]: { lineLengths: lines.map((line) => line.length), data } } };
}

const raws = Array.from({ length: SHARDS }, (_, shard) => {
  const directory = join(root, `raw-${shard}`);
  mkdirSync(directory);
  for (let report = 0; report < REPORTS; report++) {
    const seed = shard * 5 + report;
    const order = Array.from({ length: MODULES }, (_unused, index) => (index * 3 + seed) % MODULES).filter((index) => (index + seed) % 4 !== 0);
    const result = order.map((index) => script(urlOf(moduleName(index)), SOURCE.length + `// module ${index}\n`.length, seed + index));
    if (report % 2 === 1) result.unshift(script(`${urlOf("m0.mjs")}?again=${report}`, SOURCE.length, seed));
    const mapped = report === 2 ? mappedScript(seed) : undefined;
    if (mapped) result.push(mapped.script);
    writeFileSync(join(directory, `coverage-${report + 1}-1797400000000-0.json`), JSON.stringify({ result, "source-map-cache": mapped?.cache ?? {} }));
  }
  return directory;
});

/** Each worker names its buckets, then waits until `expected` workers run, so a merge that runs them in turn never ends. */
const recorder = join(root, "recorder.mjs");
writeFileSync(recorder, `import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { WORKERS_SEEN: seen, WORKERS_EXPECTED: expected, WORKER_FAILS: fails } = process.env;
const at = process.argv.indexOf('--merge-buckets');
if (at >= 0) {
  writeFileSync(join(seen, String(process.pid)), process.argv[at + 1]);
  for (const end = Date.now() + 60_000; readdirSync(seen).length < Number(expected);) {
    if (Date.now() > end) { console.error('the other workers never started'); process.exit(4); }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (fails && process.argv[at + 1].split(',').includes(fails)) { console.error('the fixture fails this worker'); process.exit(3); }
}
`);

let runs = 0;
function merge(directories: string[], workers?: number, over: { fails?: string; flags?: string[] } = {}) {
  const id = ++runs;
  const seen = join(root, `seen-${id}`), output = join(root, `merged-${id}.info`);
  mkdirSync(seen);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const done = spawnSync(process.execPath, ["--expose-internals", MERGER, "--output", output, ...(over.flags ?? []),
    ...(workers === undefined ? [] : ["--merge-workers", String(workers)]), ...directories], {
    cwd: REPO_ROOT, encoding: "utf8",
    env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(recorder).href}`, WORKERS_SEEN: seen, WORKERS_EXPECTED: String(workers ?? 1), WORKER_FAILS: over.fails ?? "" },
  });
  const buckets = readdirSync(seen).map((pid) => readFileSync(join(seen, pid), "utf8").split(",").map(Number));
  return { ...done, buckets, lcov: done.status === 0 ? readFileSync(output, "utf8") : "" };
}

type Chunk = { file: string; bytes: number; sha256: string; entries: number; bucket?: number };
type Kind = "lineChunks" | "reportChunks" | "hitChunks";
type Manifest = { bucketCount?: number; scriptCount?: number } & Record<Kind, Chunk[]>;
type Content = { format: string; reports: Array<Array<{ url: string }>>; places: number[][] } & Record<string, unknown[]>;

const manifestIn = (directory: string) => join(directory, readdirSync(directory).find((name) => name.startsWith("coverage-premapped-"))!);
const readManifest = (directory: string) => JSON.parse(readFileSync(manifestIn(directory), "utf8")) as Manifest;
const readChunk = (directory: string, chunk: Chunk) => JSON.parse(readFileSync(join(directory, chunk.file), "utf8")) as Content;

const packs = raws.map((raw, shard) => {
  const directory = join(root, `pack-${shard}`);
  execFileSync(process.execPath, ["--expose-internals", MERGER, "--premap-output", directory, "--premap-parts", "1", raw], { cwd: REPO_ROOT, stdio: "pipe" });
  return directory;
});
const single = merge(raws);
assert.equal(single.status, 0, single.stderr);

/** A copy of the first pack that `edit` changed. The changed chunks are sealed again, so the change is what is refused. */
function edited(edit: (manifest: Manifest, directory: string) => void): string {
  const directory = join(root, `edited-${++runs}`);
  cpSync(packs[0]!, directory, { recursive: true });
  const manifest = readManifest(directory);
  edit(manifest, directory);
  writeFileSync(manifestIn(directory), JSON.stringify(manifest));
  return directory;
}
function reseal(directory: string, chunk: Chunk, content: Content | Record<string, unknown>, entries: number): void {
  const source = JSON.stringify(content);
  writeFileSync(join(directory, chunk.file), source);
  Object.assign(chunk, { bytes: Buffer.byteLength(source), sha256: createHash("sha256").update(source).digest("hex"), entries });
}

/** The first pack as an older shard wrote it: whole reports, in order, and no buckets. */
function unsplit(): string {
  return edited((manifest, directory) => {
    const reports = new Map<number, Array<[number, unknown]>>();
    for (const chunk of manifest.reportChunks) {
      const { reports: scripts, places } = readChunk(directory, chunk);
      places.forEach(([report, ...at], index) => at.forEach((position, script) =>
        reports.set(report!, [...(reports.get(report!) ?? []), [position, scripts[index]![script]]])));
    }
    const whole = {
      reports: [...reports].sort(([a], [b]) => a - b).map(([, scripts]) => scripts.sort(([a], [b]) => a - b).map(([, script]) => script)),
      lines: manifest.lineChunks.flatMap((chunk) => readChunk(directory, chunk).lines!), hits: manifest.hitChunks.flatMap((chunk) => readChunk(directory, chunk).hits!),
    };
    for (const [kind, key] of [["reportChunks", "reports"], ["lineChunks", "lines"], ["hitChunks", "hits"]] as const) {
      const [first, ...others] = manifest[kind];
      for (const { file } of others) unlinkSync(join(directory, file));
      delete first!.bucket;
      reseal(directory, first!, { format: "rmd-v8-coverage-premapped-v1", [key]: whole[key] }, whole[key].length);
      manifest[kind] = [first!];
    }
    delete manifest.bucketCount;
    delete manifest.scriptCount;
  });
}

test("a coverage merge gives each worker the files of its own buckets and writes the single pass's lcov", () => {
  const split = merge(packs, 3);
  assert.equal(split.status, 0, split.stderr);
  assert.equal(split.stderr, "", "no worker failed");
  assert.match(split.stdout, / workers=3 /);
  assert.equal(split.buckets.length, 3, "three processes ran side by side");
  const dealt = split.buckets.flat().sort((a, b) => a - b);
  const held = new Set(packs.flatMap((directory) => (["lineChunks", "reportChunks", "hitChunks"] as const).flatMap((kind) => readManifest(directory)[kind].map(({ bucket }) => bucket!))));
  assert.deepEqual(dealt, [...held].sort((a, b) => a - b), "each bucket went to one worker");

  assert.equal(split.lcov, single.lcov);
  assert.equal(merge(packs, 1).lcov, single.lcov, "one process that reads the split shards agrees");
  assert.equal(merge(packs, 3, { flags: ["--process-lines"] }).lcov, merge(raws, 1, { flags: ["--process-lines"] }).lcov, "so does a shard's own report");
  const figures = (text: string) => / raw shard\(s\), .*source record\(s\)| dropped.*mixedShapeFiles=\d+/g[Symbol.match](text);
  assert.equal(figures(split.stdout)?.length, 2);
  assert.deepEqual(figures(split.stdout), figures(single.stdout), "the printed figures are the same");
});

test("the merge fixture has files whose order matters, and reports that fall in several buckets", () => {
  assert.notEqual(merge([...raws].reverse()).lcov, single.lcov, "another shard order gives another lcov");
  assert.equal(merge([...packs].reverse(), 3).lcov, merge([...raws].reverse()).lcov, "and the split merge follows it");
  assert.equal(moduleName(4).localeCompare(moduleName(5)), 0);
  assert.ok(single.lcov.split("\n").filter((line) => line.endsWith("/m0.mjs")).length > 1, "one file has a record for each of its URLs");
  const seen = new Map<number, number>();
  for (const chunk of readManifest(packs[0]!).reportChunks) for (const [report] of readChunk(packs[0]!, chunk).places) seen.set(report!, (seen.get(report!) ?? 0) + 1);
  assert.equal(seen.size, REPORTS);
  assert.ok([...seen.values()].every((buckets) => buckets > 1), "each report has scripts in more than one bucket");
});

test("a coverage merge refuses a bucket that is missing, repeated or not its own", () => {
  const last = (chunks: Chunk[]) => chunks.at(-1)!;
  /** Twelve files cannot fill sixteen buckets, so one is always free. */
  const free = (chunks: Chunk[]) => Array.from({ length: 16 }, (_, bucket) => bucket).find((bucket) => chunks.every((chunk) => chunk.bucket !== bucket))!;
  const dropped = (kind: Kind) => (manifest: Manifest, directory: string) => unlinkSync(join(directory, manifest[kind].pop()!.file));
  const cases: Array<[string, (manifest: Manifest, directory: string) => void, RegExp]> = [
    ["no reports of one bucket", dropped("reportChunks"), /has a process-(?:report|script) count mismatch/],
    ["no lines of one bucket", dropped("lineChunks"), /has a premapped line-record count mismatch/],
    ["no hits of one bucket", dropped("hitChunks"), /has a process line-hit record count mismatch/],
    ["a script fewer than were packed", (manifest) => { manifest.scriptCount! += 1; }, /has a process-script count mismatch/],
    ["one bucket twice", (manifest, directory) => {
      const from = last(manifest.reportChunks);
      const file = from.file.replace(/\d{8}\.json$/, `${String(manifest.reportChunks.length).padStart(8, "0")}.json`);
      copyFileSync(join(directory, from.file), join(directory, file));
      manifest.reportChunks.push({ ...from, file });
    }, /contains an invalid premapped process report/],
    ["another bucket's name", (manifest) => { last(manifest.reportChunks).bucket = free(manifest.reportChunks); }, /holds a record of .* in the wrong bucket/],
    ["another bucket's lines", (manifest) => { last(manifest.lineChunks).bucket = free(manifest.lineChunks); }, /holds a record of .* in the wrong bucket/],
    ["a bucket past the last", (manifest) => { last(manifest.hitChunks).bucket = manifest.bucketCount!; }, /has unsafe or invalid chunk metadata/],
    ["a chunk of no bucket", (manifest) => { delete last(manifest.reportChunks).bucket; }, /has unsafe or invalid chunk metadata/],
    ["no places", (manifest, directory) => {
      const chunk = last(manifest.reportChunks);
      reseal(directory, chunk, { ...readChunk(directory, chunk), places: undefined }, chunk.entries);
    }, /has invalid coverage chunk contents/],
    ["a place outside the shard", (manifest, directory) => {
      const chunk = last(manifest.reportChunks), content = readChunk(directory, chunk);
      content.places.at(-1)![0] = REPORTS;
      reseal(directory, chunk, content, chunk.entries);
    }, /contains an invalid premapped process report/],
    ["no bucket at all", (manifest) => { manifest.bucketCount = 0; }, /has an invalid premapped coverage manifest/],
  ];
  for (const [name, edit, refusal] of cases) {
    const refused = merge([edited(edit), packs[1]!], 2);
    assert.equal(refused.status, 1, `${name}: ${refused.stdout}`);
    assert.match(refused.stderr.trim().split("\n").at(-1)!, refusal, name);
  }
});

test("a coverage merge whose worker fails is done again in one pass, and says why", () => {
  const { bucket } = readManifest(packs[0]!).reportChunks[0]!;
  const fell = merge(packs, 3, { fails: String(bucket) });
  assert.equal(fell.status, 0, fell.stderr);
  assert.equal(fell.buckets.length, 3);
  assert.match(fell.stderr, /^coverage-merge-ratchet: merged in one pass: a merge worker failed: the fixture fails this worker$/m);
  assert.match(fell.stdout, / workers=1 /);
  assert.equal(fell.lcov, single.lcov);
});

test("a coverage merge reads a shard without buckets in one pass", () => {
  const older = unsplit();
  assert.equal(readdirSync(older).length, 4, "a manifest and one chunk of each kind");
  for (const directories of [[older, ...packs.slice(1)], [older, raws[1]!, packs[2]!]]) {
    const merged = merge(directories, 3);
    assert.equal(merged.status, 0, merged.stderr);
    assert.deepEqual(merged.buckets, [], "no worker started");
    assert.equal(merged.stderr, "", "which is no failure");
    assert.equal(merged.lcov, single.lcov);
  }
});

test("a coverage merge starts one worker a core, as memory allows, and none for a small input", () => {
  assert.match(merge(packs).stdout, / workers=1 /, "these shards are too small to split");
  // Asked in plain node: loading the script through tsx here would hide the hits of the processes above.
  const counts = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { mergeWorkerCount as count } from '${pathToFileURL(MERGER).href}';\n` +
    "const GB = 1024 ** 3;\nconsole.log([count(5 * GB, 4, 14 * GB), count(5 * GB, 8, 3 * GB), count(5 * GB, 4, 0), count(GB / 16, 4, 14 * GB), count(1) >= 1].join());"],
  { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(counts.trim(), "4,3,1,2,true");
});
