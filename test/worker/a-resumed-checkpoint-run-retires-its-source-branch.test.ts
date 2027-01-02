/**
 * W1-T14463: a run that restored a checkpoint onto its own branch deletes the source run branch once origin's copy
 * of its own branch holds the source tip. Every fixture is a real bare origin and a real clone.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { retireCheckpointSource } from "#src/cli/commands/run-task-verb.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T14463";
const SOURCE = `run-${TASK}-1000`;
const OWN = `run-${TASK}-2000`;

type Row = { step: string; data: Record<string, unknown> };

function rig() {
  const origin = gitRepo({ bare: true, kind: "retire-source-origin" });
  const work = gitRepo({ kind: "retire-source-work" });
  work.addRemote("origin", origin.dir);
  work.git("push", "--quiet", "origin", "main");
  work.git("checkout", "--quiet", "-b", SOURCE);
  work.git("commit", "--quiet", "--allow-empty", "-m", "chore(checkpoint): yield at worker");
  work.git("push", "--quiet", "origin", SOURCE);
  const sourceHead = work.git("rev-parse", "HEAD");
  const rows: Row[] = [];
  return {
    origin, work, sourceHead, rows,
    git: async (args: string[]) => work.git(...args),
    log: (step: string, data: Record<string, unknown>) => { rows.push({ step, data }); },
    remote: (name: string) => origin.git("for-each-ref", "--format=%(objectname)", `refs/heads/${name}`),
  };
}

test("W1-T14463 criterion 1: a resumed run whose pushed branch holds the source tip deletes the source branch with a lease and ledgers it", async () => {
  const r = rig();
  r.work.git("checkout", "--quiet", "-b", OWN);
  r.work.git("commit", "--quiet", "--allow-empty", "-m", "feat(x): finish the work");
  r.work.git("push", "--quiet", "origin", OWN);
  const outcome = await retireCheckpointSource({ branch: SOURCE, headSha: r.sourceHead }, OWN, TASK, r.git, r.log);
  assert.equal(outcome, "retired");
  assert.equal(r.remote(SOURCE), "", "the source branch is gone from origin");
  assert.equal(r.remote(OWN), r.work.git("rev-parse", "HEAD"), "the run's own branch is untouched");
  assert.deepEqual(r.rows.map((row) => row.step), ["implement.checkpoint_source_retired"]);
  assert.equal(r.rows[0]!.data.outcome, "retired");
  assert.equal(r.rows[0]!.data.source_branch, SOURCE);
  assert.equal(r.rows[0]!.data.source_head_sha, r.sourceHead);
});

test("W1-T14463 criterion 1: the delete carries a lease on the recorded sha", async () => {
  const r = rig();
  r.work.git("checkout", "--quiet", "-b", OWN);
  r.work.git("push", "--quiet", "origin", OWN);
  const pushes: string[][] = [];
  await retireCheckpointSource({ branch: SOURCE, headSha: r.sourceHead }, OWN, TASK, async (args) => {
    if (args[0] === "push") pushes.push(args);
    return r.git(args);
  }, r.log);
  assert.deepEqual(pushes, [["push", "--quiet", `--force-with-lease=refs/heads/${SOURCE}:${r.sourceHead}`, "origin", `:refs/heads/${SOURCE}`]]);
});

test("W1-T14463 criterion 2: a source that moved since the restore is kept", async () => {
  const r = rig();
  r.work.git("checkout", "--quiet", "-b", OWN);
  r.work.git("push", "--quiet", "origin", OWN);
  r.work.git("checkout", "--quiet", SOURCE);
  r.work.git("commit", "--quiet", "--allow-empty", "-m", "chore(checkpoint): another worker's yield");
  r.work.git("push", "--quiet", "origin", SOURCE);
  const moved = r.work.git("rev-parse", "HEAD");
  const outcome = await retireCheckpointSource({ branch: SOURCE, headSha: r.sourceHead }, OWN, TASK, r.git, r.log);
  assert.equal(outcome, "kept");
  assert.equal(r.remote(SOURCE), moved);
  assert.equal(r.rows[0]!.data.reason, "source_moved");
});

test("W1-T14463 criterion 2: a successor that was never pushed keeps the source", async () => {
  const r = rig();
  r.work.git("checkout", "--quiet", "-b", OWN);
  const outcome = await retireCheckpointSource({ branch: SOURCE, headSha: r.sourceHead }, OWN, TASK, r.git, r.log);
  assert.equal(outcome, "kept");
  assert.equal(r.remote(SOURCE), r.sourceHead);
  assert.equal(r.rows[0]!.data.reason, "successor_unpushed");
});

test("W1-T14463 criterion 2: a successor that lacks the source tip keeps the source", async () => {
  const r = rig();
  r.work.git("checkout", "--quiet", "main");
  r.work.git("checkout", "--quiet", "-b", OWN);
  r.work.git("commit", "--quiet", "--allow-empty", "-m", "feat(x): work that never saw the checkpoint");
  r.work.git("push", "--quiet", "origin", OWN);
  const outcome = await retireCheckpointSource({ branch: SOURCE, headSha: r.sourceHead }, OWN, TASK, r.git, r.log);
  assert.equal(outcome, "kept");
  assert.equal(r.remote(SOURCE), r.sourceHead, "the checkpoint's work is still on origin");
  assert.equal(r.rows[0]!.data.outcome, "kept");
  assert.equal(r.rows[0]!.data.reason, "successor_lacks_tip");
});

test("W1-T14463 criterion 2: a source already gone from origin, or a delete git refuses, is ledgered as kept", async () => {
  const absent = rig();
  absent.work.git("checkout", "--quiet", "-b", OWN);
  absent.work.git("push", "--quiet", "origin", OWN);
  absent.work.git("push", "--quiet", "origin", `:refs/heads/${SOURCE}`);
  assert.equal(await retireCheckpointSource({ branch: SOURCE, headSha: absent.sourceHead }, OWN, TASK, absent.git, absent.log), "kept");
  assert.equal(absent.rows[0]!.data.reason, "source_absent");

  const refused = rig();
  refused.work.git("checkout", "--quiet", "-b", OWN);
  refused.work.git("push", "--quiet", "origin", OWN);
  const outcome = await retireCheckpointSource({ branch: SOURCE, headSha: refused.sourceHead }, OWN, TASK, async (args) => {
    if (args[0] === "push") throw new Error("stale info");
    return refused.git(args);
  }, refused.log);
  assert.equal(outcome, "kept");
  assert.equal(refused.rows[0]!.data.reason, "retire_failed");
  assert.equal(refused.rows[0]!.data.error, "stale info");
  assert.equal(refused.remote(SOURCE), refused.sourceHead);

  assert.equal(await retireCheckpointSource({ branch: OWN, headSha: refused.sourceHead }, OWN, TASK, refused.git, refused.log), "kept");
  assert.equal(refused.rows[1]!.data.reason, "same_branch");
});
