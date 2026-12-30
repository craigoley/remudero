import assert from "node:assert/strict";
import test from "node:test";
import { judgeCoverage, narrowListing, type CoverageRun } from "#src/lib/coverage-narrow.js";

const OWN = "test/own.test.ts";
const A = "src/a.ts";
const B = "src/b.ts";
const IMPORTER_A = "test/a.test.ts";
const IMPORTER_B = "test/b.test.ts";
const CEILING = 3;
const INVALID = [
  "diff-coverage: INVALID process-boundary directive(s) -- the gate fails closed:",
  `  - ${A}:5 -- process-boundary directive requires "— <reason>"`,
].join("\n");
const BLOCKED = [
  "diff-coverage: BLOCKED -- this diff adds source line(s) with zero covering tests; cover each line, " +
    "or only for re-exec/exit glue use a process-boundary directive, even " +
    "though the aggregate coverage-ratchet floor may still be satisfied:",
  `  - ${A}:5`,
].join("\n");

async function buildPush(output: string) {
  const calls: string[][] = [];
  const narrow = narrowListing({
    own: [OWN],
    importers: new Map([[A, [IMPORTER_A]], [B, [IMPORTER_B]]]),
  });
  const reach = [...narrow, "test/reach.test.ts"];
  assert.equal(narrow.length, CEILING, "the full narrow listing fits");
  assert.ok(reach.length > CEILING, "the reach can only leave an advisory verdict");
  // INVALID hides B's ordinary gap; only IMPORTER_B can cover it. More suites cannot repair A's directive.
  const report: CoverageRun = { status: 1, output, timedOut: false };
  const verdict = await judgeCoverage({
    narrow, narrowUnreadable: "", ceiling: CEILING,
    selection: { suites: reach, fullRun: false, reasons: [] }, passes: [reach],
    onlyGaps: true, own: { suites: [OWN], boundMs: 5000, r: report },
    bounded: async (suites) => {
      calls.push(suites);
      return { predictedMs: 1, boundMs: 5000, r: report };
    },
    head: () => "abc123",
    isUncovered: (text) => /^diff-coverage: (?:BLOCKED -- this diff adds|INVALID process-boundary)/m.test(text),
    refusalText: (text) => text,
    isMissingSf: (text) => /no SF record in the coverage report/.test(text),
  });
  return { calls, verdict };
}

test("W1-T19504 criterion a: an invalid directive report keeps the other changed file's importer", async () => {
  const { calls } = await buildPush(INVALID);
  assert.deepEqual(calls, [[IMPORTER_A, IMPORTER_B, OWN]], "B's only importer must reach the bounded narrow run");
});

test("W1-T19504 ordinary gap reports prune unrelated importers", async () => {
  const { calls, verdict } = await buildPush(BLOCKED);
  assert.deepEqual(calls, [[IMPORTER_A, OWN]], "a complete gap list naming only A prunes B's exclusive importer");
  assert.equal(verdict.outcome, "uncovered-narrow");
});

test("W1-T19504 invalid directives retain their advisory verdict", async () => {
  const { verdict } = await buildPush(INVALID);
  assert.equal(verdict.outcome, "uncovered-narrow");
  if (verdict.outcome !== "uncovered-narrow") assert.fail("expected an advisory directive error");
  assert.equal(verdict.text, INVALID);
  assert.equal(verdict.head, "abc123");
  assert.equal(verdict.suites, 3);
  assert.match(verdict.reason, /over preflight's scoped ceiling of 3/);
});
