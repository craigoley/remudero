import assert from "node:assert/strict";
import { test } from "node:test";
import { otherWorkerProviders } from "#src/lib/config-schema.js";

test("W1-T20415 criterion 1: a pin on openweight excludes both spellings and leaves claude and codex (deprecated openweight spelling)", () => {
  assert.deepEqual(otherWorkerProviders("openweight"), ["claude", "codex"]);
});

test("W1-T20415 criterion 2: a pin on cash leaves claude and codex, as openweight does", () => {
  assert.deepEqual(otherWorkerProviders("cash"), ["claude", "codex"]);
});

test("W1-T20415 criterion 3: a codex pin excludes claude, cash and openweight", () => {
  assert.deepEqual(otherWorkerProviders("codex"), ["claude", "cash", "openweight"]);
});
