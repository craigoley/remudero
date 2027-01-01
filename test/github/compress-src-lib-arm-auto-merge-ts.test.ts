// @source-text-subject: comment volume and executable tokens in arm-auto-merge.ts.
// @census-reads: src/lib/arm-auto-merge.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "@babel/parser";
import { assertSameTokens, commentTextLength, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const sourcePath = "src/lib/arm-auto-merge.ts";

function snapshot(source: string) {
  const parsed = parse(source, {
    sourceType: "module", plugins: ["typescript"], tokens: true, attachComment: false,
  });
  const tokens = parsed.tokens!.filter((token) => typeof token.type !== "string")
    .map((token) => [token.type.label, source.slice(token.start, token.end)]);
  const syntax = JSON.stringify(parsed.program,
    (key, value) => ["start", "end", "loc", "extra"].includes(key) ? undefined : value);
  const commentLines = new Set<number>();
  for (const comment of parsed.comments!) {
    for (let line = comment.loc!.start.line; line <= comment.loc!.end.line; line++) {
      commentLines.add(line);
    }
  }
  return { tokens, syntax, commentLines: commentLines.size, commentLength: commentTextLength(sourcePath, source) };
}

function compareSource() {
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const base = snapshot(before);
  const actual = snapshot(readFileSync(join(REPO_ROOT, sourcePath), "utf8"));
  assertSameTokens(actual.tokens, base.tokens, "all executable tokens survive compression");
  assert.ok(actual.syntax === base.syntax, "newline-sensitive syntax survives compression");
  return { base, actual };
}

test("W1-T20579: the compressed file keeps its executable tokens", () => {
  compareSource();
});

test("W1-T20579: comment compression preserves executable code", (t) => {
  const comparison = compareSource();
  if (comparison === undefined) return;
  const { base, actual } = comparison;
  t.diagnostic(`comments: ${base.commentLines} -> ${actual.commentLines} lines`);
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentLength < base.commentLength, "comment text decreases");
});
