// @source-text-subject: comment volume and executable source in host-update.sh.
// @census-reads: deploy/host-update.sh
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SOURCE = "deploy/host-update.sh";
const COMMENT_LINE = /^[\t ]*#(?!!)/;
/** `--help` prints `sed -n '1,60p' "$0"`, so the header's first 60 lines are output, not only comments. */
const HELP_LINES = 60;

const commentLines = (source: string) => source.split("\n").filter((line) => COMMENT_LINE.test(line));
/** Every other line, the shebang and shell `case` arms that start with `*` included. */
const codeLines = (source: string) => source.split("\n").filter((line) => !COMMENT_LINE.test(line));
const helpText = (source: string) => source.split("\n").slice(0, HELP_LINES);

/** The script as bash's own parser prints it: comments are gone, quoted programs and here-documents are not. */
function parsedBash(source: string): string[] {
  return execFileSync("bash", ["--noprofile", "--norc", "--pretty-print", "-n"], {
    input: source,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH },
  }).split("\n");
}

test("W1-T18888: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE, import.meta.url);
  if (before === undefined) return; // Only the pull request that adds this pin is compared (#16082).
  const after = readFileSync(join(REPO_ROOT, SOURCE), "utf8");
  assertSameTokens(codeLines(after), codeLines(before), "every line that is not a full-line comment matches the base");
  assertSameTokens(helpText(after), helpText(before), "--help prints the same header as the base");

  const [was, now] = [commentLines(before), commentLines(after)];
  const wasBytes = Buffer.byteLength(was.join("\n"));
  const nowBytes = Buffer.byteLength(now.join("\n"));
  t.diagnostic(`comment lines ${was.length} -> ${now.length}; bytes ${wasBytes} -> ${nowBytes}`);
  assert.ok(now.length < was.length, "comment lines decrease from the base");
  assert.ok(nowBytes < wasBytes, "comment bytes decrease too; rewrapping alone is insufficient");
});

test("W1-T18888: the compressed file keeps its executable tokens", () => {
  // Positive control: the comparison sees a changed statement and a changed here-document line, and ignores a comment.
  const fixture = "#!/usr/bin/env bash\n# why\ncase $1 in\n  *) docker pull x ;;\nesac\ncat <<PRINTED\n# printed\nPRINTED\n";
  for (const changed of [fixture.replace("pull", "push"), fixture.replace("# printed", "# reprinted")]) {
    assert.throws(() => assertSameTokens(parsedBash(changed), parsedBash(fixture), "changed code"), /first difference at index/);
  }
  assertSameTokens(parsedBash(fixture.replace("# why", "# reworded")), parsedBash(fixture), "a comment is not code");

  const before = compressionPinBase(SOURCE, import.meta.url);
  if (before === undefined) return;
  const after = readFileSync(join(REPO_ROOT, SOURCE), "utf8");
  assertSameTokens(parsedBash(after), parsedBash(before), "bash parses the same commands and data as the base");
});
