// W1-T16406 — on 2026-12-09 core PR #21920 added a comment line to src/lib/worker.ts and
// test/worker/spawn/compress-src-lib-worker-ts.test.ts failed in CI: that suite reads the file as text and imports
// nothing from it, so the implement push's narrow pass never selected it. W1-T16376 joins such readers for the fix
// preflight; the narrow pass joins them the same way (exact-file walks only).

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { coverageNarrowSuites, judgeCoverage, type CoverageRun } from "#src/lib/coverage-narrow.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const CEILING = 40;
const ok: CoverageRun = { status: 0, output: "diff-coverage: OK", timedOut: false };
/** An import line a fixture test file carries (built, so this suite itself holds no location-relative specifier). */
const importLine = (name: string, from: string) => `import { ${name} } from "${[".."].concat(from).join("/")}";\n${name}();\n`;
const declares = (path: string) => `// @census-reads: ${path}\nexport {};\n`;
const reads = (path: string) => `import { readFileSync } from "node:fs";\nreadFileSync("${path}", "utf8");\n`;

function tree(files: Record<string, string>): { dir: string; cleanup: () => void } {
  const repo = gitRepo({ kind: "w16406-tree" });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "tree");
  return repo;
}

const SOURCES = { "src/lib/a.ts": "export const a = () => 1;\n", "src/lib/b.ts": "export const b = () => 2;\n" };

/** The suites the first narrow run spawns for `narrow`, every run answering OK. */
async function firstRun(narrow: string[]): Promise<string[]> {
  const calls: string[][] = [];
  await judgeCoverage({
    narrow, narrowUnreadable: "", ceiling: CEILING,
    selection: { suites: narrow, fullRun: false, reasons: [] }, passes: [narrow],
    bounded: async (suites) => {
      calls.push(suites);
      return { predictedMs: 1, boundMs: 5000, r: ok };
    },
    head: () => "head-sha", isUncovered: () => false, refusalText: (o) => o, isMissingSf: () => false,
  });
  return calls[0] ?? [];
}


test("W1-T16406 criterion 1: the narrow pass selects a changed file's declared and read-call readers beside its importer", async () => {
  const t = tree({
    ...SOURCES,
    "test/declares.test.ts": declares("src/lib/a.ts"),
    "test/reads.test.ts": reads("src/lib/a.ts"),
    "test/importer.test.ts": importLine("a", "src/lib/a.ts"),
    "test/other-reader.test.ts": reads("src/lib/b.ts"),
  });
  try {
    assert.deepEqual(await coverageNarrowSuites(t.dir, ["src/lib/a.ts"]),
      ["test/declares.test.ts", "test/importer.test.ts", "test/reads.test.ts"], "a reader of an unchanged file stays out");
  } finally {
    t.cleanup();
  }
});

test("W1-T16406 criterion 2: a run cut to the ceiling adds a reader group that still fits", async () => {
  const hubImporters = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`test/hub-${String(i).padStart(2, "0")}.test.ts`, importLine("hub", "src/hub.ts")]));
  const t = tree({ ...SOURCES, "src/hub.ts": "export const hub = () => 0;\n", ...hubImporters, "test/hub-reader.test.ts": declares("src/hub.ts") });
  try {
    const narrow = await coverageNarrowSuites(t.dir, ["src/hub.ts", "src/lib/a.ts"]);
    assert.ok(narrow.length > CEILING, "positive control: the listing is over the ceiling, so the run is cut");
    const run = await firstRun(narrow);
    assert.ok(run.length <= CEILING && run.length < narrow.length, `the narrow run was cut: ${run.length}`);
    assert.ok(run.includes("test/hub-reader.test.ts"), "the reader of the hub file runs although the hub's importers do not fit");
  } finally {
    t.cleanup();
  }
});

test("W1-T16406 criterion 3: readers never displace an importer group, and with no reader the listing is as before", async () => {
  const manyReaders = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`test/a-reader-${String(i).padStart(2, "0")}.test.ts`, declares("src/lib/a.ts")]));
  const crowded = tree({ ...SOURCES, ...manyReaders, "test/a-importer.test.ts": importLine("a", "src/lib/a.ts"), "test/b-importer.test.ts": importLine("b", "src/lib/b.ts") });
  try {
    const run = await firstRun(await coverageNarrowSuites(crowded.dir, ["src/lib/a.ts", "src/lib/b.ts"]));
    assert.deepEqual(run, ["test/a-importer.test.ts", "test/b-importer.test.ts"], "45 readers do not fit beside the importers, so the importer run is unchanged");
  } finally {
    crowded.cleanup();
  }

  const t = tree({ ...SOURCES, "test/importer.test.ts": importLine("a", "src/lib/a.ts"), "test/b-reader.test.ts": reads("src/lib/b.ts"), "test/own.test.ts": "export {};\n" });
  try {
    assert.deepEqual(await coverageNarrowSuites(t.dir, ["src/lib/a.ts", "test/own.test.ts"]), ["test/importer.test.ts", "test/own.test.ts"]);
    assert.deepEqual(await coverageNarrowSuites(t.dir, ["README.md"]), [], "no changed src or test file selects nothing");
  } finally {
    t.cleanup();
  }
});
