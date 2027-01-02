/** W1-T20835: the FLAKE commit branch for a saved named repair, asserted on the decision itself. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { decideFixOutcomeAction } from "#src/lib/fix-outcome.js";

test("W1-T20835 criterion 1: a FLAKE answer that saved a named repair is decided as a commit", () => {
  const action = decideFixOutcomeAction({ kind: "FLAKE" }, {
    admitTests: true,
    savedRepair: true,
  });
  assert.equal(action.kind, "commit");
});

test("W1-T20835 criterion 2: a FLAKE answer that saved no named repair still decides rerun-once", () => {
  assert.equal(decideFixOutcomeAction({ kind: "FLAKE" }, { admitTests: true }).kind, "rerun-once");
});
