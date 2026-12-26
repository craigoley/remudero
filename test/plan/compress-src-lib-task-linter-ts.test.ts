// @source-text-subject: comment compression and executable-token preservation in task-linter.ts.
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
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  return {
    tokenCount: tokens.length,
    tokenDigest: digest(JSON.stringify(tokens)),
    // Ignore positions, but retain the AST's newline-sensitive syntax.
    astDigest: digest(JSON.stringify(parsed.program,
      (key, value) => ["start", "end", "loc", "extra"].includes(key) ? undefined : value)),
    commentLines: parsed.comments!.reduce((n, c) => n + source.slice(c.start!, c.end!).split("\n").length, 0),
    commentBytes: parsed.comments!.reduce((n, c) => n + Buffer.byteLength(source.slice(c.start!, c.end!)), 0),
  };
}

test("W1-T10912: comment compression preserves executable code", () => {
  // Captured before compression at 8f587c4fe86d2ca60776f7a1a25cc261f41463a2.
  // Comparison evidence for this edit; not a new maintenance ceiling.
  const actual = snapshot(readFileSync(join(REPO_ROOT, "src/lib/task-linter.ts"), "utf8"));
  const before = compressionPinBase("src/lib/task-linter.ts", import.meta.url);
  if (before !== undefined) {
    // Only on the PR that adds this pin: later feature edits to the module stay free.
    const base = snapshot(before);
    assert.deepEqual([actual.tokenCount, actual.tokenDigest, actual.astDigest],
      [base.tokenCount, base.tokenDigest, base.astDigest], "executable tokens and syntax match the PR base");
    assert.ok(actual.commentLines < base.commentLines, "comment lines decrease from the PR base");
    assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease too; rewrapping alone is insufficient");
  }

  const fixture = 'const re = /https?:\\/\\//; const s = "// kept"; const t = `/* ${`// ${1}`} */`;';
  const original = snapshot(fixture);
  const commented = snapshot(`/** extra */\n${fixture}\n// extra`);
  assert.equal(commented.tokenDigest, original.tokenDigest);
  assert.equal(commented.astDigest, original.astDigest);
  for (const changed of [fixture.replace("https?", "http"), fixture.replace("// kept", "// changed"),
    fixture.replace("${1}", "${2}")]) {
    assert.notEqual(snapshot(changed).tokenDigest, original.tokenDigest);
  }
  assert.notEqual(snapshot("function f() { return 1; }").astDigest,
    snapshot("function f() { return\n1; }").astDigest);
});

// W1-T18514: this pin predates the task; compressionPinBase arms on the added proof title.
function w1T18514Snapshots() {
  const path = "src/lib/task-linter.ts";
  const before = compressionPinBase(path, import.meta.url);
  if (before === undefined) return undefined;
  return { base: snapshot(before), actual: snapshot(readFileSync(join(REPO_ROOT, path), "utf8")) };
}

test("W1-T18514: comment compression preserves executable code", () => {
  const pair = w1T18514Snapshots();
  if (pair === undefined) return;
  assert.ok(pair.actual.commentLines < pair.base.commentLines, "comment lines decrease from the PR base");
  assert.ok(pair.actual.commentBytes < pair.base.commentBytes, "comment bytes decrease from the PR base");
});

test("W1-T18514: the compressed file keeps its executable tokens", () => {
  const pair = w1T18514Snapshots();
  if (pair === undefined) return;
  assert.equal(pair.actual.tokenCount, pair.base.tokenCount, "token count survives compression");
  assert.equal(pair.actual.tokenDigest, pair.base.tokenDigest, "all executable tokens survive compression");
  assert.equal(pair.actual.astDigest, pair.base.astDigest, "syntax and automatic semicolon insertion survive");
});

// W1-T19129: a further compression of the same module; the title below arms compressionPinBase.
function w1T19129Pair() {
  const path = "src/lib/task-linter.ts";
  const before = compressionPinBase(path, import.meta.url);
  if (before === undefined) return undefined;
  return { before, after: readFileSync(join(REPO_ROOT, path), "utf8") };
}

function executableTokens(source: string) {
  return parse(source, { sourceType: "module", plugins: ["typescript"], tokens: true, attachComment: false })
    .tokens!.filter((token) => typeof token.type !== "string")
    .map((token) => [token.type.label, source.slice(token.start, token.end)]);
}

test("W1-T19129: comment compression preserves executable code", () => {
  const pair = w1T19129Pair();
  if (pair === undefined) return;
  assertSameTokens(executableTokens(pair.after), executableTokens(pair.before), "executable tokens match the PR base");
  const base = snapshot(pair.before), actual = snapshot(pair.after);
  assert.ok(actual.commentLines < base.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < base.commentBytes, "comment bytes decrease from the PR base");
});

test("W1-T19129: the compressed file keeps its executable tokens", () => {
  const pair = w1T19129Pair();
  if (pair === undefined) return;
  assertSameTokens(executableTokens(pair.after), executableTokens(pair.before), "a changed statement fails this pin");
  assert.equal(snapshot(pair.after).astDigest, snapshot(pair.before).astDigest, "syntax and semicolon insertion survive");
});
