// @source-text-subject: retro.ts comment compression must preserve its pre-compression code.
// @census-reads: src/lib/retro.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createScanner, SyntaxKind } from "typescript/ast";
import { transformSync } from "esbuild";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// scripts/ is outside tsconfig's include; load the real counter with its explicit runtime contract.
const COMMENT_LOAD_SCRIPT = "#scripts/comment-load-ratchet.mjs";
const { countCommentLines } = await import(COMMENT_LOAD_SCRIPT) as {
  countCommentLines: (text: string, path: string) => { comments: number; code: number };
};

// Fingerprint token kinds, raw literal contents and preceding line breaks (ASI), including types.
function executableTokens(source: string): Array<[SyntaxKind, string, boolean]> {
  const scanner = createScanner(true, undefined, source);
  const tokens: Array<[SyntaxKind, string, boolean]> = [];
  const braceDepths: number[] = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    // As in runtimeSpecifiers: rescan regexes and template substitutions so their contents stay literal.
    if ((kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) &&
        /^(?:=|\(|\[|\{|,|:|\?|return|case|=>|!|&&|\|\||\?\?)$/.test(tokens.at(-1)?.[1] ?? "=")) {
      kind = scanner.reScanSlashToken();
    }
    if (kind === SyntaxKind.TemplateHead) braceDepths.push(0);
    else if (kind === SyntaxKind.OpenBraceToken && braceDepths.length > 0) braceDepths[braceDepths.length - 1]++;
    else if (kind === SyntaxKind.CloseBraceToken && braceDepths.length > 0) {
      if (braceDepths.at(-1) === 0) {
        kind = scanner.reScanTemplateToken(false);
        if (kind === SyntaxKind.TemplateTail) braceDepths.pop();
      } else braceDepths[braceDepths.length - 1]--;
    }
    tokens.push([kind, scanner.getTokenText(), scanner.hasPrecedingLineBreak()]);
  }
  return tokens;
}

function emittedDigest(source: string): string {
  const { code } = transformSync(source, { loader: "ts", format: "esm", legalComments: "none" });
  return createHash("sha256").update(code).digest("hex");
}

test("W1-T10931: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/retro.ts"), "utf8");
  const { comments } = countCommentLines(source, "src/lib/retro.ts");
  const before = compressionPinBase("src/lib/retro.ts", import.meta.url);
  if (before === undefined) return;
  // Only on the PR that adds this pin: later feature edits to the module stay free.
  assertSameTokens(executableTokens(source), executableTokens(before),
    "all PR-base executable tokens, literals and line-break boundaries must remain unchanged");
  assert.equal(emittedDigest(source), emittedDigest(before),
    "emitted JavaScript must preserve newline-sensitive behavior");
  assert.ok(comments < countCommentLines(before, "src/lib/retro.ts").comments,
    "comment lines decrease from the PR base");
});

test("W1-T12312: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/retro.ts"), "utf8");
  const { comments } = countCommentLines(source, "src/lib/retro.ts");
  // The companion pin was added with this regression, so the shared helper compares this PR
  // against its merge base without constraining later feature edits to retro.ts.
  const pin = new URL("./compress-src-lib-retro-ts-w1-t12312.pin.ts", import.meta.url).href;
  const before = compressionPinBase("src/lib/retro.ts", pin);
  if (before === undefined) return;
  assertSameTokens(executableTokens(source), executableTokens(before),
    "all PR-base executable tokens, literals and line-break boundaries must remain unchanged");
  assert.equal(emittedDigest(source), emittedDigest(before),
    "emitted JavaScript must preserve newline-sensitive behavior");
  assert.ok(comments < countCommentLines(before, "src/lib/retro.ts").comments,
    "comment lines decrease from the PR base");
});

test("W1-T18532: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/retro.ts"), "utf8");
  const before = compressionPinBase("src/lib/retro.ts", import.meta.url);
  if (before === undefined) return;
  assert.equal(emittedDigest(source), emittedDigest(before),
    "emitted JavaScript must preserve newline-sensitive behavior");
  assert.ok(countCommentLines(source, "src/lib/retro.ts").comments <
    countCommentLines(before, "src/lib/retro.ts").comments, "comment lines decrease from the PR base");
});

test("W1-T18532: the compressed file keeps its executable tokens", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/retro.ts"), "utf8");
  const before = compressionPinBase("src/lib/retro.ts", import.meta.url);
  if (before === undefined) return;
  assertSameTokens(executableTokens(source), executableTokens(before),
    "all PR-base executable tokens, literals and line-break boundaries must remain unchanged");
});

test("retro compression fingerprint distinguishes comments from executable literals", () => {
  const fixture = 'const re = /https?:\\/\\//; const s = "// kept"; const t = `/* ${`// ${1}`} */`;';
  const tokens = executableTokens(fixture);
  assert.deepEqual(executableTokens(fixture + " /* extra comment */"), tokens);
  for (const changed of [fixture.replace("https?", "http"), fixture.replace("// kept", "// changed"),
    fixture.replace("${1}", "${2}")]) {
    assert.notDeepEqual(executableTokens(changed), tokens);
  }
  assert.notEqual(emittedDigest("function f() { return 1; }"),
    emittedDigest("function f() { return\n1; }"));
});
