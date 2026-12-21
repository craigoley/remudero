import assert from "node:assert/strict";
import { test } from "node:test";
import * as friction from "#src/lib/ci-friction-gardener.js";

const prices = () => friction.priceCiFrictionCauses([
  { pr: 1, cause: { kind: "check", name: "test:test/gates/source-size-ratchet.test.ts" }, minutes: 8.3 },
  { pr: 2, cause: { kind: "check", name: "test:test/gates/comment-load-ratchet.test.ts:flaky" }, minutes: 7.2 },
  { pr: 3, cause: { kind: "check", name: "test:test/docs-index-census-ratchet.test.ts" }, minutes: 2.1 },
  { pr: 4, cause: { kind: "check", name: "test:test/command-registry-census.test.ts" }, minutes: 3.4 },
  { pr: 5, cause: { kind: "check", name: "Analyze" }, minutes: 9 },
]);

test("ciFrictionClassSplit names the dominant class and its minute share", () => {
  const priced = prices();
  const before = structuredClone(priced);
  const split = friction.ciFrictionClassSplit(priced);
  assert.deepEqual(split.perClassMinutes, { "docs-index": 2.1, ratchet: 15.5, census: 3.4, other: 9 });
  assert.equal(split.totalMinutes, 30);
  assert.equal(split.dominantClass, "ratchet");
  assert.equal(split.dominantShare, 15.5 / 30);
  assert.deepEqual(priced, before);

  const other = friction.ciFrictionClassSplit(friction.priceCiFrictionCauses([
    { pr: 1, cause: { kind: "check", name: "Analyze" }, minutes: 30 },
    { pr: 2, cause: { kind: "check", name: "test:test/gates/source-size-ratchet.test.ts" }, minutes: 2 },
  ]));
  assert.equal(other.dominantClass, "other");
  assert.equal(other.dominantShare, 30 / 32);
});

test("ciFrictionClassSplit per-class minutes sum to the input total", () => {
  const priced = prices();
  const split = friction.ciFrictionClassSplit(priced);
  const inputTotal = priced.reduce((sum, price) => sum + price.minutes, 0);
  const classTotal = Object.values(split.perClassMinutes).reduce((sum, minutes) => sum + minutes, 0);
  assert.ok(Math.abs(classTotal - inputTotal) <= 1e-9);
  assert.equal(split.totalMinutes, inputTotal);
});

test("ciFrictionClassSplit names no dominant class at zero total", () => {
  for (const priced of [[], friction.priceCiFrictionCauses([
    { pr: 1, cause: { kind: "check", name: "test:test/gates/source-size-ratchet.test.ts" }, minutes: 0 },
    { pr: 2, cause: { kind: "check", name: "Analyze" }, minutes: 0 },
  ])]) {
    const split = friction.ciFrictionClassSplit(priced);
    assert.deepEqual(split.perClassMinutes, { "docs-index": 0, ratchet: 0, census: 0, other: 0 });
    assert.equal(split.totalMinutes, 0);
    assert.equal(split.dominantClass, undefined);
    assert.equal(split.dominantShare, 0);
  }
});
