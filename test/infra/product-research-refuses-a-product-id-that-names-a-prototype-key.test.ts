import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ProductIntentStore, productStatePaths } from "#src/lib/product-intent-store.js";
import { productIdSchema } from "#src/lib/product-intent.js";
import { ProductResearchService, type ProductResearchProvider } from "#src/lib/product-research.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const ACTOR = "clerk:research-prototype-test";
const clock = fixedClock(Date.parse("2026-12-17T12:00:00.000Z"));
const brief = { name: "Research isolation", idea: "Help players explore local parks" };
const command = (productId: unknown, requestId = "prototype-research-request") => ({
  version: "product-research-v1", requestId, productId, expectedObjectiveRevision: 1,
  answers: [{ questionId: "q_constraints", answer: "mobile first" }],
});

function seed(t: TestContext) {
  const root = ownedFixtureDir(t, "product-research-prototype").dir;
  const store = new ProductIntentStore({ root, clock });
  const saved = store.write(ACTOR, {
    version: "product-intent-v1", requestId: "prototype-product-seed", expectedRevision: 0, brief,
  });
  assert.ok(saved.ok);
  const paths = productStatePaths(root, ACTOR);
  return { root, store, id: saved.value.receipt.productId, file: join(paths.directory, "research", `${paths.ownerKey}.json`) };
}

function observeRecords(service: ProductResearchService) {
  const states: Array<{ products: object; receipts: object }> = [];
  const read = service["read"].bind(service);
  const commit = service["commit"].bind(service);
  service["read"] = (paths) => {
    const state = read(paths);
    states.push(state);
    return state;
  };
  service["commit"] = (paths, state) => {
    states.push(state);
    commit(paths, state);
  };
  return states;
}

test("W1-T17160 a product id of __proto__ cannot change Object.prototype or another product", async (t) => {
  const { root, store, id, file } = seed(t);
  const other = store.write(ACTOR, {
    version: "product-intent-v1", requestId: "prototype-other-product", expectedRevision: 0,
    brief: { ...brief, name: "Other product" },
  });
  assert.ok(other.ok);
  const service = new ProductResearchService({ root, store, clock });
  const states = observeRecords(service);
  assert.ok((await service.run(ACTOR, command(id))).ok);
  assert.ok((await service.run(ACTOR, command(other.value.receipt.productId, "other-research-request"))).ok);
  const before = readFileSync(file, "utf8");
  const otherBefore = store.read(ACTOR, other.value.receipt.productId);
  const prototypeBefore = Object.getOwnPropertyDescriptors(Object.prototype);
  const observedBefore = states.length;
  for (const key of ["__proto__", "constructor", "prototype"]) {
    assert.deepEqual(await service.run(ACTOR, command(key)), { ok: false, code: "invalid_input" });
  }
  assert.equal(states.length, observedBefore, "prototype keys never reach the research store");
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(store.read(ACTOR, other.value.receipt.productId), otherBefore);
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), prototypeBefore);
  assert.ok(states.length > 0, "observe real empty, parsed and committed research records");
  for (const state of states) {
    assert.equal(Object.getPrototypeOf(state.products), null, "product lookups cannot inherit Object.prototype");
    assert.equal(Object.getPrototypeOf(state.receipts), null, "receipt lookups cannot inherit Object.prototype");
    assert.equal(Reflect.get(state.products, "__proto__"), undefined);
    assert.equal(Reflect.get(state.receipts, "constructor"), undefined);
  }
});

test("W1-T17160 a malformed product id is refused before the store is touched", async (t) => {
  const root = ownedFixtureDir(t, "product-research-invalid-id").dir;
  const store = new ProductIntentStore({ root, clock });
  const reads = t.mock.method(store, "read", () => { throw new Error("unexpected store read"); });
  const writes = t.mock.method(store, "write", () => { throw new Error("unexpected store write"); });
  const transitions = t.mock.method(store, "transition", () => { throw new Error("unexpected store transition"); });
  const service = new ProductResearchService({ root, store, clock });
  let researchAccesses = 0;
  service["paths"] = () => { researchAccesses++; throw new Error("unexpected research store access"); };
  for (const id of ["", "prd_short", `prd_${"A".repeat(32)}`, `prd_${"0".repeat(31)}`, `prd_${"0".repeat(33)}`,
    "__proto__", "constructor", "prototype", null, 17, { productId: "__proto__" }]) {
    assert.equal(productIdSchema.safeParse(id).success, false);
    assert.deepEqual(await service.run(ACTOR, command(id)), { ok: false, code: "invalid_input" });
  }
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(transitions.mock.callCount(), 0);
  assert.equal(researchAccesses, 0);
  assert.deepEqual(readdirSync(root), []);
});

test("W1-T17160 a valid product id still saves and replays research", async (t) => {
  const { root, store, id, file } = seed(t);
  assert.equal(productIdSchema.safeParse(id).success, true);
  let calls = 0;
  const provider: ProductResearchProvider = {
    id: "prototype-test-provider",
    async research(input) {
      calls++;
      assert.equal(input.objective, brief.idea);
      assert.equal(input.acceptedAnswers[0].answer, "mobile first");
      assert.equal(input.budgetUsd, 1);
      return { summary: "Park data is available", questions: [{ text: "Which parks are in scope?" }] };
    },
  };
  const service = new ProductResearchService({ root, store, clock, provider, budgetUsd: 1 });
  const body = command(id);
  const saved = await service.run(ACTOR, body);
  assert.ok(saved.ok);
  assert.equal(saved.value.replayed, false);
  assert.equal(saved.value.run?.summary, "Park data is available");
  assert.equal(saved.value.accepted[0].answer, "mobile first");
  assert.equal(existsSync(file), true);
  const before = readFileSync(file, "utf8");
  const restarted = new ProductResearchService({ root, clock, provider, budgetUsd: 1 });
  const states = observeRecords(restarted);
  const replay = await restarted.run(ACTOR, body);
  assert.ok(replay.ok);
  assert.deepEqual(replay.value, { ...saved.value, replayed: true });
  assert.equal(calls, 1);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.ok(states.length > 0);
  for (const state of states) {
    assert.equal(Object.getPrototypeOf(state.products), null);
    assert.equal(Object.getPrototypeOf(state.receipts), null);
  }
  const product = store.read(ACTOR, id);
  assert.ok(product.ok);
  assert.equal(product.value.stageEvidence.length, 1);
  assert.equal(product.value.stageEvidence[0].id, saved.value.run?.id);
});
