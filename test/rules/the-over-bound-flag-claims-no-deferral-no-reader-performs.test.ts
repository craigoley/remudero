// @census-reads: src/ test/rules/the-over-bound-flag-claims-no-deferral-no-reader-performs.test.ts — every source module, for a reader of overBound, and itself.
// W1-T15786: LedgerCompactionDecision.overBound is a measurement the ledger line carries, not a deferral.
// Its doc comment once told full-union consumers to defer on it while no reader did; this suite keeps the
// comment and the code in agreement by walking src/ for readers of the flag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const RUNG = join(REPO_ROOT, "src/lib/ledger-compaction-rung.ts");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

test("W1-T15786 the overBound doc comment records a measurement and no source module reads the flag", () => {
  const text = readFileSync(RUNG, "utf8");
  assert.match(text, /It is a MEASUREMENT for the ledger line, not a deferral: no reader consults it\./);
  assert.doesNotMatch(text, /must defer on this signal/);
  // The comment's claim "no reader consults it" holds only while no module outside the rung reads the flag.
  const files = sourceFiles(join(REPO_ROOT, "src"));
  assert.ok(files.length > 100, `positive control: expected the src/ walk to see the corpus, saw ${files.length} files`);
  const readers = files
    .filter((path) => path !== RUNG)
    .filter((path) => /\.overBound\b|\boverBound\s*[,}]/.test(readFileSync(path, "utf8")))
    .map((path) => relative(REPO_ROOT, path));
  assert.deepEqual(readers, [], "a reader now consults overBound: update its doc comment in ledger-compaction-rung.ts");
});
