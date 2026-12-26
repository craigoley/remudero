import assert from "node:assert/strict";
import test from "node:test";

import { updateBranchViaGh } from "#src/run-task.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

test("recognized update-branch refusals keep their classified outcomes", async () => {
  const target = { prNumber: 7, prUrl: "https://github.com/acme/remudero/pull/7", headSha: "d00d" };
  for (const [stderr, outcome] of [
    ["gh: merge conflict between base and head (HTTP 422)", "conflict"],
    ["gh: expected head sha didn't match current head ref. (HTTP 422)", "head-moved"],
    ["gh: There are no new commits on the base branch. (HTTP 422)", "up-to-date"],
  ] as const) {
    const rows: Record<string, unknown>[] = [];
    const failures: string[] = [];
    await withGhShim([{ when: "update-branch", stderr, exit: 1 }], async (shim) => {
      const result = await withLiveWritesAllowed(() => updateBranchViaGh(target,
        (row) => { rows.push(row); }, (error) => { failures.push(error); }));
      assert.equal(result, outcome);
      assert.equal(shim.calls().length, 1);
    });
    assert.deepEqual(rows.map((row) => [row.step, row.outcome, row.error]), [
      ["branch.update_requested", outcome, stderr],
    ]);
    assert.deepEqual(failures, [`${stderr}\n`]);
  }
});
