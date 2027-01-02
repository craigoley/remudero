// @source-text-subject: fix.ts comment volume, executable tokens, and syntax.
// @census-reads: src/cli/commands/fix.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

// W1-T18341 recompresses the same module. compressionPinBase does not activate on an extended test file, so
// compare while this title is absent at the merge base; after merge, later executable edits stay free.
function preCompressionSource(): string | undefined {
  const added = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (added !== undefined) return added;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const base = git("merge-base", "origin/main", "HEAD").trim();
  const oldTest = git("show", `${base}:test/infra/compress-src-cli-commands-fix-ts.test.ts`);
  if (oldTest.includes("W1-T18341: the compressed file keeps its executable tokens")) return undefined;
  return git("show", `${base}:${SOURCE_PATH}`);
}

test("W1-T18341: comment compression preserves executable code", (t) => {
  const original = preCompressionSource();
  if (original === undefined) return;

  const before = snapshot(original);
  const after = snapshot(readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8"));
  t.diagnostic(
    `comment lines ${before.commentLines} -> ${after.commentLines}; bytes ${before.commentBytes} -> ${after.commentBytes}`,
  );
  assert.equal(after.syntaxDigest, before.syntaxDigest, "newline-sensitive syntax is preserved");
  assert.ok(after.commentLines < before.commentLines, "comment lines decrease from the pre-compression source");
  assert.ok(after.commentBytes < before.commentBytes, "comment bytes decrease from the pre-compression source");
});

test("W1-T18341: the compressed file keeps its executable tokens", () => {
  const original = preCompressionSource();
  if (original === undefined) return;

  const after = snapshot(readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8"));
  assertSameTokens(after.tokens, snapshot(original).tokens, "executable tokens match the pre-compression source");
});

// The shared pin compares against the pre-compression source when a task adds proof titles.
function compressionSnapshots() {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return undefined;
  return { base: snapshot(before), actual: snapshot(readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8")) };
}

test("W1-T19170: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comment lines ${base.commentLines} -> ${actual.commentLines}; bytes ${base.commentBytes} -> ${actual.commentBytes}`);
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "newline-sensitive syntax is preserved");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

test("W1-T19170: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "executable tokens match the pre-compression source");
});

test("W1-T19661: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comment lines ${base.commentLines} -> ${actual.commentLines}; bytes ${base.commentBytes} -> ${actual.commentBytes}`);
  assertSameTokens(actual.tokens, base.tokens, "executable tokens match the pre-compression source");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "newline-sensitive syntax is preserved");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

test("W1-T19661: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "executable tokens match the pre-compression source");
});

test("W1-T19962: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comment lines ${base.commentLines} -> ${actual.commentLines}; bytes ${base.commentBytes} -> ${actual.commentBytes}`);
  assertSameTokens(actual.tokens, base.tokens, "executable tokens match the pre-compression source");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "newline-sensitive syntax is preserved");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

test("W1-T19962: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "executable tokens match the pre-compression source");
});

test("W1-T20539: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comment lines ${base.commentLines} -> ${actual.commentLines}; bytes ${base.commentBytes} -> ${actual.commentBytes}`);
  assertSameTokens(actual.tokens, base.tokens, "executable tokens match the pre-compression source");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "newline-sensitive syntax is preserved");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

test("W1-T20539: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "executable tokens match the pre-compression source");
});

test("W1-T20717: comment compression preserves executable code", (t) => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  const { base, actual } = pair;
  t.diagnostic(`comment lines ${base.commentLines} -> ${actual.commentLines}; bytes ${base.commentBytes} -> ${actual.commentBytes}`);
  assertSameTokens(actual.tokens, base.tokens, "executable tokens match the pre-compression source");
  assert.equal(actual.syntaxDigest, base.syntaxDigest, "newline-sensitive syntax is preserved");
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease");
});

test("W1-T20717: the compressed file keeps its executable tokens", () => {
  const pair = compressionSnapshots();
  if (pair === undefined) return;
  assertSameTokens(pair.actual.tokens, pair.base.tokens, "executable tokens match the pre-compression source");
});
