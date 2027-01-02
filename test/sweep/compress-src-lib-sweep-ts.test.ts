import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { createScanner, SyntaxKind } from "typescript/ast";
import { transformSync } from "esbuild";
import { stripComments } from "#src/lib/test-placement.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";

const { countCommentLines } = createRequire(import.meta.url)("#scripts/comment-load-ratchet.mjs") as {
  countCommentLines(source: string, path: string): { comments: number; code: number };
};

// @source-text-subject: this task changes source prose and must preserve every code line.
const SOURCE_PATH = "src/lib/sweep.ts";
const TEST_PATH = "test/sweep/compress-src-lib-sweep-ts.test.ts";

function git(args: string[]): string {
  const result = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, `git ${args[0]} failed: ${result.error ?? result.stderr}`);
  return result.stdout.trimEnd();
}

function executableLines(source: string): string {
  return stripComments(source).split("\n").map(line => line.trimEnd())
    .filter(line => line.trim()).join("\n");
}

function executableTokens(source: string): Array<[SyntaxKind, string, boolean]> {
  const scanner = createScanner(true, undefined, source);
  const tokens: Array<[SyntaxKind, string, boolean]> = [];
  const braceDepths: number[] = [];
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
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

// A base pin compares only on the change that adds it. Afterwards it reports a skip, never a pass.
const INERT_PIN = "inert: the merge base already holds this compression proof, so nothing was compared";

test("the sweep pin comparator rejects a changed statement without needing a merge base", () => {
  const source = "const a = 1; /* why */\nreturn a;";
  const compare = (changed: string) =>
    assertSameTokens(executableTokens(changed), executableTokens(source), "tokens differ");
  compare(source.replace("why", "a shorter reason"));
  for (const changed of [source.replace("1", "2"), source.replace("return a;", ""), source.replace("\n", " ")]) {
    assert.throws(() => compare(changed), /first difference/, changed);
  }
});

test("W1-T12125: comment compression preserves executable code", (t) => {
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  let before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) {
    // This pin extends an existing file: activate until its own title reaches the merge base.
    const base = git(["merge-base", "origin/main", "HEAD"]);
    if (git(["show", `${base}:${TEST_PATH}`]).includes(
      "W1-T12125: comment compression preserves executable code")) return t.skip(INERT_PIN);
    before = git(["show", `${base}:${SOURCE_PATH}`]);
  }
  assertSameTokens(executableTokens(source), executableTokens(before),
    "executable tokens, literals and line-break boundaries must remain unchanged");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.equal(emit(source), emit(before), "emitted JavaScript must remain unchanged");
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  assert.ok(comments > 0 && previous > 0, "both sources must contain measurable comments");
  assert.ok(comments < previous, `comments must decrease: ${comments} >= ${previous}`);
});

