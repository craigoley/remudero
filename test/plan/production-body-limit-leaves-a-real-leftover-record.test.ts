/**
 * W1-T18212: the janitor's leftover record is cut at GitHub's production body limit, not a hand-picked one. The mover
 * (src/lib/plan-task-move.ts) is driven with NO bodyLimit, so its default GITHUB_PULL_REQUEST_BODY_LIMIT is the only
 * limit. Ids have one fixed width (nine characters), so every member's receipt is the same size and the boundary is a
 * single number. The boundary is derived by searching batchFits over the first k members, never hard-coded.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { batchFits, GITHUB_PULL_REQUEST_BODY_LIMIT } from "#src/lib/plan-task-move.js";
import { moveWorld, OPS, record, shard, type MoveWorld } from "#test/helpers/plan-move-world.js";

/** 272 ids of one fixed width: the admitted k plus two left behind. */
const IDS = Array.from({ length: 272 }, (_, i) => `W1-T${10000 + i}`);
const sorted = (xs: readonly string[]): string[] => [...xs].sort();

/**
 * The largest k whose first k members pass batchFits. moveWorld seeds every reservation ref at one commit, so the
 * reservation read once is the one each ref holds; the blob is only length-relevant (forty hex characters).
 */
function boundary(w: MoveWorld) {
  const o = { publicCommit: w.main("public"), opsRepo: OPS, opsCommit: w.main("ops") };
  const reservation = w.pub.origin.git("rev-parse", `refs/rmd-id/${IDS[0]!}`);
  const refs = new Map(IDS.map(id => [`refs/rmd-id/${id}`, reservation] as const));
  const member = (id: string) => ({ id, path: shard(id), blob: "b".repeat(40) });
  const fits = (k: number) => batchFits(o, refs)(IDS.slice(0, k).map(member));
  let k = 1;
  while (k < IDS.length && fits(k + 1)) k++;
  return { k, fits };
}

/** Run the mover with no overrides and assert the step it took; return the pull request it opened. */
async function step(w: MoveWorld, expected: string) {
  const before = w.pulls.length;
  const run = await w.run(true);
  assert.equal(run.out.step, expected, run.lines.join("\n"));
  assert.equal(w.pulls.length, before + 1, `one pull request per step: ${run.lines.join("\n")}`);
  return { run, pr: w.pulls.at(-1)! };
}

test("W1-T18212 criterion 1: at GitHub's production body limit a copy takes exactly the members that fit and leaves the rest in public", async t => {
  const w = moveWorld(t, Object.fromEntries(IDS.map(id => [id, record(id)])));
  const { k } = boundary(w);
  assert.equal(k, 270, "the arithmetic: a COPY body is 80 + 242k bytes, so 270 members fit and 271 do not");
  const { pr: copy } = await step(w, "copy");
  assert.deepEqual(sorted(copy.files), IDS.slice(0, k).map(shard), "THE CLAIM: the copy takes exactly the admitted members");
  assert.ok(IDS.slice(k).every(id => w.holds("public", id) && !w.holds("ops", id)), "THE CLAIM: the rest stay in public");
});

test("W1-T18212 criterion 2: the admitted count is the largest whose copy and remove bodies both pass GitHub's limit", async t => {
  assert.equal(GITHUB_PULL_REQUEST_BODY_LIMIT, 65_536);
  const w = moveWorld(t, Object.fromEntries(IDS.map(id => [id, record(id)])));
  const { k, fits } = boundary(w);
  assert.equal(fits(k), true, "THE CLAIM: the admitted count passes both bodies");
  assert.equal(fits(k + 1), false, "THE CLAIM: one more member fails GitHub's limit");
  const { pr: copy } = await step(w, "copy");
  assert.equal(copy.files.length, k, "the mover admits exactly the largest k");
  assert.ok(copy.body.length <= GITHUB_PULL_REQUEST_BODY_LIMIT, "the COPY body passes GitHub's limit");
});
