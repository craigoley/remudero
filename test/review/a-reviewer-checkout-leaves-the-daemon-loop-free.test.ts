/**
 * The daemon runs semantic reviews in-process, and the reviewer's disposable checkout used synchronous git: the clone,
 * the origin/main pin, the checkout, the HEAD read and the integrity status each held the daemon loop for as long as
 * git ran. On 2026-12-15 (20:56-02:05 UTC) those calls held the loop about 91 s across 30 reviews. Every step is now
 * awaited, so the loop keeps turning while git works.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertReviewerSnapshotIntegrity, materializeReviewerSnapshot } from "#src/cli/commands/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const HOST = { GIT_UNTRACKED_FILES_ALL: "--untracked-files=all" };

/** Counts loop turns (setImmediate callbacks) while `work` runs; a synchronous body lets none run. */
async function loopTurnsDuring<T>(work: () => Promise<T> | T): Promise<{ result: T; turns: number }> {
  let turns = 0;
  let running = true;
  const turn = (): void => {
    if (!running) return;
    turns++;
    setImmediate(turn);
  };
  setImmediate(turn);
  const pending = work();
  // Read the count the moment the call has settled, before this await can let a queued turn run.
  const result = await pending;
  const seen = turns;
  running = false;
  return { result, turns: seen };
}

test("the reviewer checkout's clone, checkout and reads keep the daemon loop turning", async () => {
  const repo = gitRepo({ kind: "reviewer-loop-free" });
  const reviewRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reviewer-loop-free-`));
  try {
    writeFileSync(join(repo.dir, "a.txt"), "a\n");
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", "a");
    const head = repo.git("rev-parse", "HEAD");
    repo.git("update-ref", "refs/remotes/origin/main", head);

    const materialized = await loopTurnsDuring(() => materializeReviewerSnapshot(reviewRoot, repo.dir, head));
    assert.equal(materialized.result.cwd, join(reviewRoot, "checkout"));
    assert.equal(materialized.result.originMain, head);
    assert.ok(materialized.turns > 0, `the loop turned while the checkout was made (turns: ${materialized.turns})`);

    const checked = await loopTurnsDuring(() => assertReviewerSnapshotIntegrity(HOST, materialized.result.cwd, head));
    assert.ok(checked.turns > 0, `the loop turned while the checkout's integrity was read (turns: ${checked.turns})`);
  } finally {
    repo.cleanup();
    rmSync(reviewRoot, { recursive: true, force: true });
  }
});

test("the awaited reviewer checkout still refuses a source whose HEAD is not the PR head", async () => {
  const repo = gitRepo({ kind: "reviewer-loop-free-mismatch" });
  const reviewRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reviewer-loop-free-`));
  try {
    await assert.rejects(materializeReviewerSnapshot(reviewRoot, repo.dir, "f".repeat(40)),
      (e: unknown) => e instanceof Error && e.name === "ReviewerSnapshotError" && /does not match the PR head/.test(e.message));
  } finally {
    repo.cleanup();
    rmSync(reviewRoot, { recursive: true, force: true });
  }
});
