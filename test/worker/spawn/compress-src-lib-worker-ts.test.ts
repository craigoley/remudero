import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
// @source-text-subject: worker.ts comment compression against its PR base.
// @census-reads: src/lib/worker.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { createScanner, SyntaxKind } from "typescript/ast";

// scripts/ is outside tsconfig's include; load the real counter with its explicit runtime contract.
const COMMENT_LOAD_SCRIPT = "#scripts/comment-load-ratchet.mjs";
const { countCommentLines } = await import(COMMENT_LOAD_SCRIPT) as {
  countCommentLines: (text: string, path: string) => { comments: number; code: number };
};

test("W1-T20502: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
  t.diagnostic(`comment lines: ${oldComments} -> ${comments}`);
});

test("W1-T20502: the compressed file keeps its executable tokens", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

test("W1-T20377: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
  t.diagnostic(`comment lines: ${oldComments} -> ${comments}`);
});

test("W1-T20377: the compressed file keeps its executable tokens", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

test("W1-T20042: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
  t.diagnostic(`comment lines: ${oldComments} -> ${comments}`);
});

test("W1-T20042: the compressed file keeps its executable tokens", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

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

// Historical fingerprint assertions are retained in the sibling historical suite.
test("W1-T10879: comment compression preserves executable code: current PR-base comparison", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/worker.ts"), "utf8");
  const { comments } = countCommentLines(source, "src/lib/worker.ts");
  const before = compressionPinBase("src/lib/worker.ts", import.meta.url);
  if (before === undefined) return;
  // Only on the PR that adds this pin: later feature edits to the module stay free.
  assertSameTokens(executableTokens(source), executableTokens(before),
    "all PR-base executable tokens, literals and line-break boundaries must remain unchanged");
  assert.ok(comments < countCommentLines(before, "src/lib/worker.ts").comments,
    "comment lines decrease from the PR base");
});

test("worker compression fingerprint ignores comments and catches executable edits", () => {
  const control = 'const re = /https?:\\/\\//; const s = `// ${name} /* text */`;';
  assert.deepEqual(executableTokens(control), executableTokens(`/* explanation */ ${control}`));
  for (const [before, after] of [["name", "other"], ["text", "changed"], ["https?", "http"]]) {
    assert.notDeepEqual(executableTokens(control), executableTokens(control.replace(before, after)));
  }
  assert.notDeepEqual(executableTokens("return value"), executableTokens("return\nvalue"));
});

// This file already exists. Keep a comparison active while its proof title is absent at the PR base.
function workerCompressionBase(sourcePath: string, title: string): string | undefined {
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before !== undefined) return before;
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  const base = git("merge-base", "origin/main", "HEAD").trim();
  const baseTest = git("show", `${base}:test/worker/spawn/compress-src-lib-worker-ts.test.ts`);
  return baseTest.includes(title) ? undefined : git("show", `${base}:${sourcePath}`);
}

test("W1-T12280: comment compression preserves executable code", () => {
  const sourcePath = "src/lib/worker.ts";
  const title = "W1-T12280: comment compression preserves executable code";
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  const before = workerCompressionBase(sourcePath, title);
  if (before === undefined) return;
  assertSameTokens(executableTokens(source), executableTokens(before),
    "all PR-base executable tokens, literals and line-break boundaries must remain unchanged");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments,
    `expected fewer than the PR base's ${oldComments} comment lines, observed ${comments}`);
});

test("W1-T18262: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
  t.diagnostic(`comment lines: ${oldComments} -> ${comments}`);
});

test("W1-T18262: the compressed file keeps its executable tokens", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

test("W1-T19069: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
});

test("W1-T19069: the compressed file keeps its executable tokens", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

test("W1-T19384: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
});

test("W1-T19384: the compressed file keeps its executable tokens", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

test("W1-T19546: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
  t.diagnostic(`comment lines: ${oldComments} -> ${comments}`);
});

test("W1-T19546: the compressed file keeps its executable tokens", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

test("W1-T19855: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
  t.diagnostic(`comment lines: ${oldComments} -> ${comments}`);
});

test("W1-T19855: the compressed file keeps its executable tokens", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = workerCompressionBase(sourcePath, t.name);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

test("W1-T20646: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
  t.diagnostic(`comment lines: ${oldComments} -> ${comments}`);
});

test("W1-T20646: the compressed file keeps its executable tokens", () => {
  const sourcePath = "src/lib/worker.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before), "worker executable tokens match the PR base");
});

test("W1-T20774: comment compression preserves executable code", (t) => {
  const sourcePath = "src/lib/worker.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  const main = execFileSync("git", ["show", `origin/main:${sourcePath}`], {
    cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  assertSameTokens(executableTokens(source), executableTokens(main), "worker executable tokens match origin/main");
  const oldComments = countCommentLines(before, sourcePath).comments;
  const comments = countCommentLines(source, sourcePath).comments;
  assert.ok(comments < oldComments, `comment lines must decrease from ${oldComments}, observed ${comments}`);
  t.diagnostic(`comment lines: ${oldComments} -> ${comments}`);
});

test("W1-T20774: the compressed file keeps its executable tokens", () => {
  const sourcePath = "src/lib/worker.ts";
  const before = compressionPinBase(sourcePath, import.meta.url);
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, sourcePath), "utf8");
  const main = execFileSync("git", ["show", `origin/main:${sourcePath}`], {
    cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  assertSameTokens(executableTokens(source), executableTokens(main), "worker executable tokens match origin/main");
});
