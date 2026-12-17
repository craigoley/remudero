import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ProductIntentStore, productStatePaths } from "#src/lib/product-intent-store.js";
import { ProductResearchService } from "#src/lib/product-research.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const actor = "clerk:research-owner";
const clock = fixedClock(Date.parse("2026-12-17T12:00:00.000Z"));
const prototypeKeys = ["__proto__", "constructor", "prototype"];

function setup(t: TestContext) {
  const root = ownedFixtureDir(t, "research-prototype-key").dir;
  const store = new ProductIntentStore({ root, clock });
  const saved = store.write(actor, {
    version: "product-intent-v1", requestId: "seed-research-000001", expectedRevision: 0,
    brief: { name: "Park explorer", idea: "Explore a park in one session" },
  });
  assert.ok(saved.ok);
  const productId = saved.value.receipt.productId;
  let calls = 0;
  const provider = { id: "research-fixture", async research() {
    calls++;
    return { summary: "Public park paths are available.", questions: [{ text: "Which park?" }] };
  } };
  const service = new ProductResearchService({ root, store, clock, provider });
  const paths = productStatePaths(root, actor);
  const file = join(paths.directory, "research", `${paths.ownerKey}.json`);
  const command = { version: "product-research-v1", requestId: "research-request-000001", productId,
    expectedObjectiveRevision: 1, answers: [{ questionId: "q_constraints", answer: "mobile" }] };
  return { root, store, service, provider, file, command, calls: () => calls };
}

test("W1-T17160 a product id of __proto__ cannot change Object.prototype or another product", async (t) => {
  const { service, file, command } = setup(t);
  const prototype = Object.getOwnPropertyDescriptors(Object.prototype);
  const paths = service["paths"](actor);
  const assertMaps = (state: ReturnType<typeof service["read"]>) => {
    for (const map of [state.products, state.receipts]) {
      assert.equal(Object.getPrototypeOf(map), null);
      for (const key of prototypeKeys) assert.equal(map[key], undefined);
    }
  };
  assertMaps(service["read"](paths));
  const commits: Parameters<typeof service["commit"]>[1][] = [];
  const commit = service["commit"].bind(service);
  service["commit"] = (paths, state) => { commits.push(state); commit(paths, state); };
  const saved = await service.run(actor, command);
  assert.ok(saved.ok);
  assert.ok(commits.length >= 3, "check the answer checkpoint, research receipt and canonical receipt");
  for (const state of commits) assertMaps(state);
  assertMaps(service["read"](paths));
  const before = readFileSync(file, "utf8");
  for (const productId of prototypeKeys) {
    assert.deepEqual(await service.run(actor, { ...command, productId }), { ok: false, code: "invalid_input" });
    assert.equal(readFileSync(file, "utf8"), before);
    assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), prototype);
  }
  const replay = await service.run(actor, command);
  assert.ok(replay.ok);
  assert.deepEqual(replay.value, { ...saved.value, replayed: true });
  for (const state of commits) assertMaps(state);
});

test("W1-T17160 a malformed product id is refused before the store is touched", async (t) => {
  const { service, store, file, command, calls } = setup(t);
  const reads = t.mock.method(store, "read");
  const writes = t.mock.method(store, "write");
  const transitions = t.mock.method(store, "transition");
  let researchReads = 0;
  let researchWrites = 0;
  const read = service["read"].bind(service);
  const commit = service["commit"].bind(service);
  service["read"] = (paths) => { researchReads++; return read(paths); };
  service["commit"] = (paths, state) => { researchWrites++; commit(paths, state); };
  for (const productId of [...prototypeKeys, "", "prd_short", `prd_${"g".repeat(32)}`, 42, null, undefined]) {
    assert.deepEqual(await service.run(actor, { ...command, productId }), { ok: false, code: "invalid_input" });
  }
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(transitions.mock.callCount(), 0);
  assert.equal(researchReads, 0);
  assert.equal(researchWrites, 0);
  assert.equal(calls(), 0);
  assert.equal(existsSync(file), false);
});

test("W1-T17160 a valid product id still saves and replays research", async (t) => {
  const { root, service, store, provider, file, command, calls } = setup(t);
  const saved = await service.run(actor, command);
  assert.ok(saved.ok);
  assert.equal(saved.value.replayed, false);
  assert.equal(saved.value.productId, command.productId);
  assert.equal(saved.value.run?.outcome, "completed");
  assert.equal(saved.value.run?.summary, "Public park paths are available.");
  assert.equal(saved.value.accepted[0]?.answer, "mobile");
  assert.ok(saved.value.open.some((question) => question.text === "Which park?"));
  const state = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(state.products[command.productId].runs.length, 1);
  assert.equal(Object.keys(state.receipts).length, 1);
  const restarted = new ProductResearchService({ root, clock, provider });
  const replay = await restarted.run(actor, command);
  assert.ok(replay.ok);
  assert.deepEqual(replay.value, { ...saved.value, replayed: true });
  assert.equal(calls(), 1);
  const product = store.read(actor, command.productId);
  assert.ok(product.ok);
  assert.equal(product.value.stageEvidence.filter((item) => item.id === saved.value.run?.id).length, 1);
});
