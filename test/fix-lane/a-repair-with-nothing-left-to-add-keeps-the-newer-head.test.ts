/**
 * W1-T19444: a conflict repair of #24760 ran while another session resolved the same conflict on the branch. The
 * repair merged that newer head and pushed: the push added only main's own commits, and it replaced a head whose review
 * had just passed. Every fixture is a real clone with a main branch and a pull request branch that conflict.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { realFixRoundReapplyPorts, reapplyFixRoundOnMovedTip, type FixRoundReapplyPorts } from "#src/lib/fix-round-reapply.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

const RESOLVED = "main's option\nthe branch's option\n";

/** Merges `from` into the checked-out branch and commits `text` as the resolution of options.txt. */
function resolve(repo: GitRepo, from: string, text: string): string {
  assert.throws(() => repo.git("merge", "--no-edit", from), "the fixture's merge must conflict");
  writeFileSync(join(repo.dir, "options.txt"), text);
  repo.git("add", "-A");
  repo.git("commit", "-m", `resolve the conflict with ${from}`);
  return repo.git("rev-parse", "HEAD");
}

/** The repair resolves the conflict from a newer main; `theirs` is what the other session pushed to the branch meanwhile. */
function resolvedTwice(t: TestContext, theirs: string, own?: { file: string; text: string }) {
  const upstream = gitRepo({ scope: t, kind: "reapply-nothing-upstream", seedCommit: true, branch: "main" });
  const write = (file: string, text: string, message: string): void => {
    writeFileSync(join(upstream.dir, file), text);
    upstream.git("add", "-A");
    upstream.git("commit", "-m", message);
  };
  write("options.txt", "no option\n", "seed");
  upstream.git("checkout", "-b", "pr");
  write("options.txt", "the branch's option\n", "the pull request's change");
  const leaseBaseSha = upstream.git("rev-parse", "HEAD");
  upstream.git("checkout", "main");
  write("options.txt", "main's option\n", "main's change to the same line");
  upstream.git("checkout", "pr");
  const remoteTip = resolve(upstream, "main", theirs);
  upstream.git("checkout", "main");
  write("later.txt", "main moved on\n", "a later main commit the repair already holds");
  const round = gitRepo({ scope: t, cloneFrom: upstream.dir, kind: "reapply-nothing-round" });
  round.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  round.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  round.git("checkout", "-b", "work", leaseBaseSha);
  resolve(round, "origin/main", RESOLVED);
  if (own !== undefined) {
    writeFileSync(join(round.dir, own.file), own.text);
    round.git("add", "-A");
    round.git("commit", "-m", "the repair's own further change");
  }
  const committedSha = round.git("rev-parse", "HEAD");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  return { round, remoteTip, leaseBaseSha, committedSha, rows,
    run: (ports: FixRoundReapplyPorts = realFixRoundReapplyPorts) => reapplyFixRoundOnMovedTip(
      { wt: round.dir, branch: "pr", leaseBaseSha, committedSha }, ports, (step, extra) => rows.push({ step, ...extra })) };
}

test("W1-T19444 criterion 1: a repair whose whole change the newer head already carries stands down without a push", async t => {
  const fx = resolvedTwice(t, RESOLVED);
  const result = await fx.run();
  assert.equal(result.reapplied, false, JSON.stringify(fx.rows));
  assert.ok(!result.reapplied && "superseded" in result);
  assert.match(result.reason, /already carries everything this round changed/);
  assert.deepEqual(fx.rows, [{ step: "fix.round_reapply_superseded", branch: "pr", lease_base_sha: fx.leaseBaseSha,
    committed_sha: fx.committedSha, remote_tip: fx.remoteTip, conflicted_paths: [], reason: result.reason }]);
  assert.equal(fx.round.git("rev-parse", "HEAD"), fx.committedSha, "no merge commit is made");
  assert.equal(fx.round.git("status", "--porcelain"), "");
});

test("W1-T19444 criterion 2: a repair with a change of its own is still merged onto the newer head", async t => {
  const fx = resolvedTwice(t, RESOLVED, { file: "own.txt", text: "only the repair has this\n" });
  const result = await fx.run();
  assert.ok(result.reapplied, JSON.stringify(fx.rows));
  assert.deepEqual(fx.rows.map(row => row.step), ["fix.round_reapplied"]);
  assert.equal("own_change_unread" in fx.rows[0]!, false);
  assert.equal(readFileSync(join(fx.round.dir, "own.txt"), "utf8"), "only the repair has this\n");
});

test("W1-T19444 criterion 2: a newer head that resolved the same lines another way keeps its own stand-down", async t => {
  const fx = resolvedTwice(t, "another resolution\n");
  const result = await fx.run();
  assert.ok(!result.reapplied && "superseded" in result, JSON.stringify(fx.rows));
  assert.deepEqual(result.conflictedPaths, ["options.txt"]);
});

test("W1-T19444 criterion 3: a comparison git cannot make is logged and the repair merges as before", async t => {
  const fx = resolvedTwice(t, RESOLVED);
  fx.round.git("update-ref", "-d", "refs/remotes/origin/main");
  const result = await fx.run();
  assert.ok(result.reapplied, JSON.stringify(fx.rows));
  assert.equal(fx.rows[0]!.step, "fix.round_reapplied");
  assert.match(String(fx.rows[0]!.own_change_unread), /merge-base/);
  await assert.rejects(realFixRoundReapplyPorts.addsNothing!(fx.round.dir, "0".repeat(40)));
});
