import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findTaskShard, requestScopeAmendment, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("proof amendment refuses when its worktree shard has drifted", async (t) => {
  const taskId = "W1-T1";
  const shardPath = `plan/tasks.d/${taskId}-fixture.yaml`;
  const shardText = `- id: ${taskId}\n  files: [src/existing.ts]\n  acceptance:\n    - claim: original claim\n      proof: 'unit test: original proof'\n`;
  const cases = [
    { name: "changed shard text", path: shardPath, text: shardText.replace("original claim", "revised claim") },
    { name: "moved shard", path: `plan/tasks.d/${taskId}-moved.yaml`, text: shardText },
    { name: "missing shard", path: undefined, text: undefined },
  ];

  for (const drift of cases) {
    await t.test(drift.name, (t) => {
      const { dir } = ownedFixtureDir(t, "proof-amendment-shard-drift");
      const repoDir = join(dir, "observed");
      const worktreePath = join(dir, "amendment");
      mkdirSync(join(repoDir, "plan/tasks.d"), { recursive: true });
      writeFileSync(join(repoDir, shardPath), shardText);
      const effects: string[] = [];
      const deps: ProofAmendmentWritePorts = {
        repoDir,
        findShard: (root, id) => {
          assert.equal(id, taskId);
          effects.push(`read:${root}`);
          return findTaskShard(root, id);
        },
        worktreePathFor: () => worktreePath,
        worktreeAdd: (root, path) => {
          assert.equal(root, repoDir);
          assert.equal(path, worktreePath);
          effects.push("add");
          mkdirSync(join(path, "plan/tasks.d"), { recursive: true });
          if (drift.path !== undefined) writeFileSync(join(path, drift.path), drift.text!);
        },
        worktreeRemove: (root, path) => {
          assert.equal(root, repoDir);
          assert.equal(path, worktreePath);
          effects.push("remove");
          rmSync(path, { recursive: true });
        },
        lookupIdentity: () => undefined,
        probeExisting: () => undefined,
        writeFile: () => assert.fail("a drifted shard must not be overwritten"),
        gitAdd: () => assert.fail("a refused amendment must not stage"),
        gitCommit: () => assert.fail("a refused amendment must not commit"),
        gitPush: () => assert.fail("a refused amendment must not push"),
        createPr: () => assert.fail("a refused amendment must not open a PR"),
        recordIdentity: () => assert.fail("a refused amendment must not record an identity"),
        updateBranch: () => assert.fail("a refused amendment must not update the implementation branch"),
      };

      const outcome = requestScopeAmendment({
        taskId, prNumber: 42, prUrl: "https://github.com/acme/repo/pull/42", headSha: "head-a",
        trailerTaskId: taskId, paths: ["src/new.ts"], changedPaths: ["src/new.ts"],
      }, deps);

      assert.deepEqual(outcome, {
        kind: "refused", reason: "shard-drifted", detail: "the amendment base differs from the observed task shard",
      });
      assert.deepEqual(effects, [`read:${repoDir}`, "add", `read:${worktreePath}`, "remove"]);
      assert.equal(readFileSync(join(repoDir, shardPath), "utf8"), shardText);
      assert.equal(existsSync(worktreePath), false);
    });
  }
});
