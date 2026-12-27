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
/** The largest batch whose COPY and REMOVE bodies both pass the limit: 80 + 242k <= 65,536 gives k = 270. */
const ADMITTED = 270;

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

function seededWorld(t: TestContext): MoveWorld {
  return moveWorld(t, Object.fromEntries(IDS.map(id => [id, record(id)])));
}

test("W1-T18212 criterion 1: at GitHub's production body limit a copy takes exactly the members that fit and leaves the rest in public", async t => {
  assert.equal(GITHUB_PULL_REQUEST_BODY_LIMIT, 65_536);
  const w = seededWorld(t);
  const copy = await step(w, "copy");
  assert.deepEqual(sorted(copy.files), IDS.slice(0, ADMITTED).map(shard), "THE CLAIM: the copy takes exactly the members that fit");
  assert.ok(copy.body.length <= GITHUB_PULL_REQUEST_BODY_LIMIT, "the copy body passes GitHub's limit");
  w.merge(copy);
  const removal = await step(w, "remove");
  assert.deepEqual(sorted(removal.files), sorted(copy.files), "the removal is exactly the copied batch");
  assert.ok(removal.body.length <= GITHUB_PULL_REQUEST_BODY_LIMIT, "the removal body passes GitHub's limit");
  w.merge(removal);
  assert.ok(IDS.slice(0, ADMITTED).every(id => w.holds("ops", id) && !w.holds("public", id)), "the admitted members moved");
  assert.ok(IDS.slice(ADMITTED).every(id => w.holds("public", id) && !w.holds("ops", id)), "THE CLAIM: the rest stay in public");
});

test("W1-T18212 criterion 2: the admitted count is the largest whose copy and remove bodies both pass GitHub's limit", async t => {
  const w = seededWorld(t);
  const o = { publicCommit: w.main("public"), opsRepo: OPS, opsCommit: w.main("ops") };
  const refs = reservationRefs(w);
  const members = IDS.map(id => ({ id, path: shard(id), blob: "b".repeat(40) }));
  const fits = (k: number) => batchFits(o, refs)(members.slice(0, k));
  let largest = 0;
  while (largest < members.length && fits(largest + 1)) largest++;
  assert.equal(largest, ADMITTED, "THE CLAIM: the largest batch that fits is 270");
  assert.equal(fits(ADMITTED), true, "k is admitted");
  assert.equal(fits(ADMITTED + 1), false, "k+1 members fail the limit");
});

test("W1-T18212 criterion 3: the resumed copy takes exactly the leftover records and no record moves twice", async t => {
  const w = seededWorld(t);
  const first = await step(w, "copy");
  w.merge(first);
  w.merge(await step(w, "remove"));
  const resumed = await step(w, "copy");
  assert.deepEqual(sorted(resumed.files), IDS.slice(ADMITTED).map(shard), "THE CLAIM: the resumed copy takes exactly the leftover records");
  const moved = new Set(first.files);
  assert.ok(resumed.files.every(file => !moved.has(file)), "THE CLAIM: no record moves twice");
  assert.equal(new Set([...first.files, ...resumed.files]).size, IDS.length, "together the two copies cover every record once");
});
