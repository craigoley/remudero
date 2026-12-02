import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OPENWEIGHT_CONTEXT_WINDOWS, OPENWEIGHT_PRICES, OPENWEIGHT_REASONING_EFFORTS, OPENWEIGHT_RESPONSE_FORMATS,
  OPENWEIGHT_TEMPERATURE, openWeightDeploymentReady,
} from "#src/lib/worker-provider.js";

// W1-T15593: Microsoft retires the DeepSeek-V4.1-Flash preview on 2026-12-15 with no replacement, so no cash
// table may name it, and the readiness check that every pool, bake-off and trial reads refuses it.
const RETIRED = "DeepSeek-V4.1-Flash";
const TABLES = { OPENWEIGHT_CONTEXT_WINDOWS, OPENWEIGHT_PRICES, OPENWEIGHT_REASONING_EFFORTS, OPENWEIGHT_RESPONSE_FORMATS, OPENWEIGHT_TEMPERATURE };

test("a retired DeepSeek-V4.1-Flash deployment is not ready while its siblings are", () => {
  assert.equal(openWeightDeploymentReady(RETIRED), false, RETIRED);
  for (const sibling of ["DeepSeek-V4-Flash", "Kimi-K2.6"]) assert.equal(openWeightDeploymentReady(sibling), true, sibling);
});

test("no cash table names the retired DeepSeek-V4.1-Flash deployment", () => {
  for (const [name, table] of Object.entries(TABLES)) {
    assert.equal(Object.prototype.hasOwnProperty.call(table, RETIRED), false, `${name} names ${RETIRED}`);
    assert.ok(Object.prototype.hasOwnProperty.call(table, "DeepSeek-V4-Flash"), `${name} still names DeepSeek-V4-Flash (control)`);
  }
});
