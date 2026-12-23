// W1-T17904: the selector graph keeps the import names it found in each file, and V8 keeps a matched name of 13 characters
// or more as a view of the whole text it was matched in. The names of 7,660 files so held 167 MiB of scanned text in core.
import assert from "node:assert/strict";
import { test } from "node:test";
import { affectedGraphFileParses, buildAffectedSuitesGraph } from "#src/lib/affected-suites.js";
import { fullCollection } from "#src/lib/daemon-memory-policy.js";

const ALIASES = { "#src/*": "./src/*" };
const FILES = 20;
const TEXT_BYTES = 500_000;

/** One large file per index: a comment, so that the scan makes its own text, then `names`, then plain code. Decoded from
 *  bytes, as a file is, so that the text is whole before the scan. */
const text = (names: string, at: number): string =>
  Buffer.from(`// file ${at}\n${names}\n${`export const value${at} = ${at};\n`.repeat(Math.ceil(TEXT_BYTES / 28))}`).toString("utf8");

const KINDS = {
  "an import": { path: (at: number) => `src/lib/kept-import-${at}.ts`, names: 'import { target } from "#src/lib/kept-target-module.js";' },
  "a named path": { path: (at: number) => `scripts/kept-named-${at}.mjs`, names: 'const path = "src/lib/kept-target-module.ts";' },
  "a suite it runs": { path: (at: number) => `test/kept-runs-${at}.test.ts`, names: 'spawnSync(process.execPath, ["--test", "test/kept-other-suite.test.ts"]);' },
} as const;

const heapAfterCollection = (): number => { fullCollection(); return process.memoryUsage().heapUsed; };

test("W1-T17904 criterion 1: the graph's kept names hold none of the text they were found in", () => {
  for (const [kind, { path, names }] of Object.entries(KINDS)) {
    const files = new Map<string, string>([["src/lib/kept-target-module.ts", "export const target = 1;\n"], ["test/kept-other-suite.test.ts", "void 1;\n"]]);
    for (let at = 0; at < FILES; at++) files.set(path(at), text(names, at));
    const parsed = affectedGraphFileParses();
    const before = heapAfterCollection();
    buildAffectedSuitesGraph(files, [], ALIASES);
    const kept = heapAfterCollection() - before;
    assert.ok(affectedGraphFileParses() - parsed >= FILES, "control: every large file was scanned, and what was found is kept");
    // The caller still holds the files' own texts, so anything near their size is a second copy.
    assert.ok(kept < (FILES * TEXT_BYTES) / 10, `${kind}: ${kept} bytes kept beside ${FILES * TEXT_BYTES} bytes of text`);
  }
});

test("W1-T17904 criterion 2: the graph has the same edges on a first build and from the kept names", () => {
  const files = new Map<string, string>([
    ["src/lib/kept-target-module.ts", "export const target = 1;\n"],
    ["src/lib/kept-importer.ts", KINDS["an import"].names],
    ["scripts/kept-namer.mjs", KINDS["a named path"].names],
    ["test/kept-other-suite.test.ts", 'import { target } from "#src/lib/kept-target-module.js";\n'],
  ]);
  const first = buildAffectedSuitesGraph(files, [], ALIASES);
  const parsed = affectedGraphFileParses();
  assert.deepEqual(buildAffectedSuitesGraph(files, [], ALIASES), first);
  assert.equal(affectedGraphFileParses(), parsed, "control: the second build scanned nothing");
  assert.deepEqual([...first.directImports.get("src/lib/kept-importer.ts")!], ["src/lib/kept-target-module.ts"]);
  assert.deepEqual([...first.dependencies.get("scripts/kept-namer.mjs")!], ["src/lib/kept-target-module.ts"]);
});
