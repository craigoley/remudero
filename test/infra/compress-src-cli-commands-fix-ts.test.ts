// @source-text-subject: fix.ts comment volume, executable tokens, and syntax.
// @census-reads: src/cli/commands/fix.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "@babel/parser";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SOURCE_PATH = "src/cli/commands/fix.ts";

function snapshot(source: string) {
  const parsed = parse(source, {
    sourceType: "module",
    plugins: ["typescript"],
    tokens: true,
    attachComment: false,
  });
  const tokens = parsed.tokens!
    .filter((token) => typeof token.type !== "string")
    .map((token) => [token.type.label, source.slice(token.start, token.end)]);
  // Ignore locations while preserving newline-sensitive syntax such as return statements.
  const syntax = JSON.stringify(parsed.program, (key, value) =>
    ["start", "end", "loc", "extra"].includes(key) ? undefined : value);
  const commentLines = new Set<number>();
  let commentBytes = 0;
  for (const comment of parsed.comments!) {
    commentBytes += Buffer.byteLength(source.slice(comment.start!, comment.end!));
    for (let line = comment.loc!.start.line; line <= comment.loc!.end.line; line++) {
      commentLines.add(line);
    }
  }
  return {
    tokens,
    syntaxDigest: createHash("sha256").update(syntax).digest("hex"),
    commentLines: commentLines.size,
    commentBytes,
  };
}

test("W1-T10893: comment compression preserves executable code", (t) => {
  const original = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (original === undefined) return; // After merge, later edits are free to change the module.

  const before = snapshot(original);
  const after = snapshot(readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8"));
  t.diagnostic(
    `comment lines ${before.commentLines} -> ${after.commentLines}; bytes ${before.commentBytes} -> ${after.commentBytes}`,
  );
  assertSameTokens(after.tokens, before.tokens, "executable tokens match the pre-compression source");
  assert.equal(after.syntaxDigest, before.syntaxDigest, "newline-sensitive syntax is preserved");
  assert.ok(after.commentLines < before.commentLines, "comment lines decrease from the pre-compression source");
  assert.ok(after.commentBytes < before.commentBytes, "comment bytes decrease from the pre-compression source");
});
