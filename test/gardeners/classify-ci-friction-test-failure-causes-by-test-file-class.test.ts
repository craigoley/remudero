import assert from "node:assert/strict";
import { test } from "node:test";
import { ciFrictionTestClass } from "#src/lib/ci-friction-gardener.js";

test("ciFrictionTestClass names a ratchet test file ratchet", () => {
  assert.equal(ciFrictionTestClass("test:test/gates/source-size-ratchet.test.ts"), "ratchet");
  assert.equal(ciFrictionTestClass("test:test/a/x-ratchet.test.ts:flaky"), "ratchet");
});

test("ciFrictionTestClass names a census test file census", () => {
  assert.equal(ciFrictionTestClass("test:test/command-registry-census.test.ts"), "census");
});

test("ciFrictionTestClass names a docs-index test file docs-index", () => {
  assert.equal(ciFrictionTestClass("test:test/docs-index-census-ratchet.test.ts"), "docs-index");
});

test("ciFrictionTestClass sends a non-test cause to other", () => {
  assert.equal(ciFrictionTestClass("check:Analyze"), "other");
  assert.equal(ciFrictionTestClass("test:test/plain.test.ts"), "other");
  assert.equal(ciFrictionTestClass("test:test/ratchet/plain.test.ts"), "other");
});
