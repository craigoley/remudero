import assert from "node:assert/strict";
import { test } from "node:test";
import { FIX_LANE_LADDER, defectEventsOf, fixLaneClassKey, fixLaneInventoryOf } from "#src/lib/fix-lane-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 21, 12);
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const REWRITE = "fix-round-expectation-rewrite: the round changes a test's expected value the answered finding does not name at";
/** The reason src/cli/commands/fix.ts writes for a refused scope amendment, after a partial repair or without one. */
const scopeRefusal = (path: string, repairedHead?: string) => `non-test paths need scope (test-path: ${path})` +
  (repairedHead ? `. In-scope repairs pushed in ${repairedHead}. Scope still needed for ${path}` : "");
const refused = (pr: number, hours: number, reason: string): LedgerRecord => ({ step: "fix.commit_refused", ts: ago(hours), pr_number: pr, reason });

/** Every distinct fix-lane origin key the ops catalog held on 2026-12-21, and the class each belongs to. */
const STORED: ReadonlyArray<readonly [string, string]> = [
  ["undisposed:none", "undisposed:none"],
  ["commit-refused:non-test paths need scope", "commit-refused:non-test paths need scope"],
  ["blocked-past-slo:own-red:required checks red", "blocked-past-slo:own-red:required checks red"],
  ["commit-refused:non-test paths need scope (shard-drifted: the amendment base differs from the observed task shard)", "commit-refused:non-test paths need scope (shard-drifted)"],
  ["commit-refused:non-test paths need scope (path-not-changed: src/cli/commands/fix.ts)", "commit-refused:non-test paths need scope (path-not-changed)"],
  ["stood-down:rung.needs_design:The claim and proof target fix-lane behavior this read-plane change does not address.", "stood-down:rung.needs_design"],
  ["commit-refused:non-test paths need scope (path-not-changed: src/run-task.ts)", "commit-refused:non-test paths need scope (path-not-changed)"],
  ["stood-down:rung.needs_design:The production cause of the <n> rows is still unidentified. Suppressing escalations by gardener or time window would be speculative and could hide a genuine relapse.", "stood-down:rung.needs_design"],
  ["commit-refused:affected-suite-red", "commit-refused:affected-suite-red"],
  ["commit-refused:non-test paths need scope (path-not-changed: src/lib/gardener-overseer.ts)", "commit-refused:non-test paths need scope (path-not-changed)"],
  ["commit-refused:non-test paths need scope (shard-not-found: <task>)", "commit-refused:non-test paths need scope (shard-not-found)"],
  ["commit-refused:non-test paths need scope (path-not-changed: src/lib/proof-amendment.ts)", "commit-refused:non-test paths need scope (path-not-changed)"],
  ["stood-down:rung.strike:branch moved by a non-rung push", "stood-down:rung.strike:branch moved by a non-rung push"],
  ["stood-down:rung.strike:a needs-human escalation for this exact (task, PR, head <sha>, cause) is ALREADY OPEN and awaiting a human (https://github.com/craigoley/remudero-ops/issues/<n>)", "stood-down:rung.strike:a needs-human escalation for this exact (task, PR, head <sha>, cause) is ALREADY OPEN and awaiting a human (https://github.com/craigoley/remudero-ops/issues/<n>)"],
  ["stood-down:rung.progress_redesign:fix needs design at this exact head (new findings each round)", "stood-down:rung.progress_redesign:fix needs design at this exact head (new findings each round)"],
  ["commit-refused:assertion-removed", "commit-refused:assertion-removed"],
  ["commit-refused:fix-round-assertion-drop: the round removes or changes a main-held assertion at test/inbox/a.test.ts: \"assert.ok(closed[<n>]!.comment)\"", "commit-refused:fix-round-assertion-drop"],
  ["stood-down:unknown:assertion-removed", "stood-down:unknown:assertion-removed"],
  ["commit-refused:non-test paths need scope (test-path: test/host-capability-fixtures.test.ts#DECLARED)", "commit-refused:non-test paths need scope (test-path)"],
  [`commit-refused:${REWRITE} test/the-hot-checkouts-live-on-scratch.test.ts: "assert.deepEqual(a, b)"`, "commit-refused:fix-round-expectation-rewrite"],
  ["stood-down:rung.reviewer_code_freshness:reviewer code <sha> is behind origin/main <sha>; the review ran from a fresh tree and exited <n>", "stood-down:rung.reviewer_code_freshness:reviewer code <sha> is behind origin/main <sha>; the review ran from a fresh tree and exited <n>"],
  [`commit-refused:${REWRITE} test/console-api/serve/a-half-done-catalog-move.test.ts: "assert.equal(c, d)"`, "commit-refused:fix-round-expectation-rewrite"],
];

