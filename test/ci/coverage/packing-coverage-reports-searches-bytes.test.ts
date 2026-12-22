// W1-T17938. After its tests, a coverage shard read about 16 GB of raw reports twice on one core before its parallel
// packing began, and spent most of that time decoding them to text. Both reads now search the bytes. A report is decoded
// only when it holds something to act on.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error — plain .mjs, no declaration file.
import * as wrapper from "#scripts/test-with-retry.mjs";

const url = (path: string): string => pathToFileURL(path).href;
const name = (n: number): string => `coverage-${n}-1797400000000-0.json`;
// Longer than any other text these processes decode, so a decoded report stands out by its length.
const PAD = "x".repeat(8 * 2 ** 20);

/** Runs `args` with a preload that records the length of each long text the first process decodes from bytes. */
function decodedBy(dir: string, args: string[]) {
  const log = join(dir, "decoded");
  const preload = join(dir, "count-decodes.mjs");
  writeFileSync(log, "");
  // Node reads "utf8" files without Buffer#toString, so both ways of decoding a file are watched.
  writeFileSync(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const append = fs.appendFileSync;
const note = (text) => { if (text.length > ${PAD.length}) append(${JSON.stringify(log)}, text.length + "\\n"); return text; };
if (!process.argv.includes("--premap-run")) {
  const toString = Buffer.prototype.toString;
  Buffer.prototype.toString = function (...rest) { return note(toString.apply(this, rest)); };
  const read = fs.readFileSync;
  fs.readFileSync = (path, options, ...rest) => {
    const got = read(path, options, ...rest);
    return typeof got === "string" ? note(got) : got;
  };
  syncBuiltinESMExports();
}
`);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const run = spawnSync(process.execPath, ["--import", url(preload), ...args], { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return { stdout: run.stdout, decoded: readFileSync(log, "utf8").split("\n").filter(Boolean).length };
}

test("W1-T17938 criterion 1: the deleted-fixture search decodes only the reports that name a deleted file", (t) => {
  const { dir } = ownedFixtureDir(t, "byte-search-drop");
  const raw = join(dir, "raw");
  mkdirSync(raw);
  writeFileSync(join(dir, "kept.ts"), "");
  const report = (source: string): string => JSON.stringify({ result: [], pad: PAD,
    "source-map-cache": { [url(join(dir, "script.mjs"))]: { data: { sources: [url(join(dir, source))] } }, [url(join(dir, "kept.ts"))]: { data: { sources: [] } } } });
  // The script itself is kept, so that only the source tells the two kinds of report apart.
  writeFileSync(join(dir, "script.mjs"), "");
  for (let n = 1; n <= 5; n += 1) writeFileSync(join(raw, name(n)), report(n === 4 ? "gone.ts" : "kept.ts"));
  const run = decodedBy(dir, ["--input-type=module", "-e", `
    import { dropFixtureSourceMaps } from ${JSON.stringify(url(join(REPO_ROOT, "scripts/test-with-retry.mjs")))};
    const drop = {};
    const changed = dropFixtureSourceMaps(${JSON.stringify(raw)}, [], drop);
    console.log(JSON.stringify({ changed, reports: drop.reports }));`]);
  const { changed, reports } = JSON.parse(run.stdout) as { changed: string[]; reports: number };
  assert.equal(reports, 5, "every report was searched");
  assert.deepEqual(changed.map((path) => basename(path)), [name(4)], "and the one that names a deleted file was repaired");
  assert.equal(run.decoded, 1, "only that report was decoded");
});

test("W1-T17938 criterion 2: the define-source search of a parted pack decodes only the reports that hold one", (t) => {
  const { dir } = ownedFixtureDir(t, "byte-search-define");
  const raw = join(dir, "raw");
  mkdirSync(raw);
  const probe = join(REPO_ROOT, "scripts/lib/lcov.mjs");
  const script = { url: url(probe), functions: [{ functionName: "", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }] };
  const plain = { result: [script], pad: PAD, "source-map-cache": {} };
  const planted = { ...plain, "source-map-cache": { "file:///planted.js": { data: { sources: ["<define:import.meta>"] } } } };
  for (let n = 1; n <= 4; n += 1) writeFileSync(join(raw, name(n)), JSON.stringify(n === 3 ? planted : plain));
  const run = decodedBy(dir, ["--expose-internals", join(REPO_ROOT, "scripts/coverage-merge-ratchet.mjs"),
    "--premap-output", join(dir, "packed"), "--premap-parts", "2", raw]);
  assert.match(run.stdout, / 4 V8 file\(s\), 4 retained process report\(s\).* parts=2 /, "every report was packed, in two parts");
  const manifest = readdirSync(join(dir, "packed")).find((file) => file.startsWith("coverage-premapped-"))!;
  assert.equal((JSON.parse(readFileSync(join(dir, "packed", manifest), "utf8")) as { definePlanters: unknown[] }).definePlanters.length, 1, "control: one report holds a define source");
  assert.equal(run.decoded, 1, "only that report was decoded before the parts started");
});

test("W1-T17938 criterion 3: the byte search finds the URLs the text search found", () => {
  const byText = (text: string): string[] => [...new Set(text.match(/"file:\/\/[^"\\]+"/g))].map((quoted) => quoted.slice(1, -1));
  const quotedFileUrls = wrapper.quotedFileUrls as (bytes: Buffer) => Set<string>;
  const texts = [
    "", '"file://', '"file://"', '"file:///a.ts"', '"file:///unterminated', '"file:///escaped\\"file:///b.ts"', '"file://"file:///c.ts"',
    '"file:///d.ts"file:///e.ts"', '"file:///f.ts""file:///f.ts""file:///g.ts"', '"file:///caf\u00e9/\u{1f600}.ts","\u00e9"', 'file:///unquoted.ts"', '"file:///back\\\\slash"',
    JSON.stringify({ [url(join(REPO_ROOT, "x y.ts"))]: { sources: ["file:///one.ts", "relative.ts"], text: 'import "file:///inside.ts"' } }),
  ];
  for (const text of texts) assert.deepEqual([...quotedFileUrls(Buffer.from(text))], byText(text), text);
  assert.ok(texts.flatMap(byText).length >= 8, "control: the texts hold URLs to find");
});
