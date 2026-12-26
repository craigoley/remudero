import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ProductIntentStore, productStatePaths } from "#src/lib/product-intent-store.js";
import { ProductResearchService } from "#src/lib/product-research.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const actor = "clerk:research-prototype";
const command = (productId: string, requestId = "research-prototype-0001") => ({
  version: "product-research-v1", requestId, productId, expectedObjectiveRevision: 1,
  answers: [{ questionId: "q_constraints", answer: "Mobile first" }],
});

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "research-prototype").dir;
  const store = new ProductIntentStore({ root });
  const ids = ["first", "second"].map((name) => {
    const saved = store.write(actor, { version: "product-intent-v1", requestId: `seed-product-${name}-0001`,
      expectedRevision: 0, brief: { name, idea: `Research ${name}` } });
    assert.ok(saved.ok, `seed failed: ${saved.code}`);
    return saved.value.receipt.productId;
  });
  let calls = 0;
  const service = new ProductResearchService({ root, store, provider: {
    id: "prototype-test-provider",
    async research() {
      calls++;
      return { summary: "Retained research", questions: [{ text: "Which regions?" }] };
    },
  } });
  const paths = productStatePaths(root, actor);
  const file = join(paths.directory, "research", `${paths.ownerKey}.json`);
  return { root, store, ids, service, file, calls: () => calls };
}

test("W1-T17160 a product id of __proto__ cannot change Object.prototype or another product", async (t) => {
  const { store, ids, service, file, calls } = fixture(t);
  const prototype = Object.getOwnPropertyDescriptors(Object.prototype);
  const read = service["read"];
  const commit = service["commit"];
  let reads = 0;
  let writes = 0;
  const checkMaps = (state: ReturnType<typeof read>) => {
    assert.equal(Object.getPrototypeOf(state.products), null, "products must have no inherited keys");
    assert.equal(Object.getPrototypeOf(state.receipts), null, "receipts must have no inherited keys");
    for (const key of ["__proto__", "constructor", "prototype"]) {
      assert.equal(state.products[key], undefined);
      assert.equal(state.receipts[key], undefined);
    }
  };
  checkMaps(read.call(service, service["paths"](actor)));
  service["read"] = function (...args) {
    const state = read.apply(this, args);
    checkMaps(state);
    reads++;
    return state;
  };
  service["commit"] = function (paths, state) {
    checkMaps(state);
    writes++;
    return commit.call(this, paths, state);
  };
  for (const id of ids) assert.ok((await service.run(actor, command(id, `research-${id}`))).ok);
  const saved = readFileSync(file, "utf8");
  const products = ids.map((id) => store.read(actor, id));
  const before = { reads, writes, calls: calls() };
  for (const key of ["__proto__", "constructor", "prototype"]) {
    assert.deepEqual(await service.run(actor, command(key)), { ok: false, code: "invalid_input" });
  }
  assert.deepEqual({ reads, writes, calls: calls() }, before);
  assert.deepEqual(ids.map((id) => store.read(actor, id)), products);
  assert.equal(readFileSync(file, "utf8"), saved);
  for (const id of ids) {
    const replay = await service.run(actor, command(id, `research-${id}`));
    assert.ok(replay.ok);
    assert.equal(replay.value.replayed, true);
  }
  assert.ok(reads > 0 && writes > 0);
  assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), prototype);
});

test("W1-T17160 a malformed product id is refused before the store is touched", async (t) => {
  const { root, store } = fixture(t);
  const read = t.mock.method(store, "read");
  const write = t.mock.method(store, "write");
  const transition = t.mock.method(store, "transition");
  const files = readdirSync(root, { recursive: true });
  let rootReads = 0;
  const service = new ProductResearchService({ store, get root() { rootReads++; return root; } });
  for (const productId of ["__proto__", "constructor", "prototype", "prd_bad", "", null, 42]) {
    assert.deepEqual(await service.run(actor, { ...command("unused"), productId }),
      { ok: false, code: "invalid_input" });
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(transition.mock.callCount(), 0);
  assert.equal(rootReads, 0, "research paths are not resolved for rejected input");
  assert.deepEqual(readdirSync(root, { recursive: true }), files);
});

test("W1-T17160 a valid product id still saves and replays research", async (t) => {
  const { root, store, ids: [id], service, file, calls } = fixture(t);
  const input = command(id);
  const saved = await service.run(actor, input);
  assert.ok(saved.ok);
  assert.equal(saved.value.replayed, false);
  assert.equal(saved.value.run?.summary, "Retained research");
  assert.equal(saved.value.run?.outcome, "completed");
  assert.equal(saved.value.accepted[0]?.answer, "Mobile first");
  assert.ok(saved.value.open.some((question) => question.text === "Which regions?"));
  const body = readFileSync(file, "utf8");
  const state = JSON.parse(body);
  assert.equal(state.products[id].runs.length, 1);
  assert.equal(Object.keys(state.receipts).length, 1);
  let replayCalls = 0;
  const restarted = new ProductResearchService({ root, provider: {
    id: "prototype-test-provider", async research() { replayCalls++; throw new Error("unexpected replay call"); },
  } });
  const replay = await restarted.run(actor, input);
  assert.ok(replay.ok);
  assert.deepEqual(replay.value, { ...saved.value, replayed: true });
  assert.equal(readFileSync(file, "utf8"), body);
  assert.equal(calls(), 1);
  assert.equal(replayCalls, 0, "replay must not call the provider");
  const product = store.read(actor, id);
  assert.ok(product.ok);
  assert.equal(product.value.stageEvidence[0]?.id, saved.value.run?.id);
});
