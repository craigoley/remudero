// @source-text-subject: comment volume and executable tokens in run-task-verb.ts.
// @census-reads: src/cli/commands/run-task-verb.ts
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
    sourceType: "module", plugins: ["typescript"], tokens: true, attachComment: false,
  });
  const tokens = parsed.tokens!.filter((token) => typeof token.type !== "string")
    .map((token) => [token.type.label, source.slice(token.start, token.end)]);
  // Keep newline-sensitive syntax, including automatic semicolon insertion.
  const syntax = JSON.stringify(parsed.program,
    (key, value) => ["start", "end", "loc", "extra"].includes(key) ? undefined : value);
  const commentLines = new Set<number>();
  let commentBytes = 0;
  for (const comment of parsed.comments!) {
    for (let line = comment.loc!.start.line; line <= comment.loc!.end.line; line++) {
      commentLines.add(line);
    }
    commentBytes += Buffer.byteLength(source.slice(comment.start!, comment.end!));
  }
  return {
    tokens,
    syntaxDigest: createHash("sha256").update(syntax).digest("hex"),
    commentLines: commentLines.size,
    commentBytes,
  };
}

test("W1-T10888: comment compression preserves executable code", (t) => {
  const path = "src/cli/commands/run-task-verb.ts";
  const before = compressionPinBase(path, import.meta.url);
  // Retire the comparison after this proof merges so later edits remain free.
  if (before === undefined) return;

  const base = snapshot(before);
  const actual = snapshot(readFileSync(join(REPO_ROOT, path), "utf8"));
  t.diagnostic(`comments: ${base.commentLines} → ${actual.commentLines} lines, ` +
    `${base.commentBytes} → ${actual.commentBytes} bytes`);
  assertSameTokens(actual.tokens, base.tokens, "non-comment tokens match the pre-compression source");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "newline-sensitive syntax is preserved");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease from the PR base");
});

// W1-T18492: this pin predates the task; compressionPinBase arms on the added proof title.
function w1T18492Snapshots() {
  const path = "src/cli/commands/run-task-verb.ts";
  const before = compressionPinBase(path, import.meta.url);
  if (before === undefined) return undefined;
  return { base: snapshot(before), actual: snapshot(readFileSync(join(REPO_ROOT, path), "utf8")) };
}

test("W1-T18492: the compressed file keeps its executable tokens", () => {
  const pair = w1T18492Snapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "all executable tokens survive compression");
  assert.equal(pair.actual.syntaxDigest, pair.base.syntaxDigest, "syntax and automatic semicolon insertion survive");
});

test("W1-T18492: comment compression preserves executable code", (t) => {
  const pair = w1T18492Snapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comments: ${base.commentLines} -> ${actual.commentLines} lines; ` +
    `${base.commentBytes} -> ${actual.commentBytes} bytes`);
  assertSameTokens(actual.tokens, base.tokens, "all executable tokens survive compression");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "syntax and automatic semicolon insertion survive");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

function compressionSnapshots() {
  const path = "src/cli/commands/run-task-verb.ts";
  const before = compressionPinBase(path, import.meta.url);
  if (before === undefined) return undefined;
  return { base: snapshot(before), actual: snapshot(readFileSync(join(REPO_ROOT, path), "utf8")) };
}

test("W1-T19140: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "all executable tokens survive compression");
  assert.equal(pair.actual.syntaxDigest, pair.base.syntaxDigest, "syntax and automatic semicolon insertion survive");
});

test("W1-T19140: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comments: ${base.commentLines} -> ${actual.commentLines} lines; ` +
    `${base.commentBytes} -> ${actual.commentBytes} bytes`);
  assertSameTokens(actual.tokens, base.tokens, "all executable tokens survive compression");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "syntax and automatic semicolon insertion survive");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

test("W1-T19692: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "all executable tokens survive compression");
  assert.equal(pair.actual.syntaxDigest, pair.base.syntaxDigest, "syntax and automatic semicolon insertion survive");
});

test("W1-T19692: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comments: ${base.commentLines} -> ${actual.commentLines} lines; ` +
    `${base.commentBytes} -> ${actual.commentBytes} bytes`);
  assertSameTokens(actual.tokens, base.tokens, "all executable tokens survive compression");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "syntax and automatic semicolon insertion survive");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

test("W1-T19936: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "all executable tokens survive compression");
  assert.equal(pair.actual.syntaxDigest, pair.base.syntaxDigest, "syntax and automatic semicolon insertion survive");
});

test("W1-T19936: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comments: ${base.commentLines} -> ${actual.commentLines} lines; ` +
    `${base.commentBytes} -> ${actual.commentBytes} bytes`);
  assertSameTokens(actual.tokens, base.tokens, "all executable tokens survive compression");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "syntax and automatic semicolon insertion survive");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

test("W1-T20512: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "all executable tokens survive compression");
  assert.equal(pair.actual.syntaxDigest, pair.base.syntaxDigest, "syntax and automatic semicolon insertion survive");
});

test("W1-T20512: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comments: ${base.commentLines} -> ${actual.commentLines} lines; ` +
    `${base.commentBytes} -> ${actual.commentBytes} bytes`);
  assertSameTokens(actual.tokens, base.tokens, "all executable tokens survive compression");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "syntax and automatic semicolon insertion survive");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});
