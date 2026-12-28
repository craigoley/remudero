import assert from "node:assert/strict";
import { test } from "node:test";
import { isUngrantableInstrumentPath } from "#src/lib/proof-amendment.js";

const baseline = "scripts/write-only-ledger-step-baseline.json";

test("W1-T18648 criterion 1: a keyed request on a ratchet baseline is an ungrantable instrument path", () => {
  assert.equal(isUngrantableInstrumentPath(`${baseline}#writeOnly`), true);
});

test("W1-T18648 criterion 2: a plain ratchet baseline stays ungrantable and a plain grantable instrument stays grantable", () => {
  assert.equal(isUngrantableInstrumentPath(baseline), true);
  assert.equal(isUngrantableInstrumentPath("stryker.conf.json"), false);
});

test("a keyed request on a grantable instrument keeps its exemption", () => {
  assert.equal(isUngrantableInstrumentPath("stryker.conf.json#mutate"), false);
});
