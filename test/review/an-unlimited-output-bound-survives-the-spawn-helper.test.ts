/**
 * 2026-12-22: the spawn helper takes its request as JSON, which writes `maxBuffer: Infinity` as null, and execFile reads
 * a null bound as zero bytes. The reviewer integrity check asks for no bound (W1-T14939), so through a helper a changed
 * checkout was refused as "unreadable" instead of "dirty". Seen in shard 2's shared test pool, where another file had
 * left a helper installed; the ledger holds no such row from a real review.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { assertReviewerSnapshotIntegrity, ReviewerSnapshotError } from "#src/cli/commands/review.js";
import { execFileRouted, installSpawnHelper, startSpawnHelper, type SpawnHelper } from "#src/lib/spawn-helper.js";
import { gitRepo } from "#test/helpers/git-repo.js";

let helper: SpawnHelper;
let routed: Array<Record<string, unknown>>;
beforeEach(() => {
  routed = [];
  helper = startSpawnHelper({ log: (step, extra) => { if (step === "spawn.routed") routed.push(extra ?? {}); } });
  installSpawnHelper(helper);
});
afterEach(() => {
  installSpawnHelper(undefined);
  helper.stop();
});

test("W1-T17922 criterion 1: a changed reviewer checkout is refused as dirty through the spawn helper", async () => {
  const repo = gitRepo({ kind: "bound-dirty" });
  try {
    const head = repo.git("rev-parse", "HEAD");
    const host = { GIT_UNTRACKED_FILES_ALL: "--untracked-files=all" };
    await assertReviewerSnapshotIntegrity(host, repo.dir, head);
    writeFileSync(join(repo.dir, "left-by-the-reviewer.txt"), "x\n");
    await assert.rejects(assertReviewerSnapshotIntegrity(host, repo.dir, head),
      (e) => e instanceof ReviewerSnapshotError && e.reason === "dirty" && e.unreadable === undefined);
    assert.ok(routed.some((row) => row.via === "helper"), `control: git ran in the helper: ${JSON.stringify(routed)}`);
  } finally {
    repo.cleanup();
  }
});

test("W1-T17922 criterion 2: an unlimited bound carries more than Node's 1 MiB default through the helper, and a finite bound still refuses", async () => {
  const print = (bytes: number) => ["-e", `process.stdout.write("x".repeat(${bytes}))`];
  const { stdout } = await execFileRouted(process.execPath, print(3 << 20), { encoding: "utf8", maxBuffer: Infinity });
  assert.equal(stdout.length, 3 << 20);
  await assert.rejects(execFileRouted(process.execPath, print(64), { encoding: "utf8", maxBuffer: 16 }),
    { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
});