test("one rule's refusals on different lines are one fix-lane class, and each keeps its own evidence", () => {
  const rows = [refused(1, 5, `${REWRITE} test/a.test.ts: "assert.equal(a, 1)"`), refused(2, 4, `${REWRITE} test/b.test.ts: "assert.equal(b, 2)"`),
    refused(3, 3, "non-test paths need scope (test-path: test/c.test.ts#C)"), refused(4, 2, "non-test paths need scope (shard-not-found: W1-T9001)"),
    { step: "fix.stood_down", ts: ago(1), pr_number: 5, site: "rung.needs_design", reason: "The worker's own prose." } as LedgerRecord];
  const events = defectEventsOf(rows, NOW);
  assert.deepEqual(events.map(e => e.key), ["commit-refused:fix-round-expectation-rewrite", "commit-refused:fix-round-expectation-rewrite",
    "commit-refused:non-test paths need scope (test-path)", "commit-refused:non-test paths need scope (shard-not-found)", "stood-down:rung.needs_design"]);
  assert.match(events[0]!.evidence, /test\/a\.test\.ts/);
  assert.match(events[1]!.evidence, /test\/b\.test\.ts/);

  const scope = defectEventsOf([refused(6, 3, scopeRefusal("test/d.test.ts#D")), refused(7, 2, scopeRefusal("test/e.test.ts#E", "a".repeat(40))),
    refused(8, 1, scopeRefusal("test/f.test.ts#F", "b".repeat(40)))], NOW);
  assert.deepEqual([...new Set(scope.map(e => e.key))], ["commit-refused:non-test paths need scope (test-path)"]);
  assert.match(scope[1]!.evidence, /In-scope repairs pushed in a{40}\. Scope still needed for test\/e\.test\.ts#E/);
});

test("every fix-lane origin the ops catalog holds maps to its class once, and mapping it again changes nothing", () => {
  assert.equal(STORED.length, 22);
  for (const [stored, cls] of STORED) {
    assert.equal(fixLaneClassKey(stored), cls);
    assert.equal(fixLaneClassKey(cls), cls);
  }
});

test("a remedy filed under an older key keeps its history: queued and withdrawn hold the class, merged is measured", () => {
  const read = (reason: string, task: Record<string, unknown>) => fixLaneInventoryOf(
    [refused(1, 9, reason), refused(1, 7, reason), refused(2, 1, reason)],
    [{ id: "W1-T9001", status: "queued", retired: false, files: [], ...task } as never],
    new Map([[1, { state: "closed", at: ago(6) }], [2, { state: "closed", at: ago(0.5) }]]) as never, { ok: true, interventions: [] }, NOW);
  for (const { now, old, cls } of [
    { now: `${REWRITE} test/new.test.ts: "assert.equal(new, 3)"`, old: `${REWRITE} test/old.test.ts: "assert.equal(old, 1)"`,
      cls: "commit-refused:fix-round-expectation-rewrite" },
    // A remedy filed before any partial repair holds the refusals that follow one, and the other way round.
    { now: scopeRefusal("test/new.test.ts#N", "a".repeat(40)), old: scopeRefusal("test/old.test.ts#O"), cls: "commit-refused:non-test paths need scope (test-path)" },
    { now: scopeRefusal("test/new.test.ts#N"), old: scopeRefusal("test/old.test.ts#O", "<sha>"), cls: "commit-refused:non-test paths need scope (test-path)" },
  ]) {
    const older = `${FIX_LANE_LADDER.prefix}:commit-refused:${old}`;
    const states = (inv: ReturnType<typeof read>) => inv.ladder.map(r => [r.cause, r.state, r.rung]);

    const queued = read(now, { origin: older });
    assert.deepEqual(states(queued), [[cls, "in_progress", 1]]);
    assert.equal(queued.next, undefined);

    const withdrawn = read(now, { origin: older, status: "blocked", retired: true });
    assert.deepEqual(states(withdrawn), [[cls, "retired", 1]]);
    assert.equal(withdrawn.next, undefined);

    const merged = read(now, { origin: older, status: "merged", mergedAt: ago(5) });
    assert.equal(merged.ladder[0]?.cause, cls);
    assert.equal(merged.ladder[0]?.effect?.before.k, 4); // PR-hours: nine and seven hours ago until the close six hours ago
  }
});
