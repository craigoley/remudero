// test/worker/scout-child-entry-store-build-failed.test.ts — W1-T18727.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildIntoStore, SOURCE_CHANGED_DURING_BUILD, SOURCE_CHANGED_RERUNS, type RunBuildScript } from "#src/lib/child-entry-store.js";

const HASH = "a".repeat(64);
const MOVED = "b".repeat(64);
const fixture = (): { tree: string; store: string; done: () => void } => {
  const tree = mkdtempSync(join(tmpdir(), "rmd-t18727-tree-"));
  const store = mkdtempSync(join(tmpdir(), "rmd-t18727-store-"));
  mkdirSync(join(tree, "scripts"));
  writeFileSync(join(tree, "scripts", "build-child-entries.mjs"), "");
  return { tree, store, done: () => { rmSync(tree, { recursive: true, force: true }); rmSync(store, { recursive: true, force: true }); } };
};
const moving = (failures: number, calls: { builds: number }): RunBuildScript => async (_s, args) => {
  if (args.includes("--hash")) return `source hash ${HASH}\n`;
  calls.builds++;
  if (calls.builds <= failures) throw new Error(`CHILD-ENTRY BUILD FAILED: ${SOURCE_CHANGED_DURING_BUILD}; rerun the build`);
  return `source hash ${HASH}\n`;
};

/** A tree edited during its build: the first build is refused or prints the new hash, and the hash asked again is MOVED. */
const edited = (how: "refused" | "other-hash", calls: { builds: number }): RunBuildScript => {
  let hashes = 0;
  return async (_s, args) => {
    if (args.includes("--hash")) return `source hash ${hashes++ === 0 ? HASH : MOVED}\n`;
    calls.builds++;
    if (calls.builds > 1) return `source hash ${MOVED}\n`;
    if (how === "refused") throw new Error(`CHILD-ENTRY BUILD FAILED: ${SOURCE_CHANGED_DURING_BUILD}; rerun the build`);
    return `source hash ${MOVED}\n`;
  };
};

test("W1-T18727: child_entry.store_build_failed no longer recurs", async () => {
  const { tree, store, done } = fixture();
  try {
    for (const how of ["refused", "other-hash"] as const) {
      const calls = { builds: 0 };
      // The empty fixture build ends at built-manifest-invalid, which proves the rerun, under the NEW hash, reached the
      // publish check rather than failing on source-moved-during-build.
      const result = await buildIntoStore(tree, { storeRoot: store, runScript: edited(how, calls) });
      assert.equal(calls.builds, 2, `${how}: the build ran again after the tree moved`);
      assert.deepEqual(result, { kind: "failed", reason: "built-manifest-invalid", hash: MOVED }, how);
      assert.deepEqual(readdirSync(store), []);
    }
  } finally { done(); }
});

test("W1-T18727: the symptom is still recorded when its failure occurs", async () => {
  const { tree, store, done } = fixture();
  try {
    const calls = { builds: 0 };
    const rows: [string, Record<string, unknown> | undefined][] = [];
    const result = await buildIntoStore(tree, { storeRoot: store, log: (s, e) => void rows.push([s, e]), runScript: moving(99, calls) });
    assert.equal(calls.builds, SOURCE_CHANGED_RERUNS + 1, "bounded: a tree that keeps moving is not rebuilt forever");
    assert.equal(result.kind, "failed");
    assert.equal(rows[0]?.[0], "child_entry.store_build_failed");
    assert.match(String(rows[0]?.[1]?.reason), /src\/ changed while the child entries were being built/);
  } finally { done(); }
});
