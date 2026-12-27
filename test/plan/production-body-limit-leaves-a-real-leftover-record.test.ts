/**
 * W1-T18212: the janitor's leftover record is cut at GitHub's production body limit, not a hand-picked one. The fixture
 * passes no bodyLimit to the mover, so GITHUB_PULL_REQUEST_BODY_LIMIT (65,536 characters, through batchFits in
 * src/lib/plan-task-move.ts) is the only limit. Ids share one width (nine characters), so every member's receipt is the
 * same size and the boundary is a single number, which the test derives rather than hard-codes.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { batchFits, GITHUB_PULL_REQUEST_BODY_LIMIT } from "#src/lib/plan-task-move.js";
import { moveWorld, OPS, record, shard, type ModelPull, type MoveWorld } from "#test/helpers/plan-move-world.js";

const IDS = Array.from({ length: 272 }, (_, i) => `W1-T${10_000 + i}`);

const sorted = (xs: readonly string[]) => [...xs].sort();

/** Run the mover with no overrides at all (so GitHub's own limit applies), assert its step, and return the pull request it opened. */
async function step(w: MoveWorld, expected: string): Promise<ModelPull> {
  const before = w.pulls.length;
  const run = await w.run(true);
  assert.equal(run.out.step, expected, run.lines.join("\n"));
  assert.equal(w.pulls.length, before + 1, `one pull request per step: ${run.lines.join("\n")}`);
  return w.pulls.at(-1)!;
}

/** Every reservation ref of the public repository, by name, so batchFits sees what moveWorld does. */
function reservationRefs(w: MoveWorld): Map<string, string> {
  const out = w.pub.origin.git("for-each-ref", "--format=%(refname) %(objectname)", "refs/rmd-id/").trim();
  return new Map(out.split("\n").filter(Boolean).map(line => {
    const [ref, sha] = line.split(" ");
    return [ref!, sha!] as const;
  }));
}

/** The mover's own test of a batch, at its default limit, over the first k members. */
function fitsIn(w: MoveWorld): (k: number) => boolean {
  const o = { publicCommit: w.main("public"), opsRepo: OPS, opsCommit: w.main("ops") };
  const admits = batchFits(o, reservationRefs(w));
  const members = IDS.map(id => ({ id, path: shard(id), blob: "b".repeat(40) }));
  return k => admits(members.slice(0, k));
}

/** The largest k that fits, searched and never written down. Some members must be left over, or the test shows nothing. */
function admittedIn(w: MoveWorld): number {
  const fits = fitsIn(w);
  let largest = 0;
  while (largest < IDS.length && fits(largest + 1)) largest++;
  assert.ok(largest >= 2 && largest < IDS.length, `CONTROL: ${largest} of ${IDS.length} members fit`);
  return largest;
}

/** The records on one side's main, in one listing. */
const recordsOn = (w: MoveWorld, side: "public" | "ops") =>
  w.sides[side].origin.git("ls-tree", "--name-only", "main", "plan/tasks.d/").trim().split("\n").filter(Boolean);

function seededWorld(t: TestContext): MoveWorld {
  return moveWorld(t, Object.fromEntries(IDS.map(id => [id, record(id)])));
}

test("W1-T18212 criterion 1: at GitHub's production body limit a copy takes exactly the members that fit and leaves the rest in public", async t => {
  assert.equal(GITHUB_PULL_REQUEST_BODY_LIMIT, 65_536);
  const w = seededWorld(t);
  const admitted = admittedIn(w);
  const copy = await step(w, "copy");
  assert.deepEqual(sorted(copy.files), IDS.slice(0, admitted).map(shard), "THE CLAIM: the copy takes exactly the members that fit");
  assert.ok(copy.body.length <= GITHUB_PULL_REQUEST_BODY_LIMIT, "the copy body passes GitHub's limit");
  w.merge(copy);
  const removal = await step(w, "remove");
  assert.deepEqual(sorted(removal.files), sorted(copy.files), "the removal is exactly the copied batch");
  assert.ok(removal.body.length <= GITHUB_PULL_REQUEST_BODY_LIMIT, "the removal body passes GitHub's limit");
  w.merge(removal);
  assert.deepEqual(recordsOn(w, "ops"), IDS.slice(0, admitted).map(shard), "the admitted members moved");
  assert.deepEqual(recordsOn(w, "public"), IDS.slice(admitted).map(shard), "THE CLAIM: the rest stay in public");
});

test("W1-T18212 criterion 2: the admitted count is the largest whose copy and remove bodies both pass GitHub's limit", async t => {
  const w = seededWorld(t);
  const fits = fitsIn(w);
  const admitted = admittedIn(w);
  assert.equal(fits(admitted), true, "THE CLAIM: k members pass the limit");
  assert.equal(fits(admitted + 1), false, "THE CLAIM: k+1 members fail it");
  assert.deepEqual(IDS.map((_, i) => fits(i + 1)).lastIndexOf(true) + 1, admitted, "no larger batch passes");
});

test("W1-T18212 criterion 3: the resumed copy takes exactly the leftover records and no record moves twice", async t => {
  const w = seededWorld(t);
  const admitted = admittedIn(w);
  const first = await step(w, "copy");
  w.merge(first);
  w.merge(await step(w, "remove"));
  const resumed = await step(w, "copy");
  assert.deepEqual(sorted(resumed.files), IDS.slice(admitted).map(shard), "THE CLAIM: the resumed copy takes exactly the leftover records");
  const moved = new Set(first.files);
  assert.ok(resumed.files.every(file => !moved.has(file)), "THE CLAIM: no record moves twice");
  assert.equal(new Set([...first.files, ...resumed.files]).size, IDS.length, "together the two copies cover every record once");
});
