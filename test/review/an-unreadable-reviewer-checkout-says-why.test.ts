/**
 * W1-T14938: #20913 lost four semantic reviews to "semantic reviewer checkout integrity is unreadable", and the row
 * dropped the git error, so the cause could not be read from the ledger. The integrity check now runs each git read
 * alone, and the row names the failing subcommand, its error and whether the checkout path still exists. The
 * refusal itself (phase, reason, message) is unchanged.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitRepo } from "#test/helpers/git-repo.js";
import {
  assertReviewerSnapshotIntegrity,
  assertShadowSnapshotIntegrity,
  ReviewerSnapshotError,
  reviewerSnapshotErrorRow,
} from "#src/cli/commands/review.js";
import { runShadowJudge, shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import type { Mount } from "#src/lib/mounts.js";

const HOST = { GIT_UNTRACKED_FILES_ALL: "--untracked-files=all" };

/** A one-commit checkout with the fixture's own git identity (CI has none). */
async function withCheckout(fn: (dir: string, head: string) => Promise<void>): Promise<void> {
  const repo = gitRepo({ kind: "w1-t14938" });
  try {
    await fn(repo.dir, repo.git("rev-parse", "HEAD"));
  } finally {
    repo.cleanup();
  }
}

async function refusal(dir: string, head: string): Promise<ReviewerSnapshotError> {
  try {
    await assertReviewerSnapshotIntegrity(HOST, dir, head);
  } catch (e) {
    assert.ok(e instanceof ReviewerSnapshotError, `a ReviewerSnapshotError, got ${String(e)}`);
    return e;
  }
  assert.fail("the integrity check accepted the checkout");
}

test("W1-T14938 criterion 1: an unreadable reviewer checkout row names the git command, its error and whether the path exists", async () => {
  // rev-parse fails: HEAD holds garbage.
  await withCheckout(async (dir, head) => {
    writeFileSync(join(dir, ".git", "HEAD"), "not a ref\n");
    const row = reviewerSnapshotErrorRow(await refusal(dir, head));
    assert.equal(row.git_command, "rev-parse");
    assert.match(String(row.git_error), /\S/);
    assert.equal(row.checkout_exists, true);
  });
  // rev-parse succeeds and status fails: the index is corrupt.
  await withCheckout(async (dir, head) => {
    writeFileSync(join(dir, ".git", "index"), "corrupt index\n");
    const row = reviewerSnapshotErrorRow(await refusal(dir, head));
    assert.equal(row.git_command, "status");
    assert.match(String(row.git_error), /index/i);
    assert.equal(row.checkout_exists, true);
  });
  // The checkout path is gone.
  await withCheckout(async (dir, head) => {
    rmSync(dir, { recursive: true, force: true });
    const row = reviewerSnapshotErrorRow(await refusal(dir, head));
    assert.equal(row.git_command, "rev-parse");
    assert.equal(row.checkout_exists, false);
  });
});

test("W1-T14938 criterion 1: an unreadable reviewer checkout row names the git command, its error and whether the path exists, through the shadow judge", async () => {
  // runShadowJudge logs a judge error only as shadow_judge.unavailable; the shadow call site's integrity check
  // must still write the review.reviewer.integrity_error row, and the shadow result is still discarded.
  let n = 0;
  while (!shadowJudgeSampled(`review:w1-t14938-${n}`)) n++;
  const mount = (model: string): Mount => ({ model, effort: "high", maxTurns: 12, contextBudget: 1 });
  const repo = gitRepo({ kind: "w1-t14938-shadow" });
  try {
    const head = repo.git("rev-parse", "HEAD");
    writeFileSync(join(repo.dir, ".git", "index"), "corrupt index\n");
    const rows: { step: string; fields: Record<string, unknown> }[] = [];
    const log = (step: string, fields: Record<string, unknown>) => { rows.push({ step, fields }); };
    await runShadowJudge({
      surface: "review", key: `w1-t14938-${n}`, primaryMount: mount("primary"), primaryDecision: [],
      mounts: [mount("primary"), mount("shadow")], log,
      judge: async () => {
        await assertShadowSnapshotIntegrity(HOST, repo.dir, head, log);
        return { decision: [] };
      },
    });
    const integrity = rows.filter((row) => row.step === "review.reviewer.integrity_error");
    assert.equal(integrity.length, 1, JSON.stringify(rows));
    assert.equal(integrity[0]!.fields.reason, "unreadable");
    assert.equal(integrity[0]!.fields.git_command, "status");
    assert.match(String(integrity[0]!.fields.git_error), /index/i);
    assert.equal(integrity[0]!.fields.checkout_exists, true);
    assert.deepEqual(rows.map((row) => row.step), ["review.reviewer.integrity_error", "shadow_judge.unavailable"],
      "the shadow result is discarded, never paired");
  } finally {
    repo.cleanup();
  }
});

