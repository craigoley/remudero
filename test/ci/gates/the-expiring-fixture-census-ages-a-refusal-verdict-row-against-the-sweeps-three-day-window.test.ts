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
const REFUSAL_THRESHOLD = "sweep refusal-amendment window (REFUSAL_AMENDMENT_MAX_AGE_MS, 3 days)";
const REFUSAL_CROSSING = Date.parse("2026-11-26T12:00:00Z");
const SWEEP = `
    await withLiveWritesAllowed(() => runSweep([], {
      arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, ledgerPath,
      runId: "fixture-sweep", draftRefusalAmendments: effects.draftRefusalAmendments, log: deps.log,
    }));`;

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

function census(fixtures: Record<string, string>) {
  return censusExpiringFixtures({
    files: Object.keys(fixtures),
    readFile: (file) => fixtures[file],
    now: Date.parse("2026-11-20T00:00:00Z"),
    thresholdDays: 14,
  });
}

test("W1-T14970 criterion 1: the real-clock refusal fixture is named before its three-day crossing", () => {
  const result = census({
    [REFUSAL_SUITE]: refusalFixture(SWEEP),
    "test/unrelated-ledger.test.ts": refusalFixture(""),
  });
  assert.equal(result.population, 1);
  assert.deepEqual(result.reported.map(({ file, threshold, expiresAt }) => ({ file, threshold, expiresAt })), [
    { file: REFUSAL_SUITE, threshold: REFUSAL_THRESHOLD, expiresAt: REFUSAL_CROSSING },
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
});

test("an unparseable fixture still has its refusal timestamp measured", () => {
  const result = census({ [REFUSAL_SUITE]: `${refusalFixture(SWEEP)}\nconst unfinished =` });
  assert.equal(result.reported.length, 1);
  assert.equal(result.reported[0].expiresAt, REFUSAL_CROSSING);
});
