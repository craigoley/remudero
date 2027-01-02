/** W1-T7800: plan relint judges a task's `unit test:` proofs against the suite of the repository the plan is for. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { lintFiledTasks } from "#src/lib/relint.js";

const ID = "W1-T1";
const VITEST = "tests/unit/pr-actions.test.ts";
const PLAYWRIGHT = "tests/e2e/pr-actions.spec.ts";

/** The proof-dialect blocks the plan lane's relint raises, given no repository owner as that lane gives none. */
function proofBlocks(repo: string, proofs: readonly string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "rmd-proof-roots-"));
  try {
    mkdirSync(join(dir, "plan"));
    writeFileSync(join(dir, "plan", "tasks.yaml"), [
      `- id: ${ID}`,
      `  title: "a task with suite proofs"`,
      `  repo: ${repo}`,
      "  type: implement",
      "  verify: auto",
      "  risk: low",
      "  origin: feedback#fb-1",
      "  acceptance:",
      ...proofs.flatMap((proof, i) => [`    - claim: "claim ${i + 1}"`, `      proof: "${proof}"`]),
      "",
    ].join("\n"));
    const found = lintFiledTasks(dir, [ID], { localRepoName: repo });
    assert.deepEqual(found.filter((v) => v.check === "plan-load"), []);
    return found.filter((v) => v.check === "proof-dialect").map((v) => v.message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const proofs = [`unit test: ${VITEST}`, `unit test: ${PLAYWRIGHT}`];

test("a console plan's vitest and Playwright proofs are not downgraded to dead proof", () => {
  assert.deepEqual(proofBlocks("remudero-console", proofs), []);
});

test("the same paths under the core repo remain refused", () => {
  const blocks = proofBlocks("remudero", proofs);
  assert.equal(blocks.length, 2);
  assert.match(blocks[0]!, /does not declare\. The declared roots are `test\/` \(node\)/);
});

test("a repository with no registered suite gets no wider roots than the core default", () => {
  assert.equal(proofBlocks("unregistered-repo", proofs).length, 2);
});

test("a console proof outside the console suite is refused", () => {
  const blocks = proofBlocks("remudero-console", ["unit test: test/core-only.test.ts"]);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0]!, /for `craigoley\/remudero-console`/);
});
