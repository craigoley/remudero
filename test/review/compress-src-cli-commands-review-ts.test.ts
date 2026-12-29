// @source-text-subject: comment compression and executable-token preservation in src/cli/commands/review.ts.
// @census-reads: src/cli/commands/review.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "@babel/parser";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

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
  const syntax = JSON.stringify(parsed.program, (key, value) =>
    ["start", "end", "loc", "extra"].includes(key) ? undefined : value);
  const comments = parsed.comments!.map((comment) => source.slice(comment.start!, comment.end!));
  return {
    tokens,
    // Include newline-sensitive syntax such as automatic semicolon insertion.
    syntaxDigest: createHash("sha256").update(syntax).digest("hex"),
    commentLines: comments.reduce((count, comment) => count + comment.split("\n").length, 0),
    commentBytes: comments.reduce((count, comment) => count + Buffer.byteLength(comment), 0),
  };
}

test("W1-T11012: comment compression preserves executable code", (t) => {
  const sourcePath = "src/cli/commands/review.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) {
    t.skip("the compression pin applies to the change that adds it");
    return;
  }

  const base = snapshot(before);
  const actual = snapshot(readFileSync(join(REPO_ROOT, sourcePath), "utf8"));
  t.diagnostic(`comments: ${base.commentLines} -> ${actual.commentLines} lines, ` +
    `${base.commentBytes} -> ${actual.commentBytes} bytes`);
  assertSameTokens(actual.tokens, base.tokens, "executable tokens must remain unchanged");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "parsed syntax must remain unchanged");
  assert.ok(actual.commentLines < base.commentLines, "comment lines must decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes must decrease");
});

test("W1-T18777: comment compression preserves executable code", (t) => {
  const sourcePath = "src/cli/commands/review.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return; // Released once this compression reaches main.
  const base = snapshot(before);
  const actual = snapshot(readFileSync(join(REPO_ROOT, sourcePath), "utf8"));
  t.diagnostic(`comment lines ${base.commentLines} -> ${actual.commentLines}`);
  assertSameTokens(actual.tokens, base.tokens, "executable tokens must remain unchanged");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "parsed syntax must remain unchanged");
  assert.ok(actual.commentLines < base.commentLines, "comment lines must decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes must decrease");
});

test("W1-T18777: the compressed file keeps its executable tokens", () => {
  const control = 'const s = "// kept"; const t = `/* ${1} */`;';
  const original = snapshot(control);
  assertSameTokens(snapshot(`/** why */\n${control}\n// more`).tokens, original.tokens, "comments are free");
  assert.throws(() => assertSameTokens(snapshot(control.replace("// kept", "// x")).tokens, original.tokens,
    "a changed string must fail"), assert.AssertionError);
});

test("W1-T19252: comment compression preserves executable code", (t) => {
  const sourcePath = "src/cli/commands/review.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return; // Released once this compression reaches main.
  const base = snapshot(before);
  const actual = snapshot(readFileSync(join(REPO_ROOT, sourcePath), "utf8"));
  t.diagnostic(`comment lines ${base.commentLines} -> ${actual.commentLines}`);
  assertSameTokens(actual.tokens, base.tokens, "executable tokens must remain unchanged");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "parsed syntax must remain unchanged");
  assert.ok(actual.commentLines < base.commentLines, "comment lines must decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes must decrease");
});

test("W1-T19252: the compressed file keeps its executable tokens", () => {
  const control = 'const s = "// kept"; const t = `/* ${1} */`;';
  const original = snapshot(control);
  assertSameTokens(snapshot(`/** why */\n${control}\n// more`).tokens, original.tokens, "comments are free");
  assert.throws(() => assertSameTokens(snapshot(control.replace("// kept", "// x")).tokens, original.tokens,
    "a changed string must fail"), assert.AssertionError);
});

test("W1-T19944: comment compression preserves executable code", (t) => {
  const sourcePath = "src/cli/commands/review.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return; // Released once this compression reaches main.
  const base = snapshot(before);
  const actual = snapshot(readFileSync(join(REPO_ROOT, sourcePath), "utf8"));
  t.diagnostic(`comments: ${base.commentLines} -> ${actual.commentLines} lines, ` +
    `${base.commentBytes} -> ${actual.commentBytes} bytes`);
  assertSameTokens(actual.tokens, base.tokens, "executable tokens must remain unchanged");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "parsed syntax must remain unchanged");
  assert.ok(actual.commentLines < base.commentLines, "comment lines must decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes must decrease");
});

test("W1-T19944: the compressed file keeps its executable tokens", () => {
  const sourcePath = "src/cli/commands/review.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const actual = snapshot(readFileSync(join(REPO_ROOT, sourcePath), "utf8"));
  assertSameTokens(actual.tokens, snapshot(before).tokens, "executable tokens must remain unchanged");
});
