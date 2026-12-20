import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ProductIntentStore, productStatePaths } from "#src/lib/product-intent-store.js";
import { ProductResearchService } from "#src/lib/product-research.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const ACTOR = "clerk:research-prototype-test";
const clock = fixedClock(Date.parse("2026-12-19T12:00:00Z"));
const command = (productId: unknown, requestId = "research-request-0001") => ({
  version: "product-research-v1", productId, requestId, expectedObjectiveRevision: 1,
});

function seed(t: TestContext) {
  const root = ownedFixtureDir(t, "product-research-prototype").dir;
  const store = new ProductIntentStore({ root, clock });
  const saved = store.write(ACTOR, { version: "product-intent-v1", requestId: "seed-product-0001",
    expectedRevision: 0, brief: { idea: "Research a mobile game" } });
  assert.ok(saved.ok);
  const paths = productStatePaths(root, ACTOR);
  const file = `${paths.directory}/research/${paths.ownerKey}.json`;
  return { root, store, id: saved.value.receipt.productId, file };
}

function assertSafeMaps(state: { products: object; receipts: object }): void {
  for (const map of [state.products, state.receipts]) {
    assert.equal(Object.getPrototypeOf(map), null, "research maps must have no inherited slots");
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.equal(Reflect.get(map, key), undefined);
    }
  }
}

test("W1-T17160 a product id of __proto__ cannot change Object.prototype or another product", async (t) => {
  const { root, store, id, file } = seed(t);
  const service = new ProductResearchService({ root, store, clock });
  const prototype = Object.getOwnPropertyDescriptors(Object.prototype);
  // Inspect the real storage boundaries, including the missing-file and parsed-file paths.
  const paths = service["paths"](ACTOR);
  assertSafeMaps(service["read"](paths));
  const commit = service["commit"].bind(service);
  let writes = 0;
  service["commit"] = (paths, state) => {
    assertSafeMaps(state);
    writes++;
    commit(paths, state);
  };
  const first = await service.run(ACTOR, { ...command(id),
    answers: [{ questionId: "q_audience", answer: "commuters" }] });
  assert.ok(first.ok);
  assert.ok(writes >= 3, "exercise answer checkpoint, research receipt and canonical evidence writes");
  assertSafeMaps(service["read"](paths));
  const research = readFileSync(file, "utf8");
  const product = store.read(ACTOR, id);
  for (const productId of ["__proto__", "constructor", "prototype"]) {
    assert.deepEqual(await service.run(ACTOR, command(productId)), { ok: false, code: "invalid_input" });
    assert.equal(readFileSync(file, "utf8"), research);
    assert.deepEqual(store.read(ACTOR, id), product);
    assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), prototype);
  }
});

test("W1-T17160 a malformed product id is refused before the store is touched", async (t) => {
  const { root, store, file } = seed(t);
  const service = new ProductResearchService({ root, store, clock });
  const touched = () => { throw new Error("invalid input reached the store"); };
  const read = t.mock.method(store, "read", touched);
  const write = t.mock.method(store, "write", touched);
  const transition = t.mock.method(store, "transition", touched);
  let researchTouches = 0;
  service["read"] = service["commit"] = () => { researchTouches++; return touched(); };
  for (const productId of ["__proto__", "constructor", "prototype", "", "prd_1234",
    `prd_${"a".repeat(31)}`, `prd_${"a".repeat(33)}`, `prd_${"A".repeat(32)}`,
    ` prd_${"a".repeat(32)}`, null, undefined, 42, {}, []]) {
    assert.deepEqual(await service.run(ACTOR, command(productId)), { ok: false, code: "invalid_input" });
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(transition.mock.callCount(), 0);
  assert.equal(researchTouches, 0);
  assert.equal(existsSync(file), false);
});

test("W1-T17160 a valid product id still saves and replays research", async (t) => {
  const { root, store, id, file } = seed(t);
  let calls = 0;
  const service = new ProductResearchService({ root, store, clock, provider: {
    id: "research-fixture", async research(input) {
      calls++;
      assert.equal(input.objective, "Research a mobile game");
      assert.equal(input.acceptedAnswers[0]?.answer, "commuters");
      return { summary: "Players need short sessions", questions: [{ text: "How long is a session?" }] };
    },
  } });
  const body = { ...command(id), answers: [{ questionId: "q_audience", answer: "commuters" }] };
  const first = await service.run(ACTOR, body);
  assert.ok(first.ok);
  assert.equal(first.value.productId, id);
  assert.equal(first.value.replayed, false);
  assert.equal(first.value.run?.summary, "Players need short sessions");
  assert.equal(first.value.run?.outcome, "completed");
  assert.equal(first.value.accepted[0]?.answer, "commuters");
  assert.ok(first.value.open.some((item) => item.text === "How long is a session?"));
  const persisted = readFileSync(file, "utf8");
  const canonical = store.read(ACTOR, id);
  assert.ok(canonical.ok);
  assert.equal(canonical.value.stageEvidence[0]?.id, first.value.run?.id);
  const resumed = new ProductResearchService({ root, store, clock });
  assert.deepEqual(await resumed.run(ACTOR, body), { ok: true, value: { ...first.value, replayed: true } });
  assert.equal(calls, 1);
  assert.equal(readFileSync(file, "utf8"), persisted);
  assert.deepEqual(store.read(ACTOR, id), canonical);
});
