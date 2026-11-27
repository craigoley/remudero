import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runSuitesShifted } from "#src/lib/gate-gardener.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T15072. OBSERVED 2026-11-27: scripts/expiring-fixture-census.mjs listed these suites as crossing, each holding
// a fixed date stamp in a field a real-clock threshold ages. Each suite now derives those dates from the clock, so
// none is counted and none crosses as the wall clock moves. No threshold was raised and no exemption marker added.
// `scripts/**` sits outside tsconfig's `include`, so the census is loaded through a dynamic specifier, as
// test/expiring-fixture-census.test.ts does.
const { censusExpiringFixtures, EXEMPT_MARKER } = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "expiring-fixture-census.mjs")).href)) as {
  EXEMPT_MARKER: string;
  censusExpiringFixtures: (o: { files: string[]; readFile: (p: string) => string; now: number; thresholdDays: number }) => {
    population: number;
    populationByFile: Record<string, number>;
  };
};

const LISTED = [
  "test/a-board-commit-carries-the-lines-it-already-holds.test.ts",
  "test/a-clean-pr-keeps-its-merge-facts-when-a-pass-reads-no-main-or-no-rollup.test.ts",
  "test/a-refused-dependabot-pr-gets-a-full-review.test.ts",
  "test/a-review-setup-refused-at-the-same-input-is-not-re-admitted-every-pass.test.ts",
  "test/an-aborted-review-posts-no-binding-verdict.test.ts",
  "test/console-api/the-inbox-list-shape-carries-list-fields-only.test.ts",
  "test/fix-lane/a-fix-child-derives-only-its-own-task.test.ts",
  "test/fix-lane/a-fix-child-rereads-the-fleet-hold-at-its-claim-and-its-worker-start.test.ts",
  "test/fix-lane/a-fix-child-writes-how-long-each-step-before-its-admission-took.test.ts",
  "test/fix-lane/a-harness-verdict-without-off-host-proof-never-holds-a-pull-request.test.ts",
  "test/gardeners/a-re-observed-escalation-updates-one-rolling-observation-comment.test.ts",
  "test/gardeners/an-update-that-cannot-cure-a-crossing-is-never-repeated.test.ts",
  "test/github/a-codeql-configuration-not-found-warning-is-captured-and-re-observed-not-fixed.test.ts",
  "test/inbox/an-escalation-opens-with-what-is-needed-in-plain-words.test.ts",
  "test/inbox/an-open-prs-escalation-counts-on-its-own-task-row.test.ts",
  "test/inbox/the-escalation-answer-walk-reads-only-issues-with-a-new-or-edited-comment.test.ts",
  "test/review/a-review-s-pending-post-reads-its-pr-lifecycle-off-the-loop.test.ts",
  "test/review/a-setup-refusal-from-a-healed-tree-holds-the-review.test.ts",
  "test/review/the-daemon-accepts-a-hand-run-review-that-left-a-verifiable-record.test.ts",
  "test/sweep/a-dependency-hold-on-unchanged-inputs-is-not-judged-again.test.ts",
  "test/sweep/a-held-id-whose-holder-branch-is-gone-gets-the-gates-hand-off-line.test.ts",
  "test/sweep/a-light-pass-decides-from-its-last-good-open-pr-list-when-the-read-fails.test.ts",
  "test/sweep/a-light-pass-with-no-scope-decides-from-the-tick-reads-open-pr-views.test.ts",
  "test/sweep/a-queued-host-fix-dispatch-never-holds-its-key-unexplained.test.ts",
  "test/sweep/a-reviewer-code-requeue-posts-pending-only-on-a-pass-that-admits-its-review.test.ts",
  "test/sweep/an-armed-re-judge-carries-a-clean-verdict-across-a-main-move-no-gate-reads.test.ts",
  "test/sweep/an-idle-light-pass-decides-from-the-tick-reads-open-pr-views.test.ts",
  "test/sweep/scout-sweep-fix-child-refused.test.ts",
  "test/sweep/the-open-pr-views-phase-finishes-in-under-a-minute.test.ts",
  "test/the-merge-time-judge-counts-off-the-daemon-loop.test.ts",
  "test/the-sweeps-arm-decision-reads-no-ledger-union-on-the-loop.test.ts",
] as const;

test("W1-T15072 criterion 1: the suites the census listed hold no counted stamp", () => {
  const read: string[] = [];
  const readFile = (p: string): string => {
    read.push(p);
    return readFileSync(join(REPO_ROOT, p), "utf8");
  };
  for (const file of LISTED) assert.ok(existsSync(join(REPO_ROOT, file)), `${file} exists — a ghost path would read as a clean zero`);
  const census = censusExpiringFixtures({ files: [...LISTED], readFile, now: Date.now(), thresholdDays: 14 });
  assert.deepEqual([...new Set(read)].sort(), [...LISTED].sort(), "the census opened every listed suite");
  assert.deepEqual(LISTED.filter((file) => (census.populationByFile[file] ?? 0) > 0), []);
  assert.equal(census.population, 0);
  for (const file of LISTED) assert.ok(!readFileSync(join(REPO_ROOT, file), "utf8").includes(EXEMPT_MARKER), `${file} adds no exemption marker`);

  // Positive control: the same call counts a fixed stamp of the shape these suites held, so the zero above is a reading.
  const fixed = 'const pr = { number: 1, lastActivityAt: "2026-11-18T00:00:00Z" };\n';
  const control = censusExpiringFixtures({ files: ["test/control.test.ts"], readFile: () => fixed, now: Date.now(), thresholdDays: 14 });
  assert.equal(control.population, 1);
});

test("W1-T15072 criterion 2: the listed suites pass seven days from now", () => {
  const results = runSuitesShifted(REPO_ROOT, LISTED, 7);
  assert.equal(results.size, LISTED.length);
  const failed = [...results].filter(([, r]) => "error" in r || !r.passed).map(([file, r]) => ("error" in r ? `${file}: ${r.error.message}` : file));
  assert.deepEqual(failed, []);
  for (const [file, r] of results) if (!("error" in r)) assert.ok(r.tests > 0, `${file} ran named tests`);
});
