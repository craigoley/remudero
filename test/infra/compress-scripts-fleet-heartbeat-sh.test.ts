// @source-text-subject: comment volume and executable source in fleet-heartbeat.sh.
// @census-reads: scripts/fleet-heartbeat.sh
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assertSameTokens, compressionPinBase } from "#test/helpers/compression-pin.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SOURCE = "scripts/fleet-heartbeat.sh";
const COMMENT_LINE = /^[\t ]*#(?!!)/;

function parsedBash(source: string): string[] {
  // Bash's parser retains quoted and here-document data, including lines that start with '#'.
  return execFileSync("bash", ["--noprofile", "--norc", "--pretty-print", "-n"], {
    input: source,
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  }).split("\n");
}

test("W1-T11048: comment compression preserves executable code", (t) => {
  const before = compressionPinBase(SOURCE, import.meta.url);
  if (before === undefined) return;
  const after = readFileSync(join(REPO_ROOT, SOURCE), "utf8");
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  assertSameTokens(afterLines.filter((line) => !COMMENT_LINE.test(line)),
    beforeLines.filter((line) => !COMMENT_LINE.test(line)),
    "all lines outside full-line comments, including the shebang, match the base");
  assertSameTokens(parsedBash(after), parsedBash(before), "Bash commands and their data match the base");

  const beforeComments = beforeLines.filter((line) => COMMENT_LINE.test(line));
  const afterComments = afterLines.filter((line) => COMMENT_LINE.test(line));
  const beforeBytes = Buffer.byteLength(beforeComments.join("\n"));
  const afterBytes = Buffer.byteLength(afterComments.join("\n"));
  t.diagnostic(`comment lines ${beforeComments.length} -> ${afterComments.length}; bytes ${beforeBytes} -> ${afterBytes}`);
  assert.ok(afterComments.length < beforeComments.length, "comment lines decrease from the base");
  assert.ok(afterBytes < beforeBytes, "comment bytes decrease from the base");
});
