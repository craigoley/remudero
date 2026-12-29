// @source-text-subject: reviewer-health.ts comment compression and executable preservation.
// @census-reads: src/lib/reviewer-health.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "@babel/parser";
import { COMMENT_COMPRESSION_SIGNAL_LINES } from "#src/lib/comment-compression.js";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const path = "src/lib/reviewer-health.ts";
const source = readFileSync(join(REPO_ROOT, path), "utf8");

function snapshot(text: string) {
  const parsed = parse(text, {
    sourceType: "module", plugins: ["typescript"], tokens: true, attachComment: false,
  });
  const comments: string[] = [];
  for (const [index, comment] of parsed.comments!.entries()) {
    const previous = parsed.comments![index - 1];
    const raw = text.slice(comment.start!, comment.end!);
    if (comment.type === "CommentLine" && previous?.type === "CommentLine"
      && /^\n[ \t]*$/.test(text.slice(previous.end!, comment.start!))) {
      comments[comments.length - 1] += "\n" + raw;
    } else {
      comments.push(raw);
    }
  }
  const ast = JSON.stringify(parsed.program,
    (key, value) => ["start", "end", "loc", "extra"].includes(key) ? undefined : value);
  return {
    tokens: parsed.tokens!.filter(token => typeof token.type !== "string")
      .map(token => [token.type.label, text.slice(token.start, token.end)]),
    ast: createHash("sha256").update(ast).digest("hex"),
    comments,
    lines: comments.reduce((total, comment) => total + lineCount(comment), 0),
    bytes: parsed.comments!.reduce((total, comment) =>
      total + Buffer.byteLength(text.slice(comment.start!, comment.end!)), 0),
  };
}

function lineCount(comment: string): number {
  return comment.split("\n").length;
}

function commentWords(comment: string): string {
  return comment.replace(/\*\/$/g, "").replace(/^\s*(?:\/\/|\/\*\*?|\*)/gm, "")
    .trim().replace(/\s+/g, " ");
}

const actual = snapshot(source);

test("W1-T19924 criterion 1: the module's comment lines are at most the 250-line comment-compression signal", () => {
  assert.ok(actual.lines <= COMMENT_COMPRESSION_SIGNAL_LINES, `Found ${actual.lines} comment lines`);
});

test("W1-T19924 criterion 2: comment lines and bytes both fall below the pre-compression source, and no comment is only rewrapped", () => {
  const before = compressionPinBase(path, import.meta.url);
  if (before === undefined) return;
  const base = snapshot(before);
  assert.ok(actual.lines < base.lines, "comment lines decrease");
  assert.ok(actual.bytes < base.bytes, "comment bytes decrease");

  const previousLayouts = new Map<string, Set<string>>();
  for (const comment of base.comments) {
    const words = commentWords(comment);
    const layouts = previousLayouts.get(words) ?? new Set<number>();
    layouts.add(comment);
    previousLayouts.set(words, layouts);
  }
  for (const comment of actual.comments) {
    const layouts = previousLayouts.get(commentWords(comment));
    assert.ok(layouts === undefined || layouts.has(comment), `Rewrapped comment: ${comment}`);
  }
});

test("W1-T19924 criterion 3: executable tokens and the syntax tree of reviewer-health.ts match the pre-compression source", () => {
  const before = compressionPinBase(path, import.meta.url);
  if (before === undefined) return;
  const base = snapshot(before);
  assert.ok(actual.lines < base.lines, "exercise the invariant on a compressed source");
  assertSameTokens(actual.tokens, base.tokens, "every executable token matches");
  assert.equal(actual.ast, base.ast, "the syntax tree matches");
});
