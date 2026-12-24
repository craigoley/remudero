import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { FLOW_LADDER, flowGardenSpec, ladderOf, readLadderPlan, type Episode, type FlowGardenSources } from "#src/lib/flow-remedy-gardener.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (ms: number) => fixedClock(ms).iso();
const record = (row: Record<string, unknown>) => row as unknown as LedgerRecord;
const DEAR = "conflict:merge conflict";
const CHEAP = "own-red:lint failed";

/** One failed episode of `hours`, ending an hour ago. */
function episode(pr: number, key: string, hours: number): Episode {
  const end = NOW - HOUR, start = end - hours * HOUR;
  return { pr, key, owner: "fix-lane", start, end, outcome: "failed", eligible: true,
    charges: [{ pr, key, start, end, hours, reason: key, owner: "fix-lane" }] };
}

/** `count` merged flow fixes, each open for two hours, and the rows that opened them. */
function fixes(count: number) {
  const merged = NOW - 5 * DAY;
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  return {
    tasks: ids.map(i => ({ id: `W1-T${i}`, origin: `flow-blocker:other-${i}`, status: "merged", retired: false, files: [], mergedAt: at(merged), mergedPr: 100 + i })),
    opened: ids.map(i => record({ step: "pr.opened", ts: at(merged - 2 * HOUR), run_id: `W1-T${i}-${merged}`, pr_url: `https://github.com/o/r/pull/${100 + i}` })),
  };
}

/** The first and last sweep rows, `days` apart: what a blocker's cost is projected from. */
const span = (days: number) => [NOW - days * DAY, NOW].map(ms => record({ step: "sweep.disposed", ts: at(ms) }));
const FIXES = fixes(5);
/** Over nine days of rows a blocker costs ten times its hours in 90 days, so 0.2 hours is what a two-hour fix costs. */
const read = (episodes: Episode[], days = 9, five = FIXES) =>
  ladderOf(FLOW_LADDER, episodes, [...span(days), ...five.opened], five.tasks, NOW);
const states = (inv: ReturnType<typeof read>) => inv.ladder.map(({ cause, state }) => [cause, state]);

test("a blocker that costs less than a fix is priced but not filed, and the next one is", () => {
  // Priced by recency, the cheap blocker comes first: the dear one's cost is a week old and has halved.
  const old = episode(2, DEAR, 0.3);
  for (const part of [old, old.charges[0]!]) { part.start -= 8 * DAY; part.end -= 8 * DAY; }
  const inv = read([episode(1, CHEAP, 0.19), old]);
  assert.deepEqual(states(inv), [[CHEAP, "below_cost"], [DEAR, "draft"]]);
  assert.equal(inv.next?.origin, `flow-blocker:${DEAR}`);
  assert.equal(inv.priced.some(p => p.key === CHEAP), true, "it stays in the scorecard with its price");
  const alone = read([episode(1, CHEAP, 0.19)]);
  assert.equal(alone.next, undefined);
});

test("a blocker under the cost of a fix is not sent to a person either", () => {
  const rungs = [1, 2].map(rung => ({ id: `W1-T9${rung}`, origin: `flow-blocker:${CHEAP}${rung > 1 ? `#r${rung}` : ""}`, status: "blocked",
    retired: true, files: [], reopensAt: at(NOW - 2 * DAY) }));
  const inv = (days: number) => ladderOf(FLOW_LADDER, [episode(1, CHEAP, 0.19)], [...span(days), ...FIXES.opened], [...FIXES.tasks, ...rungs], NOW);
  assert.ok(inv(0.5).next?.escalation, "the control: with no floor this blocker goes to a person");
  assert.equal(inv(9).next, undefined);
  assert.deepEqual(states(inv(9)), [[CHEAP, "below_cost"]]);
});

test("a blocker that costs more than a fix is still filed, costliest first", () => {
  const inv = read([episode(1, CHEAP, 1), episode(2, DEAR, 3)]);
  assert.deepEqual(states(inv), [[DEAR, "draft"], [CHEAP, "draft"]]);
  assert.equal(inv.next?.origin, `flow-blocker:${DEAR}`);
});

test("too few measured fixes or too short a ledger sets no floor", () => {
  const filed = (inv: ReturnType<typeof read>) => { assert.equal(inv.costFloor, undefined); assert.equal(inv.next?.origin, `flow-blocker:${CHEAP}`); };
  assert.equal(read([episode(1, CHEAP, 0.01)]).next, undefined, "the control: five fixes over nine days set one");
  filed(read([episode(1, CHEAP, 0.01)], 9, fixes(4)));
  filed(read([episode(1, CHEAP, 0.01)], 0.9));
});

test("the flow scorecard names what a fix costs and how it was measured", t => {
  const { dir } = ownedFixtureDir(t, "flow-cost-floor");
  const row = (ms: number) => record({ step: "sweep.disposed", pr_number: 1, ts: at(ms), blocker: "own-red", reason: "lint failed", blocker_owner: "fix-lane" });
  const sources: FlowGardenSources = {
    owner: "o", repo: "r", mintTaskId: () => "W1-T9001", planState: () => ({ tasks: FIXES.tasks }),
    ledgerRecords: () => [...span(9), row(NOW - 2 * HOUR), row(NOW - HOUR), ...FIXES.opened],
    prOutcomes: () => new Map(), ownerSearch: { filesContaining: () => [], fileExists: () => true },
  };
  const spec = flowGardenSpec({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: () => {},
    openWorkspace: () => assert.fail("no workspace is needed") } as GardenerDeps, sources);
  const scorecard = spec.scorecard(spec.inventory(), { actions: [], acting: [] });
  assert.deepEqual(scorecard.cost_floor, { minutes: 120, remedies: 5, days: 9 });
});

test("a merged flow fix is read from the plan with the pull request that merged it", t => {
  const { clone } = originWithClone(join(ownedFixtureDir(t, "flow-fix-plan").dir, "clone"), { scope: t, seed: {
    "plan/tasks.yaml": "[]\n",
    "plan/tasks.d/W1-T7-fix.yaml": `- id: W1-T7\n  title: a fix\n  repo: remudero\n  type: implement\n  status: queued\n  origin: "flow-blocker:${DEAR}"\n`,
  } });
  clone.git("commit", "-q", "--allow-empty", "-m", "fix: clear the conflict (#107)\n\nRemudero-Task: W1-T7");
  clone.git("push", "-q", "origin", "HEAD:refs/heads/main");
  const [task] = readLadderPlan(clone.dir, FLOW_LADDER).tasks;
  assert.equal(task?.id, "W1-T7");
  assert.equal(task?.mergedPr, 107);
  assert.ok(Date.parse(task?.mergedAt ?? "") > 0);
});
