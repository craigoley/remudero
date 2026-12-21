import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FILED_SHARD_PROMOTED_CHECKS, lintFiledTasks } from "#src/lib/relint.js";
import { lintTask } from "#src/lib/task-linter.js";
import { loadPlanKeepingUnseenDependencies } from "#src/lib/plan.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** ops #5585's shape: three criteria behind one whole-file proof that is also in files:. */
const sharedProofRecord = (id: string): string => [
  `- id: ${id}`,
  "  title: \"inbox-draft receipts keep their token counts\"",
  "  repo: remudero",
  "  origin: \"operator-session#w1-t17655-fixture\"",
  "  depends_on: []",
  "  type: implement",
  "  verify: auto",
  "  status: queued",
  "  attempts: 0",
  "  files: [src/lib/relint.ts, test/inbox/inbox-draft-token-evidence.test.ts]",
  "  design: |",
  "    NO-INVARIANTS: a fixture record with no standing guarantee.",
  "  acceptance:",
  "    - claim: \"final and fallback receipts keep exact token counts\"",
  "      proof: \"unit test: test/inbox/inbox-draft-token-evidence.test.ts\"",
  "    - claim: \"partial usage stays unmeasured\"",
  "      proof: \"unit test: test/inbox/inbox-draft-token-evidence.test.ts\"",
  "",
].join("\n");

function fixturePlan(t: Parameters<typeof ownedFixtureDir>[0]): string {
  const root = ownedFixtureDir(t, "w1-t17655-self-lint").dir;
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(root, "plan", "tasks.d", "W1-T910-filed.yaml"), sharedProofRecord("W1-T910"));
  writeFileSync(join(root, "plan", "tasks.d", "W1-T911-inherited.yaml"), sharedProofRecord("W1-T911"));
  return root;
}

test("W1-T17655 a filed record whose criteria share one proof is blocked as shared-proof by the self-lint", (t) => {
  const root = fixturePlan(t);
  const shared = lintFiledTasks(root, ["W1-T910"]).filter((v) => v.check === "shared-proof");
  assert.equal(shared.length, 1, "the plan-only gate's shared-proof block reaches the lane before its PR opens");
  assert.equal(shared[0]!.severity, "block");
  assert.match(shared[0]!.message, /criteria 1, 2 share the identical proof/);
  assert.match(shared[0]!.message, /introduced by this plan-only shard/);
});

test("W1-T17655 a record this run did not file is not linted, so its shared-proof warning never reaches the lane", (t) => {
  const root = fixturePlan(t);
  // Positive control: the inherited record carries the same finding when it is the one filed.
  assert.equal(lintFiledTasks(root, ["W1-T911"]).filter((v) => v.check === "shared-proof").length, 1);
  assert.equal(lintFiledTasks(root, ["W1-T910"]).filter((v) => v.check === "shared-proof").length, 1,
    "only the ids this run reserved are its responsibility: W1-T911's identical finding is not added");
  assert.deepEqual(lintFiledTasks(root, []), [], "a run that filed nothing gets no findings");
});

test("W1-T17655 the self-lint adds a block only for shared-proof, call-site or proof-scope", (t) => {
  const root = fixturePlan(t);
  const plan = loadPlanKeepingUnseenDependencies(join(root, "plan", "tasks.yaml"), (task) => task.id !== "W1-T910");
  const task = plan.tasks.find((candidate) => candidate.id === "W1-T910")!;
  const raw = lintTask(task, { requireDesignInvariantDeclaration: true }).violations;
  const rawBlocks = new Set<string>(raw.filter((v) => v.severity === "block").map((v) => v.check));
  for (const v of lintFiledTasks(root, ["W1-T910"])) {
    assert.ok(rawBlocks.has(v.check) || FILED_SHARD_PROMOTED_CHECKS.has(v.check),
      `${v.check} is neither a lintTask block nor one of the promoted checks`);
  }
  // W1-T14817 added the two guard checks to the three W1-T17655 promoted.
  assert.deepEqual([...FILED_SHARD_PROMOTED_CHECKS].sort(), ["call-site", "guards-only", "invariant-unguarded", "proof-scope", "shared-proof"]);
});
