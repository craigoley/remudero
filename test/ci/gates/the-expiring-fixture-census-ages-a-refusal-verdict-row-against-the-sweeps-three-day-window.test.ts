// @not-a-rule-suite: drives the census on constructed fixture texts without reading the repository tree.
import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error The executable .mjs module has no declarations.
const { censusExpiringFixtures } = (await import("#scripts/expiring-fixture-census.mjs")) as {
  censusExpiringFixtures(options: {
    files: string[];
    readFile: (file: string) => string;
    now: number;
    thresholdDays: number;
  }): { reported: { file: string; threshold: string; expiresAt: number }[]; population: number };
};

const REFUSAL_SUITE = "test/fix-lane/an-ops-task-refusal-amendment-reads-the-ops-record-at-main.test.ts";
const DIRECT_SUITE = "test/a-fix-rounds-refused-criterion-becomes-a-plan-amendment.test.ts";
const REFUSAL_THRESHOLD = "sweep refusal-amendment window (REFUSAL_AMENDMENT_MAX_AGE_MS, 3 days)";
const REFUSAL_CROSSING = Date.parse("2026-11-26T12:00:00Z");
const SWEEP = `
    await withLiveWritesAllowed(() => runSweep([], {
      arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath,
      runId: "fixture-sweep", draftRefusalAmendments: effects.draftRefusalAmendments, log: deps.log,
    }));`;
const DIRECT_DRAFT = "await effects.draftRefusalAmendments!(candidates);";

// The clock anchor, verdict timestamp, and sweep dependencies from the W1-T14528 fixture.
function refusalFixture(sweep: string) {
  return [
    'const NOW_MS = Date.parse("2026-11-23T12:00:00.000Z");',
    'const amendment = async (runId = "refused-run") => {',
    '    writeFileSync(ledgerPath, `${JSON.stringify({ step: "verdict", run_id: runId, task_id: ID, verdict: "no_pr",',
    '      report_excerpt: EXCERPT, ts: new Date(NOW_MS).toISOString() })}\\n`, { flag: "a" });',
    sweep,
    "};",
  ].join("\n");
}

// The tracked direct-draft suite runs its three dated rows through a fixed clock, and passes
// scope candidates straight to the draft effect.
const FIXED_DIRECT_DRAFT = `
  const NOW = Date.parse("2026-10-16T02:00:00.000Z");
  const needsDesign = { step: "fix.needs_design", ts: "2026-10-16T01:42:22.977Z" };
  const later = { step: "fix.done", ts: "2026-10-16T01:50:00.000Z" };
  const stale = { ...needsDesign, ts: "2026-10-01T00:00:00.000Z" };
  noPrVerdictRowsFromLedger([needsDesign, later, stale], NOW);
  const { draftRefusalAmendments } = buildSweepEffects(deps);
  const draft = () => withLiveWritesAllowed(() => draftRefusalAmendments!(
    newPathScopeRefusalCandidates([pending], () => revision),
  ));
`;

function census(fixtures: Record<string, string>) {
  return censusExpiringFixtures({
    files: Object.keys(fixtures),
    readFile: (file) => fixtures[file],
    now: Date.parse("2026-11-20T00:00:00Z"),
    thresholdDays: 14,
  });
}

test("W1-T14970 criterion 1: the real-clock refusal fixture is named before its three-day crossing", () => {
  const direct = census({ [DIRECT_SUITE]: FIXED_DIRECT_DRAFT });
  assert.equal(direct.population, 0, "direct drafting with fixed-clock age checks contributes no timestamps");

  const result = census({
    [REFUSAL_SUITE]: refusalFixture(SWEEP),
    "test/unrelated-ledger.test.ts": refusalFixture(""),
  });
  assert.equal(result.population, 1);
  assert.deepEqual(result.reported.map(({ file, threshold, expiresAt }) => ({ file, threshold, expiresAt })), [
    { file: REFUSAL_SUITE, threshold: REFUSAL_THRESHOLD, expiresAt: REFUSAL_CROSSING },
  ]);

  const realClockDirect = `
    const readVerdicts = nominate;
    const clock = Date.now();
    const now = clock;
    const candidates = readVerdicts(rows, (now as number));
    ${DIRECT_DRAFT}`;
  const importReader = 'import { noPrVerdictRowsFromLedger as nominate } from "#src/lib/refusal-amendment.js";';
  const directWithWallClock = census({ [DIRECT_SUITE]: `${importReader}\n${refusalFixture(realClockDirect)}` });
  assert.deepEqual(directWithWallClock.reported.map(({ file, threshold, expiresAt }) => ({ file, threshold, expiresAt })), [
    { file: DIRECT_SUITE, threshold: REFUSAL_THRESHOLD, expiresAt: REFUSAL_CROSSING },
  ]);
});

