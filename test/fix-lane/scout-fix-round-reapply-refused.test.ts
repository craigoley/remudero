import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { realFixRoundReapplyPorts, reapplyFixRoundOnMovedTip } from "#src/lib/fix-round-reapply.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

function movedBranch(t: TestContext, conflict: boolean) {
  const upstream = gitRepo({ scope: t, kind: "reapply-upstream" });
  writeFileSync(join(upstream.dir, "shared.txt"), "base\n");
  upstream.git("add", ".");
  upstream.git("commit", "-m", "seed shared file");
  const round = gitRepo({ scope: t, cloneFrom: upstream.dir, kind: "reapply-round" });
  round.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  round.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  // Local and global Git preferences are admitted by the production host Git leaf.
  round.git("config", "merge.ff", "only");
  const leaseBaseSha = round.git("rev-parse", "HEAD");
  writeFileSync(join(round.dir, "shared.txt"), "the round's fix\n");
  round.git("commit", "-am", "fix: round edit");
  const committedSha = round.git("rev-parse", "HEAD");
  writeFileSync(join(upstream.dir, conflict ? "shared.txt" : "other.txt"), "concurrent edit\n");
  upstream.git("add", ".");
  upstream.git("commit", "-m", "concurrent branch advance");
  const remoteTip = upstream.git("rev-parse", "HEAD");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  return { round, remoteTip, committedSha, leaseBaseSha, rows,
    run: () => reapplyFixRoundOnMovedTip({ wt: round.dir, branch: "main", leaseBaseSha, committedSha },
      realFixRoundReapplyPorts, (step, extra) => rows.push({ step, ...extra })) };
}

test("W1-T13123: fix.round_reapply_refused no longer recurs", async t => {
  const fx = movedBranch(t, false);
  const result = await fx.run();
  assert.equal(result.reapplied, true, JSON.stringify(fx.rows));
  assert.ok(result.reapplied);
  assert.equal(result.remoteTip, fx.remoteTip);
  assert.deepEqual(fx.round.git("show", "-s", "--format=%P", result.mergedHeadSha).split(" "),
    [fx.committedSha, fx.remoteTip]);
  assert.equal(readFileSync(join(fx.round.dir, "shared.txt"), "utf8"), "the round's fix\n");
  assert.equal(readFileSync(join(fx.round.dir, "other.txt"), "utf8"), "concurrent edit\n");
  assert.deepEqual(fx.rows.map(row => row.step), ["fix.round_reapplied"]);
  assert.equal(fx.round.git("config", "merge.ff"), "only");
});

test("W1-T13123: the symptom is still recorded when its failure occurs", async t => {
  const fx = movedBranch(t, true);
  const result = await fx.run();
  assert.equal(result.reapplied, false);
  assert.ok(!result.reapplied);
  assert.match(result.reason, /did not complete cleanly/);
  assert.doesNotMatch(result.reason, /Not possible to fast-forward|merge --abort also failed/,
    "the failure must come from the conflicting merge, rather than the ff-only preference");
  assert.deepEqual(fx.rows, [{ step: "fix.round_reapply_refused", branch: "main",
    lease_base_sha: fx.leaseBaseSha, committed_sha: fx.committedSha,
    remote_tip: fx.remoteTip, reason: result.reason }]);
  assert.equal(fx.round.git("rev-parse", "HEAD"), fx.committedSha);
  assert.equal(readFileSync(join(fx.round.dir, "shared.txt"), "utf8"), "the round's fix\n");
  assert.equal(existsSync(fx.round.git("rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD")), false);
});
