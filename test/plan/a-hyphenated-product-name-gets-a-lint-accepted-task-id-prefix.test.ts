import { test } from "node:test";
import assert from "node:assert/strict";
import { productTaskIdPrefix } from "#src/lib/task-id-reservation.js";
import { MINTED_TASK_ID_RE } from "#src/lib/task-linter.js";

// OBSERVED 2026-12-15 (oley-arcade #142): the planner minted OLEY-ARCADE-T1..T5 for repository `oley-arcade`, and
// lint-plan refused every one as unminted, so the filing could never pass review.

test("W1-T17004 criterion 1: a product repository with a hyphenated name gets a task-id prefix whose first id the plan lint accepts", () => {
  for (const repo of ["oley-arcade", "remudero-sandbox", "remudero-quickstart-demo", "3d.demo", "w1", "..."]) {
    const prefix = productTaskIdPrefix([], repo);
    assert.match(`${prefix}-T1`, MINTED_TASK_ID_RE, `${repo} -> ${prefix}`);
  }
  assert.equal(productTaskIdPrefix([], "oley-arcade"), "OLEYARCADE");
});

test("W1-T17004 criterion 2: a hyphenated prefix the plan already declares is not carried forward", () => {
  const plan = "- id: OLEY-ARCADE-T1\n- id: OLEY-ARCADE-T2\n";
  assert.equal(productTaskIdPrefix([plan], "oley-arcade"), "OLEYARCADE");
  // Control: a lint-valid declared prefix still wins over the repository's name.
  assert.equal(productTaskIdPrefix(["- id: WRECK-T3\n"], "oley-arcade"), "WRECK");
});
