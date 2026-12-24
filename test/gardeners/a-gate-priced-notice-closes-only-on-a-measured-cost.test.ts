import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  CI_FRICTION_LEDGER_STEPS,
  ciFrictionGardenSpec,
  ciFrictionGatePaybackMinutes,
  ciFrictionPaybackMinutes,
  type CiFrictionEscalationIssues,
  type CiFrictionGardenSources,
  type CiFrictionRound,
} from "#src/lib/ci-friction-gardener.js";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import type { GateFireRateReport } from "#src/lib/gate-fire-rate.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { gitRepo } from "#test/helpers/git-repo.js";
process.env.RMD_ESCALATION_REPOSITORY ??= "acme/remudero";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (ms: number) => fixedClock(ms).iso();
const KEY = "check:lint";
const ISSUE = "https://github.com/acme/remudero/issues/20";

/** One gate's row from a window measured `daysAgo`, a quarter of a day longer than the time since the one before it. */
const row = (daysAgo: number, red_minutes: number, extra: Record<string, unknown> = {}): LedgerRecord =>
  ({ step: "gate.fire_rate", measured_at: at(NOW - daysAgo * DAY), gate: "lint", runs: 40, red_runs: red_minutes > 0 ? 2 : 0, minutes: 30, red_minutes, window_days: 1.25, ...extra });
const daily = (days: number, red: number, extra?: Record<string, unknown>) => Array.from({ length: days }, (_, i) => row(i, red, extra));
const report = (redMinutes: number): GateFireRateReport => ({
  status: "measured", prsScanned: 20, neverFired: [], alwaysFired: [],
  gates: [{ gate: "lint", prs: 20, runs: 40, redRuns: 2, refusals: 2, repaired: 2, overridden: 0, minutes: 30, redMinutes, redPrs: 2, redPrNumbers: [1, 2] }],
});
const cost = (records: LedgerRecord[]) => ciFrictionGatePaybackMinutes(records, NOW)(KEY);

/** One inventory pass over a notice that is open for the gate, where one fix costs 60 minutes. */
async function pass(gateRows: LedgerRecord[], redMinutes: number) {
  const root = gitRepo({ kind: "ci-friction-gate-cost" }).dir;
  mkdirSync(join(root, "state"), { recursive: true });
  const deps: GardenerDeps = {
    stateDir: join(root, "state"), repoRoot: root, seed: 1, clock: clockFromMillisFn(() => NOW),
    openWorkspace: () => { throw new Error("no workspace"); }, log: () => {},
  };
  const closed: string[] = [];
  const issues: CiFrictionEscalationIssues = { listComments: () => [], comment: () => {}, close: (_url, comment) => { closed.push(comment); } };
  const merged = NOW - 40 * DAY;
  const tasks = Array.from({ length: 5 }, (_, i) => ({ id: `W1-T${i + 1}`, origin: `ci-friction:check:other-${i}`, status: "merged", retired: false, files: [], mergedAt: at(merged), mergedPr: 100 + i }));
  const fixes: LedgerRecord[] = tasks.map((task) => ({ step: "pr.opened", ts: at(merged - 60 * MINUTE), run_id: `${task.id}-${merged}`, pr_url: `https://github.com/acme/remudero/pull/${task.mergedPr}` }));
  const escalated: LedgerRecord = { step: "ci-friction.remedy_escalated", origin: `ci-friction:${KEY}`, issue_url: ISSUE, ts: at(NOW - DAY) };
  const sources: CiFrictionGardenSources = {
    ledgerRecords: () => [...fixes, escalated, ...gateRows], planState: () => ({ tasks }), ownerSearch: { filesContaining: () => [], fileExists: () => true },
    mintTaskId: () => { throw new Error("mints nothing"); }, issues, gateFireRates: () => report(redMinutes),
  };
  const inventory = ciFrictionGardenSpec(deps, sources).inventory();
  await new Promise((resolve) => setImmediate(resolve));
  return { closed, causes: inventory.costFloor?.causes, state: inventory.ladder.find((l) => l.cause === KEY)?.state };
}

test("a notice priced by the gate report closes once its measured cost is below a fix", async () => {
  const cheap = await pass(daily(10, 0.2), 0.2);
  assert.equal(cheap.closed.length, 1);
  assert.match(cheap.closed[0]!, /check:lint costs 17\.6 PR minute\(s\) over 90 days, and one fix costs 60/);
  assert.equal(cheap.state, "below_cost", "and the same cost opens no new notice");
  const dear = await pass(daily(10, 3), 3);
  assert.deepEqual(dear.closed, [], "a gate that costs more than a fix keeps its notice");
  assert.ok(dear.causes![KEY]! > 60);
});

test("a notice whose gate has no measured cost stays open", async () => {
  const unmeasured: Record<string, LedgerRecord[]> = {
    "no rows": [],
    "too few days": daily(5, 0.2),
    "rows that name no window": daily(10, 0.2, { window_days: undefined }),
    "red runs without their minutes": daily(10, 0.2, { red_minutes: undefined }),
    "rows older than the period": daily(10, 0.2).map((r) => ({ ...r, measured_at: at(Date.parse(String(r.measured_at)) - 95 * DAY) })),
  };
  for (const [name, rows] of Object.entries(unmeasured)) {
    const read = await pass(rows, 0.2);
    assert.deepEqual([read.closed, read.causes?.[KEY]], [[], undefined], name);
  }
});

test("days nobody measured count on neither side of a gate's cost", () => {
  assert.equal(cost(daily(8, 1))!.toFixed(1), (8 / 8.25 * 90).toFixed(1), "each later window covers one day, the first its whole length");
  const gap = [...daily(4, 1), ...daily(4, 1).map((r) => ({ ...r, measured_at: at(Date.parse(String(r.measured_at)) - 30 * DAY) }))];
  assert.equal(cost(gap)!.toFixed(1), (8 / 8.5 * 90).toFixed(1), "a month without a measurement doesn't thin the cost out");
  assert.equal(cost([...daily(9, 0), row(9, 40)])!.toFixed(1), (40 / 10.25 * 90).toFixed(1), "a quiet window counts as measured");
  const legs = daily(10, 1).flatMap((r) => [{ ...r, gate: "shard (1/2)" }, { ...r, gate: "shard (2/2)" }]);
  assert.equal(ciFrictionGatePaybackMinutes(legs, NOW)("check:shard")!.toFixed(1), (20 / 10.25 * 90).toFixed(1), "the legs of one check are one cause");
  assert.ok(CI_FRICTION_LEDGER_STEPS.includes("gate.fire_rate"), "and the gardener's ledger read keeps the rows");
});

test("a gate's repair rounds add to its measured cost", () => {
  const repair: CiFrictionRound = { pr: 1, cause: { kind: "check", name: "lint" }, minutes: 50, at: at(NOW) };
  assert.equal(ciFrictionPaybackMinutes([repair], report(0.2), NOW, daily(10, 0.2))[KEY], 67.6);
  assert.equal(ciFrictionPaybackMinutes([repair], report(0.2), NOW)[KEY], undefined, "and never stand in for a gate nobody measured");
});
