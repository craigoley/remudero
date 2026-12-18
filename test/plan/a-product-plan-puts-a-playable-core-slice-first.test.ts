import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { planArchitectPrompt } from "#src/lib/plan-architect.js";
import { ProductIntentStore } from "#src/lib/product-intent-store.js";
import { ProductPlanOperationService } from "#src/lib/product-plan-operation.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const actor = "clerk:alice";
const head = "a".repeat(40);
const repository = { provider: "github", id: 42, owner: "example", name: "arena", defaultBranch: "main",
  visibility: "public", verifiedAt: "2026-10-26T00:00:00.000Z" } as const;
const brief = {
  idea: "A small arena game.\r\nWin by reaching the flag; lose when time runs out. 🎮",
  constraints: ["Keep the exact wording: \"one match\".\nNo account required."],
  resourceEnvelope: { budgetUsd: 20, maxConcurrentBuilds: 1, existingSetupOnly: true },
};

async function plannerBrief(t: TestContext, planned: boolean) {
  const root = ownedFixtureDir(t, "product-plan-core-slice").dir;
  const store = new ProductIntentStore({ root });
  const saved = store.write(actor, { version: "product-intent-v1", requestId: "seed-product-00001", expectedRevision: 0, brief });
  assert.ok(saved.ok);
  const id = saved.value.receipt.productId;
  assert.ok(store.transition(actor, { version: "product-intent-v1", requestId: "bind-product-00001", id,
    expectedRevision: 1, expectedObjectiveRevision: 1, repository }).ok);
  const calls: Array<{ brief: string; mode: "create" | "clarify" }> = [];
  const service = new ProductPlanOperationService({
    root, store,
    provider: { read: async () => ({ state: "found", repository }) },
    target: { runnerRegistered: () => true, inspect: async () => ({ enrolled: true, head, readmeOnly: false }) },
    checkout: () => join(root, "target"), bootstrapConfirmed: () => true,
    runnerConfig: async () => ({ state: "present", head, path: ".remudero/mounts.yaml", digest: "0".repeat(64) }),
    text: async () => JSON.stringify(planned ? [{ name: "ARENA-T1-first.yaml" }] : []),
    readLedgerLines: async () => ({ ok: true, rawLines: [] }),
    gateway: { productPlan: async (call) => { calls.push(call); return { outcome: "queued" }; } },
  });
  const command = { requestId: "plan-product-00001", productId: id, expectedRevision: 2, expectedObjectiveRevision: 1 };
  const result = await service.execute(actor, command);
  assert.ok(result.ok, JSON.stringify(result));
  await service.execute(actor, command);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.mode, planned ? "clarify" : "create");
  const stored = store.read(actor, id);
  assert.ok(stored.ok);
  return { sent: calls[0]!.brief, mode: calls[0]!.mode, stored: stored.value.brief };
}

test("W1-T14599: the planner brief asks for a playable core slice first", async (t) => {
  for (const planned of [false, true]) {
    const { sent, mode } = await plannerBrief(t, planned);
    const prompt = planArchitectPrompt(mode, sent, "core-slice-test");
    assert.ok(prompt.includes(sent), "the native planner consumes the hand-off's brief");
    assert.match(sent, /first dependency-free task as a playable vertical slice of the approved brief's core experience/);
    assert.match(sent, /for a game: one match that can be won or lost/);
    assert.match(sent, /In every task's design, state which part of that experience it adds/);
  }
});

test("W1-T14599: the approved brief text is unchanged", async (t) => {
  const { sent, stored } = await plannerBrief(t, false);
  assert.match(sent, /Plan the first dependency-free task as a playable vertical slice/);
  const expected = "Approved product brief:\n" + JSON.stringify({ constraints: brief.constraints, idea: brief.idea,
    resourceEnvelope: { budgetUsd: 20, existingSetupOnly: true, maxConcurrentBuilds: 1 } }, null, 2);
  const carried = /(?:^|\n)(Approved product brief:\n\{\n(?: {2}[^\n]*\n)+\})(?=\n|$)/.exec(sent)?.[1];
  assert.deepEqual(Buffer.from(carried!), Buffer.from(expected));
  assert.deepEqual(stored, brief);
});
