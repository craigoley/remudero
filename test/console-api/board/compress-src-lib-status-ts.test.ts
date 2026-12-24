import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createScanner, SyntaxKind } from "typescript/ast";
import { compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// For a .ts file, the comment-load measure counts lines starting with //, /*, or *.
// @source-text-subject: this task preserves status.ts tokens while compressing its comments.
function commentLines(text: string): number {
  return text.split("\n").filter((line) => /^(?:\/\/|\/\*|\*)/.test(line.trim())).length;
}

function git(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** status.ts at the merge-base, while the merge-base does not yet carry the W1-T18274 regression
 *  (this pin file is modified, not added, so compressionPinBase cannot find it). Inert once merged. */
function preCompressionSource(): string | undefined {
  const base = git(["merge-base", "origin/main", "HEAD"]);
  assert.equal(base.status, 0, `git merge-base failed: ${base.stderr}`);
  const sha = base.stdout.trim();
  const pin = git(["show", `${sha}:test/console-api/board/compress-src-lib-status-ts.test.ts`]);
  if (pin.status === 0 && pin.stdout.includes("W1-T18274")) return undefined;
  const src = git(["show", `${sha}:src/lib/status.ts`]);
  assert.equal(src.status, 0, `git show failed: ${src.stderr}`);
  return src.stdout;
}

function executableDigest(text: string): string {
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
  return createHash("sha256").update(JSON.stringify(tokens)).digest("hex");
}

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
  const before = preCompressionSource();
  if (before === undefined) return;
  assert.equal(executableDigest(source), executableDigest(before),
    "all executable token kinds and spellings must survive");
  assert.ok(comments < commentLines(before), "comment lines decrease from the PR base");
});

test("W1-T18274: the compressed file keeps its executable tokens", () => {
  const control = "const a = 1; // note\nconst b = `x ${a}`; /* more */";
  assert.equal(executableDigest(control), executableDigest("const a = 1;\nconst b = `x ${a}`;"));
  assert.notEqual(executableDigest(control), executableDigest(control.replace("a = 1", "a = 2")));
  const before = preCompressionSource();
  if (before === undefined) return;
  const source = readFileSync(join(REPO_ROOT, "src/lib/status.ts"), "utf8");
  assert.equal(executableDigest(source), executableDigest(before), "executable tokens are unchanged");
});
