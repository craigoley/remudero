/**
 * W1-T15610: docs/audits/grep-proof-retirements.md lists every grep-only closure with its landing commit.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const report = readFileSync(join(REPO_ROOT, "docs/audits/grep-proof-retirements.md"), "utf8");
const section = report.split("## Grep-only closures")[1]?.split("\n## ")[0] ?? "";
const rows = section.split("\n").filter((l) => /^\| W1-T\d+ \|/.test(l)).map((l) => l.split("|").map((c) => c.trim()));

test("the grep-only closure report lists every closure with its landing commit", () => {
  assert.ok(report.includes("## Grep-only closures"));
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.match(r[2]!, /^([0-9a-f]{10}|none recorded)$/, `${r[1]} landing commit`);
    assert.match(r[4]!, /^(yes|no|n\/a)$/, `${r[1]} names-the-task cell`);
    assert.equal(r[5], r[4] === "no" ? "SIBLING" : "-", `${r[1]} mark`);
  }
  const sibling = rows.filter((r) => r[5] === "SIBLING").length;
  assert.match(report, new RegExp(`- Closures: ${rows.length}\\n`));
  assert.match(report, new RegExp(`- SIBLING closures: ${sibling}\\n`));
  assert.match(report, /- Share SIBLING: \d+\.\d%/);
});

test("the grep-only closure report names the W1-T9302 closure and its pinning test", () => {
  const row = rows.find((r) => r[1] === "W1-T9302");
  assert.ok(row, "a W1-T9302 row");
  assert.equal(row[2], "fabd54324e");
  assert.equal(row[5], "SIBLING");
  assert.ok(row[6]!.includes("`failureTail` in `src/lib/review.ts`"));
  assert.ok(report.includes("test/proof-failure-tail-recorded-on-verdict.test.ts"));
  assert.match(report, /belongs to W1-T9300/);
});
