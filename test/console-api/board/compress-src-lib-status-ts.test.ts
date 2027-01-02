import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createScanner, SyntaxKind } from "typescript/ast";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const statusPath = "src/lib/status.ts";

// For a .ts file, the comment-load measure counts lines starting with //, /*, or *.
// @source-text-subject: this task preserves status.ts tokens while compressing its comments.
function commentLines(text: string): number {
  return text.split("\n").filter((line) => /^(?:\/\/|\/\*|\*)/.test(line.trim())).length;
}

/** status.ts before W1-T18274, or undefined once main holds this regression. */
function preCompressionSource(): string | undefined {
  return compressionPinBase("src/lib/status.ts", import.meta.url);
}

function executableTokens(text: string): Array<[number, string]> {
  const scanner = createScanner(true, undefined, text);
  const tokens: Array<[number, string]> = [];
  const braces: number[] = [];
  let previous = "=";
  for (let token = scanner.scan(); token !== SyntaxKind.EndOfFile; token = scanner.scan()) {
    if ((token === SyntaxKind.SlashToken || token === SyntaxKind.SlashEqualsToken) &&
        /^(?:=|\(|\[|\{|,|:|\?|return|case|=>|!|&&|\|\||\?\?)$/.test(previous)) {
      token = scanner.reScanSlashToken();
    }
    if (token === SyntaxKind.TemplateHead) braces.push(0);
    else if (token === SyntaxKind.OpenBraceToken && braces.length) braces[braces.length - 1]++;
    else if (token === SyntaxKind.CloseBraceToken && braces.length) {
      if (braces[braces.length - 1] === 0) {
        token = scanner.reScanTemplateToken(false);
        if (token === SyntaxKind.TemplateTail) braces.pop();
      } else braces[braces.length - 1]--;
    }
    assert.ok(scanner.getTokenEnd() > scanner.getTokenStart(), "scanner must advance");
    tokens.push([token, scanner.getTokenText()]);
    previous = scanner.getTokenText();
  }
  assert.ok(tokens.length > 0, "the token corpus must be nonempty");
  return tokens;
}

function executableDigest(text: string): string {
  return createHash("sha256").update(JSON.stringify(executableTokens(text))).digest("hex");
}

test("W1-T20410: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url);
  if (before === undefined) return;
  assert.ok(commentLines(source) < commentLines(before), "comment lines decrease from the PR base");
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T20410: the compressed file keeps its executable tokens", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url) ?? source;
  const tokens = executableTokens(before);
  assertSameTokens(executableTokens(source), tokens, "executable tokens are unchanged");
  const mutated = source.replace(/^ {2}return ([^;\n]+);$/m, "  return [$1];");
  assert.notEqual(mutated, source, "the control must change one statement");
  assert.throws(() => assertSameTokens(executableTokens(mutated), tokens, "executable tokens are unchanged"),
    /executable tokens are unchanged\nfirst difference at index \d+/);
});

test("W1-T10884: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const control = 'const re = /https?:\\/\\//; const s = `// ${name} /* text */`;';
  assert.equal(executableDigest(control), executableDigest(`// explanation\n${control}\n/* detail */`));
  assert.notEqual(executableDigest(control), executableDigest(control.replace("name", "other")));
  assert.notEqual(executableDigest(control), executableDigest(control.replace("text", "changed")));
  assert.notEqual(executableDigest(control), executableDigest(control.replace("https?", "http")));
  const comments = commentLines(source);
  const before = compressionPinBase("src/lib/status.ts", import.meta.url);
  if (before === undefined) return;
  // Only on the PR that adds this pin: later feature edits to the module stay free.
  assert.equal(executableDigest(source), executableDigest(before),
    "all executable token kinds and spellings must survive");
  assert.ok(comments < commentLines(before), "comment lines decrease from the PR base");
});

test("W1-T18274: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const control = 'const re = /https?:\\/\\//; const s = `// ${name} /* text */`;';
  assert.equal(executableDigest(control), executableDigest(`// explanation\n${control}\n/* detail */`));
  assert.notEqual(executableDigest(control), executableDigest(control.replace("name", "other")));
  assert.notEqual(executableDigest(control), executableDigest(control.replace("text", "changed")));
  assert.notEqual(executableDigest(control), executableDigest(control.replace("https?", "http")));
  const comments = commentLines(source);
  const pinned = preCompressionSource();
  // Once main holds this regression there is no compression left to judge, so later feature edits stay free.
  const before = pinned ?? source;
  assert.equal(executableDigest(source), executableDigest(before),
    "all executable token kinds and spellings must survive");
  if (pinned !== undefined) assert.ok(comments < commentLines(before), "comment lines decrease from the PR base");
});

test("W1-T18274: the compressed file keeps its executable tokens", () => {
  const control = "const a = 1; // note\nconst b = `x ${a}`; /* more */";
  assert.equal(executableDigest(control), executableDigest("const a = 1;\nconst b = `x ${a}`;"));
  assert.notEqual(executableDigest(control), executableDigest(control.replace("a = 1", "a = 2")));
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = preCompressionSource() ?? source;
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T19074: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url);
  if (before === undefined) return; // Main holds this compression already, so there is no earlier copy to compare with.
  assert.ok(commentLines(source) < commentLines(before), "comment lines decrease from the PR base");
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T19074: the compressed file keeps its executable tokens", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url) ?? source;
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T19427: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url);
  if (before === undefined) return;
  assert.ok(commentLines(source) < commentLines(before), "comment lines decrease from the PR base");
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T19427: the compressed file keeps its executable tokens", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url) ?? source;
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T18274: one changed statement in a temp copy of status.ts fails the token comparison", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-status-pin-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const copy = join(dir, "status.ts");
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = executableTokens(preCompressionSource() ?? source);
  const compareCopy = (text: string) => {
    writeFileSync(copy, text);
    assertSameTokens(executableTokens(readFileSync(copy, "utf8")), before, "executable tokens are unchanged");
  };
  compareCopy(`// one more comment\n${source}`);
  const mutated = source.replace(/^ {2}return ([^;\n]+);$/m, "  return [$1];");
  assert.notEqual(mutated, source, "the control must change one statement");
  assert.throws(() => compareCopy(mutated), /executable tokens are unchanged\nfirst difference at index \d+/);
});

