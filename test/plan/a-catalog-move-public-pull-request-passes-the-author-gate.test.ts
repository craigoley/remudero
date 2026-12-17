import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { batchFits } from "#src/lib/plan-task-move.js";
import { parseAcceptanceBlock, parseWhitelistedProof } from "#src/lib/review.js";
import { blobAt, moveWorld, OPS, record, shard, type MoveWorld } from "#test/helpers/plan-move-world.js";

const authorGateModule = "#scripts/acceptance-author-gate.mjs";
const { evaluateGate } = await import(authorGateModule) as {
  evaluateGate: (input: { body: string; headRefName: string; changedPaths: string[]; root: string }) => { ok: boolean; message: string };
};

async function openRemoval(w: MoveWorld) {
  const copy = await w.run();
  assert.equal(copy.status, 0, copy.lines.join("\n"));
  assert.equal(copy.out.step, "copy");
  const landing = w.merge(w.pulls[0]!);
  const remove = await w.run();
  assert.equal(remove.status, 0, remove.lines.join("\n"));
  assert.equal(remove.out.step, "remove");
  assert.equal(w.pulls.length, 2);
  assert.equal(w.pulls[1]!.repository, "public");
  return { pr: w.pulls[1]!, landing };
}

test("W1-T14202 criterion 1: the author gate accepts the public PR with an exact source blob proof", async t => {
  const ids = ["W1-T1", "W1-T20"];
  const w = moveWorld(t, Object.fromEntries(ids.map(id => [id, record(id)])));
  const blobs = ids.map(id => w.pub.origin.git("rev-parse", `main:${shard(id)}`));
  const { pr, landing } = await openRemoval(w);
  const clone = w.pub.clone;
  clone.git("fetch", "--quiet", "origin");
  clone.git("checkout", "--quiet", "--detach", pr.headOid);

  assert.match(pr.body, /^## Acceptance$/m);
  const gate = evaluateGate({ body: pr.body, headRefName: pr.head, changedPaths: pr.files, root: clone.dir });
  assert.equal(gate.ok, true, gate.message);
  for (const [index, id] of ids.entries()) {
    const path = `plan/notes/migration-${id}.md`;
    assert.ok(pr.files.includes(path), `the removal commit carries ${path}`);
    assert.equal(clone.git("show", `HEAD:${path}`), `Source blob: ${blobs[index]}\nOps landing: ${OPS}@${landing}`);
  }
  const criteria = parseAcceptanceBlock(pr.body);
  assert.equal(criteria.length, 1);
  const proof = parseWhitelistedProof(criteria[0]!.proof);
  assert.ok(proof?.kind === "grep");
  const path = proof.args.at(-1);
  const index = ids.findIndex(id => path === `plan/notes/migration-${id}.md`);
  assert.ok(index >= 0, `proof names a receipt from this move: ${path}`);
  const sourceLine = `Source blob: ${blobs[index]}`;
  assert.deepEqual(proof.args, ["-arn", "--", `^${sourceLine}$`, path]);
  assert.equal(execFileSync(proof.command, proof.args, { cwd: clone.dir, encoding: "utf8" }).trim(), `1:${sourceLine}`);

  const batch = ids.map((id, index) => ({ id, path: shard(id), blob: blobs[index]! })).reverse();
  const pins = { publicCommit: w.main("public"), opsRepo: OPS, opsCommit: landing };
  const refs = new Map(ids.map(id => [`refs/rmd-id/${id}`, w.pub.origin.git("rev-parse", `refs/rmd-id/${id}`)]));
  assert.equal(batchFits(pins, refs, pr.body.length)(batch), true);
  assert.equal(batchFits(pins, refs, pr.body.length - 1)(batch), false);
});

test("W1-T14202 criterion 2: the Acceptance block keeps both mover trailers byte for byte and carries no task credit", async t => {
  const id = "W1-T1";
  const w = moveWorld(t, { [id]: record(id) });
  const blob = w.pub.origin.git("rev-parse", `main:${shard(id)}`);
  const reservation = w.pub.origin.git("rev-parse", `refs/rmd-id/${id}`);
  const path = `plan/notes/migration-${id}.md`;
  const previous = `Source blob: ${blob}\nOps landing: ${OPS}@${w.main("ops")}\n`;
  w.commitTo("public", { [path]: previous }, "record an earlier migration");
  const { pr, landing } = await openRemoval(w);

  const afterAcceptance = pr.body.split("\n## Acceptance\n")[1];
  assert.ok(afterAcceptance, pr.body);
  assert.equal(afterAcceptance.slice(afterAcceptance.indexOf("\n\n") + 2),
    `Remudero-Moved-To: ${OPS}@${landing} ${id} path=${shard(id)} blob=${blob}\n` +
    `Remudero-Move-Reservation: ${id} ${reservation}\n`);
  assert.doesNotMatch(pr.body, /^Remudero-Task:/m);
  assert.equal(blobAt(w.pub.origin.dir, `${pr.headOid}:${path}`), `${previous}\nSource blob: ${blob}\nOps landing: ${OPS}@${landing}\n`);

  const removalCommit = w.merge(pr);
  const result = await w.run(false);
  assert.equal(result.status, 0, result.lines.join("\n"));
  assert.equal(result.out.step, "complete");
  assert.deepEqual(result.out.completed, [{ id, removalCommit, reservation, reservationUnchanged: true }]);
});
