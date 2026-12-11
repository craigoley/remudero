// W1-T15610 — the grep-only closure report names each closure's landing commit.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const report = readFileSync(join(REPO_ROOT, "docs/audits/grep-proof-retirements.md"), "utf8");
const rows = report.split("\n").filter((l) => /^\| W1-T\d+ \|/.test(l));

test("W1-T15610 criterion 1: the grep-only closure report lists every closure with its landing commit", () => {
  assert.match(report, /^## Grep-only closures$/m);
  assert.ok(rows.length >= 5, "one row per proof");
  for (const row of rows) {
    const cells = row.split("|").map((c) => c.trim());
    assert.match(cells[3]!, /^[0-9a-f]{10}\b/, `landing commit in ${cells[1]}`);
    assert.match(cells[4]!, /^(yes|no)/, `names-the-task in ${cells[1]}`);
  }
  assert.match(report, /^Closures: 5$/m);
  assert.match(report, /^SIBLING closures: 4$/m);
  assert.match(report, /^SIBLING share: 80%$/m);
});

test("W1-T15610 criterion 2: the grep-only closure report names the W1-T9302 closure and its pinning test", () => {
  const row = rows.find((r) => r.startsWith("| W1-T9302 |"));
  assert.ok(row, "W1-T9302 row");
  assert.match(row, /`failureTail` in `src\/lib\/review\.ts`/);
  assert.match(row, /fabd54324e/);
  assert.match(row, /SIBLING/);
  assert.match(report, /test\/proof-failure-tail-recorded-on-verdict\.test\.ts/);
  assert.match(report, /W1-T9300/);
});