test("status.ts keeps the whole sentences that a comment compression had cut", () => {
  const comments = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8").replace(/\n\s*(?:\*|\/\/)\s*/g, " ");
  for (const sentence of [
    'NOT SET BY AN INJECTED READER, so `undefined` reads as "did not report presence", never "absent".',
    "THAT BELIEF IS FALSE — registration stops a step being shed COMPLETELY and says nothing about the per-step row cap, so older credit leaves the live file,",
  ]) assert.ok(comments.includes(sentence), sentence);
});

test("W1-T19604: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url);
  if (before === undefined) return;
  assert.ok(commentLines(source) < commentLines(before), "comment lines decrease from the PR base");
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T19604: the compressed file keeps its executable tokens", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url) ?? source;
  const tokens = executableTokens(before);
  assertSameTokens(executableTokens(source), tokens, "executable tokens are unchanged");
  const mutated = source.replace(/^ {2}return ([^;\n]+);$/m, "  return [$1];");
  assert.notEqual(mutated, source, "the control must change one statement");
  assert.throws(() => assertSameTokens(executableTokens(mutated), tokens, "executable tokens are unchanged"),
    /executable tokens are unchanged\nfirst difference at index \d+/);
});


test("W1-T19877: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url);
  if (before === undefined) return;
  assert.ok(commentLines(source) < commentLines(before), "comment lines decrease from the PR base");
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T19877: the compressed file keeps its executable tokens", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  const before = compressionPinBase("src/lib/status.ts", import.meta.url) ?? source;
  const tokens = executableTokens(before);
  assertSameTokens(executableTokens(source), tokens, "executable tokens are unchanged");
  const mutated = source.replace(/^ {2}return ([^;\n]+);$/m, "  return [$1];");
  assert.notEqual(mutated, source, "the control must change one statement");
  assert.throws(() => assertSameTokens(executableTokens(mutated), tokens, "executable tokens are unchanged"),
    /executable tokens are unchanged\nfirst difference at index \d+/);
});

test("W1-T20692: comment compression preserves executable code", () => {
  const before = compressionPinBase(statusPath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, statusPath), "utf8");
  assert.ok(commentLines(source) < commentLines(before), "comment lines decrease from the PR base");
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T20692: the compressed file keeps its executable tokens", () => {
  const before = compressionPinBase(statusPath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, statusPath), "utf8");
  const tokens = executableTokens(before);
  assertSameTokens(executableTokens(source), tokens, "executable tokens are unchanged");

  const mutated = source.replace(/^ {2}return ([^;\n]+);$/m, "  return [$1];");
  assert.notEqual(mutated, source, "the control must change one statement");
  assert.throws(() => assertSameTokens(executableTokens(mutated), tokens, "executable tokens are unchanged"),
    /executable tokens are unchanged\nfirst difference at index \d+/);
});

test("W1-T20796: comment compression preserves executable code", () => {
  const before = compressionPinBase(statusPath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, statusPath), "utf8");
  assert.ok(commentLines(source) < commentLines(before), "comment lines decrease from the PR base");
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
});

test("W1-T20796: the compressed file keeps its executable tokens", () => {
  const before = compressionPinBase(statusPath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, statusPath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "executable tokens are unchanged");
  const mutatedT20796 = source.replace(/^ {2}return ([^;\n]+);$/m, "  return [$1];");
  assert.notEqual(mutatedT20796, source, "the control must change one statement");
  assert.throws(() => assertSameTokens(executableTokens(mutatedT20796), executableTokens(before), "executable tokens are unchanged"),
    /executable tokens are unchanged\nfirst difference at index \d+/);
});

function t20796TokenBlock(): string {
  const text = readFileSync(join(REPO_ROOT, "test/console-api/board/compress-src-lib-status-ts.test.ts"), "utf8");
  const start = text.indexOf('test("W1-T20796: the compressed file keeps its executable tokens"');
  const end = text.indexOf('\ntest("W1-T20836', start);
  return text.slice(start, end === -1 ? undefined : end);
}

test("W1-T20836 criterion 2: the W1-T20796 token block carries the one-statement mutation control and its first-difference assertion", () => {
  const block = t20796TokenBlock();
  assert.match(block, /mutatedT20796 = source\.replace\(/);
  assert.match(block, /assert\.notEqual\(mutatedT20796, source/);
  assert.match(block, /assert\.throws\(\(\) => assertSameTokens\(executableTokens\(mutatedT20796\)/);
  assert.match(block, /first difference at index/);
});

test("W1-T20836 criterion 3: the W1-T20796 token block keeps its base comparison and its early return", () => {
  const block = t20796TokenBlock();
  assert.match(block, /if \(before === undefined\) return;/);
  assert.match(block, /assertSameTokens\(executableTokens\(source\), executableTokens\(before\), "executable tokens are unchanged"\);/);
});
