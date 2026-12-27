// @source-text-subject: run-task.ts comment compression preserves executable tokens and syntax.
// @census-reads: src/run-task.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  const commentGroups: Array<{ type: string; end: number; value: string }> = [];
  for (const comment of parsed.comments!) {
    const previous = commentGroups.at(-1);
    if (previous && previous.type === comment.type && source.slice(previous.end, comment.start!).trim() === "") {
      previous.end = comment.end!;
      previous.value += ` ${comment.value}`;
    } else {
      commentGroups.push({ type: comment.type, end: comment.end!, value: comment.value });
    }
  }
  return {
    tokens: parsed.tokens!.filter(token => typeof token.type !== "string")
      .map(token => [token.type.label, source.slice(token.start, token.end)]),
    syntax: createHash("sha256").update(JSON.stringify(parsed.program,
      (key, value) => ["start", "end", "loc", "extra"].includes(key) ? undefined : value)).digest("hex"),
    commentLines: parsed.comments!.reduce((n, c) => n + source.slice(c.start!, c.end!).split("\n").length, 0),
    commentBytes: parsed.comments!.reduce((n, c) => n + Buffer.byteLength(source.slice(c.start!, c.end!)), 0),
    commentRecord: commentGroups.map(comment => [comment.type, comment.value.replace(/\s+/g, " ").trim()]),
  };
}

test("W1-T15939: comment compression preserves executable code", () => {
  const before = compressionPinBase("src/run-task.ts", import.meta.url);
  if (before === undefined) return; // Release the pin after this compression PR merges.
  const original = snapshot(before);
  const actual = snapshot(readFileSync(join(REPO_ROOT, "src/run-task.ts"), "utf8"));
  assertSameTokens(actual.tokens, original.tokens, "all executable token kinds and spellings survive");
  assert.equal(actual.syntax, original.syntax, "syntax and automatic semicolon insertion survive");
  assert.ok(actual.commentLines < original.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < original.commentBytes, "comment bytes decrease from the PR base");
});

test("W1-T15939: the compressed file keeps its executable tokens", () => {
  const before = compressionPinBase("src/run-task.ts", import.meta.url);
  if (before !== undefined) {
    const actual = snapshot(readFileSync(join(REPO_ROOT, "src/run-task.ts"), "utf8"));
    const original = snapshot(before);
    assertSameTokens(actual.tokens, original.tokens, "the compressed file keeps its executable tokens");
    assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
  }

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

function taskCompressionSnapshots(title: string) {
  const sourcePath = "src/run-task.ts";
  const testPath = "test/worker/run-task/compress-src-run-task-ts.test.ts";
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  const base = git("merge-base", "origin/main", "HEAD").trim();
  // This file already contains a historical pin. Each new proof runs until its title reaches main.
  if (git("show", `${base}:${testPath}`).includes(title)) return;
  return {
    original: snapshot(git("show", `${base}:${sourcePath}`)),
    actual: snapshot(readFileSync(join(REPO_ROOT, sourcePath), "utf8")),
  };
}

test("W1-T17040: comment compression preserves executable code", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "all executable token kinds and spellings survive");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
  assert.ok(actual.commentLines < original.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < original.commentBytes, "comment bytes decrease from the PR base");
});

test("W1-T17040: the compressed file keeps its executable tokens", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "the compressed file keeps its executable tokens");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
});

test("W1-T18720: comment compression preserves executable code", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "all executable token kinds and spellings survive");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
  assert.ok(actual.commentLines < original.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < original.commentBytes, "comment bytes decrease from the PR base");
});

test("W1-T18720: the compressed file keeps its executable tokens", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "the compressed file keeps its executable tokens");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
});

test("W1-T19011: comment compression preserves executable code", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "all executable token kinds and spellings survive");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
  assert.ok(actual.commentLines < original.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < original.commentBytes, "comment bytes decrease from the PR base");
});

test("W1-T19011: the compressed file keeps its executable tokens", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "the compressed file keeps its executable tokens");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
});

test("W1-T19301: comment compression preserves executable code", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "all executable token kinds and spellings survive");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
  assert.ok(actual.commentLines < original.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < original.commentBytes, "comment bytes decrease from the PR base");
});

test("W1-T19301: the compressed file keeps its executable tokens", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "the compressed file keeps its executable tokens");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
});

test("W1-T19453: comment compression preserves executable code", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "all executable token kinds and spellings survive");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
  assert.ok(actual.commentLines < original.commentLines, "comment lines decrease from the PR base");
  assert.ok(actual.commentBytes < original.commentBytes, "comment bytes decrease from the PR base");
  assert.deepEqual(actual.commentRecord, original.commentRecord,
    "cited history, comment markers, and test-matched phrases survive compression");
});

test("W1-T19453: the compressed file keeps its executable tokens", ({ name }) => {
  const comparison = taskCompressionSnapshots(name);
  if (comparison === undefined) return;
  const { actual, original } = comparison;
  assertSameTokens(actual.tokens, original.tokens, "the compressed file keeps its executable tokens");
  assert.equal(actual.syntax, original.syntax, "newline-sensitive syntax remains unchanged");
});
