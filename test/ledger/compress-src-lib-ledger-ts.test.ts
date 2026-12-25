// @source-text-subject: ledger.ts comment compression must preserve its pre-compression code.
// @census-reads: src/lib/ledger.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

// minifyWhitespace drops the comments esbuild otherwise keeps inside array literals; ASI is resolved at parse time.
function emittedDigest(source: string): string {
  const { code } = transformSync(source, { loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true });
  return createHash("sha256").update(code).digest("hex");
}

test("W1-T10998: comment compression preserves executable code", () => {
  const before = compressionPinBase("src/lib/ledger.ts", import.meta.url);
  if (before === undefined) return;
  // Only on the PR that adds this pin: later feature edits to the module stay free.
  const source = readFileSync(join(REPO_ROOT, "src/lib/ledger.ts"), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "all PR-base executable tokens, literals and line-break boundaries must remain unchanged");
  assert.equal(emittedDigest(source), emittedDigest(before),
    "emitted JavaScript must preserve newline-sensitive behavior");
  assert.ok(countCommentLines(source, "src/lib/ledger.ts").comments < countCommentLines(before, "src/lib/ledger.ts").comments,
    "comment lines decrease from the PR base");
});

test("W1-T12374: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/ledger.ts";
  let before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) {
    // Existing-file pins stay active until this proof reaches the merge base, then retire.
    const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
    const base = git("merge-base", "origin/main", "HEAD").trim();
    const oldTest = git("show", `${base}:test/ledger/compress-src-lib-ledger-ts.test.ts`);
    if (oldTest.includes("W1-T12374: comment compression preserves executable code")) return;
    before = git("show", `${base}:${sourcePath}`);
  }
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "executable tokens, literals and line-break boundaries must remain unchanged");
  assert.equal(emittedDigest(source), emittedDigest(before), "emitted JavaScript must remain unchanged");
  const previous = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  t.diagnostic(`comment lines ${previous} -> ${comments}`);
  assert.ok(previous > 0 && comments > 0, "both sources contain measurable comments");
  assert.ok(comments < previous, `comment lines decrease from the PR base: ${comments} >= ${previous}`);
});

test("W1-T18917: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/ledger.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  const previous = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  t.diagnostic(`comment lines ${previous} -> ${comments}`);
  assert.ok(comments > 0 && comments < previous, `comment lines decrease from the PR base: ${comments} >= ${previous}`);
  assert.equal(emittedDigest(source), emittedDigest(before), "emitted JavaScript must remain unchanged");
});

test("W1-T18917: the compressed file keeps its executable tokens", () => {
  const before = compressionPinBase("src/lib/ledger.ts", import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, "src/lib/ledger.ts"), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "executable tokens, literals and line-break boundaries must remain unchanged");
});

test("ledger compression fingerprint distinguishes comments from executable literals", () => {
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
