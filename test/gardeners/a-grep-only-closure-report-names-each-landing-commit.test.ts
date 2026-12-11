import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const report = readFileSync(join(REPO_ROOT, "docs/audits/grep-proof-retirements.md"), "utf8");
const section = report.split("## Grep-only closures")[1]!.split("\n## ")[0]!;
const rows = section.split("\n").filter((l) => /^\| W1-T\d+ /.test(l));

test("the grep-only closure report lists every closure with its landing commit", () => {
  assert.match(report, /^## Grep-only closures$/m);
  assert.equal(rows.length, 5);
  for (const row of rows) {
    const cells = row.split("|").map((c) => c.trim());
    assert.match(cells[3]!, /^[0-9a-f]{10}$/, `landing commit in ${row}`);
    assert.match(cells[5]!, /^(yes|no, SIBLING)/, `names-the-task verdict in ${row}`);
  }
  const sibling = rows.filter((r) => r.includes("SIBLING")).length;
  assert.match(section, new RegExp(`^Closures: ${rows.length}$`, "m"));
  assert.match(section, new RegExp(`^SIBLING closures: ${sibling}$`, "m"));
  assert.match(section, new RegExp(`^SIBLING share: ${Math.round((sibling / rows.length) * 100)}%$`, "m"));
});

test("the grep-only closure report names the W1-T9302 closure and its pinning test", () => {
  const row = rows.find((r) => r.startsWith("| W1-T9302 "))!;
  assert.ok(row, "a W1-T9302 row");
  assert.ok(row.includes("`failureTail` in `src/lib/review.ts`"));
  assert.ok(row.includes("fabd54324e") && row.includes("SIBLING"));
  assert.ok(report.includes("test/proof-failure-tail-recorded-on-verdict.test.ts"));
  assert.ok(report.includes("W1-T9300"));
});
