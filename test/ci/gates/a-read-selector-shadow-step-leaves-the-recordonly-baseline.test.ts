import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T15090 criterion 1: the write-only baseline no longer declares selector-shadow.edge_unreplayable as recordOnly", () => {
  const baseline = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "write-only-ledger-step-baseline.json"), "utf8")) as {
    recordOnly: Record<string, string>;
  };

  assert.equal(Object.hasOwn(baseline.recordOnly, "selector-shadow.edge_unreplayable"), false);
});
