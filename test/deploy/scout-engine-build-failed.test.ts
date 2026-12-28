import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureEngineTree, listEngines } from "#src/lib/engine-tree.js";

test("W1-T19517: the symptom is still recorded when its failure occurs", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-t19517-"));
  try {
    const state = join(root, "state");
    const repoDir = join(state, "worktrees", "run");
    // A worker can replace its node_modules link with a directory it controls.
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    const sha = "a".repeat(40);
    const hash = "b".repeat(64);
    const rows: { step: string; extra?: Record<string, unknown> }[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await ensureEngineTree(state, sha, hash, {
        repoDir,
        storeRoot: join(root, "store"),
        log: (step, extra) => { rows.push({ step, extra }); },
      });
      assert.equal(result.kind, "failed");
      if (result.kind !== "failed") assert.fail("an untrusted install must refuse the engine");
      assert.match(result.reason, /^node-modules-untrusted:/);
      assert.deepEqual(rows[attempt], {
        step: "engine.build_failed",
        extra: { sha, source_hash: hash, reason: result.reason },
      });
    }
    assert.equal(rows.length, 2, "each actual failure remains visible");
    assert.deepEqual(listEngines(state), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
