/**
 * W1-T13123: every fix.round_reapply_refused row of 2026-12-04/05 (seven) read "merging <tip> did not complete
 * cleanly", and every moved tip was an operator hand push that fixed the same finding the round was fixing
 * (dc48445 on #21618, 177364f on #21679, ...). The fixtures below reproduce that production shape: a real clone
 * whose remote branch moves by another commit editing the SAME lines, under the default merge config (the
 * fixture sets no merge.ff or any other merge preference; production sets none either).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { realFixRoundReapplyPorts, reapplyFixRoundOnMovedTip } from "#src/lib/fix-round-reapply.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** A round commits its fix to `shared.txt`; meanwhile another writer pushes `upstreamFile` to the same branch. */
function movedBranch(t: TestContext, upstreamFile: string, upstreamText: string) {
  const upstream = gitRepo({ scope: t, kind: "reapply-upstream" });
  writeFileSync(join(upstream.dir, "shared.txt"), "base\n");
  upstream.git("add", ".");
  upstream.git("commit", "-m", "seed shared file");
  const round = gitRepo({ scope: t, cloneFrom: upstream.dir, kind: "reapply-round" });
  round.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  round.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const leaseBaseSha = round.git("rev-parse", "HEAD");
  writeFileSync(join(round.dir, "shared.txt"), "the round's fix\n");
  round.git("commit", "-am", "fix: round edit");
  const committedSha = round.git("rev-parse", "HEAD");
  writeFileSync(join(upstream.dir, upstreamFile), upstreamText);
  upstream.git("add", ".");
  upstream.git("commit", "-m", "another writer pushes to the branch while the round runs");
  const remoteTip = upstream.git("rev-parse", "HEAD");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  return { round, remoteTip, committedSha, leaseBaseSha, rows,
    run: () => reapplyFixRoundOnMovedTip({ wt: round.dir, branch: "main", leaseBaseSha, committedSha },
      realFixRoundReapplyPorts, (step, extra) => rows.push({ step, ...extra })) };
}

const mergeHeadExists = (fx: ReturnType<typeof movedBranch>) =>
  existsSync(fx.round.git("rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"));

test("W1-T13123: fix.round_reapply_refused no longer recurs", async t => {
  // The production shape: the moved tip edits the very line the round edited.
  const fx = movedBranch(t, "shared.txt", "the operator's fix\n");
  const result = await fx.run();
  assert.equal(result.reapplied, false);
  assert.ok(!result.reapplied && "superseded" in result, JSON.stringify(fx.rows));
  assert.equal(result.superseded, true);
  assert.equal(result.remoteTip, fx.remoteTip);
  assert.deepEqual(result.conflictedPaths, ["shared.txt"]);
  assert.deepEqual(fx.rows, [{ step: "fix.round_reapply_superseded", branch: "main",
    lease_base_sha: fx.leaseBaseSha, committed_sha: fx.committedSha, remote_tip: fx.remoteTip,
    conflicted_paths: ["shared.txt"], reason: result.reason }]);
  assert.match(result.reason, /already changes the lines this round changed in shared\.txt/);
  // Never auto-resolved: the round's commit is untouched and the merge is fully aborted.
  assert.equal(fx.round.git("rev-parse", "HEAD"), fx.committedSha);
  assert.equal(readFileSync(join(fx.round.dir, "shared.txt"), "utf8"), "the round's fix\n");
  assert.equal(mergeHeadExists(fx), false);
  assert.equal(fx.round.git("status", "--porcelain"), "");
});

test("W1-T13123: a tip that moved without touching the round's lines is still merged and pushed", async t => {
  const fx = movedBranch(t, "other.txt", "concurrent edit\n");
  const result = await fx.run();
  assert.equal(result.reapplied, true, JSON.stringify(fx.rows));
  assert.ok(result.reapplied);
  assert.equal(result.remoteTip, fx.remoteTip);
  assert.deepEqual(fx.round.git("show", "-s", "--format=%P", result.mergedHeadSha).split(" "),
    [fx.committedSha, fx.remoteTip]);
  assert.equal(readFileSync(join(fx.round.dir, "shared.txt"), "utf8"), "the round's fix\n");
  assert.equal(readFileSync(join(fx.round.dir, "other.txt"), "utf8"), "concurrent edit\n");
  assert.deepEqual(fx.rows.map(row => row.step), ["fix.round_reapplied"]);
});

test("W1-T13123: the symptom is still recorded when its failure occurs", async t => {
  // A real failure that is not a content conflict: the tip adds a file an untracked one in the worktree would lose.
  const fx = movedBranch(t, "other.txt", "the tip's file\n");
  writeFileSync(join(fx.round.dir, "other.txt"), "an untracked local file\n");
  const result = await fx.run();
  assert.equal(result.reapplied, false);
  assert.ok(!result.reapplied);
  assert.equal("superseded" in result, false, JSON.stringify(result));
  assert.match(result.reason, /did not complete cleanly/);
  assert.deepEqual(fx.rows, [{ step: "fix.round_reapply_refused", branch: "main",
    lease_base_sha: fx.leaseBaseSha, committed_sha: fx.committedSha,
    remote_tip: fx.remoteTip, reason: result.reason }]);
  assert.equal(fx.round.git("rev-parse", "HEAD"), fx.committedSha);
  assert.equal(readFileSync(join(fx.round.dir, "other.txt"), "utf8"), "an untracked local file\n");
  assert.equal(mergeHeadExists(fx), false);
});

test("W1-T13123: a merge whose unmerged paths cannot be read is a refusal, never a stand-down", async t => {
  const notARepo = ownedFixtureDir(t, "reapply-not-a-repo").dir;
  const merged = await realFixRoundReapplyPorts.merge(notARepo, "main", "0".repeat(40));
  assert.equal(merged.merged, false);
  assert.ok(!merged.merged);
  assert.equal(merged.conflictedPaths, undefined);
  assert.match(merged.reason, /did not complete cleanly/);
});
