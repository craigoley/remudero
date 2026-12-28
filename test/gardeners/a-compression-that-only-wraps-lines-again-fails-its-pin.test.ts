/**
 * W1-T19495 — A COMMENT COMPRESSION MUST TAKE TEXT OUT, NOT JOIN SHORT LINES INTO LONGER ONES.
 *
 * OBSERVED 2026-12-27 on #24852: 10% fewer comment lines in src/run-task.ts, and the same 726,102 characters of text. Each
 * pin asked for fewer lines and bytes, which wrapping again also gives. Six of the 43 merged since 12-20 did the same.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

import { renderCommentCompressionShard } from "#src/lib/gate-gardener.js";
import { compressionPinBase } from "#test/helpers/compression-pin.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const PIN = "test/compress-module.test.ts";

/** What a new pin gets on a branch that turns `before` into `after`. */
function pinned(t: TestContext, path: string, before: string, after: string): string | undefined {
  const repo = gitRepo({ kind: "wrapped-compression" });
  t.after(() => repo.cleanup());
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
    repo.git("add", file);
  };
  put(path, before);
  repo.git("commit", "--quiet", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(path, after);
  put(PIN, "// pin\n");
  repo.git("commit", "--quiet", "-m", "head");
  return compressionPinBase(path, pathToFileURL(join(repo.dir, PIN)).href, repo.dir);
}

const CASES = [
  { path: "src/lib/module.ts", code: "export const x = 1;\n",
    before: "/**\n * Reads one file.\n * A missing file reads as empty.\n */\n// It never\n// throws.\n",
    wrapped: "/** Reads one file. A missing file reads as empty. */\n// It never throws.\n",
    shorter: "/**\n * Reads one file; a missing one is empty.\n */\n// It never\n// throws.\n" },
  { path: "deploy/step.sh", code: "echo done\n",
    before: "#!/bin/bash\n# Reads one file.\n# A missing file\n# reads as empty.\n",
    wrapped: "#!/bin/bash\n# Reads one file. A missing file reads as empty.\n",
    shorter: "#!/bin/bash\n# Reads one file.\n# A missing one is empty.\n" },
];

test("W1-T19495 criterion 1: a compression that only wraps its comments again fails its pin and is told how much text is left", (t) => {
  for (const { path, code, before, wrapped } of CASES) {
    assert.ok(wrapped.split("\n").length < before.split("\n").length && wrapped.length < before.length, "control: fewer lines and bytes");
    assert.throws(() => pinned(t, path, before + code, wrapped + code),
      /the comments hold as much text as before \((\d+) characters without spaces, now \1\)/, path);
  }
});

test("W1-T19495 criterion 2: invariant:a-real-compression-still-passes — less comment text gets the code from before it", (t) => {
  for (const { path, code, before, shorter } of CASES) {
    assert.equal(pinned(t, path, before + code, shorter + code), before + code, path);
    assert.equal(pinned(t, path, before + code, code), before + code, `${path}: every comment removed`);
  }
});

test("W1-T19495 criterion 3: a filed compression task says that joining lines is not a compression", () => {
  const [task] = parse(renderCommentCompressionShard({ file: "src/lib/subject.ts", comments: 900 }, "W1-T999901").text);
  assert.match(task.rationale, /Joining short comment lines into longer ones is not a compression/);
});
