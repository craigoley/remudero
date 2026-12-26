/**
 * W1-T18212: the janitor's leftover record is cut at GitHub's production body limit, not a hand-picked one. The
 * janitor suite produces its leftover with a 1000-byte limit; here the mover runs with NO bodyLimit, so the only limit
 * is GITHUB_PULL_REQUEST_BODY_LIMIT (65,536) applied through batchFits in src/lib/plan-task-move.ts. Every id has one
 * fixed width (nine characters), so each member's receipt is the same size and the boundary is a single number, which
 * this file derives by searching batchFits rather than hard-coding it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { batchFits, GITHUB_PULL_REQUEST_BODY_LIMIT } from "#src/lib/plan-task-move.js";
import { moveWorld, OPS, record, shard, type MoveWorld } from "#test/helpers/plan-move-world.js";

/** 272 public records (k + 2 for the admitted k = 270): W1-T10000 through W1-T10271, nine characters each. */
const IDS = Array.from({ length: 272 }, (_, i) => `W1-T${10_000 + i}`);

/** The public catalog's reservation refs, as the mover reads them: refs/rmd-id/<id> to its object. */
function reservationRefs(w: MoveWorld): Map<string, string> {
  const out = w.pub.origin.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/rmd-id/");
  return new Map(out.split("\n").filter(Boolean).map(line => line.split(" ") as [string, string]));
}

/** The ids a catalog's main holds, read in one tree listing (one git spawn, not one per record). */
function heldIds(w: MoveWorld, side: "public" | "ops"): string[] {
  const out = w.sides[side].origin.git("ls-tree", "--name-only", "main", "plan/tasks.d/");
  const held = new Set(out.split("\n").filter(Boolean));
  return IDS.filter(id => held.has(shard(id)));
}

/** Each record's blob on the public main, read in one tree listing. */
function publicBlobs(w: MoveWorld): Map<string, string> {
  const out = w.pub.origin.git("ls-tree", "main", "plan/tasks.d/");
  return new Map(out.split("\n").filter(Boolean).map(line => {
    const [meta, path] = line.split("\t") as [string, string];
    return [path, meta.split(" ")[2]!];
  }));
}

/**
 * The fit search: the largest k whose first k members pass batchFits at GitHub's default limit (no limit argument),
 * with the public and ops state the mover reads.
 */
function boundary(w: MoveWorld) {
  const o = { publicCommit: w.main("public"), opsRepo: OPS, opsCommit: w.main("ops") };
  const refs = reservationRefs(w);
  const blobs = publicBlobs(w);
  const member = (id: string) => ({ id, path: shard(id), blob: blobs.get(shard(id))! });
  const fits = batchFits(o, refs);
  let k = 0;
  while (k < IDS.length && fits(IDS.slice(0, k + 1).map(member))) k++;
  return { k, fits, member };
}

test("W1-T18212 criterion 1: at GitHub's production body limit a copy takes exactly the members that fit and leaves the rest in public", async t => {
  const w = moveWorld(t, Object.fromEntries(IDS.map(id => [id, record(id)])));
  const { k } = boundary(w);
  assert.ok(k >= 2 && k < IDS.length, `the boundary falls inside the batch: k=${k}`);
  const before = w.pulls.length;
  const run = await w.run();
  assert.equal(run.out.step, "copy", run.lines.join("\n"));
  assert.equal(w.pulls.length, before + 1, "one pull request for the step");
  const copy = w.pulls.at(-1)!;
  assert.equal(copy.repository, "ops");
  assert.deepEqual([...copy.files].sort(), IDS.slice(0, k).map(shard).sort(), "THE CLAIM: the copy takes exactly the members that fit");
  assert.ok(copy.body.length <= GITHUB_PULL_REQUEST_BODY_LIMIT, "the copy's body passes GitHub's limit");
  w.merge(copy);
  assert.deepEqual(heldIds(w, "ops"), IDS.slice(0, k), "ops holds exactly the admitted members");
  assert.deepEqual(heldIds(w, "public"), IDS, "THE CLAIM: the rest stays in public, and so does every admitted record until its removal");
});

test("W1-T18212 criterion 2: the admitted count is the largest whose copy and remove bodies both pass GitHub's limit", async t => {
  const w = moveWorld(t, Object.fromEntries(IDS.map(id => [id, record(id)])));
  const { k, fits, member } = boundary(w);
  assert.ok(k >= 2 && k < IDS.length, `the boundary falls inside the batch: k=${k}`);
  assert.equal(GITHUB_PULL_REQUEST_BODY_LIMIT, 65_536, "GitHub's production limit, not a hand-picked one");
  assert.equal(fits(IDS.slice(0, k).map(member)), true, "THE CLAIM: k members pass both the copy and the remove body");
  assert.equal(fits(IDS.slice(0, k + 1).map(member)), false, "THE CLAIM: k+1 members fail one of them");
  // Largest, not merely some: every smaller prefix also fits, so the search found the boundary.
  for (const j of [2, Math.floor(k / 2), k - 1]) assert.equal(fits(IDS.slice(0, j).map(member)), true, `a ${j}-member batch fits`);
});
