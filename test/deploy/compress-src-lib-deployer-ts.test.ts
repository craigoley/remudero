// @source-text-subject: deployer.ts comment compression preserves executable tokens and syntax.
// @census-reads: src/lib/deployer.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "@babel/parser";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SOURCE_PATH = "src/lib/deployer.ts";

function snapshot(source: string) {
  const parsed = parse(source, {
    sourceType: "module", plugins: ["typescript"], tokens: true, attachComment: false,
  });
  return {
    tokens: parsed.tokens!.filter((token) => typeof token.type !== "string")
      .map((token) => [token.type.label, source.slice(token.start, token.end)]),
    // Newline-sensitive syntax, including automatic semicolon insertion.
    syntax: createHash("sha256").update(JSON.stringify(parsed.program,
      (key, value) => ["start", "end", "loc", "extra"].includes(key) ? undefined : value)).digest("hex"),
    commentLines: source.split("\n").filter((line) => /^(?:\/\/|\/\*|\*)/.test(line.trim())).length,
    commentBytes: parsed.comments!.reduce((n, c) => n + Buffer.byteLength(source.slice(c.start!, c.end!)), 0),
  };
}

test("W1-T18646: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return; // Released once this compression reaches main: later edits stay free.
  const original = snapshot(before);
  const actual = snapshot(readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8"));
  t.diagnostic(`comment lines ${original.commentLines} -> ${actual.commentLines}; bytes ${original.commentBytes} -> ${actual.commentBytes}`);
  assertSameTokens(actual.tokens, original.tokens, "all executable token kinds and spellings survive");
  assert.equal(actual.syntax, original.syntax, "syntax and automatic semicolon insertion survive");
  assert.ok(actual.commentLines < original.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < original.commentBytes, "comment bytes decrease from the PR base");
});

test("W1-T18646: the compressed file keeps its executable tokens", () => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before !== undefined) {
    const actual = snapshot(readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8"));
    const original = snapshot(before);
    assertSameTokens(actual.tokens, original.tokens, "the compressed file keeps its executable tokens");
    assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
  }

  // The comparator itself: comments are free, while a changed statement, regex, string or template fails.
  const control = 'const re = /https?:\\/\\//; const s = "// kept"; const t = `/* ${`// ${1}`} */`;';
  const original = snapshot(control);
  const commented = snapshot(`/** explanation */\n${control}\n// detail`);
  assertSameTokens(commented.tokens, original.tokens, "comments do not alter executable tokens");
  assert.equal(commented.syntax, original.syntax);
  for (const [from, to] of [["const re", "let re"], ["https?", "http"], ["// kept", "// changed"], ["${1}", "${2}"]]) {
    assert.throws(() => assertSameTokens(snapshot(control.replace(from, to)).tokens, original.tokens,
      "changed statements, regexes, strings and template expressions must fail"), assert.AssertionError);
  }
  assert.notEqual(snapshot("function f() { return value; }").syntax,
    snapshot("function f() { return\nvalue; }").syntax);
});
