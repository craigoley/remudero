import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ProductIntentStore, productStatePaths } from "#src/lib/product-intent-store.js";
import { ProductResearchService } from "#src/lib/product-research.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const actor = "clerk:research-prototype-test";
const clock = fixedClock(Date.parse("2026-12-01T12:00:00Z"));
const command = (productId: unknown, requestId = "research-request-0001") => ({
  version: "product-research-v1", productId, requestId, expectedObjectiveRevision: 1,
  answers: [{ questionId: "q_constraints", answer: "Browser only" }],
});

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "research-prototype-key").dir;
  const store = new ProductIntentStore({ root, clock });
  const ids = ["first", "second"].map((name) => {
    const result = store.write(actor, { version: "product-intent-v1", requestId: `seed-product-${name}-0001`,
      expectedRevision: 0, brief: { name, idea: `Research the ${name} product` } });
    assert.ok(result.ok);
    return result.value.receipt.productId;
  });
  const paths = productStatePaths(root, actor);
  return { root, store, ids, file: join(paths.directory, "research", `${paths.ownerKey}.json`) };
}

function observeStorage(service: ProductResearchService) {
  const reads: ReturnType<ProductResearchService["read"]>[] = [];
  const writes: typeof reads = [];
  const read = service["read"].bind(service);
  const commit = service["commit"].bind(service);
  service["read"] = (paths) => {
    const state = read(paths);
    reads.push(state);
    return state;
  };
  service["commit"] = (paths, state) => {
    writes.push(state);
    commit(paths, state);
  };
  return { reads, writes };
}

test("W1-T17160 a product id of __proto__ cannot change Object.prototype or another product", async (t) => {
  const { root, store, ids: [first, second], file } = fixture(t);
  const service = new ProductResearchService({ root, store, clock });
  const observed = observeStorage(service);
  assert.ok((await service.run(actor, command(first))).ok);
  assert.ok((await service.run(actor, command(second, "research-request-0002"))).ok);
  const before = readFileSync(file, "utf8");
  const prototype = Object.getOwnPropertyDescriptors(Object.prototype);
  for (const productId of ["__proto__", "constructor", "prototype"]) {
    assert.deepEqual(await service.run(actor, command(productId)), { ok: false, code: "invalid_input" });
  }
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), prototype);
  assert.equal(readFileSync(file, "utf8"), before, "refusal leaves both products and their receipts unchanged");
  assert.ok((await service.run(actor, command(first))).ok);
  assert.ok(observed.reads.length > 0);
  assert.ok(observed.writes.length > 0);
  for (const state of [...observed.reads, ...observed.writes]) {
    for (const record of [state.products, state.receipts]) {
      assert.equal(Object.getPrototypeOf(record), null, "empty, loaded and committed maps have no prototype");
      for (const key of ["__proto__", "constructor", "prototype"]) assert.equal(record[key], undefined);
    }
  }
});

test("W1-T17160 a malformed product id is refused before the store is touched", async (t) => {
  const root = ownedFixtureDir(t, "research-invalid-product-id").dir;
  const store = new ProductIntentStore({ root, clock });
  const read = t.mock.method(store, "read");
  const write = t.mock.method(store, "write");
  const transition = t.mock.method(store, "transition");
  const service = new ProductResearchService({ root, store, clock });
  const observed = observeStorage(service);
  for (const productId of ["__proto__", "constructor", "prototype", "", "prd_123", `prd_${"g".repeat(32)}`, null, 123]) {
    assert.deepEqual(await service.run(actor, command(productId)), { ok: false, code: "invalid_input" });
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(transition.mock.callCount(), 0);
  assert.deepEqual(observed, { reads: [], writes: [] });
  assert.deepEqual(readdirSync(root), []);
});

test("W1-T17160 a valid product id still saves and replays research", async (t) => {
  const { root, store, ids: [id], file } = fixture(t);
  let calls = 0;
  const provider = { id: "research-fixture", async research() {
    calls++;
    return { summary: "Research saved", questions: [{ text: "Which audience?" }] };
  } };
  const input = command(id);
  const saved = await new ProductResearchService({ root, store, clock, provider }).run(actor, input);
  assert.ok(saved.ok);
  assert.equal(saved.value.replayed, false);
  assert.equal(saved.value.run?.outcome, "completed");
  assert.equal(saved.value.run.summary, "Research saved");
  assert.deepEqual(saved.value.accepted.map(({ questionId, answer }) => ({ questionId, answer })), input.answers);
  assert.ok(saved.value.open.some(({ text }) => text === "Which audience?"));
  const before = readFileSync(file, "utf8");
  const replay = await new ProductResearchService({ root, clock, provider }).run(actor, input);
  assert.ok(replay.ok);
  assert.deepEqual(replay.value, { ...saved.value, replayed: true });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(calls, 1);
  const product = store.read(actor, id);
  assert.ok(product.ok);
  assert.deepEqual(product.value.stageEvidence.map(({ id, stage, outcome }) => ({ id, stage, outcome })),
    [{ id: saved.value.run.id, stage: "research", outcome: "succeeded" }]);
});
