import assert from "node:assert/strict";
import { test } from "node:test";
import * as retro from "#src/lib/retro.js";

test("W1-T19798 criterion 1: the retrospective module has no reader for the standing debt list", () => {
  assert.equal(Object.hasOwn(retro, "readStandingRetroDebt"), false);
});
