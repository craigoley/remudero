import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
// @ts-expect-error The retry wrapper has no declaration file.
import { finalSummaryBlock, reconcileVerdict } from "#scripts/test-with-retry.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const WRAPPER = join(REPO_ROOT, "scripts", "test-with-retry.mjs");

/** One test that prints ~70 KB of diagnostics, then a final failing verdict: more than a pipe buffer holds. */
const FIXTURE = `const test = require("node:test");
test("one completed test", (t) => { for (let i = 0; i < 70; i++) t.diagnostic("x".repeat(1000)); });
test("final failing verdict", () => { throw new Error("deliberate"); });
`;

/** A reader that takes the first 10,000 bytes, stalls 300 ms, then takes the rest: the mid-stream back-up of a CI log. */
const MID_STREAM_READER = `let n = 0, held = false;
process.stdin.on("data", (c) => { process.stdout.write(c); n += c.length;
  if (!held && n >= 10000) { held = true; process.stdin.pause(); setTimeout(() => process.stdin.resume(), 300); } });`;

/** The two readers that back up: one that starts 300 ms late, and one that stalls 300 ms after 10,000 bytes. */
const READERS = { "late start": "(sleep 0.3; cat)", "mid-stream stall": `"$NODE" -e "$READER"` };

/** Runs the wrapper under --test-force-exit with its stdout piped to a slow reader. */
function runBehindSlowReader(dir: string, reader: string): { code: number; stdout: string } {
  const file = join(dir, "slow-reader.test.cjs");
  const out = join(dir, "out.tap");
  writeFileSync(file, FIXTURE);
  // The wrapper's own runner must report to its stdout, not to this test's runner as a v8 child, and must not
  // join an enclosing coverage session.
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_RETRY: "0", RMD_TEST_FLAKE_LEDGER: join(dir, "flake.ndjson"),
    NODE_V8_COVERAGE: "", WRAPPER, NODE: process.execPath, FILE: file, OUT: out, READER: MID_STREAM_READER };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync("bash", ["-c",
    `"$NODE" "$WRAPPER" "$NODE" --test --test-isolation=none --test-force-exit "$FILE" 2>/dev/null | ${reader} > "$OUT"; exit "\${PIPESTATUS[0]}"`],
  { cwd: dir, env, encoding: "utf8" });
  return { code: result.status ?? -1, stdout: readFileSync(out, "utf8") };
}

test("W1-T15741 criterion 1: a final failing verdict keeps its # fail 1 footer through a slow reader under force-exit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-verdict-slow-reader-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, reader] of Object.entries(READERS)) {
    for (let run = 0; run < 3; run += 1) {
      const { code, stdout } = runBehindSlowReader(dir, reader);
      assert.notEqual(code, 0, `${name} run ${run}: the failing run keeps a non-zero exit`);
      assert.match(stdout, /^not ok \d+ - final failing verdict$/m, `${name} run ${run}: the final verdict reached the reader`);
      assert.match(stdout, /^# fail 1$/m, `${name} run ${run}: the footer reached the reader`);
    }
  }
});

const FILE_TAP = "TAP version 13\nok 1 - a\nnot ok 2 - b\n1..2\n# tests 2\n# suites 0\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 5\n";

test("W1-T15741 criterion 2: an exit-0 run whose reporter file has no complete footer is failed, and what stdout lost is recovered from the file", () => {
  const noFooter = reconcileVerdict({ status: 0, streamed: "TAP version 13\nok 1 - a\n", fileText: "TAP version 13\nok 1 - a\n" });
  assert.equal(noFooter.status, 1, "an exit 0 without a footer in its verdict file is not a pass");
  assert.equal(noFooter.missingFooter, true);

  const failing = reconcileVerdict({ status: 3, streamed: "", fileText: "TAP version 13\n" });
  assert.equal(failing.status, 3, "a failing exit code is never changed");

  const lost = reconcileVerdict({ status: 1, streamed: "TAP version 13\nok 1 - a\n", stderr: "warn\n", fileText: FILE_TAP });
  assert.deepEqual(lost.recovered, ["not ok 2 - b", "1..2", ...finalSummaryBlock(FILE_TAP)], "a stdout prefix gets the file's exact tail");

  const diverged = reconcileVerdict({ status: 1, streamed: "", stdout: "TAP version 13\n# a diagnostic\nok 1 - a\n", fileText: FILE_TAP });
  assert.deepEqual(diverged.recovered, ["not ok 2 - b", ...finalSummaryBlock(FILE_TAP)], "a diverged stdout gets every lost verdict and the summary");

  const complete = reconcileVerdict({ status: 1, streamed: "", stdout: `# a diagnostic\n${FILE_TAP}`, fileText: FILE_TAP });
  assert.equal(complete.recovered, null, "a stdout holding every verdict and the summary needs nothing printed");
  assert.match(lost.output, /^not ok 2 - b$/m, "the parsers read the file's verdicts");
  assert.match(lost.output, /^warn$/m, "stderr warnings still reach the parsers");
  assert.equal(lost.status, 1);

  const intact = reconcileVerdict({ status: 0, streamed: FILE_TAP, fileText: FILE_TAP });
  assert.equal(intact.recovered, null, "an intact stream prints nothing extra");
  assert.equal(intact.status, 0);

  const noFile = reconcileVerdict({ status: 0, streamed: "x", fileText: null });
  assert.deepEqual([noFile.status, noFile.output, noFile.missingFooter], [0, "x", false], "no file: the pipe's text and status stand");
  assert.equal(finalSummaryBlock("ok 1 - a\n"), null);
});
