import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { FIX_LANE_LADDER } from "#src/lib/fix-lane-gardener.js";
import { draftShard, FLOW_LADDER, type FlowAction, type LadderKind } from "#src/lib/flow-remedy-gardener.js";

interface Shard { design: string; acceptance: { claim: string; proof: string; kind?: string }[] }

/** The one record `kind` drafts for `key`, read back the way the plan reads it. */
function drafted(kind: LadderKind, key: string): Shard {
  const action: FlowAction = {
    class: "draft", target: key, origin: `${kind.prefix}:${key}`, rung: 1, prior: undefined, population: [2],
    price: { key, hours: 2, owners: ["fix-lane"] }, reason: "cost 2.00 PR-hours",
    charges: [{ pr: 7, key, owner: "fix-lane", reason: "typecheck-red", hours: 2, start: 0, end: 2 }],
  } as unknown as FlowAction;
  const search = { filesContaining: () => [{ file: "src/cli/commands/fix.ts", hits: 1 }], fileExists: () => true };
  return (parse(draftShard(action, "W1-T99001", search, kind)) as Shard[])[0]!;
}
const slugs = (shard: Shard): string[] => [...shard.design.matchAll(/^INVARIANT ([a-z-]+):/gm)].map(m => m[1]!);

test("a fix-lane remedy promises that a pull request with the real fault is still refused", () => {
  const shard = drafted(FIX_LANE_LADDER, "commit-refused:typecheck-red");
  assert.deepEqual(slugs(shard), ["other-blockers-still-hold", "refusal-still-applies"]);
  assert.match(shard.design, /while the condition that commit-refused:typecheck-red reports is still true of a PR, that PR is still refused or held/);
  assert.match(shard.design, /never removes or weakens the check that found it/);
  const guard = shard.acceptance.filter(entry => entry.claim.startsWith("invariant:refusal-still-applies"));
  assert.equal(guard.length, 1);
  assert.equal(guard[0]!.kind, "guard", "the refusal already holds, so its proof passes before the change");
  assert.match(guard[0]!.proof, /still refuses while its cause is real/);
  assert.equal(new Set(shard.acceptance.map(entry => entry.proof)).size, 3, "each claim has a test of its own");
});

test("a flow remedy and a hand-repair remedy are drafted as before", () => {
  // A wait and a repair by hand are no refusal, so there is no check to keep.
  assert.deepEqual(slugs(drafted(FLOW_LADDER, "own-red:required checks red")), ["other-blockers-still-hold"]);
  assert.deepEqual(slugs(drafted(FIX_LANE_LADDER, "hand-repair:code of its own")), ["other-blockers-still-hold"]);
});
