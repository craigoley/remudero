import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CENSUS_ADMITTED_MEMBERS,
  CENSUS_MEMBERSHIP_SUITES,
  CENSUS_POPULATION,
  FAST_GATE_CENSUS_BOUND_MS,
  FAST_GATE_STEPS,
  KNOWN_CENSUS_SUITES,
  censusSuiteMembership,
  walkedPopulationSuites,
  type CensusPopulationMember,
} from "#src/lib/ci-parity.js";
import { censusMembershipCommand } from "#src/run-task.js";

/** No member is refused for its cost today, so the rule is asked of one that would be. */
const COST_REFUSED: CensusPopulationMember = {
  testFile: "test/a-slow-census.test.ts", job: "a-slow-census", walks: ["src/", "scripts/"], reason: "walks tracked src/ and scripts/",
  verdict: { status: "REFUSED", reason: { kind: "cost", measuredMs: FAST_GATE_CENSUS_BOUND_MS + 1, detail: "over the bound, for this test" } },
};
/** A census the fast gate runs now, after its cost had kept it out (W1-T18593). */
const CARVEOUT_JOB = "enforcement-data-carveout-census";

function suitesFor(path: string): readonly string[] {
  return censusSuiteMembership([path], []).entries[0]!.suites;
}

function captured(fn: () => number): { code: number; out: string } {
  const lines: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    return { code: fn(), out: lines.join("\n") };
  } finally {
    console.log = log;
    console.error = err;
  }
}

const noDiscoveredCandidates = (() => ({ status: 1, stdout: "", stderr: "" })) as never;

test("W1-T3012 a src diff joins a cost-refused suite that walks that prefix", () => {
  const { testFile, job, walks } = COST_REFUSED;
  assert.deepEqual(walkedPopulationSuites([COST_REFUSED]), [{ testFile, job, walks }], "membership ignores the verdict");
  const live = new Set(CENSUS_MEMBERSHIP_SUITES.map((s) => s.testFile));
  for (const s of walkedPopulationSuites(CENSUS_POPULATION)) assert.ok(live.has(s.testFile), `${s.testFile} must answer membership`);
});

test("W1-T3012 the census-membership verb renders a walked member for a src diff", () => {
  assert.ok(suitesFor("src/lib/ci-parity.ts").includes(CARVEOUT_JOB));
  const r = captured(() =>
    censusMembershipCommand([], { changedPaths: ["src/lib/ci-parity.ts"], spawn: noDiscoveredCandidates }),
  );
  assert.equal(r.code, 0, "census-membership is report-only");
  assert.match(r.out, /src\/lib\/ci-parity\.ts/);
  assert.match(r.out, new RegExp(CARVEOUT_JOB));
});

test("W1-T3012 only an admitted member is known to the fast gate, and its census steps are the admitted projection", () => {
  const admitted = CENSUS_POPULATION.filter((m) => m.verdict.status === "ADMITTED").map((m) => m.testFile);
  assert.deepEqual(CENSUS_ADMITTED_MEMBERS.map((m) => m.testFile), admitted);
  assert.deepEqual(KNOWN_CENSUS_SUITES.map((s) => s.testFile), admitted);
  assert.deepEqual(censusSuiteMembership(["src/lib/ci-parity.ts"], [COST_REFUSED.testFile]).unknownCoverage, [COST_REFUSED.testFile]);
  assert.deepEqual(
    FAST_GATE_STEPS.filter((s) => s.boundMs === FAST_GATE_CENSUS_BOUND_MS).map((s) => ({ job: s.job, script: s.script })),
    CENSUS_ADMITTED_MEMBERS.map((m) => ({ job: m.job, script: m.script })),
  );
});

test("W1-T3012 a population member declaring no walked prefix remains absent from membership", () => {
  const noWalks = CENSUS_POPULATION.find(
    (m) => m.verdict.status === "REFUSED" && (m.walks === undefined || m.walks.length === 0),
  );
  assert.ok(noWalks, "control: the population includes refused members with no walked prefix");

  assert.ok(
    !CENSUS_MEMBERSHIP_SUITES.some((s) => s.testFile === noWalks.testFile),
    `${noWalks.testFile} declares no walked prefix and cannot answer membership`,
  );
  assert.ok(!suitesFor("src/lib/ci-parity.ts").includes(noWalks.job));
});
