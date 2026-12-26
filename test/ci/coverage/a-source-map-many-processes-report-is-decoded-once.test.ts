// Every process that loads a module reports its source map again. Packing a shard's coverage decoded each repeat and searched
// it for each range, most of the 73 s a shard spent on it. Each place in a map is now worked out once, with Node's own answer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SHAPES = [
  "export interface Unused { n: number }",
  "export function pick(n: number): string {",
  "  if (n > 2) {",
  "    return 'many';",
  "  }",
  "  return n === 1 ? 'one' : 'few';",
  "}",
  "export class Counter {",
  "  static made = 0;",
  "  constructor(readonly step: number) { Counter.made += 1; }",
  "  next(from: number): number { return from + this.step; }",
  "}",
  "/* node:coverage ignore next */",
  "export const never = (): number => 7;",
  "",
].join("\n");

/** Runs in pinned Node with its internals: translate each raw report both ways, over two collectors. */
const COMPARE = `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
const { TestCoverage } = createRequire(import.meta.url)("internal/test_runner/coverage");
const [tool, raw] = process.argv.slice(2);
const { assertPinnedNodeVersion, keptTranslation, newTestCoverage } = await import(tool);
assertPinnedNodeVersion();
const collector = () => newTestCoverage(TestCoverage, { cwd: process.cwd(), excludeGlobs: ["test/**"], includeGlobs: undefined, sourceMaps: true });
const node = collector(), ours = collector(), translate = keptTranslation(ours);
const read = (name) => JSON.parse(readFileSync(join(raw, name), "utf8"));
const plain = (value) => JSON.parse(JSON.stringify(value));
const state = (coverage, url) => coverage.getLines(url).map(({ count, ignore }) => ({ count, ignore }));
const maps = (report) => Object.entries(report["source-map-cache"] ?? {}).filter(([url]) => url.includes("/src/"));
let decoded = 0, compared = 0, translated = 0;
for (const name of readdirSync(raw).filter((file) => file.startsWith("coverage-")).sort()) {
  const report = read(name);
  // Node's decoder is the only reader of a map's names, so a read of them is one decoded map.
  for (const [, { data }] of maps(report)) { const { names } = data; Object.defineProperty(data, "names", { get() { decoded++; return names; } }); }
  const own = plain(node.mapCoverageWithSourceMap(read(name)));
  assert.deepEqual(plain(translate(report)), own);
  for (const [url] of maps(report)) { assert.deepEqual(state(ours, url), state(node, url)); compared++; }
  translated += own.filter(({ url }) => url.includes("/src/")).flatMap(({ functions }) => functions).length;
}
console.log(JSON.stringify({ decoded, compared, translated }));
`;

test("packing coverage decodes a source map once however many processes report it, and places every range where Node does", (t) => {
  const { dir } = ownedFixtureDir(t, "packed-maps");
  const raw = join(dir, "raw");
  for (const folder of ["src", "raw"]) mkdirSync(join(dir, folder));
  writeFileSync(join(dir, "package.json"), '{ "name": "fixture", "type": "module" }\n');
  writeFileSync(join(dir, "src", "shapes.ts"), SHAPES);
  writeFileSync(join(dir, "src", "other.ts"), "export const other = (n: number): number => (n ? n : -1);\n");
  const loaded = (file: string): string => `await import(${JSON.stringify(pathToFileURL(join(dir, "src", file)).href)})`;
  // Four processes with different counts and different nested ranges: the third repeats the first, the last loads one file less.
  for (const [index, body] of ["s.pick(1); new s.Counter(2).next(1);", "s.pick(3); s.pick(0); o.other(0);", "s.pick(1); new s.Counter(2).next(1);", ""].entries()) {
    const load = index < 3 ? `const o = ${loaded("other.ts")}; ` : "";
    writeFileSync(join(dir, `run${index}.mjs`), `const s = ${loaded("shapes.ts")}; ${load}void s; ${body}\n`);
    const run = spawnSync(process.execPath, ["--enable-source-maps", "--import", import.meta.resolve("tsx"), join(dir, `run${index}.mjs`)],
      { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: raw } });
    assert.equal(run.status, 0, run.stderr);
  }
  writeFileSync(join(dir, "compare.mjs"), COMPARE);
  const compare = spawnSync(process.execPath, ["--expose-internals", join(dir, "compare.mjs"), pathToFileURL(join(REPO_ROOT, "scripts/coverage-merge-ratchet.mjs")).href, raw],
    { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined } });
  assert.equal(compare.status, 0, compare.stderr);
  const { decoded, compared, translated } = JSON.parse(compare.stdout) as { decoded: number; compared: number; translated: number };
  assert.equal(compared, 7, "positive control: four processes reported seven source maps");
  assert.ok(translated > 0, "positive control: functions were placed in the source");
  assert.equal(decoded, 2, "one decode for each of the two files");
});
