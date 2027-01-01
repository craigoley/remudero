// @source-text-subject: ci-parity.ts comment compression must preserve its pre-compression code.
// @census-reads: src/lib/ci-parity.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createScanner, SyntaxKind } from "typescript/ast";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// scripts/ is outside tsconfig's include; load the real counter with its explicit runtime contract.
const COMMENT_LOAD_SCRIPT = "#scripts/comment-load-ratchet.mjs";
const { countCommentLines } = await import(COMMENT_LOAD_SCRIPT) as {
  countCommentLines: (text: string, path: string) => { comments: number; code: number };
};

const SOURCE_PATH = "src/lib/ci-parity.ts";
const readCiParity = () => readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");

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

test("W1-T10969: comment compression preserves executable code", () => {
  const control = 'const re = /https?:\\/\\//; const s = `// ${name} /* text */`;';
  assert.deepEqual(executableTokens(control), executableTokens(`/* explanation */ ${control}`));
  for (const [before, after] of [["name", "other"], ["text", "changed"], ["https?", "http"]]) {
    assert.notDeepEqual(executableTokens(control), executableTokens(control.replace(before, after)));
  }
  assert.notDeepEqual(executableTokens("return value"), executableTokens("return\nvalue"));
  const source = readCiParity();
  const { comments } = countCommentLines(source, "src/lib/ci-parity.ts");
  const before = compressionPinBase("src/lib/ci-parity.ts", import.meta.url);
  if (before === undefined) return;
  // Only on the PR that adds this pin: later feature edits to the module stay free.
  assertSameTokens(executableTokens(source), executableTokens(before),
    "all PR-base executable tokens, literals and line-break boundaries must remain unchanged");
  assert.ok(comments < countCommentLines(before, "src/lib/ci-parity.ts").comments,
    "comment lines decrease from the PR base");
});

test("W1-T12346: comment compression preserves executable code", () => {
  const sourcePath = SOURCE_PATH;
  const source = readCiParity();
  const { comments } = countCommentLines(source, sourcePath);
  let before = compressionPinBase(sourcePath, import.meta.url);
  // This pin file already exists: the shared helper activates only for ADDED files. Compare
  // this task's PR until its named test reaches the base, then allow later executable edits.
  if (before === undefined) {
    const git = (args: string[]) => execFileSync("git", args,
      { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const base = git(["merge-base", "origin/main", "HEAD"]).trim();
    const priorTest = git(["show", `${base}:test/ci/parity/compress-src-lib-ci-parity-ts.test.ts`]);
    if (!priorTest.includes('test("W1-T12346: comment compression preserves executable code"')) {
      before = git(["show", `${base}:${sourcePath}`]);
    }
  }
  if (before === undefined) return;
  assertSameTokens(executableTokens(source), executableTokens(before),
    "all PR-base executable tokens, literals and line-break boundaries must remain unchanged");
  assert.ok(comments < countCommentLines(before, sourcePath).comments,
    "comment lines decrease from the PR base");
});

test("W1-T20548: comment compression preserves executable code", () => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return;
  const source = readCiParity();
  assertSameTokens(executableTokens(source), executableTokens(before), "the executable tokens must match the PR base");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "comment lines must decrease from the PR base");
});

test("W1-T20548: the compressed file keeps its executable tokens", () => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return;
  assertSameTokens(executableTokens(readCiParity()), executableTokens(before), "the executable tokens must match the PR base");
});
