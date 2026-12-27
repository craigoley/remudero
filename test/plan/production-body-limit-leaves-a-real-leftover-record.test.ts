/**
 * W1-T18212: the janitor's leftover record is cut at GitHub's production body limit, not a hand-picked one. The
 * boundary is derived by searching batchFits, which the mover applies with its default GITHUB_PULL_REQUEST_BODY_LIMIT
 * (no bodyLimit is passed anywhere). Ids have one fixed width (nine characters), so every member's receipt is the same
 * size and the boundary is a single number.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { batchFits, GITHUB_PULL_REQUEST_BODY_LIMIT, MOVE_RESERVATION_TRAILER, MOVED_TO_TRAILER, withMovedFromLine } from "#src/lib/plan-task-move.js";
import { moveWorld, OPS, record, shard } from "#test/helpers/plan-move-world.js";

/** 272 ids of one fixed width: the admitted k plus two left behind. */
const IDS = Array.from({ length: 272 }, (_, i) => `W1-T${10000 + i}`);
const sorted = (xs: readonly string[]): string[] => [...xs].sort();

/**
 * The largest k whose first k members pass batchFits under the default limit. Each commit is forty hex characters and
 * each reservation ref is forty hex characters, so only the length of each value matters to the boundary.
 */
function admitted() {
  const o = { publicCommit: "a".repeat(40), opsRepo: OPS, opsCommit: "c".repeat(40) };
  const refs = new Map(IDS.map(id => [`refs/rmd-id/${id}`, "d".repeat(40)] as const));
  const member = (id: string) => ({ id, path: shard(id), blob: "b".repeat(40) });
  const fits = (k: number) => batchFits(o, refs)(IDS.slice(0, k).map(member));
  let k = 1;
  while (k < IDS.length && fits(k + 1)) k++;
  return { k, fits };
}

test("W1-T18212 criterion 2: the admitted count is the largest whose copy and remove bodies both pass GitHub's limit", () => {
  assert.equal(GITHUB_PULL_REQUEST_BODY_LIMIT, 65_536);
  const { k, fits } = admitted();
  assert.equal(k, 270, "the arithmetic: a COPY body is 80 + 242k bytes, so 270 members fit and 271 do not");
  assert.equal(fits(k), true, "THE CLAIM: the admitted count passes both bodies");
  assert.equal(fits(k + 1), false, "THE CLAIM: one more member fails GitHub's limit");
});

test("W1-T18212 criterion 3: the resumed copy takes exactly the leftover records and no record moves twice", async t => {
  const { k } = admitted();
  const w = moveWorld(t, Object.fromEntries(IDS.map(id => [id, record(id)])));
  const first = IDS.slice(0, k), left = IDS.slice(k);

  // The first copy converged: the admitted batch is in the ops catalog exactly as the mover's COPY writes it.
  const publicCommit = w.main("public");
  w.commitTo("ops", Object.fromEntries(first.map(id => [shard(id), withMovedFromLine(record(id), id, publicCommit)])), "copy the admitted batch");
  // ... and its REMOVE from the public catalog is merged, with the receipt the mover's REMOVE writes for each record.
  const opsCommit = w.main("ops");
  // The public blob of each seeded record is the git blob hash of its text; moveWorld seeds every reservation at one commit.
  const reservation = w.pub.origin.git("rev-parse", `refs/rmd-id/${IDS[0]!}`);
  const receipts = first.map(id => {
    const blob = createHash("sha1").update(`blob ${Buffer.byteLength(record(id))}\0`).update(record(id)).digest("hex");
    return `${MOVED_TO_TRAILER} ${OPS}@${opsCommit} ${id} path=${shard(id)} blob=${blob}\n${MOVE_RESERVATION_TRAILER} ${id} ${reservation}\n`;
  });
  w.commitTo("public", Object.fromEntries(first.map(id => [shard(id), null])),
    `chore(plan): move ${k} tasks to the ops catalog\n\nThe ops catalog holds each of these records byte for byte plus its moved_from line.\n\n${receipts.join("")}`);

  // The resumed copy takes exactly the two records left in public, and none of the converged batch moves again.
  const before = w.pulls.length;
  const run = await w.run(true);
  assert.equal(run.out.step, "copy", run.lines.join("\n"));
  assert.equal(w.pulls.length, before + 1, "one pull request for the resumed copy");
  const resumed = w.pulls.at(-1)!;
  assert.deepEqual(sorted(resumed.files), sorted(left.map(shard)), "THE CLAIM: the resumed copy takes exactly the leftover records");
  assert.ok(first.every(id => !resumed.files.includes(shard(id))), "no record moves twice");
  assert.ok(first.every(id => w.holds("ops", id) && !w.holds("public", id)), "the converged batch stays where it moved");
});
