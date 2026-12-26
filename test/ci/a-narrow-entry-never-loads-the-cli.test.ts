/**
 * W1-T18572: the entries that exist to load less than the whole CLI (W1-T7728, W1-T9722), each walked through its static
 * imports. They stand apart from the suites that start real children from those entries, because any change to an import they
 * reach has to run this walk and none of those children.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runtimeSpecifiers } from "#src/lib/source-text-readers.js";
import { tickReadWorkerUrl } from "#src/lib/tick-read-worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @census-closure: src/check-proof-main.ts src/lib/tick-read-worker.ts scripts/head-identity-gate.mjs scripts/credit-surface-gate.mjs
// @census-reads: src/ — every file those entries reach through runtime imports.
/** The repo-relative src files reachable from `entry` through runtime imports. */
function importGraph(entry: string): Set<string> {
  const seen = new Set([entry]);
  for (const file of seen) {
    for (const spec of runtimeSpecifiers(readFileSync(join(REPO_ROOT, file), "utf8"))) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(REPO_ROOT, dirname(file), spec);
      const found = [target.replace(/\.js$/, ".ts"), target.replace(/\.mjs$/, ".mts"), target].find((path) => existsSync(path));
      assert.ok(found, `${file} imports ${spec}, which resolves to no file`);
      seen.add(relative(REPO_ROOT, found));
    }
  }
  return seen;
}

test("W1-T7728: the narrow check-proof entry never imports the run-task module", () => {
  const graph = importGraph("src/check-proof-main.ts");
  assert.ok(graph.has("src/lib/check-proof.ts"), "the entry must use the extracted executor");
  assert.ok(graph.has("src/lib/review.ts"), "positive control: the reviewer executor was traversed");
  assert.equal(graph.has("src/run-task.ts"), false, "a narrow child must not load the CLI");
});

test("W1-T9722: the read-plane worker entry never imports run-task", () => {
  const entry = relative(REPO_ROOT, fileURLToPath(tickReadWorkerUrl()));
  assert.equal(entry, "src/lib/tick-read-worker.ts", "the read-plane worker entry is this module's own URL");
  const graph = importGraph(entry);
  assert.ok(graph.has("src/lib/read-plane.worker.ts"), "positive control: the walk reaches the worker glue");
  assert.ok(graph.has("src/lib/status.ts"), "positive control: the walk reaches the producer's deep imports");
  assert.equal(graph.has("src/run-task.ts"), false, "the narrow entry never loads the CLI");
});

/** Every push runs the head-identity gate, and an existing branch's push runs it twice: loading the CLI took it about 3 s. */
function assertReadsShapesAlone(gate: string): void {
  const graph = importGraph(gate);
  assert.ok(graph.has("src/lib/head-shapes.ts"), "positive control: the walk reaches the shapes");
  for (const heavy of ["src/run-task.ts", "src/lib/sweep.ts", "src/lib/review.ts", "src/lib/dep-review.ts"]) {
    assert.equal(graph.has(heavy), false, `${gate} must not load ${heavy}`);
  }
}

test("the head-identity-gate reads its branch shapes without loading the CLI", () => assertReadsShapesAlone("scripts/head-identity-gate.mjs"));

test("the credit-surface-gate reads its branch shapes without loading the CLI", () => assertReadsShapesAlone("scripts/credit-surface-gate.mjs"));