test("W1-T14970 criterion 2: the injected sweep clock stays clean and dispatch keeps its seven-day crossing", () => {
  const pinnedSweep = SWEEP.replace("    }));", "      now: () => NOW_MS,\n    }));");
  const dispatchFile = "test/dispatch-value.test.ts";
  const dispatchFixture = [
    'const NOW = Date.parse("2026-11-20T12:00:00Z");',
    'const DAY = 86_400_000;',
    'history.push({ ts: new Date(NOW - DAY).toISOString() });',
    'dispatchValueContextForSelection(history);',
  ].join("\n");
  const result = census({ [REFUSAL_SUITE]: refusalFixture(pinnedSweep), [dispatchFile]: dispatchFixture });
  assert.deepEqual(result.reported.map(({ file, threshold, expiresAt }) => ({ file, threshold, expiresAt })), [
    {
      file: dispatchFile,
      threshold: "dispatch-value trailing window (DISPATCH_VALUE_WINDOW_MS, 7 days, real-clock right edge)",
      expiresAt: REFUSAL_CROSSING,
    },
  ]);

  const mixed = census({ [REFUSAL_SUITE]: refusalFixture(pinnedSweep + SWEEP) });
  assert.equal(mixed.reported.length, 1);
  assert.equal(mixed.reported[0].expiresAt, REFUSAL_CROSSING);

  const wrappedDeps = `
    const deps = { draftRefusalAmendments: effects.draftRefusalAmendments, now: () => NOW_MS };
    const sweepDeps = deps;
    await runSweep([], sweepDeps satisfies SweepDeps);`;
  assert.equal(census({ [REFUSAL_SUITE]: refusalFixture(wrappedDeps) }).population, 0);
});

test("direct drafting counts only when the verdict window is read with a real clock", () => {
  const direct = (clock: string, maxAge = "") => `
    const now = ${clock};
    const candidates = noPrVerdictRowsFromLedger(rows, now${maxAge});
    ${DIRECT_DRAFT}`;
  const real = "test/direct-real-clock.test.ts";
  const result = census({
    [real]: refusalFixture(direct("Date.now()")),
    "test/direct-fixed-clock.test.ts": refusalFixture(direct("NOW_MS")),
    "test/direct-candidates.test.ts": refusalFixture(DIRECT_DRAFT),
    "test/direct-other-window.test.ts": refusalFixture(direct("Date.now()", ", 60_000")),
  });
  assert.equal(result.population, 1);
  assert.deepEqual(result.reported.map(({ file, threshold, expiresAt }) => ({ file, threshold, expiresAt })), [
    { file: real, threshold: REFUSAL_THRESHOLD, expiresAt: REFUSAL_CROSSING },
  ]);
});

test("an unrelated or light sweep does not age the verdicts in a direct-draft fixture", () => {
  const pinnedSweep = SWEEP.replace("    }));", "      now: () => NOW_MS,\n    }));");
  const unrelatedSweep = "await runSweep([], { ledgerPath });";
  const lightSweep = SWEEP.replace("    }));", '      repairAdmissionSurface: "light",\n    }));');
  const result = census({
    "test/direct-with-unrelated-sweep.test.ts": refusalFixture(DIRECT_DRAFT + unrelatedSweep),
    "test/direct-with-opaque-sweep-deps.test.ts": refusalFixture(DIRECT_DRAFT + "await runSweep([], sweepDeps());"),
    "test/pinned-with-unrelated-sweep.test.ts": refusalFixture(pinnedSweep + unrelatedSweep),
    "test/direct-with-light-sweep.test.ts": refusalFixture(DIRECT_DRAFT + lightSweep),
  });
  assert.equal(result.population, 0);
});

test("an unparseable fixture still has its refusal timestamp measured", () => {
  const result = census({ [REFUSAL_SUITE]: `${refusalFixture(SWEEP)}\nconst unfinished =` });
  assert.equal(result.reported.length, 1);
  assert.equal(result.reported[0].expiresAt, REFUSAL_CROSSING);
});
