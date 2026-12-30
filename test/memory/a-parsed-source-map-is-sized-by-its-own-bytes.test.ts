import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { DAEMON_MEMORY_CALIBRATION, type DaemonHolderSize } from "#src/lib/daemon-memory-census.js";
import type { SourceMapsParsedReading } from "#src/lib/source-map-count.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const STACK = 'export const format = () => new Error("probe").stack;';
const sourceUrl = (name: string): string => JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "lib", name)).href);

interface Reading {
  stack: string;
  heapGrowth: number;
  maps: SourceMapsParsedReading;
  size: DaemonHolderSize;
  repeated: DaemonHolderSize;
  mixed?: DaemonHolderSize;
}

function formatInChild(bundle: string, { second, env = process.env }: {
  second?: string;
  env?: NodeJS.ProcessEnv;
} = {}): Reading {
  const code = `
    import { daemonHolderSource } from ${sourceUrl("daemon-memory-census.ts")};
    import { sourceMapsParsed } from ${sourceUrl("source-map-count.ts")};
    // Coverage loads linked map payloads during import. Defer this bundle's
    // map read until stack formatting, while keeping the coverage session.
    const coverage = process.env.NODE_V8_COVERAGE;
    if (coverage) process.env.NODE_V8_COVERAGE = "";
    const { format } = await import(${JSON.stringify(pathToFileURL(bundle).href)});
    if (coverage) process.env.NODE_V8_COVERAGE = coverage;
    const second = ${second ? `await import(${JSON.stringify(pathToFileURL(second).href)})` : "undefined"};
    const holder = daemonHolderSource({ sourceMapsEnabled: () => process.sourceMapsEnabled })()
      .find(({ name }) => name === "source-map-cache");
    const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
    Error.stackTraceLimit = 1;
    const before = heap();
    const stack = format();
    const heapGrowth = heap() - before;
    const maps = sourceMapsParsed();
    const size = holder.size();
    format();
    const repeated = holder.size();
    second?.format();
    console.log(JSON.stringify({ stack, heapGrowth, maps, size, repeated, mixed: second && holder.size() }));`;
  const out = execFileSync(process.execPath, ["--expose-gc", "--enable-source-maps", "--import", "tsx", "--input-type=module", "-e", code],
    { cwd: REPO_ROOT, encoding: "utf8", env: { ...env, TSX_DISABLE_CACHE: "1" } });
  return JSON.parse(out.trim().split("\n").at(-1)!) as Reading;
}

test("W1-T10297: a single bundle map is sized by its own bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t10297-bundle-"));
  try {
    const bundle = join(dir, "bundle.mjs");
    buildSync({ stdin: { contents: `${STACK}\nexport function reserve(n: number) {\n${"n = n % 17 + Math.sqrt(n);\n".repeat(90_000)}return n;\n}`,
      sourcefile: "bundle-input.ts", loader: "ts" }, bundle: true, format: "esm", platform: "node", outfile: bundle,
    sourcemap: "linked", sourcesContent: false });
    const { mappings } = JSON.parse(readFileSync(`${bundle}.map`, "utf8")) as { mappings: string };
    assert.ok(mappings.length > 2 * 1024 * 1024, "fixture has a multi-megabyte mapping string");

    const { stack, heapGrowth, maps, size, repeated } = formatInChild(bundle);
    assert.match(stack, /bundle-input\.ts:1:\d+/, "Node actually mapped the bundle's frame");
    assert.equal(maps.parsed, 1);
    assert.equal(size.entries, 1);
    assert.ok(heapGrowth > 10 * 1024 * 1024, `fixture retained ${heapGrowth} bytes`);
    assert.ok(size.bytes > 10 * 1024 * 1024, `holder reported ${size.bytes} bytes for the bundle map`);
    const ratio = DAEMON_MEMORY_CALIBRATION["source-maps.mapping-byte"]!;
    assert.ok(Math.abs(heapGrowth / size.bytes - 1) <= ratio.spread!, `estimated ${size.bytes}, measured ${heapGrowth} bytes within spread ${ratio.spread}`);
    assert.deepEqual(maps.sized, { maps: 1, mappingBytes: mappings.length });
    assert.equal(size.bytes, Math.round(mappings.length * ratio.per_entry_bytes));
    assert.deepEqual(size.parts, { formatted_frames: 1, sized_by_map_bytes: 1, per_module_fallback: 0 });
    assert.deepEqual(repeated, size, "another stack from the same bundle adds no bytes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T20058 pins the cause of the intermittent failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t20058-coverage-"));
  try {
    const bundle = join(dir, "late.mjs");
    const map = JSON.stringify({ version: 3, sources: ["late.ts"], names: [], mappings: ";AAAA" });
    // Node registers the link before evaluation. An eager read misses the map
    // written during evaluation. A lazy read finds it when the stack is formatted.
    writeFileSync(bundle, `import { writeFileSync } from "node:fs";
${STACK}
writeFileSync(new URL("./late.mjs.map", import.meta.url), ${JSON.stringify(map)});
//# sourceMappingURL=late.mjs.map
`);
    const { stack, maps } = formatInChild(bundle, { env: { ...process.env, NODE_V8_COVERAGE: dir } });
    assert.match(stack, /late\.ts:1:\d+/);
    assert.equal(maps.parsed, 1);
    assert.deepEqual(maps.sized, { maps: 1, mappingBytes: 5 });
    assert.ok(readdirSync(dir).some((name) => name.startsWith("coverage-")), "the child still wrote coverage");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T10297: a map with no readable size falls back to the per-module calibration", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t10297-fallback-"));
  try {
    const linked = (name: string, mappings: string): string => {
      const file = join(dir, `${name}.mjs`);
      writeFileSync(file, `${STACK}\n//# sourceMappingURL=${name}.mjs.map\n`);
      writeFileSync(`${file}.map`, JSON.stringify({ version: 3, sources: [`${name}.ts`], names: [], mappings }));
      return file;
    };
    const { maps, size, mixed } = formatInChild(linked("empty", ""), { second: linked("small", "AAAA") });
    const fallback = DAEMON_MEMORY_CALIBRATION["source-maps.module"]!.per_entry_bytes;
    assert.equal(maps.parsed, 1, "Node parsed the linked map with no mappings");
    assert.equal(size.bytes, fallback);
    assert.deepEqual(size.parts, { formatted_frames: 1, sized_by_map_bytes: 0, per_module_fallback: 1 });
    assert.ok(mixed);
    assert.equal(mixed.entries, 2);
    assert.equal(mixed.bytes, fallback + Math.round(4 * DAEMON_MEMORY_CALIBRATION["source-maps.mapping-byte"]!.per_entry_bytes));
    assert.deepEqual(mixed.parts, { formatted_frames: 1, sized_by_map_bytes: 1, per_module_fallback: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
