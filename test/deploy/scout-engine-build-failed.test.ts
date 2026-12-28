import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildEngineAfterStore, ensureEngineTree, hardenedEngineGit, listEngines } from "#src/lib/engine-tree.js";
import { gitRepo } from "#test/helpers/git-repo.js";

test("W1-T19517: engine.build_failed no longer recurs", async (t) => {
  const repo = gitRepo({ scope: t, kind: "t19517-engine" });
  try {
    const state = join(repo.dir, "state");
    const worker = join(repo.dir, "worktrees", "run");
    const checkout = repo.addWorktree(worker, "run-fixture");
    const sha = checkout.git("rev-parse", "HEAD");
    mkdirSync(join(repo.dir, "node_modules"));
    const hash = "b".repeat(64);
    const rows: { step: string; extra?: Record<string, unknown> }[] = [];
    let retired = false;
    // run-task-verb starts this pass unawaited; retirement can overlap its git operations.
    await buildEngineAfterStore(worker, state, join(repo.dir, "store"), { kind: "present", hash },
      (step, extra) => { rows.push({ step, extra }); }, {
        git: async (dir, args) => {
          if (!retired && args[0] === "worktree" && args[1] === "add") {
            repo.git("worktree", "remove", "--force", worker);
            retired = true;
          }
          return hardenedEngineGit(dir, args);
        },
        materialize: () => ({ outcome: "hit", hash }),
        isCurrent: () => true,
      });
    assert.equal(retired, true, "the producer checkout was retired during the pass");
    assert.equal(existsSync(worker), false);
    const engines = listEngines(state);
    assert.equal(engines.length, 1, JSON.stringify(rows));
    assert.equal(engines[0]?.sha, sha, "publication keeps the worker's captured revision");
    assert.equal((await hardenedEngineGit(engines[0]!.root, ["rev-parse", "HEAD"])).trim(), sha);
    assert.deepEqual(rows.map(({ step }) => step), ["engine.built"]);
    // Subsequent passes reuse the published engine through the surviving managed checkout.
    await buildEngineAfterStore(repo.dir, state, join(repo.dir, "store"), { kind: "present", hash },
      (step, extra) => { rows.push({ step, extra }); }, { isCurrent: () => true });
    assert.deepEqual(rows.map(({ step }) => step), ["engine.built"]);
  } finally {
    repo.cleanup();
  }
});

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

    // Worktree retirement can remove the producer's checkout before the post-store pass reads HEAD.
    rmSync(repoDir, { recursive: true, force: true });
    await buildEngineAfterStore(repoDir, state, join(root, "store"), { kind: "present", hash },
      (step, extra) => { rows.push({ step, extra }); });
    assert.equal(rows.length, 3);
    assert.equal(rows[2]?.step, "engine.build_failed");
    assert.equal(rows[2]?.extra?.source_hash, hash);
    assert.match(String(rows[2]?.extra?.reason), /^engine pass threw: .+/);
    assert.deepEqual(listEngines(state), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
