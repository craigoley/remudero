import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error The gate script has no declaration file.
import { evaluateGate } from "#scripts/acceptance-author-gate.mjs";
import { acceptanceBlockRegion, parseAcceptanceBlock } from "#src/lib/review.js";
import { acceptanceGateBodyRepair, repairPrMetadata } from "#test/helpers/run-task-test.js";

test("W1-T13963 two proofs: test/a-body-repair-never-writes-a-partial-acceptance-block-under-a-task-trailer.test.ts", async () => {
  const taskId = "W1-T13963";
  const planCriteria = [
    { claim: "the first claim", proof: "unit test: first proof" },
    { claim: "the second claim", proof: "unit test: second proof" },
  ];
  const body = [
    "Implementation summary.",
    "",
    "## Acceptance",
    "",
    `- ${planCriteria[0].claim} | ${planCriteria[0].proof}`,
    "",
    `Remudero-Task: ${taskId}`,
    "",
  ].join("\n");
  const check = (candidate: string) => evaluateGate({
    body: candidate,
    criteriaFromHeadPlan: true,
    trailerResolves: (id: string) => id === taskId,
    taskAcceptanceForId: (id: string) => id === taskId ? planCriteria : undefined,
  });

  assert.equal(check(body).defect, "trailer-body-proof-divergence");
  const writes: Array<string | undefined> = [];
  const repair = await repairPrMetadata(
    { prUrl: "https://github.com/example/remudero/pull/1", headSha: "a".repeat(40) },
    ["acceptance-author-gate"],
    (_url, fields) => writes.push(fields.body),
    () => ({ body }),
    () => planCriteria,
    () => ({ kind: "read", files: [] }),
  );
  assert.equal(repair.repaired, true, repair.reason);
  assert.equal(writes.length, 1);
  const [written] = writes;
  assert.ok(written);
  const result = check(written);
  assert.equal(result.ok, true, result.message);
  assert.equal(acceptanceBlockRegion(written), undefined);
  assert.match(written, /^Implementation summary\./);
  assert.match(written, /\nRemudero-Task: W1-T13963\n$/);
});

test("an untrailered body repair renders every fallback proof", () => {
  const planCriteria = [
    { claim: "the first claim", proof: "unit test: first proof" },
    { claim: "the second claim", proof: "unit test: second proof" },
  ];
  const repair = acceptanceGateBodyRepair("Implementation summary.\n", planCriteria);
  assert.ok(repair);
  const result = evaluateGate({ body: repair.repairedBody });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(parseAcceptanceBlock(repair.repairedBody), planCriteria);
});
