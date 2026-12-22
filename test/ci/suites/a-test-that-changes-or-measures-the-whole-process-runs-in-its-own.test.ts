/**
 * test/ci/suites/a-test-that-changes-or-measures-the-whole-process-runs-in-its-own.test.ts — W1-T17707.
 *
 * On 12 green main CI runs of 2026-12-21, 28 of 96 ci-shard jobs took ~30 minutes instead of ~8: a pooled file
 * failed only because the files before it shared its process, so the shard re-ran ~430 files isolated and then
 * searched for the leak. The census read the test file alone. A suite that calls review-head-hold-fixture's
 * `holdInstance` twice in one test left HOME naming a deleted folder, and later files failed with "could not
 * resolve the `claude` binary"; two others set V8 flags or ran a vm context.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error — plain .mjs, no declaration file.
import * as pool from "#scripts/pure-test-pool.mjs";

type Verdict = { admitted: boolean; reasons: string[] };
type Read = (path: string) => string;
const censusFile = pool.censusFile as (file: string, opts: { root?: string; readFile?: Read; helpers?: Map<string, unknown> }) => Verdict;
const partitionPool = pool.partitionPool as (files: string[], opts: { fast: string[]; root?: string; readFile?: Read }) => { pooled: string[]; refusals: Record<string, string[]> };

// Split so this file's sample imports are not counted as its own location-relative imports (W1-T9864).
const HERE = ".";
const HELPERS = `${HERE}./helpers`;
const BODY = 'import { test } from "node:test";\ntest("x", () => {});\n';

/** A reader over an in-memory tree that counts its reads; a path it does not hold is ENOENT, as on disk. */
function tree(files: Record<string, string | Error>): { readFile: Read; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    readFile: (path) => {
      reads.push(path);
      const held = files[path];
      if (held instanceof Error) throw held;
      if (held === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      return held;
    },
  };
}

test("W1-T17707 criterion 1: a file whose helper writes process.env, directly or through another helper, is kept out of the pool by name", () => {
  const { readFile, reads } = tree({
    "test/a/direct.test.ts": `import { home } from "#test/helpers/home.js";\n${BODY}`,
    "test/a/through.test.ts": `import { world } from "${HELPERS}/world.js";\n${BODY}`,
    "test/a/clean.test.ts": `import { sum } from "${HELPERS}/sum.js";\n${BODY}`,
    "test/helpers/home.ts": 'export const home = () => { process.env.HOME = "/tmp/x"; };\n',
    "test/helpers/world.ts": `export { home as world } from "${HERE}/home.js";\nimport "${HERE}/world.js";\n`,
    "test/helpers/sum.ts": 'import { spawnSync } from "node:child_process";\nexport const sum = 1;\n',
  });
  const files = ["test/a/direct.test.ts", "test/a/through.test.ts", "test/a/clean.test.ts"];
  const { pooled, refusals } = partitionPool(files, { fast: files, root: "", readFile });
  assert.deepEqual(pooled, ["test/a/clean.test.ts"], "a helper that only imports child_process changes nothing for its importers");
  assert.deepEqual(refusals["test/a/direct.test.ts"], ["process.env write in test/helpers/home.ts"]);
  assert.deepEqual(refusals["test/a/through.test.ts"], ["process.env write in test/helpers/home.ts"]);
  assert.equal(reads.filter((path) => path === "test/helpers/home.ts").length, 1, "a shard reads each helper once");

  // The suite whose helper left HOME behind for every later file in its shard.
  const leaker = censusFile("test/sweep/a-passing-reviews-own-update-passes-its-own-head-hold.test.ts", { root: REPO_ROOT });
  assert.deepEqual(leaker, { admitted: false, reasons: ["process.env write in test/helpers/review-head-hold-fixture.ts"] });
});

test("W1-T17707 criterion 2: a file that sets V8 flags or runs a vm context is kept out of the pool by name", () => {
  for (const [file, reasons] of [
    ["test/memory/each-daemon-memory-row-counts-its-collections.test.ts", ["V8 flags", "vm context"]],
    ["test/gardeners/a-long-sweep-reason-is-read-for-its-failed-check-in-one-scan.test.ts", ["vm context"]],
  ] as const) {
    assert.deepEqual(censusFile(file, { root: REPO_ROOT }), { admitted: false, reasons: [...reasons] }, file);
  }
});

test("W1-T17707 criterion 3: a helper that cannot be read refuses its importer, and an import written in a fixture string does not", () => {
  const denied = Object.assign(new Error("EACCES: denied"), { code: "EACCES" });
  const { readFile } = tree({
    "test/a/denied.test.ts": `import { x } from "${HELPERS}/denied.js";\n${BODY}`,
    "test/a/quoted.test.ts": `const fixture = 'import { x } from "${HELPERS}/absent.js"';\n${BODY}`,
    "test/helpers/denied.ts": denied,
  });
  assert.deepEqual(censusFile("test/a/denied.test.ts", { root: "", readFile }), { admitted: false, reasons: ["unreadable helper test/helpers/denied.ts: EACCES: denied"] });
  assert.deepEqual(censusFile("test/a/quoted.test.ts", { root: "", readFile }), { admitted: true, reasons: [] });
});

test("W1-T17707 criterion 4: the census reads a large daemon suite in one scan", () => {
  // The heartbeat rule was unanchored, so a source without both of its words was rescanned from every character:
  // about 1 s at 60 KB, growing with the square, so minutes at this size. One scan takes milliseconds.
  const source = `${BODY}runDaemon();\n${"const filler = 1;\n".repeat(50_000)}`;
  const heartbeat = (pool.POOL_REFUSALS as Array<{ name: string; pattern: RegExp }>).find(({ name }) => name === "daemon heartbeat worker-heap integration");
  assert.ok(heartbeat, "the rule is named");
  assert.ok(heartbeat.pattern.source.startsWith("^"), "the rule starts at the start of the source only");
  assert.equal(heartbeat.pattern.test(source), false);
  assert.equal(heartbeat.pattern.test(`${source}workerHeapReadings();\n`), true, "it still finds both words anywhere in the source");
});