test("W1-T10821: comment compression preserves executable code", () => {
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  // This three-line explanation was compressed to one line by this PR. Check it even when
  // the test is already present at the comparison base, without freezing the whole module.
  const importCycleComment = source.match(/^\/\/ W1-T2384:[^\n]*(?:\n\/\/[^\n]*)*/m)?.[0];
  assert.ok(importCycleComment, "the import-cycle explanation must remain present");
  const importCycleComments = countCommentLines(importCycleComment, SOURCE_PATH).comments;
  assert.ok(importCycleComments > 0 && importCycleComments < 3,
    `the original three-line import-cycle explanation must stay compressed: ${importCycleComments}`);

  const base = git(["merge-base", "origin/main", "HEAD"]);
  const added = git(["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`, "--", TEST_PATH]);
  if (added !== TEST_PATH) {
    return;
  }
  const before = git(["show", `${base}:${SOURCE_PATH}`]);
  assert.equal(executableLines(source), executableLines(before),
    "all non-comment code lines, including literal contents and types, must remain identical");
  const previousComments = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(previousComments > 0 && comments > 0, "the measurement must see comments in both sources");
  assert.ok(comments < previousComments,
    `comments must decrease from the PR base: ${comments} >= ${previousComments}`);
});

test("comment stripping retains literals and detects executable edits", () => {
  const source = 'const url = "https://example.com"; // explanation\nconst n = 1;';
  assert.equal(executableLines(source), 'const url = "https://example.com";\nconst n = 1;');
  assert.equal(executableLines(source), executableLines(source.replace("explanation", "shorter")));
  assert.notEqual(executableLines(source), executableLines(source.replace("n = 1", "n = 2")));
  assert.notEqual(executableLines(source), executableLines(source.replace("example.com", "other.test")));
});

function beforeW1T18102(): string | undefined {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before !== undefined) return before;
  const base = git(["merge-base", "origin/main", "HEAD"]);
  if (git(["show", `${base}:${TEST_PATH}`]).includes(
    "W1-T18102: comment compression preserves executable code")) return undefined;
  return git(["show", `${base}:${SOURCE_PATH}`]);
}

test("W1-T18102: comment compression preserves executable code", (t) => {
  const before = beforeW1T18102();
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(previous > 0 && comments > 0, "both comment measurements have a positive control");
  assert.ok(comments < previous, `comments must decrease: ${comments} >= ${previous}`);
  assert.ok(Buffer.byteLength(source) < Buffer.byteLength(before), "source bytes must decrease too");
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T18102: the compressed file keeps its executable tokens", (t) => {
  const before = beforeW1T18102();
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.equal(emit(source), emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

function beforeW1T18959(): string | undefined {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before !== undefined) return before;
  const base = git(["merge-base", "origin/main", "HEAD"]);
  if (git(["show", `${base}:${TEST_PATH}`]).includes(
    "W1-T18959: comment compression preserves executable code")) return undefined;
  return git(["show", `${base}:${SOURCE_PATH}`]);
}

test("W1-T18959: comment compression preserves executable code", (t) => {
  const before = beforeW1T18959();
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(previous > 0 && comments > 0, "both comment measurements have a positive control");
  assert.ok(comments < previous, `comments must decrease: ${comments} >= ${previous}`);
  assert.ok(Buffer.byteLength(source) < Buffer.byteLength(before), "source bytes must decrease too");
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T18959: the compressed file keeps its executable tokens", (t) => {
  const before = beforeW1T18959();
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T19340: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(previous > 0 && comments > 0, "both sources must contain measurable comments");
  assert.ok(comments < previous, `comments must decrease: ${comments} >= ${previous}`);
  assert.ok(Buffer.byteLength(source) < Buffer.byteLength(before), "source bytes must decrease too");
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T19340: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.equal(emit(source), emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T19459: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T19459: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T19496: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T19496: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.equal(emit(source), emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T19738: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T19738: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.ok(emit(source) === emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T19846: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T19846: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.ok(emit(source) === emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T20000: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T20000: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.ok(emit(source) === emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

/** The whole numbers in the comment directly above the light-pass walk limit, without thousands separators. */
function walkLimitFigures(source: string): string[] {
  const lines = source.split("\n");
  const declaration = lines.findIndex((line) => line.startsWith("export const LIGHT_PASS_WALK_LIMIT_MS"));
  assert.ok(declaration > 0, "the light-pass walk limit must be declared");
  let first = declaration;
  while (first > 0 && /^\s*(?:\/\*|\*|\/\/)/.test(lines[first - 1]!)) first--;
  return (lines.slice(first, declaration).join("\n").match(/\d[\d,]*/g) ?? []).map((figure) => figure.replaceAll(",", ""));
}

test("W1-T20000: compressed comments retain historical measurements", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  const kept = walkLimitFigures(source);
  const measured = walkLimitFigures(before);
  // The compression rewords the sentence, so the base is asked for each number and not for the new phrase.
  const evidence = [["1794", "1,794 passes"], ["38", "38 s median"], ["111", "111 s p90"], ["383", "383 s maximum"]] as const;
  for (const [figure, phrase] of evidence) {
    assert.ok(source.includes(phrase), `compressed comments must retain ${phrase}`);
    assert.ok(kept.includes(figure), `the walk limit's comment must retain ${figure}: ${kept.join(" ")}`);
    assert.ok(measured.includes(figure), `the pinned comment must contain ${figure}: ${measured.join(" ")}`);
  }
  assert.ok(executableTokens(source).join(" ") === executableTokens(before).join(" "),
    "historical evidence retention must not alter executable code");
});

test("W1-T20301: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T20301: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.ok(emit(source) === emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T20488: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  assert.ok(Buffer.byteLength(source) < Buffer.byteLength(before), "source bytes must decrease too");
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T20488: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.ok(emit(source) === emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T20626: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T20626: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  const emit = (text: string) => transformSync(text, {
    loader: "ts", format: "esm", legalComments: "none", minifyWhitespace: true,
  }).code;
  assert.ok(emit(source) === emit(before), "emitted JavaScript must remain unchanged");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});

test("W1-T20751: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "compression preserves executable tokens and line-break boundaries");
  const previous = countCommentLines(before, SOURCE_PATH).comments;
  const comments = countCommentLines(source, SOURCE_PATH).comments;
  assert.ok(comments > 0 && comments < previous, `comments must decrease: ${previous} -> ${comments}`);
  t.diagnostic(`comment lines: ${previous} -> ${comments}`);
});

test("W1-T20751: the compressed file keeps its executable tokens", (t) => {
  const before = compressionPinBase(SOURCE_PATH, import.meta.url);
  if (before === undefined) return t.skip(INERT_PIN);
  const source = readFileSync(join(REPO_ROOT, SOURCE_PATH), "utf8");
  assertSameTokens(executableTokens(source), executableTokens(before),
    "a changed statement must fail the shared comparator");
  assert.ok(countCommentLines(source, SOURCE_PATH).comments < countCommentLines(before, SOURCE_PATH).comments,
    "the token comparison must accompany a real comment reduction");
});
