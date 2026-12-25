// W1-T15517 — a COMMANDS-registry change moves the console-parity ratchet, so census membership must
// name it. Membership only: the row grants no fast-gate admission.

import assert from "node:assert/strict";
import test from "node:test";

import {
  CENSUS_ADMITTED_MEMBERS,
  censusSuiteMembership,
  FAST_GATE_STEPS,
  KNOWN_CENSUS_SUITES,
} from "#src/lib/ci-parity.js";
import { censusMembershipCommand } from "#src/run-task.js";

const JOB = "console-parity-ratchet";
const SUITE = "test/console-parity-ratchet.test.ts";

test("a COMMANDS-registry change is told it joins the console-parity ratchet", () => {
  assert.ok(censusSuiteMembership(["src/run-task.ts"], []).entries[0]!.suites.includes(JOB));

  // Through the verb too: `--files` is what a caller runs.
  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  console.error = () => {};
  try {
    censusMembershipCommand(["--files"], {
      changedPaths: ["src/run-task.ts"],
      spawn: (() => ({ status: 1, stdout: "", stderr: "" })) as never,
    });
  } finally {
    console.log = log;
    console.error = error;
  }
  assert.ok(lines.join("\n").split("\n").includes(SUITE), `--files must list ${SUITE}; got ${lines.join(", ")}`);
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