test("W1-T14938 criterion 2: an unreadable checkout is still refused as before", async () => {
  await withCheckout(async (dir, head) => {
    writeFileSync(join(dir, ".git", "HEAD"), "not a ref\n");
    const e = await refusal(dir, head);
    assert.equal(e.phase, "integrity");
    assert.equal(e.reason, "unreadable");
    assert.equal(e.message, "semantic reviewer checkout integrity is unreadable");
    const row = reviewerSnapshotErrorRow(e);
    assert.equal(row.reason, "unreadable");
    assert.equal(row.error, "semantic reviewer checkout integrity is unreadable");
  });
  await withCheckout(async (dir) => {
    const e = await refusal(dir, "f".repeat(40));
    assert.deepEqual([e.phase, e.reason, e.message], ["integrity", "head-mismatch", "semantic reviewer changed the checkout HEAD"]);
    assert.deepEqual(reviewerSnapshotErrorRow(e), { reason: "head-mismatch", error: "semantic reviewer changed the checkout HEAD" });
  });
  await withCheckout(async (dir, head) => {
    writeFileSync(join(dir, "stray.txt"), "x\n");
    const e = await refusal(dir, head);
    assert.deepEqual([e.phase, e.reason, e.message], ["integrity", "dirty", "semantic reviewer changed the disposable checkout"]);
    assert.deepEqual(reviewerSnapshotErrorRow(e), { reason: "dirty", error: "semantic reviewer changed the disposable checkout" });
  });
  await withCheckout(async (dir, head) => {
    await assert.doesNotReject(assertReviewerSnapshotIntegrity(HOST, dir, head), "an exact, clean checkout still passes");
  });
});

test("W1-T14938 criterion 2: an unreadable checkout is still refused as before, when the diagnostic row cannot be written", async () => {
  // A full disk makes the ledger append throw: the checkout refusal, never the disk error, is what the shadow judge sees.
  let n = 0;
  while (!shadowJudgeSampled(`review:w1-t14938-enospc-${n}`)) n++;
  const mount = (model: string): Mount => ({ model, effort: "high", maxTurns: 12, contextBudget: 1 });
  const repo = gitRepo({ kind: "w1-t14938-enospc" });
  try {
    const head = repo.git("rev-parse", "HEAD");
    writeFileSync(join(repo.dir, ".git", "index"), "corrupt index\n");
    const rows: { step: string; fields: Record<string, unknown> }[] = [];
    const log = (step: string, fields: Record<string, unknown>) => {
      if (step.startsWith("review.reviewer.")) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      rows.push({ step, fields });
    };
    await assert.rejects(assertShadowSnapshotIntegrity(HOST, repo.dir, head, log),
      (e: unknown) => e instanceof ReviewerSnapshotError && e.reason === "unreadable", "the original refusal is rethrown");
    await runShadowJudge({
      surface: "review", key: `w1-t14938-enospc-${n}`, primaryMount: mount("primary"), primaryDecision: [],
      mounts: [mount("primary"), mount("shadow")], log,
      judge: async () => {
        await assertShadowSnapshotIntegrity(HOST, repo.dir, head, log);
        return { decision: [] };
      },
    });
    assert.deepEqual(rows.map((row) => row.step), ["shadow_judge.unavailable"], "the shadow result is still discarded");
    const recorded = JSON.stringify(rows[0]!.fields);
    assert.match(recorded, /semantic reviewer checkout integrity is unreadable/, recorded);
    assert.doesNotMatch(recorded, /ENOSPC/, recorded);
  } finally {
    repo.cleanup();
  }
});
