/**
 * The sweep and the parked pull request remedy read a pull request's changed files through `fetchPrDiffFilesViaGh`.
 * Its reader was the synchronous `gh` call, and on the Azure host between 06:56 and 13:20 UTC on 2026-12-15 it held
 * the daemon loop for about 60 s over 74 calls, plus about 20 s of blocking cadence sleep. The reader is now awaited.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchPrDiffFilesViaGh } from "#src/lib/pr-diff-files.js";

test("the pull request changed-file read awaits its GitHub reader, so the daemon loop keeps turning while GitHub answers", async () => {
  const asked: string[][] = [];
  let answer: ((value: unknown) => void) | undefined;
  const reader = (args: string[]): Promise<unknown> => new Promise((resolve) => {
    asked.push(args);
    answer = resolve;
  });

  let settled = false;
  const read = fetchPrDiffFilesViaGh("https://github.com/o/r/pull/7", reader).then((paths) => {
    settled = true;
    return paths;
  });
  let loopTurns = 0;
  for (let i = 0; i < 3; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    loopTurns += 1;
  }

  assert.deepEqual(asked, [["pr", "view", "https://github.com/o/r/pull/7", "--json", "files"]]);
  assert.equal(loopTurns, 3, "the loop turned while the read was unanswered");
  assert.equal(settled, false, "the read waits for GitHub's answer");
  answer!({ files: [{ path: "src/a.ts" }, { path: "test/a.test.ts" }] });
  assert.deepEqual(await read, ["src/a.ts", "test/a.test.ts"], "the answer's paths are the changed files");
});

test("a synchronous reader still answers the pull request changed-file read", async () => {
  const paths = await fetchPrDiffFilesViaGh("https://github.com/o/r/pull/8", () => ({ files: [{ path: "docs/x.md" }] }));
  assert.deepEqual(paths, ["docs/x.md"]);
});
