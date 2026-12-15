/**
 * The selector graph scans each file's text once. Measured on the Azure host on Dec 15 2026 (rows 06:56-13:20 UTC):
 * buildAffectedSuitesGraph held the daemon loop for 318 s, 212 s of it in stripComments, because every selection
 * re-scanned every test and source file even when its text was unchanged. A build now reuses the parse of a text an
 * earlier build saw, re-parses a text that changed, and forgets a text no recent build used.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { affectedGraphFileParses, buildAffectedSuitesGraph } from "#src/lib/affected-suites.js";

const ALIASES = { "#src/*": "./src/*" };

function parsesDuring(build: () => void): number {
  const before = affectedGraphFileParses();
  build();
  return affectedGraphFileParses() - before;
}

test("an unchanged file is parsed once across selector graph builds, and a changed text is parsed again", () => {
  const tree = new Map<string, string>([
    ["src/lib/cache-probe-a.ts", 'import { b } from "#src/lib/cache-probe-b.js";\nexport const a = b;\n'],
    ["src/lib/cache-probe-b.ts", "// a comment the scan strips\nexport const b = 1;\n"],
    ["test/cache-probe-a.test.ts", 'import { a } from "#src/lib/cache-probe-a.js";\nvoid a;\n'],
  ]);

  let first!: ReturnType<typeof buildAffectedSuitesGraph>;
  assert.equal(parsesDuring(() => { first = buildAffectedSuitesGraph(tree, [], ALIASES); }), 3, "a cold build parses every file");

  let second!: ReturnType<typeof buildAffectedSuitesGraph>;
  assert.equal(parsesDuring(() => { second = buildAffectedSuitesGraph(tree, [], ALIASES); }), 0, "an unchanged tree parses nothing");
  assert.deepEqual(second, first, "the cached parse builds the same graph");

  const edited = new Map(tree);
  edited.set("test/cache-probe-a.test.ts", 'import { b } from "#src/lib/cache-probe-b.js";\nvoid b;\n');
  let third!: ReturnType<typeof buildAffectedSuitesGraph>;
  assert.equal(parsesDuring(() => { third = buildAffectedSuitesGraph(edited, [], ALIASES); }), 1, "only the edited text is parsed");
  assert.deepEqual([...third.directImports.get("test/cache-probe-a.test.ts")!], ["src/lib/cache-probe-b.ts"],
    "the edited file's new import is in the graph, never the stale one");
});

test("the selector graph forgets a text that the last build did not use", () => {
  const kept = new Map<string, string>([["src/lib/cache-probe-kept.ts", "export const kept = 1;\n"]]);
  const both = new Map<string, string>([...kept, ["src/lib/cache-probe-other.ts", "export const other = 2;\n"]]);
  const other = new Map<string, string>([["src/lib/cache-probe-other.ts", "export const other = 2;\n"]]);
  buildAffectedSuitesGraph(kept, [], ALIASES);
  assert.equal(parsesDuring(() => buildAffectedSuitesGraph(both, [], ALIASES)), 1, "a build reuses what the build before it parsed");
  assert.equal(parsesDuring(() => buildAffectedSuitesGraph(kept, [], ALIASES)), 0, "and keeps what it reused for the next");
  buildAffectedSuitesGraph(other, [], ALIASES);
  assert.equal(parsesDuring(() => buildAffectedSuitesGraph(kept, [], ALIASES)), 1, "a text the last build skipped is parsed again");
});

test("a file whose path moves between roots is parsed for its new root", () => {
  const text = 'const p = "scripts/cache-probe-tool.mjs";\nvoid p;\n';
  const asTest = new Map<string, string>([["test/cache-probe-root.test.ts", text], ["scripts/cache-probe-tool.mjs", "export {};\n"]]);
  const asSrc = new Map<string, string>([["src/lib/cache-probe-root.ts", text], ["scripts/cache-probe-tool.mjs", "export {};\n"]]);
  const fromTest = buildAffectedSuitesGraph(asTest, [], ALIASES);
  assert.equal(parsesDuring(() => buildAffectedSuitesGraph(asSrc, [], ALIASES)), 1, "the same text under src/ is parsed again");
  assert.deepEqual([...fromTest.dependencies.get("test/cache-probe-root.test.ts")!], ["scripts/cache-probe-tool.mjs"]);
  const fromSrc = buildAffectedSuitesGraph(asSrc, [], ALIASES);
  assert.deepEqual([...fromSrc.dependencies.get("src/lib/cache-probe-root.ts")!], [],
    "a src/ module's path string that it never uses stays data, as before the cache");
});
