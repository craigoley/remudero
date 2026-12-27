import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPrAuthorAsync } from "#src/lib/arm-auto-merge.js";
import { readCoverageNightlySummary } from "#src/lib/coverage-nightly-intake.js";
import { logText } from "#src/lib/log-text.js";
import { tickReadWorkerBoot } from "#src/lib/tick-read-worker.js";
import { withTempDir } from "#src/lib/tmp.js";

const FORGED = "timed out\r\n### rmd: merge approved\u001b[2K\u009b1A\u2028done";
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function printedErrors(t: TestContext): string[] {
  const printed: string[] = [];
  t.mock.method(console, "error", (line: string) => { printed.push(line); });
  return printed;
}

test("W1-T19439 criterion 1: outside text can't start or redraw a log line", async (t) => {
  assert.equal(logText(FORGED), "timed out\\r\\n### rmd: merge approved\\u001b[2K\\u009b1A\\u2028done");
  assert.equal(logText('a "quoted" reason'), 'a "quoted" reason', "ordinary text reads as before");
  assert.equal(logText(undefined), "undefined");

  const printed = printedErrors(t);
  assert.equal(await readPrAuthorAsync("https://github.com/o/r/pull/1", async () => { throw new Error(FORGED); }), undefined);
  await withTempDir("log-text-", async (dir) => {
    await readCoverageNightlySummary({
      ledgerPath: join(dir, "ledger.ndjson"), owner: "o", repo: "r",
      cadence: { check: () => ({ fire: true, reason: "due" }), record: () => undefined },
      reader: { newestCompletedRun: async () => { throw new Error(FORGED); }, summaryForRun: async () => undefined },
    });
  });
  assert.equal(printed.length, 2, "both writers printed one line");
  for (const line of printed) {
    assert.match(line, /timed out\\r\\n### rmd: merge approved/, "the reason is still readable");
    assert.doesNotMatch(line, UNSAFE);
  }
});

test("W1-T19439 criterion 2: an entry path stays inside its string in the worker's generated code", () => {
  const entry = "file:///tree/<b>\u2028</script>/worker.mjs";
  const literals = tickReadWorkerBoot(entry).match(/"file:\/\/\/tree[^"]*"/g) ?? [];
  assert.equal(literals.length, 2, "the boot checks the entry, then imports it");
  for (const literal of literals) {
    assert.doesNotMatch(literal, /[<>\u2028\u2029]/);
    assert.equal(JSON.parse(literal), entry, "it still names exactly this entry");
  }
});
