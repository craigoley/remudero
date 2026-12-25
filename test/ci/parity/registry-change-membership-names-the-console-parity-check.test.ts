// W1-T15517 — a COMMANDS-registry change moves the console-parity ratchet, so census membership must
// name it. Membership only: the row grants no fast-gate admission.

import assert from "node:assert/strict";
import test from "node:test";

import {
  CENSUS_ADMITTED_MEMBERS,
  CENSUS_MEMBERSHIP_SUITES,
  censusSuiteMembership,
  FAST_GATE_STEPS,
  KNOWN_CENSUS_SUITES,
} from "#src/lib/ci-parity.js";

const JOB = "console-parity-ratchet";
const SUITE = "test/console-parity-ratchet.test.ts";

test("a COMMANDS-registry change is told it joins the console-parity ratchet", () => {
  assert.ok(censusSuiteMembership(["src/run-task.ts"], []).entries[0]!.suites.includes(JOB));
  // `rmd census-membership --files` turns each job name into a runnable path through this table.
  assert.equal(CENSUS_MEMBERSHIP_SUITES.find((s) => s.job === JOB)?.testFile, SUITE);
});

test("a registry row widens membership and leaves fast-gate admission unchanged", () => {
  const report = censusSuiteMembership(["src/run-task.ts"], [SUITE]);
  assert.ok(report.entries[0]!.suites.includes(JOB), "membership widens");
  assert.deepEqual(report.unknownCoverage, [SUITE], "and the suite is still reported unadmitted");
  assert.deepEqual(
    KNOWN_CENSUS_SUITES.map((s) => s.testFile),
    CENSUS_ADMITTED_MEMBERS.map((m) => m.testFile),
    "KNOWN_CENSUS_SUITES stays the admitted projection",
  );
  assert.ok(!KNOWN_CENSUS_SUITES.some((s) => s.testFile === SUITE || s.job === JOB));
  assert.ok(!FAST_GATE_STEPS.some((s) => s.job === JOB), "no fast-gate step is added");
});
